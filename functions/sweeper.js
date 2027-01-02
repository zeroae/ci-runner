'use strict';
// sweeper: scheduled. Terminates the stack's CI runner instances and stops
// the cluster's tasks older than MAX_AGE, removes the runner group's
// registrations that are offline and have no instance or task, and deletes the
// job stacks, detached disks and unused snapshots of finished launches. Inlined into
// the template by scripts/build-template.js as one dependency-free file.
const crypto = require('node:crypto');
const { listCatalog, sweepCatalog } = require('./volume-cleanup.js');
const { releaseReader, refreshHistory } = require('./readers.js');

const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const MAX_AGE = `${MAX_AGE_MS / 3600e3} hours`;
const STACK_TAG = 'ci-runner:stack';
const PURPOSE_TAG = 'ci-runner:purpose';
// The launcher tags each instance with its runner's name (and, when it has
// it, the runner's id); that is how a registration finds its instance.
const RUNNER_TAG = 'ci-runner:runner';
const RUNNER_ID_TAG = 'ci-runner:runner-id';
// A registration is minted before its instance exists. A name carrying a UTC
// <YYYYmmddHHMMSS> token is left alone for GRACE after that time. So are a job
// stack and a workspace disk after their creation. GRACE is longer than
// the launcher can run (15 minutes), so a launch is over by then. A service job that
// waits for capacity may have no task for minutes, or only one that has ended.
const GRACE_MS = 20 * 60 * 1000;
const STAMP = /(?:^|-)(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:-|$)/;
// How far into a run, of its 60 s, a registration's removal may still start.
const REMOVALS_MS = 35e3;
const API = 'https://api.github.com';

const b64u = (s) => Buffer.from(s).toString('base64url');

