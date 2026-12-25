'use strict';
// Service jobs (functions/services.js), through the launcher's handler. GitHub
// and AWS are fakes; the patched runner is a small script, published in the fake
// bucket as a version is (./patched-runner.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const { archive, jitConfig } = require('./patched-runner.js');
const launcher = require('../functions/launcher.js');
const { createServices } = require('../functions/services.js');
const sweeper = require('../functions/sweeper.js');
const notifier = require('../functions/notifier.js');

const T0 = Date.parse('2026-12-24T12:00:00Z');
const PEM = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
const ENV = {
  GITHUB_ORG: 'zeroae', RUNNER_GROUP: 'ci-runner', STACK_NAME: 'ci-runner',
  LAUNCH_TEMPLATE_ID: 'lt-0abc', ARM64_LAUNCH_TEMPLATE_ID: 'lt-0arm', SUBNET_IDS: 'subnet-a,subnet-b,subnet-c',
  QUEUE_URL: 'https://sqs.example/jobs', SPOT_VCPU_CAP: '24', ONDEMAND_VCPU_CAP: '8', FARGATE_SPOT_VCPU_CAP: '24', FARGATE_VCPU_CAP: '8',
  CLUSTER: 'ci-runner', TASK_DEFINITION: 'arn:runner:3', ARM64_TASK_DEFINITION: 'arn:runner-arm64:3',
  SECURITY_GROUP_ID: 'sg-0run', SUBNET_AZ_IDS: 'use1-az1,use1-az2,use1-az4',
  RUNNER_IMAGE: '1.dkr.ecr.us-east-1.amazonaws.com/ci-runner:latest', RUNNER_LOG_GROUP: '/ecs/ci-runner-runner',
  EXECUTION_ROLE_ARN: 'arn:aws:iam::1:role/PowerUserPB-ci-runner-runner-exec',
  PATH: `${process.env.PATH}:/launcher`,
};
const NAME = 'ci-runner-20261224120000-555';
const STACK = 'ci-runner-job-20261224120000-555';
const TASK = 'arn:aws:ecs:us-east-1:1:task/ci-runner/new1';
const VERSION = '2.339.1-0123456789ab';
const redis = { id: 'cache', image: 'redis', ports: ['6379'], settings: [] };
const MSG = {
  repo: 'zeroae/app', job_id: 555, run_id: 444, head_sha: 'abc123', job_name: 'build (x64, a)', services: true,
  label: 'ci-fargate-spot', vcpus: 4, arch: 'x64', labels: ['self-hosted', 'ci-fargate-spot', 'ci-cpu-4', 'x64', 'ci-services', 'ci-job-444-1-build-0'], installation_id: 181,
};

