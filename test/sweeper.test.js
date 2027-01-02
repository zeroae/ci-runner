'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { createHandler: create, handler } = require('../functions/sweeper.js');

const NOW = Date.parse('2026-11-12T12:00:00Z');
const ago = (min) => new Date(NOW - min * 60 * 1000);
const env = { STACK_NAME: 'ci-runner', GITHUB_ORG: 'zeroae', RUNNER_GROUP: 'ci-runner', CLUSTER: 'ci-runner' };

// The cluster's tasks, as ECS answers ListTasks and DescribeTasks: ListTasks
// returns at most 100 ARNs a page and filters on the desired status.
function fakeEcs(tasks) {
  const stopped = [];
  const calls = [];
  return {
    stopped,
    calls,
    listTasks: async (i) => {
      calls.push(['listTasks', i]);
      assert.equal(i.cluster, 'ci-runner');
      const arns = tasks.filter((t) => t.desiredStatus === (i.desiredStatus || 'RUNNING')).map((t) => t.taskArn);
      const from = Number(i.nextToken || 0);
      return { taskArns: arns.slice(from, from + 100), ...(from + 100 < arns.length && { nextToken: String(from + 100) }) };
    },
    describeTasks: async (i) => {
      calls.push(['describeTasks', i]);
      assert.equal(i.cluster, 'ci-runner');
      assert.ok(i.tasks.length <= 100);
      assert.deepEqual(i.include, ['TAGS']);
      return { tasks: tasks.filter((t) => i.tasks.includes(t.taskArn)), failures: [] };
    },
    stopTask: async (i) => { calls.push(['stopTask', i]); stopped.push(i.task); return { task: {} }; },
  };
}

function task(id, minutesOld, { lastStatus = 'RUNNING', desiredStatus = 'RUNNING', tags = { 'ci-runner:stack': 'ci-runner' } } = {}) {
  return {
    taskArn: `arn:aws:ecs:us-east-1:123456789012:task/ci-runner/${id}`,
    createdAt: ago(minutesOld), lastStatus, desiredStatus,
    tags: Object.entries(tags).map(([key, value]) => ({ key, value })),
  };
}

// The account's stacks, as CloudFormation answers DescribeStacks with no name:
// at most 100 a page here, tags and creation times included. A deletion only
// starts with DeleteStack.
function fakeCloudFormation(stacks) {
  const deleted = [];
  return {
    deleted,
    describeStacks: async (i) => {
      assert.equal(i.StackName, undefined);
      const from = Number(i.NextToken || 0);
      return { Stacks: stacks.slice(from, from + 100), ...(from + 100 < stacks.length && { NextToken: String(from + 100) }) };
    },
    deleteStack: async (i) => { deleted.push(i.StackName); return {}; },
  };
}

// A service job's stack, as the launcher makes it: named after the runner, and
// carrying its tag.
function jobStack(job, minutesOld, { status = 'CREATE_COMPLETE', reason, name = `ci-runner-job-20261112100000-${job}`, tags = { 'ci-runner:stack': 'ci-runner', 'ci-runner:runner': `ci-runner-20261112100000-${job}` } } = {}) {
  return {
    StackName: name, StackId: `arn:aws:cloudformation:us-east-1:123456789012:stack/${name}/0a1b`,
    CreationTime: ago(minutesOld), StackStatus: status, ...(reason && { StackStatusReason: reason }),
    Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
  };
}
const jobTask = (job, minutesOld, more) => task(`t-${job}`, minutesOld, { ...more, tags: { 'ci-runner:stack': 'ci-runner', 'ci-runner:runner': `ci-runner-20261112100000-${job}` } });

// Every test runs with an empty cluster and no stacks unless it brings its own.
const createHandler = (deps) => create({ ecs: fakeEcs([]), cloudformation: fakeCloudFormation([]), ...deps });

function instance(id, minutesOld, { state = 'running', tags = { 'ci-runner:stack': 'ci-runner' } } = {}) {
  return {
    InstanceId: id,
    State: { Name: state },
    LaunchTime: ago(minutesOld),
    Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
  };
}

function fakeEc2(instances, volumes = []) {
  const deleted = [];
  const terminated = [];
  return {
    terminated, deleted,
    describeVolumes: async ({ NextToken }) => {
      const from = Number(NextToken || 0);
      return { Volumes: volumes.slice(from, from + 2), ...(from + 2 < volumes.length && { NextToken: String(from + 2) }) };
    },
    deleteVolume: async ({ VolumeId }) => { deleted.push(VolumeId); },
    describe: async () => instances,
    terminate: async (ids) => { terminated.push(...ids); },
  };
}

// The App is not set up yet: the sweeper only handles instances.
const noApp = { get: async () => ({ state_key: 'x' }) };

test('terminates only instances carrying the stack tag that are older than 2 hours', async () => {
  const ec2 = fakeEc2([
    instance('i-old', 121),
    instance('i-young', 119),
    instance('i-old-other-stack', 300, { tags: { 'ci-runner:stack': 'other' } }),
    instance('i-old-untagged', 300, { tags: {} }),
    instance('i-old-stopped', 300, { state: 'stopped' }),
    instance('i-old-shutting', 300, { state: 'shutting-down' }),
    instance('i-old-gone', 300, { state: 'terminated' }),
  ]);
  const sweep = createHandler({ ec2, secret: noApp, fetch: assert.fail, now: () => NOW, env });
  const out = await sweep({});
  assert.deepEqual(ec2.terminated.sort(), ['i-old', 'i-old-stopped']);
  assert.deepEqual(out.terminated.sort(), ['i-old', 'i-old-stopped']);
});

test('stops the cluster\'s tasks launched over 2 hours ago', async () => {
  const ecs = fakeEcs([
    task('t-old', 121),
    task('t-young', 119),
    // A task launched by hand, without our tags, is still in the stack's cluster.
    task('t-old-hand', 300, { tags: {} }),
    // Already told to stop: ListTasks for RUNNING doesn't return it.
    task('t-old-stopping', 300, { desiredStatus: 'STOPPED', lastStatus: 'DEACTIVATING' }),
  ]);
  const out = await createHandler({ ec2: fakeEc2([]), ecs, secret: noApp, fetch: assert.fail, now: () => NOW, env })({});
  const arn = (id) => `arn:aws:ecs:us-east-1:123456789012:task/ci-runner/${id}`;
  assert.deepEqual(ecs.stopped.sort(), [arn('t-old'), arn('t-old-hand')]);
  assert.deepEqual(out.stopped.sort(), [arn('t-old'), arn('t-old-hand')]);
  for (const [op, i] of ecs.calls.filter(([op]) => op === 'stopTask')) {
    assert.equal(i.cluster, 'ci-runner', op);
    assert.match(i.reason, /2 hours/);
  }
});

