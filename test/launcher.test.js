'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createHandler } = require('../functions/launcher.js');
const { fakeTable } = require('./waiting-table.js');

const T0 = Date.parse('2026-11-12T12:00:00Z');
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' });
const ENV = {
  GITHUB_ORG: 'zeroae', RUNNER_GROUP: 'ci-runner', STACK_NAME: 'ci-runner',
  LAUNCH_TEMPLATE_ID: 'lt-0abc', ARM64_LAUNCH_TEMPLATE_ID: 'lt-0arm', SUBNET_IDS: 'subnet-a,subnet-b,subnet-c',
  QUEUE_URL: 'https://sqs.example/jobs', SPOT_VCPU_CAP: '24', ONDEMAND_VCPU_CAP: '8',
  CLUSTER: 'ci-runner', TASK_DEFINITION: 'arn:aws:ecs:us-east-1:1:task-definition/ci-runner-runner:3',
  ARM64_TASK_DEFINITION: 'arn:aws:ecs:us-east-1:1:task-definition/ci-runner-runner-arm64:3',
  WAITING_TABLE: 'ci-runner-waiting', SECURITY_GROUP_ID: 'sg-0run', SUBNET_AZ_IDS: 'use1-az1,use1-az2,use1-az4',
  FARGATE_SPOT_VCPU_CAP: '24', FARGATE_VCPU_CAP: '8',
};
const JIT = 'ZW5jb2RlZGppdA==';

const MSG = {
  repo: 'zeroae/app', job_id: 555, run_id: 444, head_sha: 'abc123', job_name: 'tests',
  label: 'ci-spot', vcpus: 4, arch: 'x64', labels: ['self-hosted', 'ci-spot'], installation_id: 181,
};

function verifyJwt(auth) {
  const [h, p, s] = auth.replace(/^Bearer /, '').split('.');
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url')), 'JWT signature');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  return JSON.parse(Buffer.from(p, 'base64url'));
}

// A fake GitHub: routes keyed "METHOD path". Records every call. `runners`
// maps a runner id to what GET /orgs/zeroae/actions/runners/<id> answers, or
// to a function that returns it (it may change the job, as GitHub would).
function fakeGitHub({ jobStatus = 'queued', jobHttp = 200, jit = { status: 201 }, groups = [{ id: 1, name: 'Default' }, { id: 3, name: 'ci-runner' }], runners = {} } = {}) {
  const calls = [];
  const job = { status: jobStatus, http: jobHttp }; // a test can change either, as GitHub does
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method || 'GET'} ${u.pathname}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ key, headers: init.headers, body, search: u.search });
    const res = (status, json) => ({ ok: status < 300, status, json: async () => json, text: async () => JSON.stringify(json) });
    if (key === 'POST /app/installations/181/access_tokens') {
      const claims = verifyJwt(init.headers.authorization);
      assert.equal(String(claims.iss), '42');
      return res(201, { token: 'ghs_install', expires_at: new Date(T0 + 3600e3).toISOString() });
    }
    assert.equal(init.headers.authorization, 'Bearer ghs_install', key);
    const read = key.match(/^GET \/repos\/zeroae\/app\/actions\/jobs\/(\d+)$/);
    if (read) return res(job.http, job.http === 200 ? { id: Number(read[1]), status: job.status } : { message: 'x' });
    if (key === 'GET /orgs/zeroae/actions/runner-groups') return res(200, { total_count: groups.length, runner_groups: groups });
    if (key === 'POST /orgs/zeroae/actions/runners/generate-jitconfig') {
      return jit.status === 201 ? res(201, { runner: { id: 77, name: body.name }, encoded_jit_config: JIT }) : res(jit.status, { message: 'nope' });
    }
    if (key === 'DELETE /orgs/zeroae/actions/runners/77') return res(204, null);
    const runner = key.match(/^GET \/orgs\/zeroae\/actions\/runners\/(\d+)$/);
    if (runner && runners[runner[1]]) {
      const r = runners[runner[1]];
      return res(200, { id: Number(runner[1]), status: 'online', ...(typeof r === 'function' ? r() : r) });
    }
    if (runner) return res(404, { message: 'Not Found' });
    throw new Error('unexpected ' + key);
  };
  return { fetch, calls, job, keys: () => calls.map((c) => c.key) };
}

// `running` lists the stack's instances: { lifecycle: 'spot' | undefined, state,
// and the tags capacity, vcpus, arch, job, runner (the runner id) and name (the
// runner's), each left off when undefined }.
function fakeEc2({ fleet = { Instances: [{ InstanceIds: ['i-0123'] }], Errors: [] }, running = [] } = {}) {
  const calls = [];
  return {
    calls,
    running,
    describeInstances: async (input) => {
      calls.push(['describe', input]);
      const all = running.map((r, i) => ({ InstanceId: `i-r${i}`, State: { Name: r.state || 'running' }, ...(r.lifecycle ? { InstanceLifecycle: r.lifecycle } : {}),
        Tags: [['ci-runner:stack', 'ci-runner'], ['ci-runner:capacity', r.capacity], ['ci-runner:vcpus', r.vcpus], ['ci-runner:arch', r.arch], ['ci-runner:job-id', r.job], ['ci-runner:runner-id', r.runner], ['ci-runner:runner', r.name]]
          .filter(([, v]) => v !== undefined).map(([Key, Value]) => ({ Key, Value: String(Value) })) }));
      // Two pages, to check NextToken is followed.
      if (!input.NextToken) return { Reservations: [{ Instances: all.slice(0, 1) }], NextToken: all.length > 1 ? 'p2' : undefined };
      return { Reservations: [{ Instances: all.slice(1) }] };
    },
    createLaunchTemplateVersion: async (input) => { calls.push(['createVersion', input]); return { LaunchTemplateVersion: { VersionNumber: 9 } }; },
    createFleet: async (input) => { calls.push(['createFleet', input]); return fleet; },
    deleteLaunchTemplateVersions: async (input) => { calls.push(['deleteVersions', input]); return {}; },
  };
}

// `tasks` lists the cluster's tasks, as { capacity, vcpus, desired, last } with
// the launcher's shape tags (left off when undefined). `run` is RunTask's
// answer; by default one task.
function fakeEcs({ tasks = [], run } = {}) {
  const calls = [];
  const all = () => tasks.map((t, i) => ({
    taskArn: `arn:aws:ecs:us-east-1:1:task/ci-runner/t${i}`, desiredStatus: t.desired || 'RUNNING', lastStatus: t.last || 'RUNNING',
    tags: [['ci-runner:stack', 'ci-runner'], ['ci-runner:capacity', t.capacity], ['ci-runner:vcpus', t.vcpus], ['ci-runner:job-id', t.job], ['ci-runner:runner-id', t.runner], ['ci-runner:runner', t.name]]
      .filter(([, v]) => v !== undefined).map(([key, value]) => ({ key, value: String(value) })),
  }));
  return {
    calls,
    tasks,
    runTask: async (input) => {
      calls.push(['runTask', input]);
      if (run instanceof Error) throw run;
      return run || { tasks: [{ taskArn: 'arn:aws:ecs:us-east-1:1:task/ci-runner/new1', lastStatus: 'PROVISIONING' }], failures: [] };
    },
    // Pages of one, to check nextToken is followed.
    listTasks: async (input) => {
      calls.push(['listTasks', input]);
      const want = all().filter((t) => t.desiredStatus === (input.desiredStatus || 'RUNNING'));
      const i = input.nextToken ? Number(input.nextToken) : 0;
      return { taskArns: want.slice(i, i + 1).map((t) => t.taskArn), ...(i + 1 < want.length ? { nextToken: String(i + 1) } : {}) };
    },
    describeTasks: async (input) => {
      calls.push(['describeTasks', input]);
      const described = all().filter((t) => input.tasks.includes(t.taskArn))
        .map((t) => (input.include || []).includes('TAGS') ? t : { ...t, tags: undefined });
      return { tasks: described, failures: [] };
    },
  };
}

function setup({ gh = fakeGitHub(), ec2 = fakeEc2(), ecs = fakeEcs(), dynamodb = fakeTable(), launchServiceJob, env = ENV, now = () => T0 } = {}) {
  const logs = [];
  const sent = [];
  let failing = 0;
  const sqs = { sendMessage: async (input) => { if (failing) { failing -= 1; throw new Error('SQS is down'); } sent.push(input); return {}; } };
  const handler = createHandler({
    secret: { get: async () => ({ app_id: 42, private_key: PEM, webhook_secret: 'w' }) },
    fetch: gh.fetch, ec2, ecs, dynamodb, sqs, launchServiceJob, now, env, log: (l) => logs.push(l),
  });
  return { handler, gh, ec2, ecs, sqs: sent, logs, failSend: () => { failing += 1; } };
}

const sqsEvent = (...msgs) => ({ Records: msgs.map((m, i) => ({ messageId: `m${i}`, body: JSON.stringify(m) })) });
const tags = (fleetInput) => Object.fromEntries(fleetInput.TagSpecifications.find((t) => t.ResourceType === 'instance').Tags.map((t) => [t.Key, t.Value]));

test('a job that is no longer queued is dropped: no JIT config, no instance', async () => {
  for (const jobStatus of ['in_progress', 'completed', 'waiting']) {
    const { handler, gh, ec2 } = setup({ gh: fakeGitHub({ jobStatus }) });
    const res = await handler(sqsEvent(MSG));
    assert.deepEqual(res, { batchItemFailures: [] }, 'the message is consumed');
    assert.deepEqual(gh.keys(), ['POST /app/installations/181/access_tokens', 'GET /repos/zeroae/app/actions/jobs/555']);
    assert.equal(ec2.calls.length, 0);
  }
});

// A message with a launch was read before, so its job is gone (#60).
test('a job read before that GitHub no longer has (404) is dropped at once; any other failure retries the message', async () => {
  const gone = setup({ gh: fakeGitHub({ jobHttp: 404 }) });
  assert.deepEqual(await gone.handler(sqsEvent({ ...MSG, launches: 1, launched_at: T0 })), { batchItemFailures: [] });
  assert.deepEqual(gone.logs.map((l) => JSON.parse(l)), [{ repo: 'zeroae/app', job_id: 555, dropped: 'job not found' }]);
  assert.deepEqual(gone.sqs, [], 'no retry and no check');
  const down = setup({ gh: fakeGitHub({ jobHttp: 502 }) });
  assert.deepEqual(await down.handler(sqsEvent(MSG)), { batchItemFailures: [{ itemIdentifier: 'm0' }] });
  assert.match(down.logs.join('\n'), /GET \/repos\/zeroae\/app\/actions\/jobs\/555: 502/);
  for (const { ec2 } of [gone, down]) assert.equal(ec2.calls.length, 0);
});