// `plan` is what the patched runner does, `watch` how many reads after the
// launch show no started step, `stack` the states the job stack goes through,
// `task` what ECS says of the job's task, `jobNow` and `jobLater` what GitHub
// says of the job once it is given to the runner and once its task is launched.
// The launcher's time runs out as soon as the task is launched if `outOfTime`,
// and a report that the job failed never reaches GitHub if `lost`. The job
// reaches a runner still waiting for it with the launcher's read number
// `arrives.on` of it from GitHub, if it does, which shows it from read number
// `arrives.shown`; reads fail while `unreadable` has their number. `canary` is
// the stack's canary repo, and `meanwhile` runs while the job stack is made.
function setup({ plan = {}, watch = 0, stack = ['CREATE_IN_PROGRESS', 'CREATE_COMPLETE'], tasks = [], task = { lastStatus: 'RUNNING', desiredStatus: 'RUNNING' }, jobNow, jobLater, run, jitFails, timed, arrives, unreadable = [], outOfTime, lost, canary = '', meanwhile = () => {} } = {}) {
  const env = { ...ENV, CANARY_REPO: canary };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'services-'));
  const seen = path.join(tmp, 'seen');
  if (arrives) plan = { ...plan, unassigned: path.join(tmp, 'arrived') };
  const saw = () => (fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split('\n') : []);
  const calls = [];
  const logs = [];
  const sent = [];
  const objects = { live: `${VERSION}\n`, [`versions/${VERSION}/launcher.tar.gz`]: archive };
  const job = { status: 'queued', steps: [] };
  let clock = T0;
  let reads = 0;
  const call = (op, input) => { calls.push([op, input]); };
  const of = (op) => calls.filter(([o]) => o === op).map(([, i]) => i);
  const fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${new URL(url).pathname}`;
    const res = (status, json) => ({ ok: status < 300, status, json: async () => json });
    call(key, init.body && JSON.parse(init.body));
    if (key.endsWith('/access_tokens')) return res(201, { token: 't', expires_at: new Date(T0 + 3600e3).toISOString() });
    if (key.endsWith('/runner-groups')) return res(200, { runner_groups: [{ id: 3, name: 'ci-runner' }] });
    if (key.endsWith('/generate-jitconfig')) {
      if (jitFails) return res(500, { message: 'nope' });
      if (!plan.unassigned && (!plan.dies || jobNow)) Object.assign(job, { status: 'in_progress', runner_id: 77 }, jobNow);
      return res(201, { runner: { id: 77 }, encoded_jit_config: jitConfig({ ...plan, seen }) });
    }
    if (/^GET \/repos\/zeroae\/[\w-]+\/actions\/jobs\/555$/.test(key)) {
      if (fs.existsSync(seen)) {
        reads++;
        if (unreadable.includes(reads)) return res(502, { message: 'Bad Gateway' });
        if (arrives && reads === arrives.on) {
          fs.writeFileSync(plan.unassigned, '');
          await held();
        }
        if (arrives && reads === arrives.shown) Object.assign(job, { status: 'in_progress', runner_id: 77 }, jobNow);
      }
      if (saw().includes('cancelled')) Object.assign(job, { status: 'completed', conclusion: 'cancelled' });
      if (saw().some((l) => l.startsWith('failed ')) && !lost && job.runner_id === 77) Object.assign(job, { status: 'completed', conclusion: 'failure' });
      if (of('runTask').length) Object.assign(job, jobLater);
      if (of('runTask').length && !run && job.status === 'in_progress' && watch-- <= 0 && !job.steps.length) {
        fs.appendFileSync(seen, 'first step\n');
        job.steps.push({ name: 'Set up job', started_at: '2026-12-24T12:00:50Z' });
      }
      return res(200, { id: 555, ...job });
    }
    if (key === 'DELETE /orgs/zeroae/actions/runners/77') return res(204, null);
    throw new Error('unexpected ' + key);
  };
  const ecs = {
    runTask: async (i) => { call('runTask', i); return run || { tasks: [{ taskArn: TASK }], failures: [] }; },
    listTasks: async (i) => ({ taskArns: tasks.filter((t) => t.desiredStatus === i.desiredStatus).map((t) => t.taskArn) }),
    describeTasks: async (i) => {
      if (task instanceof Error) throw task;
      return { tasks: [...tasks, ...(task ? [{ taskArn: TASK, ...task }] : [])].filter((t) => i.tasks.includes(t.taskArn)) };
    },
  };
  // A patched runner that is cancelled or dies while it holds the job has done
  // so by the time the stack is made, however slowly this machine starts it.
  const alive = () => { try { return process.kill(JSON.parse(saw()[0].slice('started '.length)).pid, 0); } catch { return false; } };
  const gone = async () => {
    while (alive()) await new Promise((resolve) => { setTimeout(resolve, 5); });
  };
  // The patched runner holds the job it was given.
  const held = async () => {
    const { env } = JSON.parse(saw()[0].slice('started '.length));
    while (alive() && !fs.existsSync(path.join(env.CI_HANDOFF_DIR, 'ready'))) await new Promise((resolve) => { setTimeout(resolve, 5); });
  };
  const states = [...stack];
  const launchServiceJob = createServices({
    s3: {
      get: async (key) => { call('s3.get', key); 
        // As the SDK names S3's answers.
        if (!(key in objects)) throw Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
        if (objects[key] instanceof Error) throw objects[key];
        return Buffer.from(objects[key]);
      },
      link: async (key, seconds) => `https://signed.example/${key}?for=${seconds}`,
    },
    cloudformation: {
      createStack: async (i) => { call('createStack', i); meanwhile(objects); if (stack[0] instanceof Error) throw stack[0]; return {}; },
      describeStacks: async (i) => {
        if (plan.cancelled === true || plan.crashes === true) await gone();
        return { Stacks: [{ StackName: i.StackName, StackStatus: states.length > 1 ? states.shift() : states[0],
          Outputs: [{ OutputKey: 'Secret', OutputValue: 'arn:secret' }, { OutputKey: 'TaskDefinition', OutputValue: 'arn:job-task:1' }] }] };
      },
      // Newest first, as CloudFormation answers.
      describeStackEvents: async (i) => ({ StackEvents: [
        { LogicalResourceId: i.StackName, ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: 'The following resource(s) failed to create' },
        { LogicalResourceId: 'Secret', ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: 'Resource creation cancelled' },
        { LogicalResourceId: 'TaskDefinition', ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: 'too many containers' },
        { LogicalResourceId: 'TaskDefinition', ResourceStatus: 'CREATE_IN_PROGRESS' },
      ] }),
    },
    jobSecret: { put: async (i) => { call('putSecret', i); } },
    ecs, env, tmp,
    // A wait takes a moment. If the test needs time to pass, it takes none and the
    // clock moves on, but not while the patched runner has something to do.
    now: () => (timed ? clock : Date.now()),
    sleep: (ms) => new Promise((resolve) => {
      if (!timed || !fs.existsSync(seen) || (arrives && fs.existsSync(plan.unassigned))) return setTimeout(resolve, 5);
      clock += ms;
      return setImmediate(resolve);
    }),
  });
  const handler = launcher.createHandler({
    secret: { get: async () => ({ app_id: 42, private_key: PEM }) },
    fetch, ecs, launchServiceJob, env, now: () => T0, log: (l) => logs.push(JSON.parse(l)),
    ec2: {
      describeInstances: async () => ({ Reservations: [] }),
      createLaunchTemplateVersion: async () => ({ LaunchTemplateVersion: { VersionNumber: 9 } }),
      createFleet: async (i) => { call('createFleet', i); return { Instances: [{ InstanceIds: ['i-0123'] }] }; },
      deleteLaunchTemplateVersions: async () => ({}),
    },
    sqs: {
      sendMessage: async (i) => { sent.push({ ...JSON.parse(i.MessageBody), delay: i.DelaySeconds }); },
      changeMessageVisibility: async (i) => { call('visibility', i); },
    },
  });
  const deliver = async (m = {}) => {
    const r = await handler({ Records: [{ messageId: 'm0', receiptHandle: 'r0', body: JSON.stringify({ ...MSG, ...m }) }] }, { getRemainingTimeInMillis: () => (outOfTime && of('runTask').length ? 1e3 : 450e3) });
    return r.batchItemFailures.length;
  };
  const template = () => JSON.parse(of('createStack')[0].TemplateBody);
  return {
    deliver, calls, of, logs, sent, objects, saw, template, job, tmp,
    // Delivers one more job to this copy of the launcher; answers the version it ran on.
    next: async (m) => {
      Object.assign(job, { status: 'queued', steps: [], conclusion: undefined, runner_id: undefined });
      fs.rmSync(seen, { force: true });
      logs.length = 0;
      const failures = await deliver(m);
      return failures ? logs.at(-1).error : logs[0].version;
    },
    fetched: () => of('s3.get').filter((k) => k.startsWith('versions/')).map((k) => k.split('/')[1]),
    unpacked: () => fs.readdirSync(path.join(tmp, 'ci-runner-services')).sort(),
    runners: () => fs.readdirSync(path.join(tmp, 'ci-runner-services')).filter((d) => d.startsWith('job-')),
    definition: () => template().Resources.TaskDefinition.Properties,
    failed: () => (saw().find((l) => l.startsWith('failed ')) || '').slice(7),
  };
}