function appJwt(appId, pem, nowMs) {
  // GitHub allows for clock drift this way
  const iat = Math.floor(nowMs / 1000) - 60;
  const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ iat, exp: iat + 540, iss: String(appId) }))}`;
  return `${data}.${crypto.sign('sha256', Buffer.from(data), pem).toString('base64url')}`;
}

const tagOf = (inst, key) => ((inst.Tags || []).find((t) => t.Key === key) || {}).Value;
const taskTag = (task, key) => ((task.tags || []).find((t) => t.key === key) || {}).value;

function createHandler({ catalog, ec2, ecs, cloudformation, secret, fetch, now, env, log = console.log }) {
  const org = env.GITHUB_ORG;
  // Instances that can still be (or become) a runner: everything not terminated.
  const alive = (i) => i.State.Name !== 'terminated';
  // Instances we may terminate: shutting-down ones are already on their way.
  const killable = (i) => ['pending', 'running', 'stopping', 'stopped'].includes(i.State.Name);

  async function sweepInstances(instances) {
    const strays = instances
      .filter((i) => tagOf(i, STACK_TAG) === env.STACK_NAME && killable(i))
      .filter((i) => now() - new Date(i.LaunchTime).getTime() > MAX_AGE_MS)
      .map((i) => i.InstanceId);
    if (strays.length) {
      await ec2.terminate(strays);
      log(`sweeper: terminated ${strays.join(' ')}`);
    }
    return strays;
  }

  // List tasks with their tags and stop overdue ones only in the RUNNING list.
  // Those in the STOPPED list have already been told to stop. ECS lists
  // them for an hour after they stop.
  async function checkTasks(desiredStatus) {
    const out = [];
    let incomplete = false;
    let nextToken;
    do {
      const r = await ecs.listTasks({ cluster: env.CLUSTER, desiredStatus, nextToken });
      if (!Array.isArray(r.taskArns)) throw new Error(`incomplete ListTasks (${desiredStatus})`);
      if (r.taskArns.length) {
        const { tasks, failures } = await ecs.describeTasks({ cluster: env.CLUSTER, tasks: r.taskArns, include: ['TAGS'] });
        // A missing task could still be using its secret or waiting for its disk.
        const missing = new Set(r.taskArns);
        for (const t of tasks || []) {
          if (t.lastStatus && missing.delete(t.taskArn)) out.push(t);
          else incomplete = true;
        }
        if (failures?.length || missing.size) incomplete = true;
      }
      nextToken = r.nextToken;
    } while (nextToken);
    // Enforce the age limit even when a different task could not be
    // described. Finish paging before changing the RUNNING list.
    const stopped = desiredStatus === 'RUNNING' ? await sweepTasks(out) : [];
    if (incomplete) throw new Error(`incomplete DescribeTasks (${desiredStatus})`);
    return { tasks: out, stopped };
  }

  // Every task in the stack's cluster is the stack's, a hand-run one too.
  async function sweepTasks(tasks) {
    const strays = tasks.filter((t) => now() - new Date(t.createdAt).getTime() > MAX_AGE_MS).map((t) => t.taskArn);
    for (const task of strays) {
      await ecs.stopTask({ cluster: env.CLUSTER, task, reason: `ci-runner sweeper: launched over ${MAX_AGE} ago` });
      log(`sweeper: stopped ${task}`);
    }
    return strays;
  }

  const runnerPrefix = `${env.STACK_NAME}-`;
  const jobPrefix = `${env.STACK_NAME}-job-`;
  const stackRunner = (name) => `${env.STACK_NAME}-${name.slice(jobPrefix.length)}`;
  const jobName = new RegExp(`^${env.STACK_NAME}-(\\d{14})-([1-9]\\d*)$`);
  const handName = new RegExp(`^${env.STACK_NAME}-hand-\\d{14}$`);

  function launchTime(name) {
    const match = jobName.exec(name);
    if (match && Number.isSafeInteger(Number(match[2]))) return minted(match[1]);
  }

  // List desired STOPPED after RUNNING so a task told to stop in between
  // is in at least one list. StopTask doesn't mean it has finished.
  async function liveLaunches(tasks, checkStopping) {
    const stopping = checkStopping ? (await checkTasks('STOPPED')).tasks.filter((t) => t.lastStatus !== 'STOPPED') : [];
    const live = new Set();
    let uncertain = false;
    for (const t of [...tasks, ...stopping]) {
      const names = (t.tags || []).filter((tag) => tag.key === RUNNER_TAG);
      const name = names[0]?.value;
      const hand = t.startedBy === undefined && handName.test(name) && minted(name) !== undefined;
      if (names.length !== 1 || (!hand && launchTime(name) === undefined)) uncertain = true;
      for (const tag of names) live.add(tag.value);
      // A service task also names its launch in startedBy. Protect both
      // launches if someone has changed the task's tag.
      if (t.startedBy !== undefined) {
        const runner = t.startedBy?.startsWith(jobPrefix) && stackRunner(t.startedBy);
        if (runner) live.add(runner);
        if (!runner || runner !== name) uncertain = true;
      }
    }
    return { live, uncertain };
  }

  // The stacks the launcher made for this stack's service jobs, by their name
  // and their tag. Another main stack's name may start as our job stacks' do.
  async function listJobStacks() {
    const out = [];
    let NextToken;
    do {
      const r = await cloudformation.describeStacks({ NextToken });
      out.push(...(r.Stacks || []).filter((s) => s.StackName.startsWith(jobPrefix) && tagOf(s, STACK_TAG) === env.STACK_NAME));
      NextToken = r.NextToken;
    } while (NextToken);
    return out;
  }

  // A disk may outlive its job stack. The launcher's workspaceVolume tags
  // identify it even then. Collect every page before changing the listing.
  async function listWorkspaces() {
    const Filters = [
      { Name: `tag:${STACK_TAG}`, Values: [env.STACK_NAME] },
      { Name: `tag:${PURPOSE_TAG}`, Values: ['workspace'] },
    ];
    const out = [];
    let NextToken;
    do {
      const r = await ec2.describeVolumes({ Filters, NextToken, MaxResults: 100 }).catch((err) => {
        throw new Error(`DescribeVolumes failed: ${err.name}`);
      });
      if (!Array.isArray(r?.Volumes) || r.Volumes.some((v) => !v?.VolumeId)) throw new Error('incomplete DescribeVolumes');
      for (const volume of r.Volumes) {
        const { VolumeId, State, Attachments, CreateTime } = volume;
        const runner = workspaceRunner(volume);
        let why;
        if (!runner) why = 'uncertain ownership';
        else if (State !== 'available' || !Array.isArray(Attachments) || Attachments.length) why = 'attached or unavailable';
        else if (now() - new Date(CreateTime).getTime() <= GRACE_MS) why = 'launch window';
        if (why) log(`sweeper: workspace disk ${VolumeId} deferred: ${why}`);
        else out.push({ VolumeId, runner });
      }
      NextToken = r.NextToken;
    } while (NextToken);
    return out;
  }

  // IAM tag keys can match different capitalizations. Require one exact
  // value per ownership key and a runner name the launcher could have minted.
  function workspaceRunner(volume) {
    const tag = (key) => {
      const matches = (volume.Tags || []).filter((t) => t.Key?.toLowerCase() === key);
      if (matches.length === 1 && matches[0].Key === key) return matches[0].Value;
    };
    if (tag(STACK_TAG) !== env.STACK_NAME || tag(PURPOSE_TAG) !== 'workspace') return;
    const runner = tag(RUNNER_TAG);
    if (launchTime(runner) <= new Date(volume.CreateTime).getTime()) return runner;
  }

  // A launcher can disappear before it knows the task ARN, even before
  // RunTask answers. Give it its whole launch window AND the maximum task
  // lifetime before trusting an empty cluster listing. Still check every
  // running and stopping task: a timeout is not evidence that one ended.
  async function launchGone(runner, live) {
    if (live.has(runner) || !(now() - launchTime(runner) > MAX_AGE_MS + GRACE_MS)) return false;
    // A task can appear late, after the cluster inventory. Either view
    // protects its launch and any reader left behind.
    const startedBy = jobPrefix + runner.slice(runnerPrefix.length);
    const found = await ecs.listTasks({ cluster: env.CLUSTER, startedBy })
      .catch(() => { throw new Error('Cannot confirm the workspace task ended.'); });
    return Array.isArray(found.taskArns) && !found.taskArns.length && !found.nextToken;
  }

  async function sweepReaders(guard, snapshot, rows, live) {
    // Retry the original expiry before any stale release. A failed or
    // ambiguous launch never records one. The scan alone cannot extend it.
    if (guard.expiresAt > now()) {
      const head = rows.get(guard.destination);
      // A paginated scan can miss the publication altogether. Only a
      // newer generation or an equal or later deadline settles it here.
      const settled = head && (head.generation > guard.generation || (head.generation === guard.generation
        && head.snapshot === snapshot && head.expiresAt >= guard.expiresAt));
      if (!settled) {
        const refresh = refreshHistory(env.VOLUME_TABLE, { ...guard, snapshot }, guard.expiresAt);
        try {
          await catalog.transactWrite({ TransactItems: [{ Update: refresh }] });
        } catch (error) {
          // A concurrent refresh or replacement already settled this
          // deadline. A conflict or missing reason proves nothing.
          const reasons = error.CancellationReasons;
          if (error.name !== 'TransactionCanceledException' || reasons?.length !== 1
            || reasons[0]?.Code !== 'ConditionalCheckFailed') throw new Error('Could not refresh the restored workspace.');
        }
      }
    }
    for (const runner of guard.readers) {
      if (!await launchGone(runner, live)) continue;
      await releaseReader(catalog, env.VOLUME_TABLE, snapshot, runner);
      log(`sweeper: released workspace reader ${runner}`);
    }
  }

  async function sweepWorkspaces(volumes, live, uncertain) {
    const reclaimed = [];
    let failure;
    for (const { VolumeId, runner } of volumes) {
      if (uncertain || live.has(runner)) {
        log(`sweeper: workspace disk ${VolumeId} deferred: ${uncertain ? 'unknown task ownership' : 'task has not stopped'}`);
        continue;
      }
      try {
        await ec2.deleteVolume({ VolumeId });
        log(`sweeper: deleting workspace disk ${VolumeId}`);
        reclaimed.push(VolumeId);
      } catch (err) {
        if (err.name === 'InvalidVolume.NotFound') {
          log(`sweeper: workspace disk ${VolumeId} already gone`);
          continue;
        }
        log(`sweeper: workspace disk ${VolumeId} not deleted: ${err.name}`);
        failure ??= new Error(`DeleteVolume failed: ${err.name}`);
      }
    }
    if (failure) throw failure;
    return reclaimed;
  }

  async function sweepJobStacks(stacks, live) {
    const deleted = [];
    let failure;
    for (const s of stacks) {
      if (live.has(tagOf(s, RUNNER_TAG)) || live.has(stackRunner(s.StackName))) continue;
      // CloudFormation only starts the deletion here. One that fails later is
      // seen on the next run, and tried again.
      const again = s.StackStatus === 'DELETE_FAILED' ? ` again, its last deletion failed: ${s.StackStatusReason || 'no reason given'}` : '';
      log(`sweeper: deleting job stack ${s.StackName}${again}`);
      try {
        await cloudformation.deleteStack({ StackName: s.StackName });
        deleted.push(s.StackName);
      } catch (err) {
        log(`sweeper: job stack ${s.StackName} not deleted: ${err.message}`);
        failure ??= err;
      }
    }
    if (failure) throw failure;
    return deleted;
  }

  async function gh(method, path, token, body) {
    const res = await fetch(API + path, {
      method, body: body && JSON.stringify(body),
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'ci-runner', authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${(json && json.message) || ''}`), { status: res.status });
    return json;
  }

  async function installationToken(creds) {
    const jwt = appJwt(creds.app_id, creds.private_key, now());
    const inst = await gh('GET', `/orgs/${org}/installation`, jwt);
    return (await gh('POST', `/app/installations/${inst.id}/access_tokens`, jwt)).token;
  }

  async function listGroupRunners(token) {
    let group;
    for (let page = 1; !group; page++) {
      const r = await gh('GET', `/orgs/${org}/actions/runner-groups?per_page=100&page=${page}`, token);
      group = r.runner_groups.find((g) => g.name === env.RUNNER_GROUP);
      if (!group && r.runner_groups.length < 100) { log(`sweeper: no runner group named ${env.RUNNER_GROUP} yet`); return []; }
    }
    const runners = [];
    for (let page = 1; ; page++) {
      const r = await gh('GET', `/orgs/${org}/actions/runner-groups/${group.id}/runners?per_page=100&page=${page}`, token);
      runners.push(...r.runners);
      if (r.runners.length < 100 || runners.length >= r.total_count) return runners;
    }
  }

  function minted(name) {
    // The stack name can itself contain a 14-digit token.
    const m = STAMP.exec(name.startsWith(runnerPrefix) ? name.slice(runnerPrefix.length) : name);
    if (!m) return;
    const time = Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6]);
    // Date.UTC rolls impossible months, days and times into later dates.
    if (new Date(time).toISOString().replace(/\D/g, '').slice(0, 14) === m.slice(1).join('')) return time;
  }

  async function sweepRunners(token, runners, instances, tasks, end) {
    const present = instances.filter(alive);
    const names = new Set([...present.map((i) => tagOf(i, RUNNER_TAG)), ...tasks.map((t) => taskTag(t, RUNNER_TAG))].filter(Boolean));
    const ids = new Set([...present.map((i) => tagOf(i, RUNNER_ID_TAG)), ...tasks.map((t) => taskTag(t, RUNNER_ID_TAG))].filter(Boolean));
    const young = (r) => { const t = minted(r.name); return t !== undefined && now() - t < GRACE_MS; };
    const orphans = runners.filter((r) => r.status === 'offline' && !r.busy
      && !names.has(r.name) && !ids.has(String(r.id)) && !young(r));
    const removed = [];
    let failure;
    // If GitHub is slow, the rest are left for the next run, so that this one still
    // deletes the job stacks.
    for (const [i, r] of orphans.entries()) {
      if (now() >= end) {
        log(`sweeper: out of time; registrations left for the next run: ${orphans.length - i}`);
        break;
      }
      try {
        await gh('DELETE', `/orgs/${org}/actions/runners/${r.id}`, token);
        log(`sweeper: removed runner ${r.name} (id ${r.id})`);
        removed.push(r.id);
      } catch (err) {
        // Already gone: an ephemeral runner's registration ends with its job.
        if (err.status === 404) continue;
        log(`sweeper: runner ${r.name} (id ${r.id}) not removed: ${err.message}`);
        failure ??= err;
      }
    }
    if (failure) throw failure;
    return removed;
  }

  return async function handler() {
    const removalsEnd = now() + REMOVALS_MS;
    // A step that fails here fails the run, but only once the others are done.
    const failures = [];
    const attempt = async (step, otherwise) => {
      try { return await step(); } catch (err) {
        log(`sweeper: ${err.message}`);
        failures.push(err);
        return otherwise;
      }
    };

    // Registrations are listed before instances and tasks are, so a runner
    // whose machine launches in between is still seen with it. So are the job
    // stacks and the workspace disks, for their tasks.
    let token;
    const runners = await attempt(async () => {
      const creds = await secret.get();
      if (!creds.private_key) {
        log('sweeper: the GitHub App is not set up yet; registrations skipped');
        return undefined;
      }
      token = await installationToken(creds);
      return listGroupRunners(token);
    });

    const instances = (await ec2.describe()).filter((i) => tagOf(i, STACK_TAG) === env.STACK_NAME);
    const terminated = await sweepInstances(instances);
    const stacks = await attempt(listJobStacks, []);
    const volumes = await attempt(listWorkspaces, []);
    const rows = catalog && await attempt(() => listCatalog(catalog, env.VOLUME_TABLE)
      .catch(() => { throw new Error('Cannot list the volume catalog.'); }));
    const { tasks, stopped } = await checkTasks('RUNNING');
    const removed = runners ? await attempt(() => sweepRunners(token, runners, instances, tasks, removalsEnd)) : [];
    const over = stacks.filter((s) => s.StackStatus !== 'DELETE_IN_PROGRESS' && now() - new Date(s.CreationTime).getTime() > GRACE_MS);
    const { live, uncertain } = await liveLaunches(tasks, over.length || volumes.length || rows?.size);
    const deleted = await attempt(() => sweepJobStacks(over, live));
    const reclaimed = await attempt(() => sweepWorkspaces(volumes, live, uncertain));
    if (rows && !uncertain) {
      for (const guard of rows.values()) {
        const snapshot = /^readers\/(snap-[a-f0-9]+)$/.exec(guard.pk)?.[1];
        if (snapshot && guard.readers instanceof Set) await attempt(() => sweepReaders(guard, snapshot, rows, live));
      }
      await attempt(() => sweepCatalog({ catalog, ec2, env, now, log, launchTime, live, launchGone }, rows)
        .catch(() => { throw new Error('Could not clean up the volume catalog.'); }));
    }
    if (failures.length) throw failures[0];
    return { terminated, stopped, removed, deleted, reclaimed };
  };
}