test('a queued job mints a JIT config in the ci-runner group with its labels', async () => {
  const { handler, gh } = setup();
  await handler(sqsEvent(MSG));
  const mint = gh.calls.find((c) => c.key === 'POST /orgs/zeroae/actions/runners/generate-jitconfig');
  assert.deepEqual(mint.body, { name: 'ci-runner-20261112120000-555', runner_group_id: 3, labels: ['self-hosted', 'ci-spot'], work_folder: '_work' });
});

test('the runner for a job with a job label registers with that label, so it can take no other job', async () => {
  const labels = ['self-hosted', 'ci-spot', 'ci-cpu-4', 'x64', 'ci-job-444-2-tests-0'];
  const { handler, gh } = setup();
  await handler(sqsEvent({ ...MSG, labels }));
  const mint = gh.calls.find((c) => c.key === 'POST /orgs/zeroae/actions/runners/generate-jitconfig');
  assert.deepEqual(mint.body.labels, labels);
});

test('a queued job launches one Spot instance from the launch template, tagged with the job', async () => {
  const { handler, ec2, logs } = setup();
  assert.deepEqual(await handler(sqsEvent(MSG)), { batchItemFailures: [] });
  assert.deepEqual(ec2.calls.map((c) => c[0]), ['describe', 'createVersion', 'createFleet', 'deleteVersions']);

  const [, version] = ec2.calls[1];
  assert.equal(version.LaunchTemplateId, 'lt-0abc');
  assert.equal(version.SourceVersion, '$Default');
  const userData = Buffer.from(version.LaunchTemplateData.UserData, 'base64').toString();
  assert.match(userData, /^#cloud-config\n/);
  assert.ok(userData.includes(`content: ${JIT}\n`), 'the JIT config is in the user-data');
  assert.deepEqual(Object.keys(version.LaunchTemplateData), ['UserData']);

  const [, fleet] = ec2.calls[2];
  assert.equal(fleet.Type, 'instant');
  assert.deepEqual(fleet.TargetCapacitySpecification, { TotalTargetCapacity: 1, DefaultTargetCapacityType: 'spot' });
  assert.deepEqual(fleet.SpotOptions, { AllocationStrategy: 'capacity-optimized' });
  const cfg = fleet.LaunchTemplateConfigs[0];
  assert.deepEqual(cfg.LaunchTemplateSpecification, { LaunchTemplateId: 'lt-0abc', Version: '9' });
  assert.equal(cfg.Overrides.length, 18);
  assert.deepEqual(new Set(cfg.Overrides.map((o) => o.InstanceType)), new Set(['m8i.xlarge', 'm8a.xlarge', 'm7i.xlarge', 'm6i.xlarge', 'm6a.xlarge', 'm7a.xlarge']));
  assert.deepEqual(new Set(cfg.Overrides.map((o) => o.SubnetId)), new Set(['subnet-a', 'subnet-b', 'subnet-c']));
  assert.deepEqual(tags(fleet), {
    'ci-runner:runner': 'ci-runner-20261112120000-555', 'ci-runner:runner-id': '77', 'ci-runner:label': 'ci-spot', 'ci-runner:repo': 'zeroae/app',
    'ci-runner:job-id': '555', 'ci-runner:run-id': '444', 'ci-runner:head-sha': 'abc123', 'ci-runner:job-name': 'tests',
    'ci-runner:labels': 'self-hosted,ci-spot',
    'ci-runner:capacity': 'ci-spot', 'ci-runner:vcpus': '4', 'ci-runner:arch': 'x64',
  });

  assert.deepEqual(ec2.calls[3][1], { LaunchTemplateId: 'lt-0abc', Versions: ['9'] });
  assert.ok(logs.some((l) => /i-0123/.test(l)), 'the instance id is logged');
  assert.ok(!logs.some((l) => l.includes(JIT) || l.includes('ghs_install')), 'no secrets in the logs');
});

test('each size launches its instance size across the four x64 families in the three subnets', async () => {
  const sizes = { 2: 'large', 4: 'xlarge', 8: '2xlarge', 16: '4xlarge' };
  for (const [vcpus, size] of Object.entries(sizes)) {
    const { handler, ec2 } = setup();
    await handler(sqsEvent({ ...MSG, vcpus: Number(vcpus), labels: ['self-hosted', 'ci-spot', `ci-cpu-${vcpus}`, 'x64'] }));
    const fleet = ec2.calls.find((c) => c[0] === 'createFleet')[1];
    const overrides = fleet.LaunchTemplateConfigs[0].Overrides;
    const want = ['m8i', 'm8a', 'm7i', 'm6i', 'm6a', 'm7a'].flatMap((f) => ['subnet-a', 'subnet-b', 'subnet-c'].map((s) => `${f}.${size} ${s}`));
    assert.deepEqual(overrides.map((o) => `${o.InstanceType} ${o.SubnetId}`).sort(), want.sort(), `ci-cpu-${vcpus}`);
    assert.deepEqual(
      [tags(fleet)['ci-runner:capacity'], tags(fleet)['ci-runner:vcpus'], tags(fleet)['ci-runner:arch']],
      ['ci-spot', vcpus, 'x64'],
    );
  }
});

test('an arm64 job launches from the arm64 launch template, across the three Graviton families at its size', async () => {
  const sizes = { 2: 'large', 4: 'xlarge', 8: '2xlarge', 16: '4xlarge' };
  for (const label of ['ci-spot', 'ci-ondemand']) {
    for (const [vcpus, size] of Object.entries(sizes)) {
      // Budgets wide enough for a 16-vCPU On-Demand job.
      const { handler, ec2, logs } = setup({ env: { ...ENV, SPOT_VCPU_CAP: '64', ONDEMAND_VCPU_CAP: '64' } });
      const m = { ...MSG, label, vcpus: Number(vcpus), arch: 'arm64', labels: ['self-hosted', label, `ci-cpu-${vcpus}`, 'arm64'] };
      assert.deepEqual(await handler(sqsEvent(m)), { batchItemFailures: [] });
      const [version, fleet, deleted] = ['createVersion', 'createFleet', 'deleteVersions'].map((k) => ec2.calls.find((c) => c[0] === k)[1]);
      assert.equal(version.LaunchTemplateId, 'lt-0arm');
      assert.deepEqual(fleet.LaunchTemplateConfigs[0].LaunchTemplateSpecification, { LaunchTemplateId: 'lt-0arm', Version: '9' });
      assert.deepEqual(deleted, { LaunchTemplateId: 'lt-0arm', Versions: ['9'] });
      const want = ['m7g', 'm6g', 'm8g'].flatMap((f) => ['subnet-a', 'subnet-b', 'subnet-c'].map((s) => `${f}.${size} ${s}`));
      const overrides = fleet.LaunchTemplateConfigs[0].Overrides;
      assert.deepEqual(overrides.map((o) => `${o.InstanceType} ${o.SubnetId}`).sort(), want.sort(), `${label} ci-cpu-${vcpus}`);
      assert.equal(tags(fleet)['ci-runner:arch'], 'arm64');
      assert.equal(JSON.parse(logs.find((l) => l.includes('"launched"'))).arch, 'arm64');
    }
  }
});

test('an x64 job never touches the arm64 launch template', async () => {
  const { handler, ec2 } = setup();
  await handler(sqsEvent(MSG));
  assert.ok(!JSON.stringify(ec2.calls).includes('lt-0arm'));
});

test('an On-Demand job is tagged with its capacity', async () => {
  const { handler, ec2 } = setup();
  await handler(sqsEvent({ ...MSG, label: 'ci-ondemand', vcpus: 8, labels: ['self-hosted', 'ci-ondemand', 'ci-cpu-8'] }));
  const t = tags(ec2.calls.find((c) => c[0] === 'createFleet')[1]);
  assert.deepEqual([t['ci-runner:capacity'], t['ci-runner:vcpus'], t['ci-runner:arch']], ['ci-ondemand', '8', 'x64']);
});

test('a message from before the size labels (no vcpus, no arch) launches a 4-vCPU x64 .xlarge', async () => {
  const { vcpus, arch, ...old } = MSG;
  const { handler, ec2 } = setup();
  assert.deepEqual(await handler(sqsEvent(old)), { batchItemFailures: [] });
  const fleet = ec2.calls.find((c) => c[0] === 'createFleet')[1];
  assert.deepEqual(new Set(fleet.LaunchTemplateConfigs[0].Overrides.map((o) => o.InstanceType)), new Set(['m8i.xlarge', 'm8a.xlarge', 'm7i.xlarge', 'm6i.xlarge', 'm6a.xlarge', 'm7a.xlarge']));
  assert.equal(tags(fleet)['ci-runner:vcpus'], '4');
  assert.equal(tags(fleet)['ci-runner:arch'], 'x64');
});

test('a message with an unknown size or architecture is dropped as malformed', async () => {
  for (const bad of [{ vcpus: 3 }, { vcpus: 32 }, { vcpus: '8' }, { arch: 'X64' }, { arch: 'ARM64' }, { arch: 'aarch64' }]) {
    const { handler, gh, logs } = setup();
    assert.deepEqual(await handler(sqsEvent({ ...MSG, ...bad })), { batchItemFailures: [] }, JSON.stringify(bad));
    assert.equal(gh.calls.length, 0, JSON.stringify(bad));
    assert.match(logs.join('\n'), /malformed/);
  }
});

test('the launch is logged with the job\'s shape', async () => {
  const { handler, logs } = setup();
  await handler(sqsEvent({ ...MSG, vcpus: 8 }));
  const line = JSON.parse(logs.find((l) => l.includes('"launched"')));
  assert.deepEqual([line.label, line.vcpus, line.arch], ['ci-spot', 8, 'x64']);
});

test('a ci-ondemand job launches On-Demand capacity', async () => {
  const { handler, ec2 } = setup();
  await handler(sqsEvent({ ...MSG, label: 'ci-ondemand', labels: ['self-hosted', 'ci-ondemand'] }));
  const fleet = ec2.calls.find((c) => c[0] === 'createFleet')[1];
  assert.equal(fleet.TargetCapacitySpecification.DefaultTargetCapacityType, 'on-demand');
  assert.equal(fleet.SpotOptions, undefined);
});

test('the group id and the installation token are cached across messages', async () => {
  const { handler, gh } = setup();
  await handler(sqsEvent(MSG, MSG));
  assert.equal(gh.keys().filter((k) => k.endsWith('/runner-groups')).length, 1);
  assert.equal(gh.keys().filter((k) => k.endsWith('/access_tokens')).length, 1);
});

test('a failed launch removes the registration, deletes the version, and retries the message', async () => {
  const ec2 = fakeEc2({ fleet: { Instances: [], Errors: [{ ErrorCode: 'InsufficientInstanceCapacity', ErrorMessage: 'none' }] } });
  const { handler, gh, logs } = setup({ ec2 });
  assert.deepEqual(await handler(sqsEvent(MSG)), { batchItemFailures: [{ itemIdentifier: 'm0' }] });
  assert.ok(gh.keys().includes('DELETE /orgs/zeroae/actions/runners/77'));
  assert.equal(ec2.calls.at(-1)[0], 'deleteVersions');
  assert.ok(logs.some((l) => /InsufficientInstanceCapacity/.test(l)));
});

test('a failed launch that outlasts the installation token removes the registration with a new one', async () => {
  for (const status of [201, 500]) {
    let clock = T0;
    const gh = fakeGitHub();
    const ec2 = fakeEc2();
    ec2.createFleet = async () => { clock = T0 + 3600e3; return { Instances: [], Errors: [{ ErrorCode: 'InsufficientInstanceCapacity', ErrorMessage: 'none' }] }; };
    const removals = [];
    const fetch = async (url, init) => {
      const later = clock > T0;
      if (later && url.endsWith('/access_tokens')) return { ok: status < 300, status, json: async () => ({ token: 'ghs_new', expires_at: new Date(clock + 3600e3).toISOString() }) };
      if (init.method === 'DELETE') { removals.push(init.headers.authorization); return { ok: true, status: 204, json: async () => null }; }
      return gh.fetch(url, init);
    };
    const { handler, logs } = setup({ gh: { fetch }, ec2, now: () => clock });
    assert.deepEqual(await handler(sqsEvent(MSG)), { batchItemFailures: [{ itemIdentifier: 'm0' }] });
    assert.deepEqual(removals, status === 201 ? ['Bearer ghs_new'] : []);
    // GitHub refusing the token doesn't hide why the launch failed.
    assert.ok(logs.some((l) => /InsufficientInstanceCapacity/.test(l)));
  }
});

test('a missing runner group fails the message so it is retried', async () => {
  const { handler, ec2 } = setup({ gh: fakeGitHub({ groups: [{ id: 1, name: 'Default' }] }) });
  assert.deepEqual(await handler(sqsEvent(MSG)), { batchItemFailures: [{ itemIdentifier: 'm0' }] });
  assert.deepEqual(ec2.calls.map((c) => c[0]), ['describe'], 'nothing launched');
});

test('a malformed message is dropped, not retried', async () => {
  const { handler, gh } = setup();
  const res = await handler({ Records: [{ messageId: 'x', body: 'not json' }, { messageId: 'y', body: '{"repo":"zeroae/app"}' }] });
  assert.deepEqual(res, { batchItemFailures: [] });
  assert.equal(gh.calls.length, 0);
});

// Live instances as the launcher tags them since #22, and one from before
// (no shape tags: 4 vCPUs, its capacity from InstanceLifecycle).
const spot = (vcpus, arch = 'x64') => ({ lifecycle: 'spot', capacity: 'ci-spot', vcpus, arch });
const od = (vcpus, arch = 'x64') => ({ capacity: 'ci-ondemand', vcpus, arch });
const OLD_SPOT = { lifecycle: 'spot' };
const OLD_OD = {};
const OD_MSG = { ...MSG, label: 'ci-ondemand', labels: ['self-hosted', 'ci-ondemand'] };
const launched = (ec2) => ec2.calls.some((c) => c[0] === 'createFleet');
// The check a queued job schedules for itself (#51): the same message, later.
const RECHECK = 300;
const checkLater = (m) => ({ QueueUrl: ENV.QUEUE_URL, MessageBody: JSON.stringify(m), DelaySeconds: RECHECK });
const fleets = (ec2) => ec2.calls.filter((c) => c[0] === 'createFleet').length;
const again = (sqs, i) => JSON.parse(sqs[i].MessageBody);
// A message after a launch: the count and the time of the job's last launch.
const stamped = (m, launches = 1, at = T0) => ({ ...m, first_seen: T0, launches, launched_at: at });
const MIN = 60e3;

test('the budget counts the stack\'s live instances by tag', async () => {
  const { handler, ec2 } = setup();
  await handler(sqsEvent(MSG));
  const [, input] = ec2.calls[0];
  assert.deepEqual(input.Filters, [
    { Name: 'tag:ci-runner:stack', Values: ['ci-runner'] },
    { Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'stopped'] },
  ]);
});