const container = (definition, name) => definition.ContainerDefinitions.find((c) => c.Name === name);

for (const [label, provider] of [['ci-fargate-spot', 'FARGATE_SPOT'], ['ci-fargate', 'FARGATE']]) {
  test(`a service job on ${label} runs in one task with its services, from its own stack`, async () => {
    const t = setup({ plan: { report: { services: [redis] } } });
    assert.equal(await t.deliver({ label }), 0);
    const [run] = t.of('runTask');
    assert.equal(run.taskDefinition, 'arn:job-task:1');
    assert.deepEqual(run.capacityProviderStrategy, [{ capacityProvider: provider, weight: 1 }]);
    assert.deepEqual(t.definition().ContainerDefinitions.map((c) => [c.Name, c.Essential, c.Image]), [
      ['runner', true, ENV.RUNNER_IMAGE], ['cache', false, 'redis'],
    ]);
    assert.deepEqual(t.logs, [
      { repo: 'zeroae/app', job_id: 555, handoff: 'taken over', task: TASK, version: VERSION },
      { repo: 'zeroae/app', job_id: 555, launched: TASK, runner: NAME, label, vcpus: 4, arch: 'x64' },
    ]);
  });
}

test('the task is an ordinary one but for its definition and command: same tags, network, size, disk and environment', async () => {
  const service = setup({ plan: { report: { services: [redis] } } });
  await service.deliver();
  const ordinary = setup();
  await ordinary.deliver({ services: undefined });
  assert.deepEqual(ordinary.of('createStack'), []);
  const [a] = service.of('runTask');
  const [b] = ordinary.of('runTask');
  assert.equal(a.startedBy, STACK);
  delete a.startedBy;
  delete a.taskDefinition;
  delete b.taskDefinition;
  assert.deepEqual(b.overrides.containerOverrides[0].command.slice(0, 2), ['./run.sh', '--jitconfig']);
  delete b.overrides.containerOverrides[0].command;
  assert.deepEqual(a, b);
  assert.deepEqual(a.overrides.containerOverrides[0].environment, [{ name: 'CI_RUNNER_VCPUS', value: '4' }, { name: 'MAKEFLAGS', value: '-j4' }]);
  const d = service.definition();
  assert.deepEqual([d.Cpu, d.Memory], [a.overrides.cpu, a.overrides.memory]);
  const template = fs.readFileSync(path.join(__dirname, '..', 'template.yaml'), 'utf8');
  assert.match(template, new RegExp(`EphemeralStorage: \\{ SizeInGiB: ${d.EphemeralStorage.SizeInGiB} \\}`));
});

test('no container of the task has an AWS role, and only the runner gets the secret, as its first process', async () => {
  const t = setup({ plan: { report: { services: [redis, { id: 'web', image: 'ghcr.io/x/y:1', ports: ['80:80'], settings: [] }] } } });
  await t.deliver();
  const d = t.definition();
  assert.ok(!('TaskRoleArn' in d), 'no task role: a job finds no AWS credentials');
  assert.equal(d.ExecutionRoleArn, ENV.EXECUTION_ROLE_ARN);
  assert.deepEqual(container(d, 'runner').Secrets, [{ Name: 'WORKER_BOOTSTRAP', ValueFrom: { Ref: 'Secret' } }]);
  // An init process, or a shell that stayed, would keep it in /proc.
  assert.ok(!('LinuxParameters' in container(d, 'runner')));
  assert.match(container(d, 'runner').EntryPoint.at(-1), /\nexec handoff\/start\.py$/);
  for (const id of ['cache', 'web']) {
    assert.deepEqual(Object.keys(container(d, id)).sort(), ['Essential', 'Image', 'LogConfiguration', 'Name'], id);
    assert.equal(container(d, id).LogConfiguration.Options['awslogs-group'], '/ecs/ci-runner-runner');
  }
});