exports.createHandler = createHandler;

// Lambda entry point. The AWS SDK v3 ships with the nodejs22.x runtime, so it
// is required lazily here and never by the tests.
let live;
exports.handler = async (event) => {
  if (!live) {
    const sm = require('@aws-sdk/client-secrets-manager');
    const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
    const { DynamoDBDocument } = require('@aws-sdk/lib-dynamodb');
    const ec2sdk = require('@aws-sdk/client-ec2');
    const ECS = require('@aws-sdk/client-ecs');
    const CF = require('@aws-sdk/client-cloudformation');
    const smc = new sm.SecretsManagerClient({});
    const ec2c = new ec2sdk.EC2Client({});
    const ecsc = new ECS.ECSClient({});
    const cfc = new CF.CloudFormationClient({});
    const SecretId = process.env.SECRET_ARN;
    live = createHandler({
      catalog: DynamoDBDocument.from(new DynamoDBClient({})),
      secret: {
        get: async () => JSON.parse((await smc.send(new sm.GetSecretValueCommand({ SecretId }))).SecretString),
      },
      ec2: {
        describe: async () => {
          const out = [];
          const pages = ec2sdk.paginateDescribeInstances({ client: ec2c },
            { Filters: [{ Name: `tag:${STACK_TAG}`, Values: [process.env.STACK_NAME] }] });
          for await (const page of pages) for (const r of page.Reservations || []) out.push(...r.Instances);
          return out;
        },
        describeVolumes: (i) => ec2c.send(new ec2sdk.DescribeVolumesCommand(i)),
        describeSnapshots: (i) => ec2c.send(new ec2sdk.DescribeSnapshotsCommand(i)),
        deleteSnapshot: (i) => ec2c.send(new ec2sdk.DeleteSnapshotCommand(i)),
        deleteVolume: (i) => ec2c.send(new ec2sdk.DeleteVolumeCommand(i)),
        terminate: async (InstanceIds) => { await ec2c.send(new ec2sdk.TerminateInstancesCommand({ InstanceIds })); },
      },
      ecs: {
        listTasks: (i) => ecsc.send(new ECS.ListTasksCommand(i)),
        describeTasks: (i) => ecsc.send(new ECS.DescribeTasksCommand(i)),
        stopTask: (i) => ecsc.send(new ECS.StopTaskCommand(i)),
      },
      cloudformation: {
        describeStacks: (i) => cfc.send(new CF.DescribeStacksCommand(i)),
        deleteStack: (i) => cfc.send(new CF.DeleteStackCommand(i)),
      },
      // GitHub is asked first: a call that hangs must not take the run's 60 s from
      // the 2-hour limits and the deletions.
      fetch: (url, init) => globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(10e3) }),
      now: Date.now,
      env: process.env,
    });
  }
  return live(event);
};