test('pages through a cluster with more than 100 tasks', async () => {
  const ecs = fakeEcs(Array.from({ length: 150 }, (_, i) => task(`t${i}`, 200)));
  await createHandler({ ec2: fakeEc2([]), ecs, secret: noApp, fetch: assert.fail, now: () => NOW, env })({});
  assert.equal(ecs.stopped.length, 150);
});

test('terminates nothing when nothing is stray', async () => {
  const ec2 = fakeEc2([instance('i-young', 5)]);
  const calls = [];
  ec2.terminate = async (ids) => calls.push(ids);
  await createHandler({ ec2, secret: noApp, fetch: assert.fail, now: () => NOW, env })({});
  assert.deepEqual(calls, []);
});

// --- registrations -----------------------------------------------------------
const crypto = require('node:crypto');
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' });
const app = { get: async () => ({ state_key: 'x', app_id: 42, private_key: pem }) };

function verifyJwt(auth) {
  const [h, p, s] = auth.replace(/^Bearer /, '').split('.');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url')), 'JWT signature');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  return JSON.parse(Buffer.from(p, 'base64url'));
}

const json = (status, body) => ({ ok: status < 300, status, json: async () => body });

// A fake GitHub: the App's org installation, one runner group and its runners.
function fakeGitHub(runners, groups = [{ id: 1, name: 'Default' }, { id: 3, name: 'ci-runner' }]) {
  const deleted = [];
  const jwts = [];
  const fetch = async (url, opts = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = opts.method || 'GET';
    const auth = opts.headers.authorization;
    if (method === 'GET' && pathname === '/orgs/zeroae/installation') {
      jwts.push(verifyJwt(auth));
      return json(200, { id: 7 });
    }
    if (method === 'POST' && pathname === '/app/installations/7/access_tokens') {
      jwts.push(verifyJwt(auth));
      return json(201, { token: 'ghs_install' });
    }
    assert.equal(auth, 'Bearer ghs_install');
    assert.equal(opts.headers['x-github-api-version'], '2022-11-28');
    assert.equal(opts.headers['user-agent'], 'ci-runner');
    if (method === 'GET' && pathname === '/orgs/zeroae/actions/runner-groups') {
      const per = Number(searchParams.get('per_page'));
      const page = Number(searchParams.get('page') || 1);
      return json(200, { total_count: groups.length, runner_groups: groups.slice((page - 1) * per, page * per) });
    }
    if (method === 'GET' && pathname === '/orgs/zeroae/actions/runner-groups/3/runners') {
      const per = Number(searchParams.get('per_page'));
      const page = Number(searchParams.get('page'));
      return json(200, { total_count: runners.length, runners: runners.slice((page - 1) * per, page * per) });
    }
    const m = /^\/orgs\/zeroae\/actions\/runners\/(\d+)$/.exec(pathname);
    if (method === 'DELETE' && m) { deleted.push(Number(m[1])); return { ok: true, status: 204, json: async () => ({}) }; }
    assert.fail(`unexpected ${method} ${url}`);
  };
  return { fetch, deleted, jwts };
}

const runner = (id, name, status = 'offline') => ({ id, name, status, busy: false });

test('removes only offline registrations in the group that have no instance', async () => {
  const ec2 = fakeEc2([
    instance('i-1', 10, { tags: { 'ci-runner:stack': 'ci-runner', 'ci-runner:runner': 'ci-runner-booting' } }),
    instance('i-2', 10, { tags: { 'ci-runner:stack': 'ci-runner', 'ci-runner:runner': 'ci-runner-ending' }, state: 'shutting-down' }),
    instance('i-3', 10, { tags: { 'ci-runner:stack': 'ci-runner', 'ci-runner:runner': 'ci-runner-done' }, state: 'terminated' }),
    instance('i-4', 10, { tags: { 'ci-runner:stack': 'ci-runner', 'ci-runner:runner-id': '15' } }),
    // Another stack's instance doesn't keep this stack's registration alive.
    instance('i-5', 10, { tags: { 'ci-runner:stack': 'other', 'ci-runner:runner': 'ci-runner-elsewhere' } }),
  ]);
  const gh = fakeGitHub([
    runner(10, 'ci-runner-booting'),          // its instance is running: kept
    runner(11, 'ci-runner-ending'),           // its instance is shutting down: kept for now
    runner(12, 'ci-runner-done'),             // its instance is terminated: removed
    runner(13, 'ci-runner-orphan'),           // no instance: removed
    runner(14, 'ci-runner-online', 'online'), // online: kept
    runner(15, 'renamed'),                    // matched by its id: kept
    runner(16, 'ci-runner-elsewhere'),        // removed
  ]);
  const out = await createHandler({ ec2, secret: app, fetch: gh.fetch, now: () => NOW, env })({});
  assert.deepEqual(gh.deleted.sort(), [12, 13, 16]);
  assert.deepEqual(out.removed.sort(), [12, 13, 16]);
  for (const claims of gh.jwts) {
    assert.equal(claims.iss, '42');
    assert.ok(claims.iat <= NOW / 1000 && claims.exp > NOW / 1000 && claims.exp - claims.iat <= 600);
  }
  assert.equal(gh.jwts.length, 2);
});

test('a registration is kept while its task lives and removed once the task is gone, next to instances', async () => {
  const tags = (more) => ({ 'ci-runner:stack': 'ci-runner', ...more });
  const ec2 = fakeEc2([
    instance('i-1', 10, { tags: tags({ 'ci-runner:runner': 'ci-runner-on-ec2' }) }),
  ]);
  const ecs = fakeEcs([
    task('t-1', 10, { tags: tags({ 'ci-runner:runner': 'ci-runner-on-fargate' }) }),
    task('t-2', 10, { lastStatus: 'PROVISIONING', tags: tags({ 'ci-runner:runner-id': '53' }) }),
    // Told to stop (stopped, or on its way): its runner no longer has a machine.
    task('t-3', 10, { desiredStatus: 'STOPPED', lastStatus: 'STOPPED', tags: tags({ 'ci-runner:runner': 'ci-runner-task-gone' }) }),
    task('t-4', 10, { desiredStatus: 'STOPPED', lastStatus: 'DEPROVISIONING', tags: tags({ 'ci-runner:runner': 'ci-runner-task-stopping' }) }),
  ]);
  const gh = fakeGitHub([
    runner(50, 'ci-runner-on-ec2'),        // its instance is running: kept
    runner(51, 'ci-runner-on-fargate'),    // its task is running: kept
    runner(52, 'ci-runner-task-gone'),     // its task stopped: removed
    runner(53, 'renamed'),                 // its task carries its id: kept
    runner(54, 'ci-runner-task-stopping'), // its task is stopping: removed
    runner(55, 'ci-runner-nowhere'),       // neither: removed
  ]);
  const out = await createHandler({ ec2, ecs, secret: app, fetch: gh.fetch, now: () => NOW, env })({});
  assert.deepEqual(gh.deleted.sort(), [52, 54, 55]);
  assert.deepEqual(out, { terminated: [], stopped: [], removed: [52, 54, 55], deleted: [], reclaimed: [] });
});