test('the job stack is named after the main stack, its tags name both, and nothing secret is in its template', async () => {
  const t = setup({ plan: { report: { services: [redis] }, job: '{"token":"job-token"}' } });
  await t.deliver();
  const [stack] = t.of('createStack');
  assert.equal(stack.StackName, STACK);
  assert.deepEqual(Object.fromEntries(stack.Tags.map((x) => [x.Key, x.Value])), {
    'ci-runner:stack': 'ci-runner', 'ci-runner:runner': NAME, 'ci-runner:repo': 'zeroae/app', 'ci-runner:job-id': '555', 'ci-runner:run-id': '444',
  });
  assert.equal(stack.OnFailure, 'DO_NOTHING', 'only the sweeper deletes a job stack');
  const { Secret } = t.template().Resources;
  assert.deepEqual(Object.keys(Secret.Properties).sort(), ['Name', 'Tags'], 'created empty');
  assert.equal(Secret.Properties.Name, STACK);
  assert.equal(t.definition().Family, STACK);
  assert.doesNotMatch(stack.TemplateBody, /job-token|content of|signed\.example/);
  // Written after the stack exists, before the task starts.
  const ops = t.calls.map(([op]) => op).filter((op) => ['createStack', 'putSecret', 'runTask'].includes(op));
  assert.deepEqual(ops, ['createStack', 'putSecret', 'runTask']);
  const [put] = t.of('putSecret');
  assert.equal(put.SecretId, 'arn:secret');
  const secret = JSON.parse(gunzipSync(Buffer.from(put.SecretString, 'base64')));
  assert.equal(secret.job, '{"token":"job-token"}');
  assert.equal(Buffer.from(secret['.credentials_rsaparams'], 'base64').toString(), 'content of .credentials_rsaparams');
});

// Which version of the patched runner a job gets.
const [V1, V2, V3] = [VERSION, '2.340.0-ba9876543210', '2.341.0-00112233aabb'];
const published = (t) => { for (const v of [V1, V2, V3]) t.objects[`versions/${v}/launcher.tar.gz`] = archive; return t; };
const CANARY = { repo: 'zeroae/canary' };

test('a job uses one version from the launcher to its task, though the pointer changes while it starts', async () => {
  const t = published(setup({ plan: { report: { services: [redis] } }, meanwhile: (objects) => { objects.live = `${V2}\n`; } }));
  assert.equal(await t.next(), V1);
  assert.deepEqual(t.fetched(), [V1]);
  const { archive: link } = JSON.parse(gunzipSync(Buffer.from(t.of('putSecret')[0].SecretString, 'base64')));
  assert.equal(link, `https://signed.example/versions/${V1}/task.tar.gz?for=900`);
  assert.equal(container(t.definition(), 'runner').Environment.find((e) => e.Name === 'CI_RUNNER_VERSION').Value, V1);
});

test('the next job of the same launcher copy gets the version that is live by then, and a version is fetched once', async () => {
  const t = published(setup());
  assert.equal(await t.next(), V1);
  assert.equal(await t.next(), V1);
  assert.deepEqual(t.fetched(), [V1]);
  t.objects.live = `${V2}\n`;
  assert.equal(await t.next(), V2);
  assert.deepEqual(t.fetched(), [V1, V2]);
});

test('only the canary repo\'s jobs get the candidate, and the live version when there is none', async () => {
  const t = published(setup({ canary: 'canary' }));
  assert.equal(await t.next(CANARY), V1);
  t.objects.candidate = `${V2}\n`;
  assert.equal(await t.next(CANARY), V2);
  assert.equal(await t.next(), V1);
  assert.equal(await t.next({ repo: 'zeroae/canary-two' }), V1);
  delete t.objects.candidate;
  assert.equal(await t.next(CANARY), V1);
  assert.deepEqual(t.fetched(), [V1, V2], 'each fetched once');
});

test('without a canary repo no job looks at the candidate', async () => {
  const t = published(setup());
  t.objects.candidate = `${V2}\n`;
  assert.equal(await t.next(CANARY), V1);
  assert.ok(!t.of('s3.get').includes('candidate'));
});

test('a candidate that can\'t be read fails the canary repo\'s launch, which is retried, and no other repo\'s', async () => {
  const t = published(setup({ canary: 'canary' }));
  t.objects.candidate = Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
  assert.equal(await t.next(CANARY), 'the candidate can\'t be read: Access Denied');
  assert.equal(t.of('runTask').length, 0);
  assert.equal(await t.next(), V1);
});

test('a launcher copy keeps only the versions that the pointers name', async () => {
  const t = published(setup({ canary: 'canary' }));
  // What a copy that was cut off left in the same place.
  fs.mkdirSync(path.join(t.tmp, 'ci-runner-services', 'job-left'), { recursive: true });
  t.objects.candidate = V2;
  await t.next();
  await t.next(CANARY);
  assert.deepEqual(t.unpacked(), [V1, V2]);
  t.objects.candidate = V3;
  await t.next(CANARY);
  assert.deepEqual(t.unpacked(), [V1, V3]);
  // V3 passes: it goes live, and there is no candidate any more.
  t.objects.live = V3;
  delete t.objects.candidate;
  assert.equal(await t.next(CANARY), V3);
  assert.deepEqual(t.unpacked(), [V3]);
  assert.deepEqual(t.fetched(), [V1, V2, V3]);
});

test('an ordinary job never fetches the patched runner, on EC2 even with the service label', async () => {
  const t = setup();
  await t.deliver({ services: undefined });
  assert.equal(t.of('runTask').length, 1);
  for (const label of ['ci-spot', 'ci-ondemand']) {
    const e = setup();
    assert.equal(await e.deliver({ label }), 0);
    assert.equal(e.of('createFleet').length, 1);
    assert.deepEqual(e.of('s3.get'), []);
  }
  assert.deepEqual(t.of('s3.get'), []);
});

