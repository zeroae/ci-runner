'use strict';
// sweeper: scheduled. Terminates the stack's CI runner instances and stops
// the cluster's tasks older than MAX_AGE, removes the runner group's
// registrations that are offline and have no instance or task, and deletes the
// job stacks of service jobs whose task has stopped or never started. Inlined
// into the template by scripts/build-template.js; keep it one dependency-free
// CommonJS file.
const crypto = require('node:crypto');

const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const MAX_AGE = `${MAX_AGE_MS / 3600e3} hours`;
const STACK_TAG = 'ci-runner:stack';
// The launcher tags each instance with its runner's name (and, when it has
// it, the runner's id); that is how a registration finds its instance.
const RUNNER_TAG = 'ci-runner:runner';
const RUNNER_ID_TAG = 'ci-runner:runner-id';
// A registration is minted before its instance exists. A name carrying a UTC
// <YYYYmmddHHMMSS> token is left alone for GRACE after that time. So is a job
// stack after its creation, which comes before its task: GRACE is longer than
// the launcher can run (15 minutes), so a launch is over by then. A service job that
// waits for capacity may have no task for minutes, or only one that has ended.
const GRACE_MS = 20 * 60 * 1000;
const STAMP = /(?:^|-)(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:-|$)/;
// How far into a run, of its 60 s, a registration's removal may still start.
const REMOVALS_MS = 35e3;
const API = 'https://api.github.com';

const b64u = (s) => Buffer.from(s).toString('base64url');

function appJwt(appId, pem, nowMs) {
  const iat = Math.floor(nowMs / 1000) - 60; // GitHub allows for clock drift this way
  const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ iat, exp: iat + 540, iss: String(appId) }))}`;
  return `${data}.${crypto.sign('sha256', Buffer.from(data), pem).toString('base64url')}`;
}

const tagOf = (inst, key) => ((inst.Tags || []).find((t) => t.Key === key) || {}).Value;
const taskTag = (task, key) => ((task.tags || []).find((t) => t.key === key) || {}).value;

function createHandler({ ec2, ecs, cloudformation, secret, fetch, now, env, log = console.log }) {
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

  // The cluster's tasks with their tags: those not yet told to stop (RUNNING),
  // or those told to (STOPPED), which ECS lists for an hour after they stopped.
  async function listTasks(desiredStatus) {
    const out = [];
    let nextToken;
    do {
      const r = await ecs.listTasks({ cluster: env.CLUSTER, desiredStatus, nextToken });
      if ((r.taskArns || []).length) out.push(...(await ecs.describeTasks({ cluster: env.CLUSTER, tasks: r.taskArns, include: ['TAGS'] })).tasks || []);
      nextToken = r.nextToken;
    } while (nextToken);
    return out;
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

  // The stacks the launcher made for this stack's service jobs, by their name
  // and their tag. Another main stack's name may start as our job stacks' do.
  async function listJobStacks() {
    const out = [];
    let NextToken;
    do {
      const r = await cloudformation.describeStacks({ NextToken });
      out.push(...(r.Stacks || []).filter((s) => s.StackName.startsWith(`${env.STACK_NAME}-job-`) && tagOf(s, STACK_TAG) === env.STACK_NAME));
      NextToken = r.NextToken;
    } while (NextToken);
    return out;
  }

  // Deletes the job stacks whose launch is over and whose task, if there was
  // one, has stopped. `tasks` are those not yet told to stop.
  async function sweepJobStacks(stacks, tasks) {
    const over = stacks.filter((s) => s.StackStatus !== 'DELETE_IN_PROGRESS' && now() - new Date(s.CreationTime).getTime() > GRACE_MS);
    if (!over.length) return [];
    // Listed after `tasks`, so a task told to stop in between is in one of them.
    const stopping = (await listTasks('STOPPED')).filter((t) => t.lastStatus !== 'STOPPED');
    const live = new Set([...tasks, ...stopping].map((t) => taskTag(t, RUNNER_TAG)));
    const deleted = [];
    let failure;
    for (const s of over.filter((x) => !live.has(tagOf(x, RUNNER_TAG)))) {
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
    const m = STAMP.exec(name);
    return m ? Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6]) : undefined;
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
    // stacks, for their tasks.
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
    const tasks = await listTasks('RUNNING');
    const stopped = await sweepTasks(tasks);
    const removed = runners ? await attempt(() => sweepRunners(token, runners, instances, tasks, removalsEnd)) : [];
    const deleted = await attempt(() => sweepJobStacks(stacks, tasks));
    if (failures.length) throw failures[0];
    return { terminated, stopped, removed, deleted };
  };
}

exports.createHandler = createHandler;

// Lambda entry point. The AWS SDK v3 ships with the nodejs22.x runtime, so it
// is required lazily here and never by the tests.
let live;
exports.handler = async (event) => {
  if (!live) {
    const sm = require('@aws-sdk/client-secrets-manager');
    const ec2sdk = require('@aws-sdk/client-ec2');
    const ECS = require('@aws-sdk/client-ecs');
    const CF = require('@aws-sdk/client-cloudformation');
    const smc = new sm.SecretsManagerClient({});
    const ec2c = new ec2sdk.EC2Client({});
    const ecsc = new ECS.ECSClient({});
    const cfc = new CF.CloudFormationClient({});
    const SecretId = process.env.SECRET_ARN;
    live = createHandler({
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