test('an ECS failure fails the run after the terminations, and removes no registration', async () => {
  const ec2 = fakeEc2([instance('i-old', 200)]);
  const ecs = fakeEcs([]);
  ecs.listTasks = async () => { throw new Error('ThrottlingException'); };
  const gh = fakeGitHub([runner(60, 'ci-runner-orphan')]);
  await assert.rejects(createHandler({ ec2, ecs, secret: app, fetch: gh.fetch, now: () => NOW, env })({}), /Throttling/);
  assert.deepEqual(ec2.terminated, ['i-old']);
  assert.deepEqual(gh.deleted, []);
});

test('a registration minted in the last 20 minutes is left alone, even with no instance yet', async () => {
  // The launcher mints the JIT config before the instance exists. A name
  // carrying a UTC <YYYYmmddHHMMSS> stamp tells the sweeper its age.
  const gh = fakeGitHub([
    runner(20, 'ci-runner-20261112115500'),      // 5 min old: kept
    runner(21, 'ci-runner-20261112113000-981'),  // 30 min old: removed
    runner(22, 'ci-runner-hand-20261112115959'), // 1 s old: kept
    runner(23, 'ci-runner-20261112114001-982'),  // just under 20 min old: kept
    runner(24, 'ci-runner-20261112113959-983'),  // just over: removed
    runner(25, 'ci-runner-20269912000000-984'),  // no such month: no grace
    runner(26, 'ci-runner-hand-20261112116000'), // no such minute
  ]);
  await createHandler({ ec2: fakeEc2([]), secret: app, fetch: gh.fetch, now: () => NOW, env })({});
  assert.deepEqual(gh.deleted, [21, 24, 25, 26]);
});

test('a 14-digit token in the stack name does not set the age of a registration', async () => {
  const stack = 'ci-20269912000000';
  const gh = fakeGitHub([
    runner(1, `${stack}-20261112115959-42`),
    runner(2, `${stack}-hand-20261112115959`),
    runner(3, `${stack}-20261112113000-43`),
    runner(4, 'other-20261112115959'),
  ]);
  await sweepStacks({ env: { ...env, STACK_NAME: stack }, secret: app, fetch: gh.fetch });
  assert.deepEqual(gh.deleted, [3]);
});

test('pages through a group with more than 100 runners', async () => {
  const many = Array.from({ length: 150 }, (_, i) => runner(1000 + i, `ci-runner-x${i}`));
  const gh = fakeGitHub(many);
  await createHandler({ ec2: fakeEc2([]), secret: app, fetch: gh.fetch, now: () => NOW, env })({});
  assert.equal(gh.deleted.length, 150);
});

test('finds the runner group past the first page of groups', async () => {
  const groups = Array.from({ length: 100 }, (_, i) => ({ id: 100 + i, name: `g${i}` })).concat({ id: 3, name: 'ci-runner' });
  const gh = fakeGitHub([runner(30, 'ci-runner-orphan')], groups);
  await createHandler({ ec2: fakeEc2([]), secret: app, fetch: gh.fetch, now: () => NOW, env })({});
  assert.deepEqual(gh.deleted, [30]);
});

test('logs what it did through the injected log', async (t) => {
  t.mock.method(console, 'log', () => assert.fail('logged to the console'));
  const logs = [];
  const gh = fakeGitHub([runner(40, 'ci-runner-orphan')]);
  await createHandler({ ec2: fakeEc2([instance('i-old', 200)]), secret: app, fetch: gh.fetch, now: () => NOW, env, log: (l) => logs.push(l) })({});
  assert.match(logs.join('\n'), /terminated i-old/);
  assert.match(logs.join('\n'), /removed runner ci-runner-orphan/);
});

test('a GitHub failure does not stop the terminations, but fails the run', async () => {
  const ec2 = fakeEc2([instance('i-old', 200)]);
  const fetch = async () => json(500, {});
  const sweep = createHandler({ ec2, secret: app, fetch, now: () => NOW, env });
  await assert.rejects(sweep({}), /: 500/);
  assert.deepEqual(ec2.terminated, ['i-old']);
});

// The Lambda's own handler, with stand-ins for the SDK and for a GitHub that
// never answers.
test('a GitHub call that hangs is given up long before the run\'s 60 s, and the 2-hour limit is still kept', async (t) => {
  const terminated = [];
  class Client {
    async send({ of, input }) {
      if (of === 'GetSecretValueCommand') return { SecretString: JSON.stringify(await app.get()) };
      if (of === 'DescribeVolumesCommand') return { Volumes: [] };
      if (of === 'ListTasksCommand') return { taskArns: [] };
      if (of === 'TerminateInstancesCommand') terminated.push(...input.InstanceIds);
      return {};
    }
  }
  const sdk = new Proxy({
    DynamoDBDocument: { from: () => ({ scan: async () => ({ Items: [] }) }) },
    async* paginateDescribeInstances() { yield { Reservations: [{ Instances: [{ ...instance('i-old', 0), LaunchTime: new Date(Date.now() - 200 * 60e3) }] }] }; },
  }, { get: (own, name) => own[name] || (name.endsWith('Client') ? Client : class { constructor(input) { Object.assign(this, { of: name, input }); } }) });
  const load = Module._load;
  t.mock.method(Module, '_load', (id, ...rest) => (id.startsWith('@aws-sdk/') ? sdk : load(id, ...rest)));
  const limits = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => { limits.push(ms); return AbortSignal.abort(new Error('timed out')); });
  t.mock.method(globalThis, 'fetch', (url, { signal }) => new Promise((resolve, reject) => {
    if (signal?.aborted) reject(signal.reason);
    else setTimeout(reject, 500, new Error('still hanging'));
  }));
  t.mock.method(console, 'log', () => {});
  const saved = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => { process.env = saved; });
  await assert.rejects(handler({}), /timed out/);
  assert.deepEqual(limits, [10e3]);
  assert.deepEqual(terminated, ['i-old']);
});