test('under the Spot budget, mixed sizes of both architectures leave room: the job launches', async () => {
  // 2 + 4 + 8 (arm64) = 14 Spot vCPUs; an 8 brings it to 22 of 24.
  const ec2 = fakeEc2({ running: [spot(2), spot(4), spot(8, 'arm64'), od(8)] });
  const { handler, sqs } = setup({ ec2 });
  await handler(sqsEvent({ ...MSG, vcpus: 8 }));
  assert.ok(launched(ec2));
  assert.deepEqual(sqs, [checkLater(stamped({ ...MSG, vcpus: 8 }))]);
});

test('a job that brings its capacity exactly to the budget launches', async () => {
  // 4 + 16 (arm64) = 20; a 4 makes 24 of 24.
  const ec2 = fakeEc2({ running: [spot(4), spot(16, 'arm64')] });
  const { handler, sqs } = setup({ ec2 });
  await handler(sqsEvent(MSG));
  assert.ok(launched(ec2));
  assert.deepEqual(sqs, [checkLater(stamped(MSG))]);
});

test('a job that would go over the Spot budget goes back on the queue with a delay, logged in vCPUs', async () => {
  // 4 + 16 (arm64) = 20; an 8 would make 28 of 24.
  const msg = { ...MSG, vcpus: 8 };
  const ec2 = fakeEc2({ running: [spot(4), spot(16, 'arm64')] });
  const { handler, gh, sqs, logs } = setup({ ec2 });
  assert.deepEqual(await handler(sqsEvent(msg)), { batchItemFailures: [] }, 'the original is consumed');
  assert.deepEqual(sqs, [{ QueueUrl: 'https://sqs.example/jobs', MessageBody: JSON.stringify({ ...msg, first_seen: T0, read: true }), DelaySeconds: 60 }], 'marked read: it has had no launch (#60)');
  assert.ok(!launched(ec2));
  assert.ok(!gh.keys().some((k) => k.includes('generate-jitconfig')), 'nothing is minted');
  assert.equal(JSON.parse(logs.find((l) => l.includes('"deferred"'))).deferred, '20+8 of 24 spot vCPUs');
});

test('an instance from before the shape tags counts as 4 vCPUs, on the capacity its lifecycle says', async () => {
  // 5 old Spot = 20, plus a tagged 4 = 24: a 2 is over.
  let s = setup({ ec2: fakeEc2({ running: [...Array(5).fill(OLD_SPOT), spot(4)] }) });
  await s.handler(sqsEvent({ ...MSG, vcpus: 2 }));
  assert.ok(!launched(s.ec2));
  assert.equal(JSON.parse(s.logs.find((l) => l.includes('"deferred"'))).deferred, '24+2 of 24 spot vCPUs');

  // 1 old On-Demand = 4, plus a tagged 4 = 8 of 8: On-Demand is full, Spot isn't.
  s = setup({ ec2: fakeEc2({ running: [OLD_OD, od(4, 'arm64')] }) });
  await s.handler(sqsEvent({ ...OD_MSG, vcpus: 2 }));
  assert.ok(!launched(s.ec2));
  assert.equal(JSON.parse(s.logs.find((l) => l.includes('"deferred"'))).deferred, '8+2 of 8 on-demand vCPUs');
  s = setup({ ec2: fakeEc2({ running: [OLD_OD, od(4, 'arm64')] }) });
  await s.handler(sqsEvent(MSG));
  assert.ok(launched(s.ec2));
});

test('Spot and On-Demand have separate budgets, each across both architectures', async () => {
  // 24 Spot vCPUs: On-Demand still has room.
  let s = setup({ ec2: fakeEc2({ running: [spot(16), spot(8, 'arm64')] }) });
  await s.handler(sqsEvent({ ...OD_MSG, vcpus: 8 }));
  assert.ok(launched(s.ec2));

  // 2 x64 + 4 arm64 On-Demand = 6: a 2 fits, a 4 doesn't, and Spot has room.
  const running = [od(2), od(4, 'arm64')];
  s = setup({ ec2: fakeEc2({ running }) });
  await s.handler(sqsEvent({ ...OD_MSG, vcpus: 2 }));
  assert.ok(launched(s.ec2));
  s = setup({ ec2: fakeEc2({ running }) });
  await s.handler(sqsEvent(OD_MSG));
  assert.ok(!launched(s.ec2));
  assert.equal(JSON.parse(s.logs.find((l) => l.includes('"deferred"'))).deferred, '6+4 of 8 on-demand vCPUs');
  s = setup({ ec2: fakeEc2({ running }) });
  await s.handler(sqsEvent({ ...MSG, vcpus: 16 }));
  assert.ok(launched(s.ec2));
});