test('the patched runner finds no AWS credentials in its environment, and its private folder is removed', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 's', AWS_SESSION_TOKEN: 't' });
  const t = setup({ plan: { report: { services: [redis] } } });
  try { await t.deliver(); } finally { process.env = saved; }
  const started = JSON.parse(t.saw()[0].slice('started '.length));
  assert.deepEqual(started.argv, ['run', '--jitconfig']);
  assert.deepEqual(Object.keys(started.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').sort(), ['CI_HANDOFF_DIR', 'DOTNET_SYSTEM_GLOBALIZATION_INVARIANT', 'HOME', 'PATH', 'TMPDIR']);
  assert.equal(started.env.PATH, ENV.PATH);
  assert.equal(started.mode, 0o700);
  assert.ok(!fs.existsSync(started.root));
});

test('the patched runner holds the job until a step has started on it', async () => {
  const t = setup({ plan: { report: { services: [redis] } }, watch: 5 });
  await t.deliver();
  // A busy machine's runner may notice the release after GitHub shows the step.
  const seen = t.saw().slice(1);
  assert.deepEqual([...seen].sort(), ['done', 'first step', 'release']);
  assert.equal(seen.at(-1), 'done');
});

test('a job that declares no services, or whose services are all empty, runs with none', async () => {
  const t = setup();
  assert.equal(await t.deliver(), 0);
  assert.deepEqual(t.definition().ContainerDefinitions.map((c) => c.Name), ['runner']);
  assert.equal(t.of('runTask').length, 1);
});

test('images from any registry, with or without a tag, and both forms of a port are taken as declared', async () => {
  const images = ['redis', 'redis:7-alpine', 'ghcr.io/org/app', 'quay.io/a/b:1.2_3', 'public.ecr.aws/docker/library/redis:7', 'localhost:5000/x', `redis@sha256:${'a'.repeat(64)}`];
  const services = images.map((image, i) => ({ id: `s-${i}_x`, image, ports: [i % 2 ? `${6000 + i}` : `${6000 + i}:${6000 + i}`], settings: [] }));
  const t = setup({ plan: { report: { services } } });
  await t.deliver();
  assert.deepEqual(t.definition().ContainerDefinitions.slice(1).map((c) => c.Image), images);
  assert.deepEqual(JSON.parse(container(t.definition(), 'runner').Environment.find((e) => e.Name === 'SERVICE_LAYOUT').Value), services.map(({ settings, ...s }) => s));
});

// A job that can't run with its services: what it is failed with on GitHub.
const cant = (why) => `This job can't run with its services on a Fargate capacity: ${why}. Use ci-spot or ci-ondemand instead.`;
const REFUSED = [
  ...['env', 'options', 'volumes', 'command', 'entrypoint', 'credentials'].map((setting) => [
    `${setting}:`, { report: { services: [redis, { ...redis, id: 'db', ports: [], settings: [setting] }] } }, cant(`the service db sets ${setting}`),
  ]),
  ['several settings', { report: { services: [{ ...redis, settings: ['env', 'options'] }] } }, cant('the service cache sets env, options')],
  ['a setting nobody knows yet', { report: { services: [{ ...redis, settings: ['gpus'] }] } }, cant('the service cache sets gpus')],
  // A newer patched runner may report one in a field of its own.
  ['a setting reported in a new way', { report: { services: [{ ...redis, health: { cmd: 's3cret' } }] } }, cant('the service cache sets health')],
  ['a different port', { report: { services: [{ ...redis, ports: ['6380:6379'] }] } }, cant('the service cache sets ports with two different numbers')],
  ['UDP', { report: { services: [{ ...redis, id: 'dns', ports: ['53:53/udp'] }] } }, cant('the service dns sets ports with UDP')],
  ['a port out of range', { report: { services: [{ ...redis, ports: ['70000'] }] } }, cant('the service cache sets ports that are not like 6379 or 6379:6379')],
  ['two services on one port', { report: { services: [redis, { ...redis, id: 'other', ports: ['6379:6379'] }] } }, cant('the services cache and other use the same port')],
  ['a service named as our own container', { report: { services: [{ ...redis, id: 'runner' }] } }, cant('a service can\'t be named runner')],
  // CloudFormation would resolve it, with the launcher's rights.
  ['a CloudFormation reference as an image', { report: { services: [{ ...redis, image: '{{resolve:secretsmanager:ci-runner/github-app}}' }] } }, cant('the image of the service cache is not a valid name')],
  ['container:', { report: { container: true } }, cant('container: needs Docker')],
  ['arm64', { report: { services: [redis] } }, cant('ci-services is not supported on arm64 yet'), { arch: 'arm64' }],
  ['services that don\'t evaluate', { report: { error: 'Unrecognized function' } }, 'GitHub could not evaluate this job\'s services: Unrecognized function'],
  ['a job too large for the secret', { job: crypto.randomBytes(60000).toString('base64') }, /^This job's secret is too large to hand over: \d{5,} bytes, compressed, of at most 65,536\. Use ci-spot or ci-ondemand instead\.$/],
];
// Together, since each mostly waits for its patched runner to start.
test('a job that can\'t run with its services is failed on GitHub, gets no stack and no task, and is not retried', { concurrency: 8 }, (all) => Promise.all(
  REFUSED.map(([what, plan, why, message = {}]) => all.test(what, async () => {
    const t = setup({ plan });
    assert.equal(await t.deliver(message), 0);
    if (why instanceof RegExp) assert.match(t.failed(), why); else assert.equal(t.failed(), why);
    assert.deepEqual([t.of('createStack'), t.of('runTask'), t.sent], [[], [], []]);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: t.failed(), version: VERSION }]);
    assert.deepEqual(t.runners(), []);
  })),
));