test('a registration that GitHub refuses to remove doesn\'t keep the others, and fails the run', async () => {
  const logs = [];
  const gh = fakeGitHub([runner(40, 'ci-runner-a'), runner(41, 'ci-runner-b'), runner(42, 'ci-runner-c')]);
  const refusing = (status) => (url, opts) => (url.endsWith('/runners/40') ? json(status, { message: 'no' }) : gh.fetch(url, opts));
  const sweep = (status) => createHandler({ ec2: fakeEc2([]), secret: app, fetch: refusing(status), now: () => NOW, env, log: (l) => logs.push(l) })({});
  await assert.rejects(sweep(422), /runners\/40: 422/);
  assert.deepEqual(gh.deleted, [41, 42]);
  assert.match(logs.join('\n'), /runner ci-runner-a \(id 40\) not removed: .*422 no/);
  // One that is already gone is no failure.
  assert.deepEqual((await sweep(404)).removed, [41, 42]);
});

test('a slow GitHub is not asked to remove every registration, so the job stacks still go in time', async () => {
  // Four calls list the registrations. No removal starts later than 35 s into the
  // run, and one takes 10 s at most.
  for (const [seconds, removed, left] of [[9, [], 4], [8, [40], 3], [5, [40, 41, 42], 1], [1, [40, 41, 42, 43], 0]]) {
    const logs = [];
    const gh = fakeGitHub([40, 41, 42, 43].map((id) => runner(id, `ci-runner-${id}`)));
    const cloudformation = fakeCloudFormation([jobStack(1, 60)]);
    let clock = NOW;
    const fetch = async (url, opts) => { clock += seconds * 1e3; return gh.fetch(url, opts); };
    const out = await sweepStacks({ cloudformation, secret: app, fetch, now: () => clock, log: (l) => logs.push(l) });
    assert.deepEqual([out.removed, out.deleted], [removed, [stackOf(1)]], `${seconds} s`);
    assert.ok(clock - NOW <= 45e3, 'of the run\'s 60 s');
    assert.deepEqual(logs.filter((l) => l.includes('next run')), left ? [`sweeper: out of time; registrations left for the next run: ${left}`] : []);
  }
});

// --- the stacks of service jobs ----------------------------------------------
const sweepStacks = (deps) => createHandler({ ec2: fakeEc2([]), secret: noApp, fetch: assert.fail, now: () => NOW, env, log: () => {}, ...deps })({});
const stackOf = (job) => `ci-runner-job-20261112100000-${job}`;

test('deletes the stack of a service job whose task has stopped, or never started', async () => {
  const cloudformation = fakeCloudFormation([jobStack(1, 60), jobStack(2, 60)]);
  const ecs = fakeEcs([jobTask(1, 59, { desiredStatus: 'STOPPED', lastStatus: 'STOPPED' })]);
  const out = await sweepStacks({ cloudformation, ecs });
  assert.deepEqual(cloudformation.deleted, [stackOf(1), stackOf(2)]);
  assert.deepEqual(out, { terminated: [], stopped: [], removed: [], deleted: [stackOf(1), stackOf(2)], reclaimed: [] });
});

test('keeps the stack of a service job whose task has not stopped yet', async () => {
  const cloudformation = fakeCloudFormation([1, 2, 3, 4, 5].map((job) => jobStack(job, 130)));
  const ecs = fakeEcs([
    jobTask(1, 60, { lastStatus: 'PROVISIONING' }),
    jobTask(2, 60),
    // Told to stop, so ListTasks lists it as STOPPED, but not stopped yet.
    jobTask(3, 60, { desiredStatus: 'STOPPED', lastStatus: 'DEPROVISIONING' }),
    // Too old: this run tells it to stop.
    jobTask(4, 125),
  ]);
  await sweepStacks({ cloudformation, ecs });
  assert.deepEqual(ecs.stopped.length, 1);
  assert.deepEqual(cloudformation.deleted, [stackOf(5)]);
});

test('a live task keeps its named job stack even if the stack lost or changed its runner tag', async () => {
  const cloudformation = fakeCloudFormation([
    jobStack(1, 60, { tags: { 'ci-runner:stack': 'ci-runner' } }),
    jobStack(2, 60, { tags: { 'ci-runner:stack': 'ci-runner', 'ci-runner:runner': 'changed' } }),
    jobStack(3, 60),
  ]);
  const ecs = fakeEcs([jobTask(1, 59), { ...jobTask(4, 59), startedBy: stackOf(2) }]);
  await sweepStacks({ cloudformation, ecs });
  assert.deepEqual(cloudformation.deleted, [stackOf(3)]);
});

test('keeps a job stack for as long as the launch that made it can take', async () => {
  // The launcher's time limit, in template.yaml.
  const limit = Number(resource('LauncherFunction').match(/^ {6}Timeout: (\d+)$/m)[1]) / 60;
  const cloudformation = fakeCloudFormation([jobStack(1, 0, { status: 'CREATE_IN_PROGRESS' }), jobStack(2, limit), jobStack(3, 21)]);
  await sweepStacks({ cloudformation });
  assert.deepEqual(cloudformation.deleted, [stackOf(3)]);
});

test('a job in its longest start keeps its registration and its stack, with no task but one that ended for lack of capacity', async () => {
  // The launcher's time limit, in template.yaml. Its registration is offline once its
  // session is released, and may not show as busy.
  const limit = Number(resource('LauncherFunction').match(/^ {6}Timeout: (\d+)$/m)[1]);
  const stamp = new Date(NOW - limit * 1e3).toISOString().replace(/\D/g, '').slice(0, 14);
  const name = `ci-runner-${stamp}-7`;
  const tags = { 'ci-runner:stack': 'ci-runner', 'ci-runner:runner': name, 'ci-runner:runner-id': '50' };
  const ended = (n, last) => task(`t-${n}`, limit / 60 - n, { desiredStatus: 'STOPPED', lastStatus: last, tags });
  for (const tasks of [[], [ended(1, 'STOPPED')], [ended(1, 'STOPPED'), ended(2, 'DEPROVISIONING')]]) {
    const cloudformation = fakeCloudFormation([jobStack(7, limit / 60, { tags })]);
    const gh = fakeGitHub([runner(50, name)]);
    const ecs = fakeEcs(tasks);
    const out = await sweepStacks({ cloudformation, ecs, secret: app, fetch: gh.fetch });
    assert.deepEqual(out, { terminated: [], stopped: [], removed: [], deleted: [], reclaimed: [] });
  }
});

test('a job whose task starts while the sweeper runs is still seen with it', async () => {
  const tasks = [];
  const cloudformation = fakeCloudFormation([jobStack(1, 60)]);
  const { describeStacks } = cloudformation;
  cloudformation.describeStacks = async (i) => {
    const r = await describeStacks(i);
    tasks.push(jobTask(1, 0, { lastStatus: 'PROVISIONING' }));
    return r;
  };
  await sweepStacks({ cloudformation, ecs: fakeEcs(tasks) });
  assert.deepEqual(cloudformation.deleted, []);
});