test('the budgets come from the environment', async () => {
  let s = setup({ ec2: fakeEc2({ running: [spot(2)] }), env: { ...ENV, SPOT_VCPU_CAP: '4' } });
  await s.handler(sqsEvent(MSG));
  assert.ok(!launched(s.ec2));
  assert.equal(s.sqs.length, 1);
  s = setup({ env: { ...ENV, ONDEMAND_VCPU_CAP: '16' } });
  await s.handler(sqsEvent({ ...OD_MSG, vcpus: 16 }));
  assert.ok(launched(s.ec2));
});

// --- the waiting line: jobs launch in the order they came -----------------
const lastLog = (s) => JSON.parse(s.logs.at(-1));
const fleetTags = (s) => s.ec2.calls.filter(([op]) => op === 'createFleet').map(([, i]) => tags(i));
const launches = (s) => fleetTags(s).map((t) => Number(t['ci-runner:job-id']));
// The machine of the last launch, as EC2 lists it.
const newest = (s) => { const t = fleetTags(s).at(-1); return { ...spot(Number(t['ci-runner:vcpus'])), job: t['ci-runner:job-id'], runner: 99, name: t['ci-runner:runner'] }; };
// One check of a job at a time, `at` seconds after T0, on its message as SQS has
// it: the last one sent, or after a failure the same one, with the time it was sent.
function line(opts = {}) {
  let t = T0;
  const s = setup({ ...opts, now: () => t });
  const queue = new Map();
  const check = async (msg, at) => {
    t = T0 + at * 1000;
    if (!queue.has(msg)) queue.set(msg, { body: JSON.stringify(msg), sent: t });
    const { body, sent } = queue.get(msg);
    const before = s.sqs.length;
    const r = await s.handler({ Records: [{ messageId: 'm', body, attributes: { SentTimestamp: String(sent) } }] });
    if (s.sqs.length > before) queue.set(msg, { body: s.sqs.at(-1).MessageBody, sent: t });
    return r;
  };
  return { ...s, check };
}
// The large job comes first, but has the higher id: the ids say nothing of the order.
const BIG = { ...MSG, job_id: 609, vcpus: 8 };
const SMALL = { ...MSG, job_id: 602, vcpus: 2 };
const NO_CAPACITY = { Instances: [], Errors: [{ ErrorCode: 'InsufficientInstanceCapacity', ErrorMessage: 'none' }] };
const LAUNCHED = { Instances: [{ InstanceIds: ['i-0123'] }], Errors: [] };

test('a small job leaves the vCPUs that come free to a larger job that came before it', async () => {
  const running = [spot(16), spot(4)];
  const s = line({ ec2: fakeEc2({ running }) });
  await s.check(BIG, 0);
  assert.equal(lastLog(s).deferred, '20+8 of 24 spot vCPUs');
  // 20+2 fits, but not beside the 8 that came first.
  await s.check(SMALL, 5);
  assert.deepEqual(lastLog(s), { repo: 'zeroae/app', job_id: 602, deferred: '20+2 of 24 spot vCPUs', kept_vcpus: 8 });
  assert.deepEqual(launches(s), []);
  // 4 vCPUs come free: the large job takes them.
  running.pop();
  await s.check(SMALL, 59);
  await s.check(BIG, 60);
  assert.deepEqual(launches(s), [609]);
});

test('a launched job counts once: by its place until its machine is listed, then by the machine', async () => {
  const running = [spot(14)];
  const s = line({ ec2: fakeEc2({ running }) });
  await s.check(BIG, 0);
  // 14+8+2 = 24 fits; the next 2 don't, though EC2 lists only 14.
  await s.check(SMALL, 1);
  await s.check({ ...SMALL, job_id: 603 }, 2);
  assert.deepEqual(launches(s), [609, 602]);
  assert.deepEqual([lastLog(s).deferred, lastLog(s).kept_vcpus], ['14+2 of 24 spot vCPUs', 10]);
  running.push({ ...newest(s) });
  await s.check({ ...SMALL, job_id: 604 }, 3);
  assert.deepEqual([lastLog(s).deferred, lastLog(s).kept_vcpus], ['16+2 of 24 spot vCPUs', 10], 'the small job is held now, and 603 is before it');
});

test('a launched job counts once on Fargate too', async () => {
  // 8 of 24 held by a task that has just launched: its place still lasts, but doesn't count.
  const s = line();
  const first = { ...FG_MSG, job_id: 609, vcpus: 8 };
  await s.check(first, 0);
  const name = taskTags(runTaskInput(s.ecs))['ci-runner:runner'];
  s.ecs.tasks.push({ capacity: 'ci-fargate-spot', vcpus: 8, job: 609, runner: 77, name });
  await s.check({ ...FG_MSG, job_id: 602, vcpus: 16 }, 5);
  assert.equal(s.ecs.calls.filter(([op]) => op === 'runTask').length, 2);
});

test('a launched job whose machine is never listed frees its vCPUs after 30 s', async () => {
  const s = line({ ec2: fakeEc2({ running: [spot(16)] }) });
  await s.check(BIG, 0);
  await s.check(SMALL, 29);
  assert.equal(lastLog(s).kept_vcpus, 8);
  await s.check(SMALL, 31);
  assert.deepEqual(launches(s), [609, 602]);
});

test('a job dropped while it waits gives its place up at once', async () => {
  const ends = {
    'cancelled on GitHub': async (s) => { s.gh.job.status = 'completed'; await s.check(BIG, 60); s.gh.job.status = 'queued'; },
    'gone from GitHub': async (s) => { s.gh.job.http = 404; await s.check(BIG, 60); s.gh.job.http = 200; },
  };
  for (const [name, end] of Object.entries(ends)) {
    const s = line({ ec2: fakeEc2({ running: [spot(16), spot(4)] }) });
    await s.check(BIG, 0);
    await end(s);
    assert.ok(lastLog(s).dropped, name);
    await s.check(SMALL, 61);
    assert.deepEqual(launches(s), [602], name);
  }
  // Queued on GitHub for longer than the launcher retries it.
  const s = line({ ec2: fakeEc2({ running: [spot(16), spot(4)] }) });
  const bound = 25 * 3600;
  await s.check(BIG, 0);
  await s.check(BIG, bound - 60);
  await s.check(BIG, bound);
  assert.equal(lastLog(s).dropped, 'queued too long');
  await s.check(SMALL, bound + 1);
  assert.deepEqual(launches(s), [602]);
});

test('a waiting job that is never checked again loses its place after 4 minutes', async () => {
  const s = line({ ec2: fakeEc2({ running: [spot(16), spot(4)] }) });
  await s.check(BIG, 0);
  await s.check(SMALL, 239);
  assert.equal(lastLog(s).kept_vcpus, 8);
  await s.check(SMALL, 241);
  assert.deepEqual(launches(s), [602]);
});

test('a job larger than the whole budget holds nobody up', async () => {
  // It can never launch (#83), so a place for it would close the capacity.
  const s = line({ ec2: fakeEc2({ running: [od(2)] }) });
  await s.check({ ...OD_MSG, job_id: 609, vcpus: 16 }, 0);
  assert.equal(lastLog(s).deferred, '2+16 of 8 on-demand vCPUs');
  await s.check({ ...OD_MSG, job_id: 602 }, 5);
  assert.deepEqual(launches(s), [602]);
});

test('two deliveries of one job take the room of one, and do not hold each other up', async () => {
  const running = [spot(16), spot(4)];
  const s = line({ ec2: fakeEc2({ running }) });
  const again = { ...BIG };
  await s.check(BIG, 0);
  await s.check(again, 1);
  await s.check(SMALL, 5);
  assert.equal(lastLog(s).kept_vcpus, 8);
  running.pop();
  await s.check(again, 61);
  assert.deepEqual(launches(s), [609]);
});

test('each capacity has its own line', async () => {
  const s = line({ ec2: fakeEc2({ running: [spot(16), spot(4)] }) });
  await s.check(BIG, 0);
  await s.check({ ...FG_MSG, job_id: 603, vcpus: 16 }, 5);
  await s.check({ ...OD_MSG, job_id: 604 }, 6);
  assert.equal(s.ecs.calls.filter(([op]) => op === 'runTask').length, 1);
  assert.deepEqual(launches(s), [604]);
});

test('without the waiting table, jobs launch as the budget alone allows, and the log says so', async () => {
  const down = async () => { throw new Error('table is throttled'); };
  for (const op of ['putItem', 'query', 'deleteItem']) {
    const s = line({ ec2: fakeEc2({ running: [spot(16)] }), dynamodb: { ...fakeTable(), [op]: down } });
    assert.deepEqual(await s.check(SMALL, 0), { batchItemFailures: [] });
    assert.deepEqual(launches(s), [602]);
    await s.check(SMALL, 600); // its machine is gone, and a relaunch is not due yet
    assert.ok(s.logs.some((l) => JSON.parse(l).no_line === `${op}: table is throttled`), op);
  }
});

test('jobs that arrive at the same moment keep to the budget together', async () => {
  // 16 of 24 held: of four 4-vCPU jobs checked at once, two fit.
  const s = setup({ ec2: fakeEc2({ running: [spot(16)] }) });
  await Promise.all([1, 2, 3, 4].map((i) => s.handler(sqsEvent({ ...MSG, job_id: 600 + i }))));
  assert.deepEqual(launches(s).sort(), [601, 602]);
});

// A service job's launch takes minutes, and for the first of them it has no task to
// list. `finish` ends the launch under way.
function slowLaunch() {
  let finish;
  const launchServiceJob = () => new Promise((resolve) => { finish = () => resolve({ handoff: 'taken over', task: 'arn:task' }); });
  return { launchServiceJob, finish: () => finish(), started: async () => { while (!finish) await new Promise(setImmediate); } };
}

test('a launch under way counts towards the budget, whichever job came first (#81)', async () => {
  for (const [name, waits] of [['the later job', { ...FGOD_MSG, job_id: 602, vcpus: 8 }], ['the earlier job', { ...FGOD_MSG, job_id: 602, vcpus: 8, first_seen: T0 - 1000 }]]) {
    const slow = slowLaunch();
    const s = line(slow);
    const first = s.check({ ...FGOD_MSG, job_id: 609, vcpus: 8, services: true }, 0);
    await slow.started();
    await s.check(waits, 5);
    assert.deepEqual(lastLog(s), { repo: 'zeroae/app', job_id: 602, deferred: '0+8 of 8 fargate vCPUs', kept_vcpus: 8 }, name);
    slow.finish();
    await first;
  }
});