test('a job stack that can\'t be made, or a task that ECS refuses, fails the accepted job with the reason', async () => {
  for (const [given, why] of [
    [{ stack: [new Error('Rate exceeded')] }, /Rate exceeded/],
    [{ stack: ['CREATE_IN_PROGRESS', 'CREATE_FAILED'] }, /too many containers/],
    [{ run: { tasks: [], failures: [{ reason: 'Capacity is unavailable', detail: 'x64' }, { reason: 'Capacity is unavailable', detail: 'x64' }] } }, /^no task launched: Capacity is unavailable: x64$/],
  ]) {
    const t = setup({ plan: { report: { services: [redis] } }, ...given });
    assert.equal(await t.deliver(), 0);
    assert.match(t.failed(), why);
    assert.deepEqual(t.sent, []);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: t.failed(), version: VERSION }]);
  }
});

// ECS's words for a task that ends, once it has stopped or is about to.
const PULL = 'CannotPullContainerError: failed to resolve ref docker.io/library/rediss:latest: not found';
for (const [what, task, why] of [
  ['can\'t start, for a wrong image name', { desiredStatus: 'STOPPED', lastStatus: 'PENDING', stopCode: 'TaskFailedToStart', stoppedReason: PULL, containers: [{ name: 'cache', reason: PULL }, { name: 'runner' }] },
    `The job's task ended before its first step: ${PULL}`],
  ['finds no capacity', { desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'TaskFailedToStart', stoppedReason: 'Capacity is unavailable at this time.' },
    'The job\'s task ended before its first step: Capacity is unavailable at this time.'],
  ['stops with its runner', { desiredStatus: 'STOPPED', lastStatus: 'DEPROVISIONING', stopCode: 'EssentialContainerExited', stoppedReason: 'Essential container in task exited', containers: [{ name: 'cache', exitCode: 137, reason: 'OutOfMemoryError: container killed' }, { name: 'runner', exitCode: 22 }] },
    'The job\'s task ended before its first step: Essential container in task exited; cache: OutOfMemoryError: container killed; the runner exited with code 22'],
]) {
  test(`a task that ${what} before the job's first step fails the job straight away with ECS's reason`, async () => {
    const t = setup({ plan: { report: { services: [redis] } }, watch: Infinity, task });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.failed(), why);
    assert.deepEqual(t.saw().slice(1), ['release', `failed ${why}`]);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why, task: TASK, version: VERSION }]);
    assert.deepEqual(t.sent, [], 'GitHub never queues it again');
  });
}

test('a task that is still up, or that ECS doesn\'t show, or whose job has started, never fails the job', async () => {
  for (const [task, watch] of [
    // A Spot reclaim's 2-minute warning: the runner still runs.
    [{ desiredStatus: 'STOPPED', lastStatus: 'RUNNING', stopCode: 'SpotInterruption' }, 3],
    [null, 3],
    [new Error('Rate exceeded'), 3],
    // A job as short as the time between two looks.
    [{ desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'EssentialContainerExited' }, 0],
  ]) {
    const t = setup({ plan: { report: { services: [redis] } }, task, watch });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.failed(), '');
    assert.equal(t.logs[0].handoff, 'taken over');
  }
});

test('a job cancelled before the launch gets no task, and the log says so', async () => {
  for (const given of [
    // Told to the patched runner, which reports it.
    { plan: { cancelled: true } },
    // Ended on GitHub before the patched runner knew.
    { jobNow: { status: 'completed', conclusion: 'cancelled' } },
    // While its stack was being made, which then failed.
    { plan: { cancelled: true }, stack: ['CREATE_FAILED'] },
  ]) {
    const t = setup(given);
    assert.equal(await t.deliver(), 0);
    assert.deepEqual([t.of('runTask'), t.sent, t.failed()], [[], [], '']);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'cancelled', version: VERSION }]);
  }
});

test('a job cancelled while it is handed over is not failed, and the log says so', async () => {
  for (const given of [
    { plan: { cancelled: 'released' }, watch: Infinity },
    // Told to the task's runner, which ends without a step of the job's own.
    { jobLater: { status: 'completed', conclusion: 'cancelled', steps: [{ name: 'Set up job', started_at: '2026-12-24T12:00:50Z' }] } },
    // The launcher sees the task end first.
    { jobLater: { status: 'completed', conclusion: 'cancelled' }, task: { lastStatus: 'STOPPED', desiredStatus: 'STOPPED', stoppedReason: 'Essential container in task exited' } },
  ]) {
    const t = setup(given);
    assert.equal(await t.deliver(), 0);
    assert.deepEqual([t.failed(), t.sent], ['', []]);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'cancelled', task: TASK, version: VERSION }]);
  }
});

test('a runner that GitHub gave another job launches nothing: that job is failed, and ours is looked at again at the next check', async () => {
  // Ours has gone to another runner, is still queued, or was cancelled in the queue.
  for (const [jobNow, report] of [[{ runner_id: 78 }], [{ status: 'queued', runner_id: null }], [{ status: 'queued', runner_id: null }, { container: true }], [{ status: 'completed', conclusion: 'cancelled', runner_id: null }]]) {
    const t = setup({ plan: { report }, jobNow });
    assert.equal(await t.deliver(), 0);
    assert.deepEqual(t.of('runTask'), []);
    assert.match(t.failed(), report ? /container: needs Docker/ : /^This job took a CI runner made for another job\. Give it a job label of its own/);
    assert.deepEqual(t.sent, [{ ...MSG, first_seen: T0, read: true, delay: 300 }]);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, unassigned: 'GitHub gave the runner another job' }]);
  }
});