test('a task told to stop while the sweeper lists the tasks still keeps its stack', async () => {
  const running = jobTask(1, 60);
  const ecs = fakeEcs([running]);
  const { listTasks } = ecs;
  ecs.listTasks = async (i) => {
    // Between the two lists: after RUNNING is asked for, or before.
    if (i.desiredStatus === 'RUNNING') Object.assign(running, { desiredStatus: 'STOPPED', lastStatus: 'DEACTIVATING' });
    return listTasks(i);
  };
  const cloudformation = fakeCloudFormation([jobStack(1, 60)]);
  await sweepStacks({ cloudformation, ecs });
  assert.deepEqual(cloudformation.deleted, []);
});

test('deletes only this stack\'s job stacks', async () => {
  const cloudformation = fakeCloudFormation([
    jobStack(1, 60, { name: 'ci-runner', tags: {} }),
    jobStack(2, 60, { name: 'ci-runner', tags: { 'ci-runner:stack': 'ci-runner' } }),
    // Another stack's job, also where that stack's name starts like our jobs'.
    jobStack(3, 60, { name: 'other-job-20261112100000-3', tags: { 'ci-runner:stack': 'other' } }),
    jobStack(4, 60, { name: 'ci-runner-job-test-job-20261112100000-4', tags: { 'ci-runner:stack': 'ci-runner-job-test' } }),
    jobStack(5, 60, { tags: {} }),
    jobStack(6, 60),
  ]);
  await sweepStacks({ cloudformation });
  assert.deepEqual(cloudformation.deleted, [stackOf(6)]);
});

test('deletes a stack whose creation failed, and leaves one that is being deleted', async () => {
  const cloudformation = fakeCloudFormation([
    jobStack(1, 60, { status: 'CREATE_FAILED' }),
    jobStack(2, 60, { status: 'CREATE_IN_PROGRESS' }),
    jobStack(3, 60, { status: 'DELETE_IN_PROGRESS' }),
  ]);
  await sweepStacks({ cloudformation });
  assert.deepEqual(cloudformation.deleted, [stackOf(1), stackOf(2)]);
});

test('tries a failed deletion again, and the log names the stack and why', async () => {
  const logs = [];
  const cloudformation = fakeCloudFormation([
    jobStack(1, 60, { status: 'DELETE_FAILED', reason: 'The following resource(s) failed to delete: [TaskDefinition].' }),
    jobStack(2, 60),
  ]);
  await sweepStacks({ cloudformation, log: (l) => logs.push(l) });
  assert.deepEqual(cloudformation.deleted, [stackOf(1), stackOf(2)]);
  assert.deepEqual(logs.filter((l) => l.includes('job stack')), [
    `sweeper: deleting job stack ${stackOf(1)} again, its last deletion failed: The following resource(s) failed to delete: [TaskDefinition].`,
    `sweeper: deleting job stack ${stackOf(2)}`,
  ]);
});

test('finds job stacks past the first page', async () => {
  const cloudformation = fakeCloudFormation(Array.from({ length: 250 }, (_, i) => jobStack(i, 60)));
  // And their tasks: only job 249's has not stopped, on the second page of them.
  const ecs = fakeEcs(Array.from({ length: 250 }, (_, i) => jobTask(i, 60, { desiredStatus: 'STOPPED', lastStatus: i === 249 ? 'STOPPING' : 'STOPPED' })));
  const out = await sweepStacks({ cloudformation, ecs });
  assert.equal(cloudformation.deleted.length, 249);
  assert.ok(!out.deleted.includes(stackOf(249)));
});

test('a stack that can\'t be deleted doesn\'t keep the others, and fails the run', async () => {
  const logs = [];
  const cloudformation = fakeCloudFormation([jobStack(1, 60), jobStack(2, 60)]);
  const { deleteStack } = cloudformation;
  cloudformation.deleteStack = async (i) => { if (i.StackName === stackOf(1)) throw new Error('AccessDenied'); return deleteStack(i); };
  await assert.rejects(sweepStacks({ cloudformation, log: (l) => logs.push(l) }), /AccessDenied/);
  assert.deepEqual(cloudformation.deleted, [stackOf(2)]);
  assert.match(logs.join('\n'), new RegExp(`${stackOf(1)}.*AccessDenied`));
});

test('a CloudFormation failure stops no other step, but fails the run', async () => {
  for (const broken of ['describeStacks', 'deleteStack']) {
    const ec2 = fakeEc2([instance('i-old', 200)]);
    const ecs = fakeEcs([task('t-old', 200)]);
    const gh = fakeGitHub([runner(70, 'ci-runner-orphan')]);
    const cloudformation = { ...fakeCloudFormation([jobStack(1, 60)]), [broken]: async () => { throw new Error('Rate exceeded'); } };
    await assert.rejects(sweepStacks({ ec2, ecs, cloudformation, secret: app, fetch: gh.fetch }), /Rate exceeded/, broken);
    assert.deepEqual(ec2.terminated, ['i-old'], broken);
    assert.equal(ecs.stopped.length, 1, broken);
    assert.deepEqual(gh.deleted, [70], broken);
  }
});

test('a GitHub failure keeps no job stack', async () => {
  const cloudformation = fakeCloudFormation([jobStack(1, 60)]);
  await assert.rejects(sweepStacks({ cloudformation, secret: app, fetch: async () => json(500, {}) }), /: 500/);
  assert.deepEqual(cloudformation.deleted, [stackOf(1)]);
});

test('deletes no job stack when the tasks can\'t be listed, but still removes the registrations', async () => {
  const cloudformation = fakeCloudFormation([jobStack(1, 60)]);
  const ecs = fakeEcs([]);
  const { listTasks } = ecs;
  // The tasks told to stop, which only the job stacks are looked up with.
  ecs.listTasks = async (i) => { if (i.desiredStatus === 'STOPPED') throw new Error('ThrottlingException'); return listTasks(i); };
  const gh = fakeGitHub([runner(71, 'ci-runner-orphan')]);
  await assert.rejects(sweepStacks({ ecs, cloudformation, secret: app, fetch: gh.fetch }), /Throttling/);
  assert.deepEqual(cloudformation.deleted, []);
  assert.deepEqual(gh.deleted, [71]);
});

// --- workspace disks --------------------------------------------------------
function workspace(job, { stack = env.STACK_NAME, ...more } = {}) {
  return {
    VolumeId: `vol-${job}`, State: 'available', Attachments: [], CreateTime: ago(60),
    Tags: [
      { Key: 'ci-runner:stack', Value: stack },
      { Key: 'ci-runner:purpose', Value: 'workspace' },
      { Key: 'ci-runner:runner', Value: `${stack}-20261112100000-${job}` },
    ],
    ...more,
  };
}