test('a launch counts for as long as the launcher can run, and no longer if it was cut off', async () => {
  const template = fs.readFileSync(path.join(__dirname, '..', 'template.yaml'), 'utf8');
  const timeout = Number(template.split(/^ {2}LauncherFunction:$/m)[1].match(/^ {6}Timeout: (\d+)$/m)[1]);
  const slow = slowLaunch();
  const s = line(slow);
  s.check({ ...FGOD_MSG, job_id: 609, vcpus: 8, services: true }, 0); // never ends
  await slow.started();
  const next = { ...FGOD_MSG, job_id: 602, vcpus: 8 };
  await s.check(next, timeout);
  assert.equal(lastLog(s).kept_vcpus, 8);
  await s.check(next, timeout + 60);
  assert.equal(s.ecs.calls.filter(([op]) => op === 'runTask').length, 1);
});

test('a service job that waits for capacity counts once, whatever ECS shows of its attempts', async () => {
  const slow = slowLaunch();
  const ecs = fakeEcs();
  const s = line({ ...slow, ecs });
  const first = s.check({ ...FGOD_MSG, job_id: 609, vcpus: 4, services: true }, 0);
  await slow.started();
  const attempt = (more) => ({ capacity: 'ci-fargate', vcpus: 4, job: 609, name: 'ci-runner-20261112120000-609', ...more });
  const [asked, ended, gone] = [{ last: 'PROVISIONING' }, { desired: 'STOPPED', last: 'DEPROVISIONING' }, { desired: 'STOPPED', last: 'STOPPED' }];
  let at = 0;
  for (const [what, tasks] of [
    ['before the first', []], ['the first asks', [asked]], ['it is taken down', [ended]], ['it has ended', [gone]],
    ['between two', []], ['the second asks', [gone, asked]], ['it is taken down', [gone, ended]], ['the third has its machine', [gone, gone, {}]],
  ]) {
    ecs.tasks.splice(0, Infinity, ...tasks.map(attempt));
    // Of the budget of 8, one job of 4 always fits beside it, and one of 8 never does.
    at += 30;
    await s.check({ ...FGOD_MSG, job_id: 602, vcpus: 8, first_seen: T0 + 1000 }, at);
    const { deferred, kept_vcpus: kept = 0 } = lastLog(s);
    assert.equal(Number(deferred.split('+')[0]) + kept, 4, what);
  }
  slow.finish();
  await first;
});

test('a service job that GitHub holds back frees its vCPUs, and goes to the end of the line', async () => {
  const launchServiceJob = async () => ({ failure: 'GitHub gave the job to no runner', unassigned: true });
  const s = line({ launchServiceJob, ecs: fakeEcs({ tasks: [{ capacity: 'ci-fargate-spot', vcpus: 12 }] }) });
  const held = { ...FG_MSG, job_id: 609, vcpus: 8, services: true, first_seen: T0 - 100e3 };
  const other = { ...FG_MSG, job_id: 603, vcpus: 16, first_seen: T0 - 50e3 };
  await s.check(held, 0);
  assert.equal(lastLog(s).unassigned, 'GitHub gave the job to no runner');
  await s.check(other, 5);
  assert.deepEqual([lastLog(s).deferred, lastLog(s).kept_vcpus], ['12+16 of 24 fargate-spot vCPUs', undefined]);
  // It came before the other job, but was held back after: now it waits for it.
  await s.check(other, 595);
  await s.check(held, 600);
  assert.deepEqual([lastLog(s).deferred, lastLog(s).kept_vcpus], ['12+8 of 24 fargate-spot vCPUs', 16]);
});

test('a service job that GitHub holds back frees its vCPUs even if its next check could not be queued', async () => {
  const s = line({ launchServiceJob: async () => ({ failure: 'GitHub gave the job to no runner', unassigned: true }) });
  s.failSend();
  assert.equal((await s.check({ ...FGOD_MSG, job_id: 609, vcpus: 8, services: true }, 0)).batchItemFailures.length, 1);
  await s.check({ ...FGOD_MSG, job_id: 602, vcpus: 8 }, 5);
  assert.equal(s.ecs.calls.filter(([op]) => op === 'runTask').length, 1);
});

test('a failed launch frees its vCPUs, and its retry has the same place in line', async () => {
  const fleet = { ...NO_CAPACITY };
  const s = line({ ec2: fakeEc2({ running: [spot(16)], fleet }) });
  assert.equal((await s.check(BIG, 0)).batchItemFailures.length, 1);
  Object.assign(fleet, LAUNCHED);
  await s.check(SMALL, 5);
  assert.deepEqual(launches(s), [609, 602], 'nothing is kept for a job between its retries');
  // A job that came after the first one waits; the retry goes before it.
  await s.check({ ...BIG, job_id: 603, vcpus: 16 }, 10);
  await s.check(BIG, 120);
  assert.equal(launches(s).at(-1), 609);
});

test('an error before the launch keeps the place: no later job takes the vCPUs until the retry', async () => {
  const s = line({ ec2: fakeEc2({ running: [spot(16), spot(4)] }) });
  await s.check(BIG, 0);
  s.gh.job.http = 502;
  assert.equal((await s.check(BIG, 60)).batchItemFailures.length, 1);
  s.gh.job.http = 200;
  await s.check(SMALL, 65);
  assert.equal(lastLog(s).kept_vcpus, 8);
});

test('a job whose runner GitHub does not register keeps its place, and no longer counts as launching', async () => {
  const jit = { status: 502 };
  const s = line({ gh: fakeGitHub({ jit }), ec2: fakeEc2({ running: [spot(12)] }) });
  await s.check({ ...SMALL, job_id: 601 }, 0);
  assert.equal((await s.check(BIG, 5)).batchItemFailures.length, 1);
  jit.status = 201;
  await s.check({ ...SMALL, vcpus: 8 }, 40);
  assert.equal(lastLog(s).kept_vcpus, 10, 'the later job waits for both');
  await s.check({ ...SMALL, job_id: 600, vcpus: 8, first_seen: T0 - 1000 }, 41);
  assert.deepEqual(launches(s), [600], 'an earlier job does not');
});

test('a launched job counts even if its next check could not be queued', async () => {
  const s = line({ ec2: fakeEc2({ running: [spot(14)] }) });
  s.failSend();
  assert.equal((await s.check(BIG, 0)).batchItemFailures.length, 1);
  await s.check({ ...SMALL, vcpus: 4 }, 5);
  assert.deepEqual([launches(s), lastLog(s).kept_vcpus], [[609], 8]);
});

test('two launches of one job, from two deliveries, both count', async () => {
  let started = 0;
  const s = line({ launchServiceJob: () => { started += 1; return new Promise(() => {}); } }); // none ends
  for (const at of [0, 1]) {
    s.check({ ...FG_MSG, job_id: 609, vcpus: 8, services: true }, at);
    while (started === at) await new Promise(setImmediate);
  }
  await s.check({ ...FG_MSG, job_id: 602, vcpus: 16 }, 5);
  assert.equal(lastLog(s).kept_vcpus, 16);
});

test('a service job that ended before its task took it over frees its vCPUs at once', async () => {
  const s = line({ launchServiceJob: async () => ({ handoff: 'cancelled' }) });
  await s.check({ ...FGOD_MSG, job_id: 609, vcpus: 8, services: true }, 0);
  await s.check({ ...FGOD_MSG, job_id: 602, vcpus: 8 }, 5);
  assert.equal(s.ecs.calls.filter(([op]) => op === 'runTask').length, 1);
});

test('a swapped job waits in line while its first machine still runs', async () => {
  const running = [spot(16), { ...spot(8), job: 609, runner: 50, name: 'ci-runner-old-609' }];
  let took = 'queued'; // the job, as GitHub has it once the runner is read
  const gh = fakeGitHub({ runners: { 50: () => { gh.job.status = took; return { busy: true }; } } });
  const s = line({ gh, ec2: fakeEc2({ running }) });
  await s.check(BIG, 0);
  assert.deepEqual(lastLog(s).swapped, ['i-r1']);
  running[0] = spot(12);
  await s.check(SMALL, 5);
  assert.deepEqual([lastLog(s).deferred, lastLog(s).kept_vcpus], ['20+2 of 24 spot vCPUs', 8]);
  // Its busy runner has just taken the job itself: the place goes.
  took = 'in_progress';
  await s.check(BIG, 60);
  assert.equal(lastLog(s).dropped, 'in_progress');
  gh.job.status = 'queued';
  await s.check(SMALL, 65);
  assert.deepEqual(launches(s), [602]);
});

test('a job no longer queued is dropped before the budget is checked', async () => {
  const s = setup({ gh: fakeGitHub({ jobStatus: 'completed' }), ec2: fakeEc2({ running: [spot(16), spot(8)] }) });
  await s.handler(sqsEvent(MSG));
  assert.deepEqual(s.sqs, []);
});

// --- the Fargate capacities (#29) ------------------------------------------
const FG_MSG = { ...MSG, label: 'ci-fargate-spot', labels: ['self-hosted', 'ci-fargate-spot', 'ci-cpu-4', 'x64'] };
const runTaskInput = (ecs) => (ecs.calls.find((c) => c[0] === 'runTask') || [])[1];
const taskTags = (input) => Object.fromEntries(input.tags.map((t) => [t.key, t.value]));
const envOf = (input) => Object.fromEntries(input.overrides.containerOverrides[0].environment.map((e) => [e.name, e.value]));

