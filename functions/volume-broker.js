'use strict';
const { createJobReader } = require('./volume-github.js');
const { createSaves, isWriter } = require('./volume-save.js');
const { createVerifier } = require('./oidc.js');
const { attemptKey, readVolume } = require('./volumes.js');

function eligible(row, claims, attempt) {
  return isWriter(row, attempt) && row.repo === claims.repository && claims.event_name === 'push'
    && claims.ref === row.ref && claims.sha === row.head_sha;
}

function unique(entries, key, value, name) {
  const found = entries?.filter((e) => e[key]?.toLowerCase() === name.toLowerCase());
  if (found?.length === 1 && found[0][key] === name) return found[0][value];
}

// Get the disk id from the bound task. Two capacity attempts can have
// identical tags and startedBy, but never the same task ARN.
async function workspace(row, stack, ecs, ec2) {
  const { tasks, failures } = await ecs.describeTasks({ cluster: row.cluster, tasks: [row.task], include: ['TAGS'] });
  if (failures?.length || tasks?.length !== 1) return;
  const [task] = tasks;
  const tag = (name) => unique(task.tags, 'key', 'value', 'ci-runner:' + name);
  if (task.taskArn !== row.task || task.startedBy !== row.family || task.lastStatus !== 'RUNNING' || task.desiredStatus !== 'RUNNING'
    || tag('stack') !== stack || tag('runner') !== row.runner_name || tag('runner-id') !== String(row.runner_id)
    || tag('job-id') !== String(row.job_id) || tag('run-id') !== row.run_id) return;
  const disks = task.attachments?.filter((a) => a.type === 'AmazonElasticBlockStorage');
  if (disks?.length !== 1 || disks[0].status !== 'ATTACHED') return;
  const detail = (name) => unique(disks[0].details, 'name', 'value', name);
  const id = detail('volumeId');
  if (detail('volumeName') !== 'workspace' || !id) return;
  const { Volumes, NextToken } = await ec2.describeVolumes({ VolumeIds: [id] });
  if (NextToken || Volumes?.length !== 1) return;
  const [disk] = Volumes;
  const diskTag = (name) => unique(disk.Tags, 'Key', 'Value', 'ci-runner:' + name);
  if (disk.VolumeId === id && disk.State === 'in-use' && disk.Encrypted === true
    && diskTag('stack') === stack && diskTag('purpose') === 'workspace' && diskTag('runner') === row.runner_name) return id;
}

function createHandler(deps) {
  const { secret, fetch, now, env, log, catalog, ecs, ec2 } = deps;
  const { save, follow } = createSaves(deps);
  const readJob = createJobReader({ secret, fetch, now });
  const verify = createVerifier({ fetch, now, env, audience: `${env.STACK_NAME}-volumes` });

  return async (request) => {
    let attempt;
    function refuse(error) {
      log(JSON.stringify({ refused: error, attempt }));
      return { error };
    }
    function skip(reason) {
      log(JSON.stringify({ attempt, state: 'skipped', reason }));
      return { error: reason };
    }
    try {
      if (!request || !Object.hasOwn(request, 'token') || Object.keys(request).length !== 1) return refuse('bad_request');
      const { claims, refusal } = await verify(request.token);
      if (refusal) return refuse(refusal.error);
      // Match integer claims to the launcher's decimal strings without
      // coercing arrays, objects or unsafe numbers into an attempt key.
      const ids = {};
      for (const name of ['repository_id', 'run_id', 'run_attempt', 'check_run_id']) {
        const value = claims[name];
        ids[name] = Number.isSafeInteger(value) ? String(value) : value;
      }
      attempt = attemptKey(ids);
      if (!attempt) return refuse('bad_token');
      const row = await readVolume(catalog, env.VOLUME_TABLE, attempt);
      if (!eligible(row, claims, attempt)) return refuse('ineligible');
      let saved;
      if (row.state === 'active') {
        // Existing claims still need recovery and pending receipts must replay.
        if (env.VOLUME_SAVES !== 'enabled') return skip('paused');
        const job = await readJob(row);
        if (job?.status !== 'in_progress' || job.conclusion != null) return refuse('job');
        const disk = await workspace(row, env.STACK_NAME, ecs, ec2);
        if (!disk) return refuse('workspace');
        saved = await save(row, disk);
        if (saved?.skipped === 'quota') return skip('quota');
        if (!saved || !['pending', 'claiming'].includes(saved.state) || !eligible(saved, claims, attempt)) return refuse('superseded');
      } else if (row.state === 'claiming' || row.state === 'pending') {
        saved = await follow(row);
      } else return refuse('ineligible');
      if (saved?.state !== 'pending' || !saved.snapshot || !saved.claim) return refuse('uncertain');
      const result = { state: 'pending', receipt: saved.claim };
      log(JSON.stringify({ attempt, ...result }));
      return result;
    } catch {
      // Never echo the request, GitHub's response or an SDK exception.
      return refuse('unavailable');
    }
  };
}

module.exports = { createHandler };

let live;
module.exports.handler = async (event) => {
  if (!live) {
    const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
    const { DynamoDBDocument } = require('@aws-sdk/lib-dynamodb');
    const { SecretsManager } = require('@aws-sdk/client-secrets-manager');
    const { ECS } = require('@aws-sdk/client-ecs');
    const { EC2 } = require('@aws-sdk/client-ec2');
    const sm = new SecretsManager({});
    const env = process.env;
    live = createHandler({
      secret: { get: async () => JSON.parse((await sm.getSecretValue({ SecretId: env.SECRET_ARN })).SecretString) },
      fetch: (url, init) => fetch(url, { ...init, signal: init.signal || AbortSignal.timeout(5000) }),
      catalog: DynamoDBDocument.from(new DynamoDBClient({})),
      ecs: new ECS({}),
      // CreateSnapshot takes no client token. Only recovery can resolve
      // a missing response, including a network error inside the SDK.
      ec2: new EC2({ maxAttempts: 1 }),
      env, now: Date.now, randomUUID: require('node:crypto').randomUUID, log: console.log,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  }
  return live(event);
};