test('reclaims detached workspace disks across pages after the job stacks are gone, with a stopped task or none', async () => {
  const ec2 = fakeEc2([], [workspace(1), workspace(2), workspace(3)]);
  const ecs = fakeEcs([jobTask(1, 59, { desiredStatus: 'STOPPED', lastStatus: 'STOPPED' })]);
  const logs = [];
  const out = await sweepStacks({ ec2, ecs, log: (l) => logs.push(l) });
  assert.deepEqual(ec2.deleted, ['vol-1', 'vol-2', 'vol-3']);
  assert.deepEqual(out.reclaimed, ec2.deleted);
  assert.match(logs.join('\n'), /deleting workspace disk vol-3/);
});

test('keeps attached and non-available disks, EC2 root disks and disks with uncertain ownership', async () => {
  const tags = workspace(1).Tags;
  const [stack, purpose, runner] = tags;
  const other = { ...stack, Value: 'other' };
  const otherRunner = { ...runner, Value: 'other-20261112100000-1' };
  const unowned = [
    [], [stack], [stack, purpose], [stack, runner], [purpose, runner], [other, purpose, otherRunner],
    [stack, { ...purpose, Value: 'other' }, runner], [stack, purpose, otherRunner],
    [...tags, other], [...tags, { ...purpose, Value: 'other' }], [...tags, otherRunner],
    [...tags, { Key: 'CI-RUNNER:STACK', Value: 'other' }],
    ...['', 'do-not-log', 'ci-runner-20261132000000-1', 'ci-runner-20261112100000-foo', 'ci-runner-20261112100000-1-extra']
      .map((Value) => [stack, purpose, { ...runner, Value }]),
  ];
  const ec2 = fakeEc2([], [
    workspace(1, { Attachments: [{ State: 'attached' }] }), workspace(2, { Attachments: undefined }),
    workspace(3, { State: 'in-use' }), workspace(4, { State: 'deleting' }), workspace(5, { State: 'creating' }),
    ...unowned.map((Tags, i) => workspace(10 + i, { Tags })),
    workspace(99),
  ]);
  const logs = [];
  await sweepStacks({ ec2, log: (l) => logs.push(l) });
  assert.deepEqual(ec2.deleted, ['vol-99']);
  assert.match(logs.join('\n'), /workspace disk vol-1 deferred: .*attached/);
  assert.match(logs.join('\n'), /deferred: .*ownership/);
  assert.doesNotMatch(logs.join('\n'), /do-not-log/);
});

test('only a canonical positive job ID can identify a workspace disk', async () => {
  const ec2 = fakeEc2([], [workspace('042'), workspace(0), workspace('9007199254740993'), workspace(43)]);
  await sweepStacks({ ec2, ecs: fakeEcs([jobTask(42, 60)]) });
  assert.deepEqual(ec2.deleted, ['vol-43']);
});

test('the launch window protects workspace disks between capacity attempts, even with only a stopped task', async () => {
  const stamp = '20261112115500';
  const name = `ci-runner-${stamp}-1`;
  const first = workspace(1, { CreateTime: ago(4) });
  first.Tags[2].Value = name;
  const ec2 = fakeEc2([], [
    first, workspace(2, { CreateTime: ago(20) }), workspace(3, { CreateTime: undefined }),
    workspace(4, { CreateTime: 'invalid' }), workspace(5, { CreateTime: ago(21) }),
    // A disk claiming an older creation time than its launch is not trustworthy.
    workspace(6, { Tags: first.Tags }),
  ]);
  const ecs = fakeEcs([task('first', 4, {
    desiredStatus: 'STOPPED', lastStatus: 'STOPPED', tags: { 'ci-runner:runner': name },
  })]);
  const logs = [];
  await sweepStacks({ ec2, ecs, log: (l) => logs.push(l) });
  assert.deepEqual(ec2.deleted, ['vol-5']);
  assert.match(logs.join('\n'), /vol-1 deferred: .*launch/);
});

test('any live attempt keeps every disk of its launch through stopping, even with no job stack', async () => {
  const ec2 = fakeEc2([], [
    workspace(1), workspace(2), workspace(3), workspace(4), workspace(5),
    workspace(2, { VolumeId: 'vol-previous' }),
  ]);
  const ecs = fakeEcs([
    jobTask(1, 60, { lastStatus: 'PROVISIONING' }), jobTask(2, 60), jobTask(3, 125),
    ...Array.from({ length: 100 }, (_, i) => jobTask(1000 + i, 65, { desiredStatus: 'STOPPED', lastStatus: 'STOPPED' })),
    jobTask(4, 60, { desiredStatus: 'STOPPED', lastStatus: 'DEPROVISIONING' }),
  ]);
  const logs = [];
  await sweepStacks({ ec2, ecs, log: (l) => logs.push(l) });
  assert.deepEqual(ecs.stopped, [jobTask(3, 125).taskArn]);
  assert.deepEqual(ec2.deleted, ['vol-5']);
  assert.match(logs.join('\n'), /vol-4 deferred: .*task/);
});

test('a task changing to desired STOPPED during discovery still protects its workspace disk until STOPPED', async () => {
  const ec2 = fakeEc2([], [workspace(1)]);
  const t = jobTask(1, 60);
  const ecs = fakeEcs([t]);
  const { listTasks } = ecs;
  ecs.listTasks = (i) => {
    if (t.desiredStatus === 'RUNNING' && i.desiredStatus === 'RUNNING') {
      Object.assign(t, { desiredStatus: 'STOPPED', lastStatus: 'DEACTIVATING' });
    }
    return listTasks(i);
  };
  await sweepStacks({ ec2, ecs });
  assert.deepEqual(ec2.deleted, []);
  t.lastStatus = 'STOPPED';
  await sweepStacks({ ec2, ecs });
  assert.deepEqual(ec2.deleted, ['vol-1']);
});

test('a partial task description still stops known overdue tasks but cannot authorize cleanup', async () => {
  for (const desiredStatus of ['RUNNING', 'STOPPED']) {
    const known = jobTask(1, 180, { desiredStatus });
    const missing = jobTask(2, 180, { desiredStatus });
    const ecs = fakeEcs([known, missing]);
    ecs.describeTasks = async () => ({ tasks: [known], failures: [{ arn: missing.taskArn, reason: 'MISSING' }] });
    const ec2 = fakeEc2([], [workspace(2)]);
    const cloudformation = fakeCloudFormation([jobStack(2, 60)]);
    const gh = fakeGitHub([runner(71, 'ci-runner-orphan')]);
    await assert.rejects(sweepStacks({ ec2, ecs, cloudformation, secret: app, fetch: gh.fetch }), /incomplete DescribeTasks/);
    assert.deepEqual(ecs.stopped, desiredStatus === 'RUNNING' ? [known.taskArn] : []);
    assert.deepEqual(gh.deleted, desiredStatus === 'RUNNING' ? [] : [71]);
    assert.deepEqual(cloudformation.deleted, []);
    assert.deepEqual(ec2.deleted, []);
  }
});