test('a ci-fargate-spot job runs one Fargate Spot task with the runner as its command, and no instance', async () => {
  const { handler, ec2, ecs, logs } = setup();
  assert.deepEqual(await handler(sqsEvent(FG_MSG)), { batchItemFailures: [] });
  assert.ok(!ec2.calls.some((c) => c[0] !== 'describe'), 'no EC2 launch');
  const input = runTaskInput(ecs);
  assert.equal(input.cluster, 'ci-runner');
  assert.equal(input.taskDefinition, ENV.TASK_DEFINITION);
  assert.equal(input.count, 1);
  assert.deepEqual(input.capacityProviderStrategy, [{ capacityProvider: 'FARGATE_SPOT', weight: 1 }]);
  assert.equal(input.launchType, undefined, 'a capacity provider strategy excludes a launch type');
  assert.deepEqual(input.networkConfiguration, { awsvpcConfiguration: {
    subnets: ['subnet-a', 'subnet-b', 'subnet-c'], securityGroups: ['sg-0run'], assignPublicIp: 'ENABLED',
  } });
  assert.equal(input.overrides.cpu, '4096');
  assert.equal(input.overrides.memory, '16384');
  const [c] = input.overrides.containerOverrides;
  assert.equal(c.name, 'runner');
  assert.deepEqual(c.command, ['./run.sh', '--jitconfig', JIT]);
  // nproc over-reports on Fargate: the job's tools get the task's vCPUs, but
  // in no CARGO*/CMAKE* variable, which Swatinem/rust-cache hashes into its key.
  assert.deepEqual(envOf(input), { CI_RUNNER_VCPUS: '4', MAKEFLAGS: '-j4' });
  assert.deepEqual(taskTags(input), {
    'ci-runner:stack': 'ci-runner',
    'ci-runner:runner': 'ci-runner-20261112120000-555', 'ci-runner:runner-id': '77', 'ci-runner:label': 'ci-fargate-spot',
    'ci-runner:repo': 'zeroae/app', 'ci-runner:job-id': '555', 'ci-runner:run-id': '444', 'ci-runner:head-sha': 'abc123',
    'ci-runner:job-name': 'tests', 'ci-runner:labels': 'self-hosted ci-fargate-spot ci-cpu-4 x64',
    'ci-runner:capacity': 'ci-fargate-spot', 'ci-runner:vcpus': '4', 'ci-runner:arch': 'x64',
  });
  const line = JSON.parse(logs.find((l) => l.includes('"launched"')));
  assert.equal(line.launched, 'arn:aws:ecs:us-east-1:1:task/ci-runner/new1');
  assert.deepEqual([line.label, line.vcpus, line.arch], ['ci-fargate-spot', 4, 'x64']);
  assert.ok(!logs.some((l) => l.includes(JIT)), 'no JIT config in the logs');
});

test('each Fargate capacity, size and architecture: its capacity provider, task definition, cpu, memory and parallelism', async () => {
  const mem = { 2: '8192', 4: '16384', 8: '32768', 16: '65536' };
  for (const [label, provider] of [['ci-fargate-spot', 'FARGATE_SPOT'], ['ci-fargate', 'FARGATE']]) {
    for (const vcpus of [2, 4, 8, 16]) {
      for (const [arch, td] of [['x64', ENV.TASK_DEFINITION], ['arm64', ENV.ARM64_TASK_DEFINITION]]) {
        const what = `${label} ${vcpus} ${arch}`;
        const { handler, ecs } = setup({ env: { ...ENV, FARGATE_SPOT_VCPU_CAP: '64', FARGATE_VCPU_CAP: '64' } });
        const m = { ...MSG, label, vcpus, arch, labels: ['self-hosted', label, `ci-cpu-${vcpus}`, arch] };
        assert.deepEqual(await handler(sqsEvent(m)), { batchItemFailures: [] }, what);
        const input = runTaskInput(ecs);
        assert.deepEqual(input.capacityProviderStrategy, [{ capacityProvider: provider, weight: 1 }], what);
        assert.equal(input.taskDefinition, td, what);
        assert.deepEqual([input.overrides.cpu, input.overrides.memory], [String(vcpus * 1024), mem[vcpus]], what);
        assert.deepEqual(envOf(input), { CI_RUNNER_VCPUS: `${vcpus}`, MAKEFLAGS: `-j${vcpus}` }, what);
        const t = taskTags(input);
        assert.deepEqual([t['ci-runner:capacity'], t['ci-runner:vcpus'], t['ci-runner:arch']], [label, String(vcpus), arch], what);
      }
    }
  }
});

test('an arm64 task leaves out a subnet in use1-az3, where Fargate has no arm64; an x64 task keeps it', async () => {
  const env = { ...ENV, SUBNET_AZ_IDS: 'use1-az1,use1-az3,use1-az4' };
  let s = setup({ env });
  await s.handler(sqsEvent({ ...FG_MSG, arch: 'arm64' }));
  assert.deepEqual(runTaskInput(s.ecs).networkConfiguration.awsvpcConfiguration.subnets, ['subnet-a', 'subnet-c']);
  s = setup({ env });
  await s.handler(sqsEvent(FG_MSG));
  assert.deepEqual(runTaskInput(s.ecs).networkConfiguration.awsvpcConfiguration.subnets, ['subnet-a', 'subnet-b', 'subnet-c']);
});

test('a task\'s tags carry only characters ECS allows', async () => {
  const { handler, ecs } = setup();
  await handler(sqsEvent({ ...FG_MSG, job_name: 'build (x64, release) #1' }));
  const t = taskTags(runTaskInput(ecs));
  assert.equal(t['ci-runner:job-name'], 'build _x64_ release_ _1');
  for (const { key, value } of runTaskInput(ecs).tags) assert.match(key + value, /^[\p{L}\p{Z}\p{N}_.:/=+\-@]*$/u);
});

test('IDLE_SECONDS on the launcher reaches the task, for a test', async () => {
  const { handler, ecs } = setup({ env: { ...ENV, IDLE_SECONDS: '120' } });
  await handler(sqsEvent(FG_MSG));
  assert.equal(envOf(runTaskInput(ecs)).IDLE_SECONDS, '120');
});

const fgSpot = (vcpus) => ({ capacity: 'ci-fargate-spot', vcpus });
const fg = (vcpus) => ({ capacity: 'ci-fargate', vcpus });
const FGOD_MSG = { ...FG_MSG, label: 'ci-fargate', labels: ['self-hosted', 'ci-fargate', 'ci-cpu-4', 'x64'] };
const ran = (ecs) => ecs.calls.some((c) => c[0] === 'runTask');

test('the Fargate budget lists the cluster\'s tasks, running and told to stop, and reads their tags', async () => {
  const ecs = fakeEcs({ tasks: [fgSpot(4), fgSpot(2), { ...fgSpot(2), desired: 'STOPPED' }] });
  const { handler } = setup({ ecs });
  await handler(sqsEvent(FG_MSG));
  const lists = ecs.calls.filter((c) => c[0] === 'listTasks').map((c) => c[1]);
  assert.deepEqual(lists, [
    { cluster: 'ci-runner', desiredStatus: 'RUNNING', nextToken: undefined },
    { cluster: 'ci-runner', desiredStatus: 'RUNNING', nextToken: '1' },
    { cluster: 'ci-runner', desiredStatus: 'STOPPED', nextToken: undefined },
  ]);
  for (const [, d] of ecs.calls.filter((c) => c[0] === 'describeTasks')) {
    assert.equal(d.cluster, 'ci-runner');
    assert.deepEqual(d.include, ['TAGS']);
  }
});

test('a task told to stop counts towards the Fargate budget until it is STOPPED', async () => {
  // 16 running + 8 told to stop but still deprovisioning = 24 of 24; the 8
  // already STOPPED no longer counts.
  const tasks = [fgSpot(16), { ...fgSpot(8), desired: 'STOPPED', last: 'DEPROVISIONING' },
    { ...fgSpot(8), desired: 'STOPPED', last: 'STOPPED' }];
  const s = setup({ ecs: fakeEcs({ tasks }) });
  await s.handler(sqsEvent({ ...FG_MSG, vcpus: 2 }));
  assert.ok(!ran(s.ecs));
  assert.equal(JSON.parse(s.logs.find((l) => l.includes('"deferred"'))).deferred, '24+2 of 24 fargate-spot vCPUs');
});

test('Fargate budgets sum mixed sizes across tasks; a job over the budget waits, logged in vCPUs', async () => {
  // 2 + 4 + 8 + 8 = 22 Fargate Spot vCPUs: a 2 fits exactly, a 4 doesn't.
  const tasks = [fgSpot(2), fgSpot(4), fgSpot(8), fgSpot(8), fg(8)];
  let s = setup({ ecs: fakeEcs({ tasks }) });
  await s.handler(sqsEvent({ ...FG_MSG, vcpus: 2 }));
  assert.ok(ran(s.ecs));
  s = setup({ ecs: fakeEcs({ tasks }) });
  assert.deepEqual(await s.handler(sqsEvent(FG_MSG)), { batchItemFailures: [] });
  assert.ok(!ran(s.ecs));
  assert.equal(s.sqs.length, 1);
  assert.equal(s.sqs[0].DelaySeconds, 60);
  assert.ok(!s.gh.keys().some((k) => k.includes('generate-jitconfig')), 'nothing is minted');
  assert.equal(JSON.parse(s.logs.find((l) => l.includes('"deferred"'))).deferred, '22+4 of 24 fargate-spot vCPUs');
});

test('each Fargate capacity has its own budget, and EC2 instances count towards neither', async () => {
  // Fargate On-Demand holds 8 of 8; Fargate Spot and EC2 Spot are free.
  const ecs = () => fakeEcs({ tasks: [fg(4), fg(4), fgSpot(16)] });
  let s = setup({ ecs: ecs() });
  await s.handler(sqsEvent({ ...FGOD_MSG, vcpus: 2 }));
  assert.ok(!ran(s.ecs));
  assert.equal(JSON.parse(s.logs.find((l) => l.includes('"deferred"'))).deferred, '8+2 of 8 fargate vCPUs');
  s = setup({ ecs: ecs() });
  await s.handler(sqsEvent({ ...FG_MSG, vcpus: 8 }));
  assert.ok(ran(s.ecs), '16+8 of 24 Fargate Spot');
  // 24 EC2 Spot vCPUs held: Fargate Spot doesn't see them, and EC2 doesn't see tasks.
  s = setup({ ec2: fakeEc2({ running: [spot(16), spot(8)] }) });
  await s.handler(sqsEvent(FG_MSG));
  assert.ok(ran(s.ecs));
  assert.deepEqual(s.ec2.calls, [], 'a Fargate job describes no instances');
  s = setup({ ecs: fakeEcs({ tasks: [fgSpot(16), fgSpot(8)] }) });
  await s.handler(sqsEvent(MSG));
  assert.ok(launched(s.ec2));
  assert.deepEqual(s.ecs.calls, [], 'an EC2 job lists no tasks');
});