test('a job whose step GitHub shows only once its task has ended was taken over', async () => {
  const t = setup({ watch: 1, task: { desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'EssentialContainerExited' } });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.failed(), '');
  assert.equal(t.logs[0].handoff, 'taken over');
});

test('a patched runner that dies after the job is accepted loses it before the launch, and not after it', async () => {
  const before = setup({ plan: { crashes: true } });
  assert.equal(await before.deliver(), 0);
  assert.deepEqual([before.of('runTask'), before.sent], [[], []]);
  assert.deepEqual(before.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: 'the patched runner stopped while it held the job: Out of memory.', unreported: true, version: VERSION }]);
  // The assignment lasts for minutes more: the task can still take over.
  const after = setup({ plan: { crashes: 'released' }, watch: 20 });
  assert.equal(await after.deliver(), 0);
  assert.ok(after.saw().includes('crashed'));
  assert.equal(after.logs[0].handoff, 'taken over');
});

test('a job that GitHub gave the runner, but that the runner never held, is counted as lost and not retried', async () => {
  const t = setup({ plan: { dies: true }, jobNow: {} });
  assert.equal(await t.deliver(), 0);
  assert.deepEqual(t.sent, []);
  assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: 'the patched runner stopped before it held the job: Runner version 2.339.1 is deprecated.', unreported: true, version: VERSION }]);
});

test('a job that GitHub ended before its first step is logged as unreported: the reason is not on it', async () => {
  const t = setup({ jobLater: { status: 'completed', conclusion: 'failure' } });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.failed(), '');
  assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: 'GitHub ended the job before its first step, as failure', unreported: true, task: TASK, version: VERSION }]);
});

test('a failure that GitHub doesn\'t show is logged as unreported', async () => {
  const t = setup({ plan: { report: { container: true } }, lost: true });
  assert.equal(await t.deliver(), 0);
  assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: t.failed(), unreported: true, version: VERSION }]);
});

test('a job cancelled just as the launcher gives up on it is logged as cancelled', async () => {
  const t = setup({ plan: { cancelled: 'failing' }, run: { tasks: [], failures: [{ reason: 'Capacity is unavailable' }] } });
  assert.equal(await t.deliver(), 0);
  assert.deepEqual([t.failed(), t.logs], ['', [{ repo: 'zeroae/app', job_id: 555, handoff: 'cancelled', version: VERSION }]]);
});

test('a job whose first step the launcher has no time left to see is left to its task', async () => {
  const t = setup({ plan: { report: { services: [redis] } }, watch: Infinity, outOfTime: true });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.failed(), '');
  assert.deepEqual(t.logs.map((l) => [l.handoff, l.why, l.launched]), [['not seen', 'no step had started when the launcher\'s time ran out', undefined], [undefined, undefined, TASK]]);
  assert.equal(t.sent.length, 1);
});

test('a failure before the job is accepted is handled as an ordinary one: unregistered, and the message retried', async () => {
  const dies = setup({ plan: { dies: true } });
  assert.equal(await dies.deliver(), 1);
  assert.match(dies.logs[0].error, /stopped before it held the job: Runner version 2\.339\.1 is deprecated\./);
  assert.equal(dies.of('DELETE /orgs/zeroae/actions/runners/77').length, 1);
  // Nothing published: the next delivery to this copy fetches again.
  const unpublished = setup();
  delete unpublished.objects.live;
  assert.equal(await unpublished.deliver(), 1);
  unpublished.objects.live = VERSION;
  unpublished.job.status = 'queued';
  assert.equal(await unpublished.deliver(), 0);
});

test('a job GitHub holds back from its runner is tried again at the next check, and never reaches the dead-letter queue', async () => {
  const t = setup({ plan: { unassigned: true }, timed: true });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.of('DELETE /orgs/zeroae/actions/runners/77').length, 1);
  assert.deepEqual(t.of('createStack'), []);
  assert.deepEqual(t.sent, [{ ...MSG, first_seen: T0, read: true, delay: 300 }]);
  assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, unassigned: 'GitHub gave the runner no job in 180 s' }]);
});

test('a job that arrives just as the wait for it ends is still held and launched', async () => {
  for (const arrives of [
    { on: 1, shown: 1 },
    // GitHub shows it a moment late.
    { on: 1, shown: 2 },
    // It arrives while GitHub's last word is still that the job is queued.
    { on: 4, shown: 5 },
  ]) {
    const t = setup({ plan: { report: { services: [redis] } }, arrives, timed: true });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.of('runTask').length, 1, JSON.stringify(arrives));
    assert.equal(t.logs[0].handoff, 'taken over');
  }
});

test('a job given to the runner that the runner didn\'t hold in time is logged as failed, and never as unassigned', async () => {
  for (const arrives of [
    // GitHub shows it while the runner still runs, or only once it is stopped,
    // with the first look or a moment late.
    { shown: 1 }, { shown: 5 }, { shown: 6 },
    // It would reach a runner that still ran by then.
    { on: 5, shown: 5 },
  ]) {
    const t = setup({ arrives, timed: true });
    assert.equal(await t.deliver(), 0);
    assert.deepEqual([t.of('createStack'), t.sent], [[], []]);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: 'the patched runner did not take the job GitHub gave it', unreported: true, version: VERSION }], JSON.stringify(arrives));
  }
});