test('an incomplete or failed task lookup cannot authorize workspace disk deletion', async () => {
  for (const desiredStatus of ['RUNNING', 'STOPPED']) {
    const t = jobTask(1, 60, { desiredStatus });
    const other = jobTask(2, 30, { desiredStatus });
    for (const problem of [
      { listTasks: async () => ({}) },
      { listTasks: async () => { throw new Error('ThrottlingException'); } },
      { describeTasks: async () => { throw new Error('ThrottlingException'); } },
      { describeTasks: async () => ({ tasks: [other], failures: [{ arn: t.taskArn, reason: 'MISSING' }] }) },
      { describeTasks: async () => ({ tasks: [other] }) },
      { describeTasks: async () => ({ tasks: [other, other] }) },
      { describeTasks: async () => ({ tasks: [{ ...t, lastStatus: undefined }, other] }) },
    ]) {
      const ec2 = fakeEc2([], [workspace(1)]);
      const ecs = { ...fakeEcs([t, other]), ...problem };
      await assert.rejects(sweepStacks({ ec2, ecs }), /Throttling|incomplete/);
      assert.deepEqual(ec2.deleted, []);
    }
  }
});

test('a live task with missing or ambiguous launch tags defers disk cleanup', async () => {
  const other = jobTask(2, 60).tags;
  for (const tags of [undefined, [], [...other, ...jobTask(1, 60).tags]]) {
    const ec2 = fakeEc2([], [workspace(1)]);
    const ecs = fakeEcs([{ ...jobTask(1, 60, { desiredStatus: 'STOPPED', lastStatus: 'STOPPING' }), tags }]);
    const logs = [];
    await sweepStacks({ ec2, ecs, log: (l) => logs.push(l) });
    assert.deepEqual(ec2.deleted, []);
    assert.match(logs.join('\n'), /deferred: .*task/);
  }
});

test('a malformed provisioning task defers disk cleanup, while a hand-run task keeps just its registration', async () => {
  const hand = 'ci-runner-hand-20261112100000';
  for (const name of ['unknown', 'ci-runner-20260230000000-1', 'ci-runner-20261112100000-042',
    'ci-runner-20261112100000-9007199254740993', 'ci-runner-hand-20261112106000', hand]) {
    const ec2 = fakeEc2([], [workspace(1)]);
    const ecs = fakeEcs([task('starting', 5, { lastStatus: 'PROVISIONING', tags: { 'ci-runner:runner': name } })]);
    const gh = fakeGitHub([runner(1, name)]);
    await sweepStacks({ ec2, ecs, secret: app, fetch: gh.fetch });
    assert.deepEqual(gh.deleted, []);
    assert.deepEqual(ec2.deleted, name === hand ? ['vol-1'] : [], name);
  }
});

test('an invalid hand launch date defers disk cleanup even with a valid timestamp in the stack name', async () => {
  const stack = 'ci-20261112100000';
  for (const [stamp, expected] of [['20260230000000', []], ['20261112115500', ['vol-1']]]) {
    const ec2 = fakeEc2([], [workspace(1, { stack })]);
    const ecs = fakeEcs([task('hand', 5, { tags: { 'ci-runner:runner': `${stack}-hand-${stamp}` } })]);
    await sweepStacks({ env: { ...env, STACK_NAME: stack }, ec2, ecs });
    assert.deepEqual(ec2.deleted, expected, stamp);
  }
});

test('ECS removing a workspace disk between discovery and deletion is success on a repeated sweep', async () => {
  const ec2 = fakeEc2([], [workspace(1)]);
  const logs = [];
  const sweep = () => sweepStacks({ ec2, log: (l) => logs.push(l) });
  assert.deepEqual((await sweep()).reclaimed, ['vol-1']);
  ec2.deleteVolume = async () => { throw Object.assign(new Error('already gone'), { name: 'InvalidVolume.NotFound' }); };
  assert.deepEqual((await sweep()).reclaimed, []);
  assert.match(logs.join('\n'), /vol-1 already gone/);
});

test('a failed workspace disk deletion logs only the ID and error code and retries after checking tasks again', async () => {
  const volumes = [workspace(1), workspace(2)];
  const ec2 = fakeEc2([], volumes);
  const logs = [];
  const sweep = (tasks) => sweepStacks({ ec2, ecs: fakeEcs(tasks), log: (l) => logs.push(l) });
  const { deleteVolume } = ec2;
  ec2.deleteVolume = async (i) => {
    if (i.VolumeId === 'vol-1') throw Object.assign(new Error('do-not-log'), { name: 'UnauthorizedOperation' });
    return deleteVolume(i);
  };
  await assert.rejects(sweep([]), /UnauthorizedOperation/);
  assert.deepEqual(ec2.deleted, ['vol-2']);
  assert.match(logs.join('\n'), /vol-1.*UnauthorizedOperation/);
  assert.doesNotMatch(logs.join('\n'), /do-not-log/);
  volumes.pop();
  ec2.deleteVolume = deleteVolume;
  assert.deepEqual((await sweep([jobTask(1, 60)])).reclaimed, []);
  assert.deepEqual((await sweep([])).reclaimed, ['vol-1']);
});

test('an incomplete volume page discards earlier candidates without blocking job stack cleanup', async () => {
  for (const Volumes of [undefined, {}, 'bad', [null]]) {
    const ec2 = fakeEc2([]);
    ec2.describeVolumes = async ({ NextToken }) => NextToken ? { Volumes } : { Volumes: [workspace(1)], NextToken: 'next' };
    const cloudformation = fakeCloudFormation([jobStack(1, 60)]);
    await assert.rejects(sweepStacks({ ec2, cloudformation }), /incomplete DescribeVolumes/);
    assert.deepEqual(ec2.deleted, []);
    assert.deepEqual(cloudformation.deleted, [stackOf(1)]);
  }
});