test('the Fargate budgets come from the environment', async () => {
  let s = setup({ ecs: fakeEcs({ tasks: [fgSpot(2)] }), env: { ...ENV, FARGATE_SPOT_VCPU_CAP: '4' } });
  await s.handler(sqsEvent(FG_MSG));
  assert.ok(!ran(s.ecs));
  s = setup({ env: { ...ENV, FARGATE_VCPU_CAP: '16' } });
  await s.handler(sqsEvent({ ...FGOD_MSG, vcpus: 16 }));
  assert.ok(ran(s.ecs));
});

test('a failed RunTask removes the registration and fails the message, as a failed fleet does', async () => {
  const failed = { tasks: [], failures: [{ arn: 'x', reason: 'Capacity is unavailable at this time', detail: 'FARGATE_SPOT' }] };
  for (const run of [failed, Object.assign(new Error('AccessDeniedException: no'), { name: 'AccessDeniedException' })]) {
    const { handler, gh, logs } = setup({ ecs: fakeEcs({ run }) });
    assert.deepEqual(await handler(sqsEvent(FG_MSG)), { batchItemFailures: [{ itemIdentifier: 'm0' }] });
    assert.ok(gh.keys().includes('DELETE /orgs/zeroae/actions/runners/77'), 'the registration is removed');
    const err = JSON.parse(logs.find((l) => l.includes('"error"'))).error;
    assert.match(err, run === failed ? /^no task launched: Capacity is unavailable at this time: FARGATE_SPOT$/ : /AccessDenied/);
  }
});

// --- a queued job keeps its check (#51) ------------------------------------
// A launch's runner can go without taking the job (it idles out, or the job
// waits behind a concurrency group the first job holds). So each queued job
// checks again later, with its own message: a live runner tagged with the job
// is served and the check repeats; none means a launch.

test('a launch schedules its own check: its message, with the launch counted, five minutes on', async () => {
  const { handler, sqs } = setup();
  await handler(sqsEvent(MSG));
  assert.deepEqual(sqs, [checkLater(stamped(MSG))]);
});

test('a queued job whose launch produced no runner gets a new launch at its check', async () => {
  let t = T0;
  const ec2 = fakeEc2(); // the launch left no instance behind
  const { handler, sqs } = setup({ ec2, now: () => t });
  await handler(sqsEvent(MSG));
  assert.equal(fleets(ec2), 1);
  t = T0 + 15 * MIN; // a runner's idle exit later
  assert.deepEqual(await handler(sqsEvent(again(sqs, 0))), { batchItemFailures: [] });
  assert.equal(fleets(ec2), 2, 'launched again');
  assert.deepEqual(sqs[1], checkLater(stamped(MSG, 2, t)), 'and checks again');
});

test('a job held behind a concurrency group keeps its runner while it is up, and is launched again once that runner has gone', async () => {
  let t = T0;
  const running = [];
  const ec2 = fakeEc2({ running });
  const { handler, sqs, gh } = setup({ ec2, now: () => t });
  await handler(sqsEvent(MSG)); // the job is queued behind the held group
  assert.equal(fleets(ec2), 1);
  running.push({ job: MSG.job_id, capacity: 'spot', vcpus: 4, arch: 'x64', lifecycle: 'spot' }); // idle, group still held
  t = T0 + 5 * MIN;
  await handler(sqsEvent(again(sqs, 0)));
  assert.equal(fleets(ec2), 1, 'a live runner for the job is not replaced');
  assert.deepEqual(sqs[1], checkLater(stamped(MSG)), 'the check goes on');
  running[0].state = 'terminated'; // idled out before the group freed
  t = T0 + 20 * MIN;
  await handler(sqsEvent(again(sqs, 1)));
  assert.equal(fleets(ec2), 2, 'with no runner left, the job is launched again');
  // The group frees: the job is taken by that runner, so it is in progress,
  // and the next check drops the job and schedules nothing.
  gh.job.status = 'in_progress';
  await handler(sqsEvent(again(sqs, 2)));
  assert.equal(fleets(ec2), 2, 'not launched again');
  assert.equal(sqs.length, 3, 'and no further check');
});

// GitHub reports a cancelled job as status "completed" with conclusion
// "cancelled" (probed on zeroae/ci-runner, run 43221273888, 2026-11-20), so
// "completed" covers the cancelled case too.
test('a check for a job that has started, finished or was cancelled launches nothing and schedules no further check', async () => {
  for (const jobStatus of ['in_progress', 'completed']) {
    const ec2 = fakeEc2({ running: [{ job: MSG.job_id, capacity: 'spot', vcpus: 4, arch: 'x64', lifecycle: 'spot' }] });
    const { handler, sqs } = setup({ gh: fakeGitHub({ jobStatus }), ec2 });
    assert.deepEqual(await handler(sqsEvent(MSG)), { batchItemFailures: [] });
    assert.equal(fleets(ec2), 0, jobStatus);
    assert.deepEqual(sqs, [], jobStatus);
  }
});

test('two checks in a row launch one runner, not two', async () => {
  const running = [];
  const ec2 = fakeEc2({ running });
  const { handler, sqs } = setup({ ec2 });
  await handler(sqsEvent(MSG));
  running.push({ job: MSG.job_id, capacity: 'spot', vcpus: 4, arch: 'x64', lifecycle: 'spot' }); // its runner is up
  await handler(sqsEvent(MSG)); // a repeat delivery of the original
  await handler(sqsEvent(again(sqs, 0)));
  assert.equal(fleets(ec2), 1);
});

test('a check of a message from before the size labels launches the default shape, and checks again', async () => {
  const old = { ...MSG };
  delete old.vcpus;
  delete old.arch;
  let t = T0;
  const ec2 = fakeEc2();
  const { handler, sqs } = setup({ ec2, now: () => t });
  await handler(sqsEvent(old)); // no launch count: it launches at once
  t = T0 + 15 * MIN;
  await handler(sqsEvent(again(sqs, 0)));
  assert.equal(fleets(ec2), 2);
  assert.deepEqual(sqs[1], checkLater(stamped(old, 2, t)));
});

test('a Fargate job served by its own task is not launched again, and its check goes on', async () => {
  const ecs = fakeEcs({ tasks: [{ capacity: 'fargate-spot', vcpus: 4, job: FG_MSG.job_id }] });
  const { handler, sqs } = setup({ ecs });
  assert.deepEqual(await handler(sqsEvent(FG_MSG)), { batchItemFailures: [] });
  assert.equal(runTaskInput(ecs), undefined, 'no RunTask');
  assert.deepEqual(sqs, [checkLater({ ...FG_MSG, first_seen: T0, read: true })], 'marked read: it has had no launch (#60)');
});

// --- a swap: the job's runner took another job (#56, widened) --------------
// A runner registers with its job's labels, so only a job without a job label
// can take it. Busy on GitHub while its own job is still queued, it runs that
// other job, and serves this one no more: the job is launched again at once.

for (const kind of ['instance', 'task']) {
  const fargate = kind === 'task';
  const msg = fargate ? FG_MSG : MSG;
  const machines = (runner) => (fargate
    ? { ecs: fakeEcs({ tasks: [{ capacity: 'fargate-spot', vcpus: 4, job: msg.job_id, runner }] }) }
    : { ec2: fakeEc2({ running: [{ job: msg.job_id, capacity: 'spot', vcpus: 4, arch: 'x64', lifecycle: 'spot', runner }] }) });
  const a = fargate ? 'a task' : 'an instance';
  const launched = (m) => (fargate ? (runTaskInput(m.ecs) ? 1 : 0) : fleets(m.ec2));

  test(`${a} whose runner is busy while its job is still queued is a swap: the job is launched again at once`, async () => {
    const m = machines(77);
    const t = T0 + 5 * MIN; // well inside the relaunch gap
    const { handler, sqs, logs } = setup({ ...m, gh: fakeGitHub({ runners: { 77: { busy: true } } }), now: () => t });
    assert.deepEqual(await handler(sqsEvent(stamped(msg))), { batchItemFailures: [] });
    assert.equal(launched(m), 1, 'launched, though the gap has not passed');
    const id = fargate ? 'arn:aws:ecs:us-east-1:1:task/ci-runner/t0' : 'i-r0';
    assert.deepEqual(sqs, [checkLater({ ...stamped(msg, 2, t), swapped: [id] })], 'and checks again, the launch counted, the swap remembered');
    assert.deepEqual(JSON.parse(logs.find((l) => l.includes('"launched"'))).swapped, [id]);
  });

  test(`${a} whose runner is idle still serves its job`, async () => {
    const m = machines(77);
    const { handler, sqs } = setup({ ...m, gh: fakeGitHub({ runners: { 77: { busy: false } } }) });
    await handler(sqsEvent(stamped(msg)));
    assert.equal(launched(m), 0);
    assert.deepEqual(sqs, [checkLater(stamped(msg))]);
  });

  test(`${a} whose runner is busy because it just took its own job launches nothing`, async () => {
    const m = machines(77);
    const gh = fakeGitHub({ runners: { 77: () => { gh.job.status = 'in_progress'; return { busy: true }; } } });
    const { handler, sqs, logs } = setup({ ...m, gh });
    assert.deepEqual(await handler(sqsEvent(stamped(msg))), { batchItemFailures: [] });
    assert.equal(launched(m), 0);
    assert.deepEqual(sqs, [], 'the job has started: no further check');
    assert.match(logs.join('\n'), /"dropped":"in_progress"/);
  });
}

test('a swap waives the relaunch gap once: a later check that finds only the same busy machine waits it out', async () => {
  let t = T0;
  const running = [{ job: MSG.job_id, capacity: 'spot', vcpus: 4, arch: 'x64', lifecycle: 'spot', runner: 77 }];
  const ec2 = fakeEc2({ running });
  const { handler, sqs } = setup({ ec2, gh: fakeGitHub({ runners: { 77: { busy: true } } }), now: () => t });
  t = T0 + 5 * MIN;
  await handler(sqsEvent(stamped(MSG)));
  assert.equal(fleets(ec2), 1, 'the swap relaunches at once');
  // The new runner idles out (the job is held); the swapped one is still busy.
  t = T0 + 25 * MIN;
  await handler(sqsEvent(again(sqs, 0)));
  assert.equal(fleets(ec2), 1, 'too soon: 20 of the 30 minutes after the second launch');
  t = T0 + 35 * MIN;
  await handler(sqsEvent(again(sqs, 1)));
  assert.equal(fleets(ec2), 2, 'the gap passed');
});