test('a job that ends or waits on GitHub with the runner\'s id, but that the runner never held, was given to it', async () => {
  const cancelled = { status: 'completed', conclusion: 'cancelled' };
  const never = { arrives: { shown: 1 }, timed: true };
  const late = { arrives: { shown: 5 }, timed: true };
  for (const [how, jobNow] of [[never, cancelled], [late, cancelled], [{ plan: { dies: true } }, cancelled], [never, { status: 'queued' }]]) {
    const t = setup({ ...how, jobNow });
    assert.equal(await t.deliver(), 0);
    assert.deepEqual([t.of('createStack'), t.sent], [[], []]);
    assert.deepEqual(t.logs.map((l) => l.handoff), [jobNow === cancelled ? 'cancelled' : 'failed']);
  }
});

test('a job that the runner holds only as the launcher gives up on it is failed on GitHub, with the reason', async () => {
  const t = setup({ arrives: { shown: 1, on: 2 }, timed: true });
  assert.equal(await t.deliver(), 0);
  assert.deepEqual([t.failed(), t.sent], ['the patched runner did not take the job GitHub gave it', []]);
  assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: t.failed(), version: VERSION }]);
});

test('a job that nobody can say was given to the runner is retried, and not taken for unassigned', async () => {
  const t = setup({ plan: { unassigned: true }, timed: true, unreadable: Array.from({ length: 40 }, (_, i) => i + 1) });
  assert.equal(await t.deliver(), 1);
  assert.deepEqual(t.sent, []);
  assert.match(t.logs[0].error, /GitHub gave the runner no job in 180 s.*502 Bad Gateway/);
});

test('a failed message comes back after 2 minutes, an ordinary job\'s too, however long the queue would hide it', async () => {
  for (const services of [undefined, true]) {
    const t = setup({ jitFails: true });
    assert.equal(await t.deliver({ services }), 1);
    assert.deepEqual(t.of('visibility'), [{ QueueUrl: ENV.QUEUE_URL, ReceiptHandle: 'r0', VisibilityTimeout: 120 }]);
  }
});

// What finds a task by its tags finds a service job's.
const serviceTask = async () => {
  const t = setup({ plan: { report: { services: [redis] } } });
  await t.deliver({ vcpus: 16 });
  const [{ tags }] = t.of('runTask');
  return { taskArn: TASK, tags, desiredStatus: 'RUNNING', lastStatus: 'RUNNING', createdAt: new Date(T0) };
};

test('a service job\'s task counts towards its capacity\'s vCPU budget by its size', async () => {
  // Another job's.
  const task = await serviceTask();
  task.tags = task.tags.map((x) => (x.key === 'ci-runner:job-id' ? { ...x, value: '556' } : x));
  const t = setup({ tasks: [task] });
  await t.deliver({ vcpus: 16 });
  assert.equal(t.logs[0].deferred, '16+16 of 24 fargate-spot vCPUs');
});

test('the sweeper stops a service job\'s task after 2 hours', async () => {
  const task = await serviceTask();
  const stopped = [];
  const sweep = (minutes) => sweeper.createHandler({
    ec2: { describe: async () => [], terminate: assert.fail },
    ecs: { listTasks: async () => ({ taskArns: [TASK] }), describeTasks: async () => ({ tasks: [task] }), stopTask: async (i) => { stopped.push(i.task); } },
    cloudformation: { describeStacks: async () => ({ Stacks: [] }) },
    secret: { get: async () => ({}) }, fetch: assert.fail, now: () => T0 + minutes * 60e3, env: ENV, log: () => {},
  })();
  await sweep(119);
  assert.deepEqual(stopped, []);
  await sweep(121);
  assert.deepEqual(stopped, [TASK]);
});

test('a Spot reclaim of a service job\'s task is reported on its commit', async () => {
  const task = await serviceTask();
  const posted = [];
  const answers = {
    '/repos/zeroae/app/installation': { id: 181 }, '/app/installations/181/access_tokens': { token: 't', expires_at: new Date(T0 + 3600e3).toISOString() },
    '/repos/zeroae/app/actions/jobs/555': { id: 555, name: 'build (x64, a)', status: 'in_progress', runner_name: NAME }, '/repos/zeroae/app/commits/abc123/check-runs': { check_runs: [] },
    '/repos/zeroae/app/check-runs': { id: 9 },
  };
  await notifier.createHandler({
    secret: { get: async () => ({ app_id: 42, private_key: PEM }) },
    fetch: async (url, init = {}) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/app/check-runs')) posted.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => answers[pathname] };
    },
    ec2: {}, ecs: { describeTasks: async () => ({ tasks: [task] }) }, now: () => T0, env: ENV, log: () => {},
  })({
    source: 'aws.ecs', 'detail-type': 'ECS Task State Change',
    detail: { taskArn: TASK, clusterArn: 'arn:aws:ecs:us-east-1:1:cluster/ci-runner', stopCode: 'SpotInterruption', lastStatus: 'RUNNING', desiredStatus: 'STOPPED' },
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].head_sha, 'abc123');
  assert.equal(posted[0].name, 'ci-runner / build (x64, a)');
});