test('a failed page of workspace discovery defers every disk, keeps job stack cleanup running and hides error details', async () => {
  const ec2 = fakeEc2([], [workspace(1), workspace(2), workspace(3)]);
  const { describeVolumes } = ec2;
  ec2.describeVolumes = async (i) => {
    if (i.NextToken) throw Object.assign(new Error('do-not-log'), { name: 'RequestLimitExceeded' });
    return describeVolumes(i);
  };
  const cloudformation = fakeCloudFormation([jobStack(1, 60)]);
  const logs = [];
  await assert.rejects(sweepStacks({ ec2, cloudformation, log: (l) => logs.push(l) }), /DescribeVolumes.*RequestLimitExceeded/);
  assert.deepEqual(ec2.deleted, []);
  assert.deepEqual(cloudformation.deleted, [stackOf(1)]);
  assert.doesNotMatch(logs.join('\n'), /do-not-log/);
});

test('an ambiguous or malformed startedBy defers reclamation and protects both named stacks', async () => {
  for (const startedBy of [stackOf(1), stackOf('02'), 'changed']) {
    const ec2 = fakeEc2([], [workspace(1), workspace(2), workspace(3)]);
    const ecs = fakeEcs([{ ...jobTask(2, 60), startedBy }]);
    const cloudformation = fakeCloudFormation([jobStack(1, 60), jobStack(2, 60)]);
    await sweepStacks({ ec2, ecs, cloudformation });
    assert.deepEqual(ec2.deleted, []);
    assert.deepEqual(cloudformation.deleted, startedBy === stackOf(1) ? [] : [stackOf(1)]);
  }
});

// --- the template ------------------------------------------------------------
const fs = require('node:fs');
const path = require('node:path');
const template = fs.readFileSync(path.join(__dirname, '..', 'template.yaml'), 'utf8');

// The text of one top-level resource in template.yaml.
function resource(name) {
  const m = new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)*)`, 'm').exec(template);
  assert.ok(m, `${name} not in template.yaml`);
  return m[1];
}

// The sweeper role's policy statements, each as its lines with indentation dropped.
function statements() {
  const role = resource('SweeperRole');
  const body = role.slice(role.indexOf('Policies:'));
  return body.split(/^ *- Effect: /m).slice(1)
    .map((s) => ('Effect: ' + s).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
}

test('the sweeper may terminate only instances carrying the stack tag', () => {
  const role = resource('SweeperRole');
  assert.match(role, /RoleName: !Sub "PowerUserPB-\$\{AWS::StackName\}-sweeper"/);
  assert.match(role, /PermissionsBoundary: arn:aws:iam::aws:policy\/PowerUserAccess/);
  assert.match(role, /PolicyName: !Sub "PowerUserPB-\$\{AWS::StackName\}-sweeper"/);

  const all = statements();
  assert.ok(all.every((s) => s[0] === 'Effect: Allow'));
  assert.ok(!/ec2:\*|"\*:|Action: "?\*/.test(role), 'no wildcard actions');

  const terminate = all.filter((s) => s.some((l) => l.includes('ec2:TerminateInstances')));
  assert.equal(terminate.length, 1, 'one statement grants TerminateInstances');
  assert.deepEqual(terminate[0], [
    'Effect: Allow',
    'Action: ec2:TerminateInstances',
    'Resource: !Sub "arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:instance/*"',
    'Condition:',
    'StringEquals:',
    'aws:ResourceTag/ci-runner:stack: !Ref AWS::StackName',
  ]);

  const describe = all.filter((s) => s.some((l) => l.includes('ec2:Describe')));
  assert.deepEqual(describe, [
    ['Effect: Allow', 'Action: ec2:DescribeSnapshots', 'Resource: "*"'],
    ['Effect: Allow', 'Action: [ec2:DescribeInstances, ec2:DescribeVolumes]', 'Resource: "*"'],
  ]);

  const secrets = all.filter((s) => s.some((l) => l.includes('secretsmanager:')) && !s.some((l) => l.includes('-job-*')));
  assert.deepEqual(secrets, [['Effect: Allow', 'Action: secretsmanager:GetSecretValue', 'Resource: !Ref AppSecret']]);

  const logs = all.filter((s) => s.some((l) => l.includes('logs:')));
  assert.equal(logs.length, 1);
  assert.equal(all.length, 18, 'nothing else is granted');
});

test('the sweeper may list, describe and stop only the tasks of the stack\'s cluster', () => {
  const ecs = statements().filter((s) => s.some((l) => l.includes('ecs:')) && !s.some((l) => l.includes('TaskDefinition')));
  const tasks = 'Resource: !Sub "arn:${AWS::Partition}:ecs:${AWS::Region}:${AWS::AccountId}:task/${RunnerCluster}/*"';
  assert.deepEqual(ecs, [
    ['Effect: Allow', 'Action: ecs:ListTasks', 'Resource: "*"', 'Condition:', 'ArnEquals:', 'ecs:cluster: !GetAtt RunnerCluster.Arn'],
    ['Effect: Allow', 'Action: [ecs:DescribeTasks, ecs:StopTask]', tasks],
  ]);
  assert.match(resource('SweeperFunction'), /CLUSTER: !Ref RunnerCluster\n/);
});

test('the sweeper may delete only this stack\'s job stacks, and only CloudFormation what is in them', () => {
  const st = statements().filter((s) => s.some((l) => /cloudformation:|-job-\*|TaskDefinition/.test(l)));
  const viaCloudFormation = ['Condition:', 'StringEquals:', 'aws:CalledViaLast: cloudformation.amazonaws.com'];
  assert.deepEqual(st, [
    ['Effect: Allow', 'Action: [cloudformation:DescribeStacks, cloudformation:ListStacks]', 'Resource: "*"'],
    ['Effect: Allow', 'Action: cloudformation:DeleteStack', 'Resource: !Sub "arn:${AWS::Partition}:cloudformation:${AWS::Region}:${AWS::AccountId}:stack/${AWS::StackName}-job-*/*"'],
    ['Effect: Allow', 'Action: [secretsmanager:DeleteSecret, secretsmanager:DescribeSecret]', 'Resource: !Sub "arn:${AWS::Partition}:secretsmanager:${AWS::Region}:${AWS::AccountId}:secret:${AWS::StackName}-job-*"', ...viaCloudFormation],
    ['Effect: Allow', 'Action: [ecs:DeregisterTaskDefinition, ecs:DescribeTaskDefinition]', 'Resource: "*"', ...viaCloudFormation],
  ]);
});

test('the sweeper runs every 10 minutes', () => {
  const rule = resource('SweeperSchedule');
  assert.match(rule, /ScheduleExpression: rate\(10 minutes\)/);
  assert.match(rule, /Arn: !GetAtt SweeperFunction\.Arn/);
  const perm = resource('SweeperSchedulePermission');
  assert.match(perm, /Principal: events\.amazonaws\.com/);
  assert.match(perm, /SourceArn: !GetAtt SweeperSchedule\.Arn/);
  assert.match(resource('SweeperFunction'), /\/\/@inline functions\/sweeper\.js/);
});