test('a machine whose runner GitHub no longer has (404) still serves its job', async () => {
  const ec2 = fakeEc2({ running: [{ job: MSG.job_id, capacity: 'spot', vcpus: 4, arch: 'x64', lifecycle: 'spot', runner: 79 }] });
  const { handler, sqs, gh } = setup({ ec2 });
  await handler(sqsEvent(stamped(MSG)));
  assert.ok(gh.keys().includes('GET /orgs/zeroae/actions/runners/79'));
  assert.equal(fleets(ec2), 0);
  assert.deepEqual(sqs, [checkLater(stamped(MSG))]);
});

test('a job is served while any one of its runners is idle, though another is busy', async () => {
  const ec2 = fakeEc2({ running: [
    { job: MSG.job_id, capacity: 'spot', vcpus: 4, arch: 'x64', lifecycle: 'spot', runner: 77 },
    { job: MSG.job_id, capacity: 'spot', vcpus: 4, arch: 'x64', lifecycle: 'spot', runner: 78 },
  ] });
  const { handler, sqs } = setup({ ec2, gh: fakeGitHub({ runners: { 77: { busy: true }, 78: { busy: false } } }) });
  await handler(sqsEvent(stamped(MSG)));
  assert.equal(fleets(ec2), 0);
  assert.deepEqual(sqs, [checkLater(stamped(MSG))]);
});

// --- relaunches back off (#51, widened) ------------------------------------
// A job whose runners never take it (the repo left the group, labels nothing
// matches) is relaunched no sooner than 15 minutes after its last launch,
// doubling for each launch after that, up to 60 minutes.

test('a job whose runners never take it is relaunched with a growing gap: 15, then 30, then 60 minutes at most', async () => {
  let t = T0;
  const ec2 = fakeEc2(); // no runner ever stays up
  const { handler, sqs } = setup({ ec2, now: () => t });
  // Every check, too soon or not, must send the next one, or the job is lost.
  const checkAt = async (minutes) => {
    t = T0 + minutes * 60e3;
    const before = sqs.length;
    await handler(sqsEvent(again(sqs, sqs.length - 1)));
    assert.equal(sqs.length, before + 1, `the check at ${minutes} sends the next check`);
  };
  await handler(sqsEvent(MSG));
  assert.equal(fleets(ec2), 1, 'the first launch, at 0');
  await checkAt(5);
  assert.equal(fleets(ec2), 1, 'too soon at 5');
  assert.deepEqual(sqs.at(-1), checkLater(stamped(MSG)), 'a check too soon keeps the launch count and time');
  await checkAt(15);
  assert.equal(fleets(ec2), 2, 'the second launch, 15 minutes on');
  await checkAt(40);
  assert.equal(fleets(ec2), 2, 'too soon, 25 minutes after the second');
  await checkAt(45);
  assert.equal(fleets(ec2), 3, 'the third launch, 30 minutes after the second');
  await checkAt(100);
  assert.equal(fleets(ec2), 3, 'too soon, 55 minutes after the third');
  await checkAt(105);
  assert.equal(fleets(ec2), 4, 'the fourth launch, 60 minutes after the third');
  await checkAt(165);
  assert.equal(fleets(ec2), 5, 'the gap stays at 60 minutes');
});

// --- a job not readable yet (#60) ------------------------------------------
// GitHub sends workflow_job queued before the job can be read: GET
// /repos/{repo}/actions/jobs/{id} answers 404 for a second or two (2.6 s for
// one job, measured from the launcher's logs on 2026-11-24). A job never read
// yet waits for that, on a new delayed message, up to a bound; one read
// before (it has had a launch) and now 404 is gone, and dropped at once.

test('a job that reads 404 at first and queued later is launched, its check sent, and nothing dropped', async () => {
  let t = T0;
  const gh = fakeGitHub({ jobHttp: 404 });
  const ec2 = fakeEc2();
  const { handler, sqs, logs } = setup({ gh, ec2, now: () => t });
  assert.deepEqual(await handler(sqsEvent(MSG)), { batchItemFailures: [] });
  assert.equal(fleets(ec2), 0, 'nothing launched while the job reads 404');
  assert.equal(sqs.length, 1, 'the job is tried again');
  gh.job.http = 200; // GitHub can read it now
  t = T0 + 10e3;
  assert.deepEqual(await handler(sqsEvent(again(sqs, 0))), { batchItemFailures: [] });
  assert.equal(fleets(ec2), 1, 'launched');
  assert.deepEqual(sqs[1], checkLater(stamped(MSG, 1, t)), 'its check is sent, as any launched job\'s');
  assert.ok(!logs.some((l) => l.includes('"dropped"')), 'no dropped line');
});

test('waiting on a job not readable yet is a new message, 10 s on, not a failed receive, so it never reaches the dead-letter queue', async () => {
  const { handler, sqs, logs } = setup({ gh: fakeGitHub({ jobHttp: 404 }) });
  assert.deepEqual(await handler(sqsEvent(MSG)), { batchItemFailures: [] }, 'the original is consumed');
  assert.deepEqual(sqs, [{ QueueUrl: ENV.QUEUE_URL, MessageBody: JSON.stringify({ ...MSG, first_seen: T0, unreadable_since: T0 }), DelaySeconds: 10 }]);
  assert.deepEqual(logs.map((l) => JSON.parse(l)), [{ repo: 'zeroae/app', job_id: 555, retrying: 'job not readable yet', since: '2026-11-12T12:00:00.000Z' }]);
});

test('a job that keeps reading 404 is tried until 5 minutes from its first 404, then dropped, logged as never readable', async () => {
  let t = T0;
  const ec2 = fakeEc2();
  const { handler, sqs, logs } = setup({ gh: fakeGitHub({ jobHttp: 404 }), ec2, now: () => t });
  await handler(sqsEvent(MSG));
  for (let s = 10; s < 300; s += 10) {
    t = T0 + s * 1e3;
    assert.deepEqual(await handler(sqsEvent(again(sqs, sqs.length - 1))), { batchItemFailures: [] });
  }
  assert.equal(sqs.length, 30, 'tried every 10 s for 5 minutes');
  assert.equal(JSON.parse(sqs.at(-1).MessageBody).unreadable_since, T0, 'the bound runs from the first 404, across the messages');
  t = T0 + 300e3;
  assert.deepEqual(await handler(sqsEvent(again(sqs, sqs.length - 1))), { batchItemFailures: [] });
  assert.equal(sqs.length, 30, 'not tried again');
  assert.equal(fleets(ec2), 0);
  assert.deepEqual(JSON.parse(logs.at(-1)), { repo: 'zeroae/app', job_id: 555, dropped: 'job not found', never_readable_s: 300 });
});

// A job read once is never "not readable yet" again, though it has had no
// launch: a budget deferral, or a check of a job served by another delivery's
// runner, re-sends it marked read.
test('a job read and then deferred for budget is dropped at once if it then reads 404; the deferral leaves out unreadable_since', async () => {
  let t = T0;
  const gh = fakeGitHub({ jobHttp: 404 });
  const ec2 = fakeEc2({ running: [spot(16), spot(8)] }); // the Spot budget is full
  const { handler, sqs, logs } = setup({ gh, ec2, now: () => t });
  await handler(sqsEvent(MSG)); // not readable yet
  gh.job.http = 200;
  t = T0 + 10e3;
  await handler(sqsEvent(again(sqs, 0)));
  assert.deepEqual(sqs[1], { QueueUrl: ENV.QUEUE_URL, MessageBody: JSON.stringify({ ...MSG, first_seen: T0, read: true }), DelaySeconds: 60 }, 'deferred, marked read');
  gh.job.http = 404; // the run is deleted while it waits
  t = T0 + 70e3;
  assert.deepEqual(await handler(sqsEvent(again(sqs, 1))), { batchItemFailures: [] });
  assert.equal(sqs.length, 2, 'no retry and no check');
  assert.deepEqual(JSON.parse(logs.at(-1)), { repo: 'zeroae/app', job_id: 555, dropped: 'job not found' });
  assert.equal(fleets(ec2), 0);
});

test('a job whose runner is busy, read again after the swap and gone (404), is dropped at once', async () => {
  const ec2 = fakeEc2({ running: [{ job: MSG.job_id, capacity: 'spot', vcpus: 4, arch: 'x64', lifecycle: 'spot', runner: 77 }] });
  const gh = fakeGitHub({ runners: { 77: () => { gh.job.http = 404; return { busy: true }; } } });
  const { handler, sqs, logs } = setup({ gh, ec2 });
  assert.deepEqual(await handler(sqsEvent(MSG)), { batchItemFailures: [] });
  assert.equal(fleets(ec2), 0);
  assert.deepEqual(sqs, [], 'no retry and no check');
  assert.deepEqual(JSON.parse(logs.at(-1)), { repo: 'zeroae/app', job_id: 555, dropped: 'job not found' });
});

test('a job GitHub never takes off the queue is given up 25 hours after its first message, however many followed', async () => {
  let t = T0;
  const { handler, sqs, logs, ec2 } = setup({ now: () => t, ec2: fakeEc2({ running: [{ capacity: 'ci-spot', vcpus: 24 }] }) });
  await handler(sqsEvent(MSG));
  t = T0 + 25 * 3600e3 - 1;
  await handler(sqsEvent(again(sqs, 0)));
  assert.equal(sqs.length, 2, 'still re-sent just inside the bound');
  assert.equal(again(sqs, 1).first_seen, T0, 'the bound runs from the first message');
  t = T0 + 25 * 3600e3;
  assert.deepEqual(await handler(sqsEvent(again(sqs, 1))), { batchItemFailures: [] });
  assert.equal(sqs.length, 2, 'not sent again');
  assert.deepEqual(JSON.parse(logs.at(-1)), { repo: 'zeroae/app', job_id: 555, dropped: 'queued too long', queued_h: 25 });
  assert.ok(!ec2.calls.some(([c]) => c === 'createFleet'));
});
