'use strict';
// Service jobs (functions/services.js), through the launcher's handler. GitHub
// and AWS are fakes; the patched runner is a small script, published in the fake
// bucket as a version is (./patched-runner.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const { archive, jitConfig } = require('./patched-runner.js');
const launcher = require('../functions/launcher.js');
const { fakeTable } = require('./waiting-table.js');
const machineCases = require('./machine-cases.js');
const { createServices } = require('../functions/services.js');
const sweeper = require('../functions/sweeper.js');
const notifier = require('../functions/notifier.js');
const { temp } = require('./temp.js');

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
  VOLUME_ROLE_ARN: 'arn:aws:iam::1:role/PowerUserPB-ci-runner-volumes', WORKSPACE_MAX_GIB: '200',
  PATH: `${process.env.PATH}:/launcher`,
};
const NAME = 'ci-runner-20261224120000-555';
const STACK = 'ci-runner-job-20261224120000-555';
// The first task that ECS starts here; the next one ends in new2, and so on.
const TASK = 'arn:aws:ecs:us-east-1:1:task/ci-runner/new1';
const nthTask = (n) => TASK.replace(/1$/, n);
const VERSION = '2.339.1-0123456789ab';
// The launcher's time limit, in template.yaml.
const LIMIT = 900e3;
// Says that ECS starts a task, where a test has it refuse others.
const MADE = 'made';
// What ECS and the SDK say, as errors of theirs have it.
const awsError = (name, status, message = name) => Object.assign(new Error(message), { name, $metadata: status ? { httpStatusCode: status } : {} });
const NO_CAPACITY = 'Capacity is unavailable at this time. Please try again later or in a different availability zone';
const refused = (reason = NO_CAPACITY) => ({ tasks: [], failures: [{ reason }] });
// A task that ECS stopped before it had a machine for it.
const unplaced = (more = {}) => ({ desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'TaskFailedToStart', stoppedReason: `${NO_CAPACITY}.`, containers: [{ name: 'runner', lastStatus: 'STOPPED' }, { name: 'cache', lastStatus: 'STOPPED' }], ...more });
const running = { lastStatus: 'RUNNING', desiredStatus: 'RUNNING', containers: [{ name: 'runner', lastStatus: 'RUNNING' }] };
// Where a service's own log opens in the CloudWatch console, which writes / as $252F.
const logOf = (id) => `https://us-east-1.console.aws.amazon.com/cloudwatch/home?region=us-east-1#logsV2:log-groups/log-group/$252Fecs$252Fci-runner-runner/log-events/runner$252F${id}$252Fnew1`;
const redis = { id: 'cache', image: 'redis', ports: ['6379'], settings: [] };
const marker = { id: 'disk', image: 'zeroae/volume:v1', workspaceVersion: 2, ports: [], settings: [], env: { SAVE: 'false' }, workspace: '/home/runner/_work/app/app' };
const withDisk = { report: { services: [marker] } };
const withCache = { report: { services: [redis] } };
const MSG = {
  repo: 'zeroae/app', job_id: 555, run_id: 444, head_sha: 'abc123', job_name: 'build (x64, a)', services: true,
  label: 'ci-fargate-spot', vcpus: 4, arch: 'x64', labels: ['self-hosted', 'ci-fargate-spot', 'ci-cpu-4', 'x64', 'ci-services', 'ci-job-444-1-build-0'], installation_id: 181,
};

// `plan` is what the patched runner does, `watch` how many reads after the
// launch show no started step, `stack` the states the job stack goes through,
// `task` what ECS says of the job's task, or a function that says it at each look
// (given what finds a file of the handoff, and the task's number), `jobNow` and `jobLater` what GitHub
// says of the job once it is given to the runner and once its task is launched.
// The launcher's time runs out as `remaining` says,
// and a report that the job failed never reaches GitHub if `lost`. The job
// reaches a runner still waiting for it with the launcher's read number
// `arrives.on` of it from GitHub, if it does, which shows it from read number
// `arrives.shown`; reads fail while `unreadable` has their number. `canary` is
// the stack's canary repo, and `meanwhile` runs while the job stack is made.
// With `timed`, a wait takes no time and moves the launcher's clock on. From when it
// has `hangs.from` milliseconds left, GitHub answers nothing (unless `hangs.github` is
// false), and neither do ECS if `hangs.ecs` and the other services of AWS if `hangs.aws`,
// for as long as each call is given, or answer only then if `hangs.slow`. `left` tells what the launcher has left, of which
// `spent` milliseconds went by before.
// `run` is what ECS answers a RunTask, or a function that says it for each request, by
// its number: an answer, an error, or { lost, made } for an answer that is lost on its
// way as the error `lost`, after ECS did `made`, if that is given. As ECS does, a client
// token that is used again gets its first answer again. `listed` is what it lists as
// started by the job stack, if not that, and `late` the list from which on it shows it.
// GitHub also answers 502 to every read of the job while `outage`, given the seconds that
// went by since the first request for its task, says so; with 'missing', it answers 404.
// `line` is the waiting line's table, which two setups can share, and `zones` those of
// the subnets.
function setup({ line = fakeTable(), outage = () => false, plan = {}, watch = 0, stack = ['CREATE_IN_PROGRESS', 'CREATE_COMPLETE'], stackError = 'too many containers', tasks = [], task = running, jobNow, jobLater, run, stopFails, jitFails, timed, arrives, unreadable = [], remaining, hangs = { from: 0 }, spent = 0, lost, listed, late = 0, canary = '', meanwhile = () => {}, zones = ENV.SUBNET_AZ_IDS } = {}) {
  const env = { ...ENV, CANARY_REPO: canary, SUBNET_AZ_IDS: zones };
  const tmp = temp('services-');
  const seen = path.join(tmp, 'seen');
  if (arrives) plan = { ...plan, unassigned: path.join(tmp, 'arrived') };
  const saw = () => (fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split('\n') : []);
  const calls = [];
  const logs = [];
  const sent = [];
  const objects = { live: `${VERSION}\n`, [`versions/${VERSION}/launcher.tar.gz`]: archive, [`versions/${VERSION}/task-arm64.tar.gz`]: '' };
  const job = { status: 'queued', steps: [] };
  let clock = T0 + spent;
  let reads = 0;
  const left = () => T0 + LIMIT - clock;
  const timeLeft = remaining || (timed ? left : () => LIMIT);
  // A call that isn't given a time ends after 30 s for GitHub, and never for ECS.
  const hang = (ms, on) => {
    if (!on || left() > hangs.from) return;
    clock += ms;
    if (hangs.slow) return;
    throw new Error('The operation was aborted due to timeout');
  };
  const call = (op, input) => { calls.push([op, input]); };
  // The launcher gives each call for the waiting line 3 s.
  const table = Object.fromEntries(Object.entries(line).map(([op, f]) => [op, typeof f === 'function' ? async (i) => { hang(3e3, hangs.aws); return f(i); } : f]));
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
      hang(init.timeout ?? 30e3, hangs.github !== false);
      if (fs.existsSync(seen)) {
        reads++;
        if (unreadable.includes(reads)) return res(502, { message: 'Bad Gateway' });
        const out = times.length && outage((clock - times[0]) / 1e3);
        if (out) return out === 'missing' ? res(404, { message: 'Not Found' }) : res(502, { message: 'Bad Gateway' });
        if (arrives && reads === arrives.on) {
          fs.writeFileSync(plan.unassigned, '');
          await held();
        }
        if (arrives && reads === arrives.shown) Object.assign(job, { status: 'in_progress', runner_id: 77 }, jobNow);
      }
      if (saw().includes('cancelled')) Object.assign(job, { status: 'completed', conclusion: 'cancelled' });
      if (saw().some((l) => l.startsWith('failed ')) && !lost && job.runner_id === 77) Object.assign(job, { status: 'completed', conclusion: 'failure' });
      if (started.length) Object.assign(job, jobLater);
      // The task's runner can't connect before the session is released.
      if (started.length && fs.existsSync(handoffFile('release')) && job.status === 'in_progress' && watch-- <= 0 && !job.steps.length) {
        fs.appendFileSync(seen, 'first step\n');
        job.steps.push({ name: 'Set up job', started_at: '2026-12-24T12:00:50Z' });
      }
      return res(200, { id: 555, ...job });
    }
    // Other jobs, which only wait for a runner.
    if (/^GET \/repos\/zeroae\/app\/actions\/jobs\/55[678]$/.test(key)) return res(200, { status: 'queued' });
    if (key === 'DELETE /orgs/zeroae/actions/runners/77') return res(204, null);
    throw new Error('unexpected ' + key);
  };
  // The tasks that ECS has started, and what it did for each client token.
  const started = [];
  const times = [];
  const tokens = new Map();
  const make = () => { started.push(nthTask(started.length + 1)); return { tasks: [{ taskArn: started.at(-1) }], failures: [] }; };
  const ecs = {
    runTask: async (i, ms = Infinity) => {
      call('runTask', i);
      times.push(clock);
      hang(ms, hangs.ecs);
      const known = tokens.get(i.clientToken);
      if (known) {
        assert.deepEqual(i, known.request, 'ECS refuses a token with another request: ConflictException');
        return known.answer;
      }
      const said = await (typeof run === 'function' ? run(of('runTask').length) : run);
      if (said instanceof Error) throw said;
      const answer = said && said.lost ? said.made : said;
      const made = answer === MADE || !said ? make() : answer;
      if (made) tokens.set(i.clientToken, { request: structuredClone(i), answer: made });
      if (said && said.lost) throw said.lost;
      return made;
    },
    stopTask: async (i, ms = Infinity) => { call('stopTask', i); hang(ms, hangs.ecs); if (stopFails) throw stopFails; return {}; },
    listTasks: async (i, ms = Infinity) => {
      call('listTasks', i);
      if (!i.startedBy) return { taskArns: tasks.filter((t) => t.desiredStatus === i.desiredStatus).map((t) => t.taskArn) };
      hang(ms, hangs.ecs);
      assert.deepEqual(Object.keys(i).sort(), ['cluster', 'startedBy'], 'ECS takes no other filter beside startedBy');
      if (listed instanceof Error) throw listed;
      if (late) return { taskArns: --late ? [] : [TASK] };
      return { taskArns: listed ?? started.filter((arn) => i.startedBy === STACK && !of('stopTask').some((s) => s.task === arn)) };
    },
    describeTasks: async (i, ms = Infinity) => {
      hang(ms, hangs.ecs && !i.include);
      const [arn] = i.tasks;
      if (!started.includes(arn)) return { tasks: tasks.filter((t) => i.tasks.includes(t.taskArn)) };
      const shown = typeof task === 'function' ? task(handoffFile, started.indexOf(arn) + 1) : task;
      if (shown instanceof Error) throw shown;
      return { tasks: shown ? [{ taskArn: arn, ...shown }] : [] };
    },
  };
  // Where the patched runner and the launcher leave each other their files.
  const runner = () => JSON.parse(saw().findLast((l) => l.startsWith('started ')).slice('started '.length));
  const handoffFile = (name) => path.join(runner().env.CI_HANDOFF_DIR, name);
  // A patched runner that is cancelled or dies while it holds the job has done
  // so by the time the stack is made, however slowly this machine starts it.
  const alive = () => { try { return process.kill(runner().pid, 0); } catch { return false; } };
  const gone = async () => {
    while (alive()) await new Promise((resolve) => { setTimeout(resolve, 5); });
  };
  // It has yet to hold its job, to report that one failed, or to see that it is cancelled.
  const told = () => typeof plan.cancelled === 'string' && fs.existsSync(handoffFile(plan.cancelled));
  const busy = () => alive() && !plan.unassigned && (!fs.existsSync(handoffFile('ready')) || told() || (!plan.deaf && fs.existsSync(handoffFile('failed'))));
  // The patched runner holds the job it was given.
  const held = async () => {
    while (alive() && !fs.existsSync(handoffFile('ready'))) await new Promise((resolve) => { setTimeout(resolve, 5); });
  };
  const states = [...stack];
  const launchServiceJob = createServices({
    s3: {
      get: async (key, ms = Infinity) => { call('s3.get', key); hang(ms, hangs.aws);
        // As the SDK names S3's answers.
        if (!(key in objects)) throw Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
        if (objects[key] instanceof Error) throw objects[key];
        return Buffer.from(objects[key]);
      },
      has: async (key, ms = Infinity) => { call('s3.has', key); hang(ms, hangs.aws); if (objects[key] instanceof Error) throw objects[key]; return key in objects; },
      link: async (key, seconds) => `https://signed.example/${key}?for=${seconds}`,
    },
    cloudformation: {
      createStack: async (i, ms = Infinity) => { call('createStack', i); hang(ms, hangs.aws); meanwhile(objects); if (stack[0] instanceof Error) throw stack[0]; return {}; },
      describeStacks: async (i, ms = Infinity) => {
        hang(ms, hangs.aws);
        if (plan.cancelled === true || plan.crashes === true) await gone();
        return { Stacks: [{ StackName: i.StackName, StackStatus: states.length > 1 ? states.shift() : states[0],
          Outputs: [{ OutputKey: 'Secret', OutputValue: 'arn:secret' }, { OutputKey: 'TaskDefinition', OutputValue: 'arn:job-task:1' }] }] };
      },
      // Newest first, as CloudFormation answers.
      describeStackEvents: async (i) => ({ StackEvents: [
        { LogicalResourceId: i.StackName, ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: 'The following resource(s) failed to create' },
        { LogicalResourceId: 'Secret', ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: 'Resource creation cancelled' },
        { LogicalResourceId: 'TaskDefinition', ResourceStatus: 'CREATE_FAILED', ResourceStatusReason: stackError },
        { LogicalResourceId: 'TaskDefinition', ResourceStatus: 'CREATE_IN_PROGRESS' },
      ] }),
    },
    jobSecret: { put: async (i, ms = Infinity) => { call('putSecret', i); hang(ms, hangs.aws); } },
    ecs, env, tmp,
    // A wait takes a moment. If the test needs time to pass, it takes none and the
    // clock moves on, but not while the patched runner has something to do.
    now: () => (timed ? clock : Date.now()),
    sleep: (ms) => new Promise((resolve) => {
      if (!timed || !fs.existsSync(seen) || (arrives && fs.existsSync(plan.unassigned)) || busy()) {
        // A long wait in one piece would not notice what the patched runner does.
        if (timed && ms > 5e3) clock += ms;
        return setTimeout(resolve, 5);
      }
      clock += ms;
      return setImmediate(resolve);
    }),
  });
  const handler = launcher.createHandler({
    dynamodb: table,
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
    const r = await handler({ Records: [{ messageId: 'm0', receiptHandle: 'r0', body: JSON.stringify({ ...MSG, ...m }) }] }, { getRemainingTimeInMillis: () => timeLeft() });
    return r.batchItemFailures.length;
  };
  const template = () => JSON.parse(of('createStack')[0].TemplateBody);
  return {
    deliver, calls, of, logs, sent, objects, saw, template, job, tmp, left, started, times, env, file: handoffFile,
    waited: () => (clock - T0) / 1e3,
    // Delivers one more job to this copy of the launcher; answers the version it ran on.
    next: async (m) => {
      Object.assign(job, { status: 'queued', steps: [], conclusion: undefined, runner_id: undefined });
      fs.rmSync(seen, { force: true });
      logs.length = started.length = times.length = 0;
      tokens.clear();
      const failures = await deliver(m);
      return failures ? logs.at(-1).error : logs.find((l) => l.handoff).version;
    },
    fetched: () => of('s3.get').filter((k) => k.startsWith('versions/')).map((k) => k.split('/')[1]),
    unpacked: () => fs.readdirSync(path.join(tmp, 'ci-runner-services')).sort(),
    runners: () => fs.readdirSync(path.join(tmp, 'ci-runner-services')).filter((d) => d.startsWith('job-')),
    definition: () => template().Resources.TaskDefinition.Properties,
    failed: () => (saw().find((l) => l.startsWith('failed ')) || '').slice(7).replaceAll('\r', '\n'),
  };
}

const container = (definition, name) => definition.ContainerDefinitions.find((c) => c.Name === name);
// The runner's own entry of the job's secret, as start.py reads it.
const runnerEntry = (put) => JSON.parse(gunzipSync(Buffer.from(JSON.parse(put.SecretString).runner, 'base64')));
// The environment ECS gives a container: its plain values, and those it reads
// from the job's secret by their keys. A name may come from one of them only.
function environment(t, name) {
  const { Environment, Secrets } = container(t.definition(), name);
  const secret = JSON.parse(t.of('putSecret')[0].SecretString);
  const pairs = [
    ...Environment.map((e) => [e.Name, e.Value]),
    ...Secrets.map((e) => [e.Name, secret[/^\$\{Secret\}:([^:]+)::$/.exec(e.ValueFrom['Fn::Sub'])[1]]]),
  ];
  assert.equal(new Set(pairs.map(([n]) => n)).size, pairs.length, 'ECS refuses a name that is given twice');
  return Object.fromEntries(pairs);
}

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
  delete a.clientToken;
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

// The same job on the other architecture, and what its task is made of there.
const ARM = { arch: 'arm64', labels: MSG.labels.map((l) => (l === 'x64' ? 'arm64' : l)) };
const ARCHES = [['x64', {}, 'X86_64', 'task.tar.gz'], ['arm64', ARM, 'ARM64', 'task-arm64.tar.gz']];

test('an invalid volume marker fails before the stack and names the field without disclosing values', { concurrency: 6 }, (all) => {
  const token = 'job-token-for-test';
  const reference = '{{resolve:ssm:hidden}}';
  const job = JSON.stringify({ variables: { 'system.github.token': { value: token } } });
  const set = (env) => ({ ...marker, env: { ...marker.env, ...env } });
  const cases = [
    ['two markers', [marker, { ...marker, id: 'second' }], /one volume marker/i],
    ['two markers among services', [marker, redis, { ...marker, id: 'second' }], /one volume marker/i],
    ['unsupported option beside a service', [redis, { ...marker, options: '--health-cmd hidden' }], /volume marker.*options/i],
    ['unsupported variable before a service', [set({ KEY: 'hidden' }), redis], /volume marker.*env\.KEY/i],
    ['marker repeats a service port', [redis, { ...marker, ports: ['6379'] }], /volume marker.*ports/i],
    ['old listener, marker alone', [{ ...marker, env: undefined }], /patched runner.*sav/i],
    ['old listener, explicit save', [set({ SAVE: 'true' })], /patched runner.*sav/i],
    ...['False', '0', '', 'hidden', reference, token, null, false].map((SAVE, i) => [`SAVE #${i}`, [set({ SAVE })], /SAVE/]),
    ...['0', '01', '-1', '1.2', '2e1', ' 2', '', '2GiB', 'hidden', reference, token].map((SIZE, i) => [`SIZE #${i}`, [set({ SIZE })], /SIZE/]),
    ['extra setting', [set({ KEY: 'hidden' })], /KEY/],
    ['credentials', [{ ...marker, settings: ['credentials'] }], /credentials/],
    ...Object.entries({
      ports: ['hidden'], volumes: ['data:/hidden'], command: 'hidden', entrypoint: 'hidden', options: '--health-cmd hidden', future: 'hidden',
    }).map(([field, value]) => [field, [{ ...marker, [field]: value }], new RegExp(field)]),
    ['token in name', [{ ...marker, id: token }], /name/],
    ['token in command', [{ ...marker, command: token }], /command/],
    ['token in env name', [set({ [token]: 'hidden' })], /env/],
    ['reference in env name', [set({ [reference]: 'hidden' })], /env/],
    ['reference in name', [{ ...marker, id: reference }], /name/],
    ['reference in workspace', [{ ...marker, workspace: reference }], /workspace/],
    ['reference in mapping', [{ ...marker, volumes: ['data:/' + reference] }], /volumes/],
  ];
  return Promise.all(cases.map(([what, services, why]) => all.test(what, async () => {
    const t = setup({ plan: { job, report: { services } } });
    assert.equal(await t.deliver(), 0);
    assert.match(t.failed(), why);
    assert.doesNotMatch(JSON.stringify([t.logs, t.failed()]), /hidden|job-token-for-test|\{\{resolve/);
    assert.deepEqual([t.of('createStack'), t.of('putSecret'), t.of('runTask'), t.sent], [[], [], [], []]);
  })));
});

test('the launcher asks for workspace support and refuses a missing or different checkout path', async () => {
  for (const workspace of [undefined, '/home/runner/_work/other/other', '/home/runner/_work/app', '/home/runner/_work/app/../.credentials']) {
    const t = setup({ plan: { report: { services: [{ ...marker, workspace }] } } });
    await t.deliver();
    assert.equal(JSON.parse(t.saw()[0].slice('started '.length)).env.CI_WORKSPACE_VERSION, '2');
    assert.match(t.failed(), /patched runner.*workspace/i);
    assert.doesNotMatch(t.failed(), /_work/);
    assert.deepEqual([t.of('createStack'), t.of('runTask')], [[], []]);
  }
});

test('SIZE chooses whole GiB up to the stack ceiling and stays out of the template and logs', async () => {
  for (const [size, limit] of [[1, 200], [200, 200], [317, 317], [201, 200], [101, 100]]) {
    const env = { SAVE: 'false', SIZE: String(size) };
    const t = setup({ plan: { report: { services: [{ ...marker, env }] } } });
    t.env.WORKSPACE_MAX_GIB = String(limit);
    await t.deliver();
    if (size > limit) {
      assert.match(t.failed(), /SIZE/);
      assert.ok(!t.failed().includes(env.SIZE));
      assert.deepEqual([t.of('createStack'), t.of('runTask')], [[], []]);
    } else {
      assert.equal(t.failed(), '');
      assert.equal(t.of('runTask')[0].volumeConfigurations[0].managedEBSVolume.sizeInGiB, size);
      assert.deepEqual(runnerEntry(t.of('putSecret')[0]).workspace, { version: 2, path: marker.workspace, env, restore: false });
      assert.deepEqual(JSON.parse(environment(t, 'runner').SERVICE_LAYOUT)[0].env, ['SAVE', 'SIZE']);
      assert.ok(!JSON.stringify([t.template(), t.logs]).includes(`"${size}"`));
    }
  }
});

test('ECS quoting a requested workspace size cannot put it in a job failure or the launcher log', async () => {
  const plan = { report: { services: [{ ...marker, env: { SAVE: 'false', SIZE: '137' } }] } };
  for (const aws of [
    { run: awsError('ClientException', 400, "Value '137' at 'volumeConfigurations.1.managedEBSVolume.sizeInGiB' failed") },
    { task: { lastStatus: 'STOPPED', stoppedReason: 'Could not provision a volume of 137 GiB' } },
    { run: refused('Invalid request for 137GB of storage') },
    { run: refused('Value (137) for parameter size is invalid') },
    { run: refused('Value (137) for parameter volumeSize is invalid') },
    { run: refused("Invalid value '137' for sizeInGiB") },
    { run: refused('Volume size (137) exceeds the limit') },
    { task: { lastStatus: 'STOPPED', containers: [{ name: 'runner', reason: 'Unable to provision a 137 GB disk' }] } },
  ]) {
    const t = setup({ plan, ...aws });
    await t.deliver();
    assert.match(t.failed(), /SIZE/);
    assert.doesNotMatch(JSON.stringify([t.logs, t.failed()]), /137/);
  }
});

test('an AWS storage error hides the size but keeps the field index, region and retry count', async () => {
  const plan = { report: { services: [{ ...marker, env: { SAVE: 'false', SIZE: '1' } }] } };
  for (const [reason, expected] of [
    ["Value '1' at 'volumeConfigurations.1.managedEBSVolume.sizeInGiB' failed", "Value '[SIZE]' at 'volumeConfigurations.1.managedEBSVolume.sizeInGiB' failed"],
    ['EBS volume size 1 failed in us-east-1 after 1 retry', 'EBS volume size [SIZE] failed in us-east-1 after 1 retry'],
    ['Could not create a 1GiB volume after 1 attempt', 'Could not create a [SIZE]GiB volume after 1 attempt'],
  ]) {
    const t = setup({ plan, run: awsError('ClientException', 400, reason) });
    await t.deliver();
    assert.equal(t.failed(), expected);
    assert.equal(t.logs[0].why, expected);
  }
});

test('a quoted service setting containing the disk size stays private as a whole', async () => {
  const cache = { ...redis, command: 'private-50GB' };
  const plan = { report: { services: [marker, cache] } };
  const reason = 'ResourceInitializationError: bad argument "private-50GB"';
  const task = { lastStatus: 'STOPPED', containers: [{ name: 'cache', reason }] };
  const t = setup({ plan, task, watch: Infinity });
  await t.deliver();
  assert.match(t.failed(), /bad argument "\[command of cache\]"/);
});

test('a marker in any position stays in the worker layout and gives only the runner a disk', async () => {
  const disk = { ...marker, env: { SAVE: 'false', SIZE: '117' } };
  const web = { id: 'web', image: 'nginx', ports: ['80/tcp'], settings: [] };
  for (const services of [[disk, redis, web], [redis, disk, web], [redis, web, disk]]) {
    const t = setup({ plan: { report: { services } } });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.logs[0].handoff, 'taken over', t.failed());
    const d = t.definition();
    assert.deepEqual(d.ContainerDefinitions.map((c) => c.Name), ['runner', 'cache', 'web']);
    assert.deepEqual(d.ContainerDefinitions.filter((c) => c.MountPoints).map((c) => c.Name), ['runner']);
    assert.deepEqual(container(d, 'runner').MountPoints, [{ SourceVolume: 'workspace', ContainerPath: marker.workspace }]);
    assert.equal(t.of('runTask')[0].volumeConfigurations[0].managedEBSVolume.sizeInGiB, 117);
    const layout = JSON.parse(environment(t, 'runner').SERVICE_LAYOUT);
    assert.deepEqual(layout.map((s) => s.id), services.map((s) => s.id));
    assert.deepEqual(layout[services.indexOf(disk)], { id: 'disk', image: 'zeroae/volume:v1', ports: [], env: ['SAVE', 'SIZE'] });
  }
});

for (const [arch, m, cpu, file] of ARCHES) {
  for (const [label, provider] of [['ci-fargate-spot', 'FARGATE_SPOT'], ['ci-fargate', 'FARGATE']]) {
    test(`a volume marker alone on ${arch} and ${label} gives only the runner a fresh workspace`, async () => {
      const t = setup({ plan: withDisk });
      assert.equal(await t.deliver({ ...m, label }), 0);
      assert.equal(t.failed(), '');
      assert.equal(t.logs[0].handoff, 'taken over');
      const d = t.definition();
      assert.equal(d.RuntimePlatform.CpuArchitecture, cpu);
      assert.equal(d.TaskRoleArn, undefined);
      assert.deepEqual(d.ContainerDefinitions.map((c) => c.Image), [ENV.RUNNER_IMAGE]);
      const runner = container(d, 'runner');
      assert.ok(!('DependsOn' in runner));
      assert.deepEqual(d.Volumes, [{ Name: 'workspace', ConfiguredAtLaunch: true }]);
      assert.deepEqual(runner.MountPoints, [{ SourceVolume: 'workspace', ContainerPath: '/home/runner/_work/app/app' }]);
      assert.deepEqual(JSON.parse(environment(t, 'runner').SERVICE_LAYOUT), [
        { id: 'disk', image: 'zeroae/volume:v1', ports: [], env: ['SAVE'] },
      ]);
      const [put] = t.of('putSecret');
      assert.deepEqual(Object.keys(JSON.parse(put.SecretString)), ['runner']);
      assert.equal(runnerEntry(put).archive, `https://signed.example/versions/${VERSION}/${file}?for=900`);
      const [run] = t.of('runTask');
      assert.deepEqual(run.capacityProviderStrategy, [{ capacityProvider: provider, weight: 1 }]);
      assert.deepEqual(run.volumeConfigurations, [{ name: 'workspace', managedEBSVolume: {
        roleArn: ENV.VOLUME_ROLE_ARN, volumeType: 'gp3', sizeInGiB: 50, encrypted: true,
        terminationPolicy: { deleteOnTermination: true },
        tagSpecifications: [{ resourceType: 'volume', tags: [
          { key: 'ci-runner:stack', value: 'ci-runner' }, { key: 'ci-runner:purpose', value: 'workspace' },
          { key: 'ci-runner:runner', value: NAME },
        ] }],
      } }]);
    });
  }
}

for (const [arch, m, cpu, file] of ARCHES) {
  for (const label of ['ci-fargate-spot', 'ci-fargate']) {
    test(`a service job on ${arch} and ${label} gets the task definition and the archive of its architecture`, async () => {
      const t = setup({ plan: withCache });
      assert.equal(await t.deliver({ ...m, label }), 0);
      assert.equal(t.failed(), '');
      assert.equal(t.logs[0].handoff, 'taken over');
      assert.deepEqual(t.definition().RuntimePlatform, { OperatingSystemFamily: 'LINUX', CpuArchitecture: cpu });
      assert.equal(runnerEntry(t.of('putSecret')[0]).archive, `https://signed.example/versions/${VERSION}/${file}?for=900`);
      // The launcher itself is x64, whatever the task is.
      assert.deepEqual(t.of('s3.get'), ['live', `versions/${VERSION}/launcher.tar.gz`]);
      const tags = Object.fromEntries(t.of('runTask')[0].tags.map((x) => [x.key, x.value]));
      assert.equal(tags['ci-runner:arch'], arch);
    });
  }

  test(`the patched runner is told that the job's task is on ${arch}, for a service's env: that reads runner.arch`, async () => {
    const t = setup({ plan: withCache });
    await t.deliver(m);
    const { env } = JSON.parse(t.saw()[0].slice('started '.length));
    assert.equal(env.CI_TASK_ARCH, arch);
  });
}

test('no container of the task has an AWS role, and only the runner gets the secret, as its first process', async () => {
  const t = setup({ plan: { report: { services: [redis, { id: 'web', image: 'ghcr.io/x/y:1', ports: ['80:80'], settings: [] }] } } });
  await t.deliver();
  const d = t.definition();
  assert.ok(!('TaskRoleArn' in d), 'no task role: a job finds no AWS credentials');
  assert.equal(d.ExecutionRoleArn, ENV.EXECUTION_ROLE_ARN);
  assert.deepEqual(container(d, 'runner').Secrets, [{ Name: 'WORKER_BOOTSTRAP', ValueFrom: { 'Fn::Sub': '${Secret}:runner::' } }]);
  // An init process, or a shell that stayed, would keep it in /proc.
  assert.ok(!('LinuxParameters' in container(d, 'runner')));
  assert.match(container(d, 'runner').EntryPoint.at(-1), /\nexec handoff\/start\.py$/);
  // Its hook is the patched runner's, set by start.py, not an ordinary task's.
  assert.deepEqual(container(d, 'runner').Environment.map((e) => e.Name), ['SERVICE_LAYOUT', 'CI_RUNNER_VERSION']);
  assert.doesNotMatch(JSON.stringify(d), /CONTAINER_HOOKS|CI_RUNNER_HOOK/);
  for (const id of ['cache', 'web']) {
    assert.deepEqual(Object.keys(container(d, id)).sort(), ['Environment', 'Essential', 'Image', 'LogConfiguration', 'Name', 'Secrets'], id);
    assert.deepEqual(container(d, id).Secrets, []);
    assert.equal(container(d, id).LogConfiguration.Options['awslogs-group'], '/ecs/ci-runner-runner');
  }
});

test('every setting that a service has on x64 it has on arm64: the stack, the secret and the request differ in the architecture alone', async () => {
  const services = [
    { ...redis, env: { PASSWORD: 's3cret', CI: '' }, options: '--health-cmd "redis-cli ping" --health-interval 5s', command: 'redis-server --dir "/my data"', entrypoint: 'docker-entrypoint.sh', volumes: ['data:/data', 'conf:/etc/redis:ro'] },
    { id: 'web', image: 'ghcr.io/x/y:1', ports: ['80:80'], settings: [], volumes: ['data:/www:ro'] },
  ];
  const [x64, arm64] = await Promise.all([{}, ARM].map(async (m) => {
    const t = setup({ plan: { report: { services } } });
    await t.deliver(m);
    assert.equal(t.logs[0].handoff, 'taken over');
    const { runner, ...values } = JSON.parse(t.of('putSecret')[0].SecretString);
    const [{ tags, ...request }] = t.of('runTask');
    return { template: t.template(), values, runner: runnerEntry(t.of('putSecret')[0]), request, tags };
  }));
  assert.equal(arm64.values['cache.PASSWORD'], 's3cret');
  const properties = (r) => r.template.Resources.TaskDefinition.Properties;
  assert.deepEqual([properties(x64).RuntimePlatform.CpuArchitecture, properties(arm64).RuntimePlatform.CpuArchitecture], ['X86_64', 'ARM64']);
  properties(arm64).RuntimePlatform.CpuArchitecture = 'X86_64';
  arm64.runner.archive = arm64.runner.archive.replace('task-arm64.tar.gz', 'task.tar.gz');
  // The labels and the architecture, for the budgets and the reports.
  arm64.tags = arm64.tags.map(({ key, value }) => ({ key, value: value.replace('arm64', 'x64') }));
  assert.deepEqual(arm64, x64);
});

// Values that a shell, JSON or CloudFormation would change, or an empty one.
const AWKWARD = {
  POSTGRES_PASSWORD: 'hunter2 & "more" \'quotes\'', MULTILINE: '-----BEGIN-----\nline two\r\n\ttabbed\n', DOLLARS: '$HOME ${HOME} $(id) `id` $$ \\n',
  RESOLVE: '{{resolve:secretsmanager:ci-runner/github-app}} ${AWS::AccountId}', ACCENTS: 'é 日本 🐘', SPACES: '  around  ', 'discovery.type': 'single-node-value',
};

test('each service gets its own env: values exactly as written, and never another\'s or the runner\'s', async () => {
  const services = [
    { ...redis, id: 'db', env: { ...AWKWARD, EMPTY: '' } },
    { ...redis, id: 'web', ports: [], env: { POSTGRES_PASSWORD: 'of-the-web' } },
    { ...redis, id: 'plain', ports: [] },
  ];
  const t = setup({ plan: { report: { services } } });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.failed(), '');
  const ours = { CI: 'true', GITHUB_ACTIONS: 'true' };
  assert.deepEqual(environment(t, 'db'), { ...ours, ...AWKWARD, EMPTY: '' });
  assert.deepEqual(environment(t, 'web'), { ...ours, POSTGRES_PASSWORD: 'of-the-web' });
  assert.deepEqual(environment(t, 'plain'), ours);
  assert.deepEqual(container(t.definition(), 'runner').Secrets.map((e) => e.Name), ['WORKER_BOOTSTRAP']);
});

test('a CI that the author sets wins, even an empty one, and GITHUB_ACTIONS is always true, as on EC2', async () => {
  const services = [{ ...redis, id: 'a', env: { CI: 'mine', GITHUB_ACTIONS: 'ignored-value' } }, { ...redis, id: 'b', ports: [], env: { CI: '' } }];
  const t = setup({ plan: { report: { services } } });
  await t.deliver();
  assert.deepEqual(environment(t, 'a'), { CI: 'mine', GITHUB_ACTIONS: 'true' });
  assert.deepEqual(environment(t, 'b'), { CI: '', GITHUB_ACTIONS: 'true' });
  assert.doesNotMatch(t.of('putSecret')[0].SecretString, /ignored-value/);
});

test('an env: value is in the job\'s secret and in nothing else sent to AWS or GitHub, nor in the launcher\'s log', async () => {
  const values = Object.values(AWKWARD);
  const nowhere = (t, but) => {
    const sent = JSON.stringify([t.calls.filter(([op]) => op !== but), t.logs, t.sent, t.failed()]);
    // As written, and as JSON would carry it inside a template or a log line.
    for (const value of values) for (const form of [value, JSON.stringify(value).slice(1, -1)]) assert.ok(!sent.includes(JSON.stringify(form).slice(1, -1)), form);
  };
  const services = [{ ...redis, id: 'db', env: AWKWARD }];
  const t = setup({ plan: { report: { services } } });
  await t.deliver();
  nowhere(t, 'putSecret');
  // The hook is told the names, to compare.
  const layout = JSON.parse(container(t.definition(), 'runner').Environment.find((e) => e.Name === 'SERVICE_LAYOUT').Value);
  assert.deepEqual(layout, [{ id: 'db', image: 'redis', ports: ['6379'], env: Object.keys(AWKWARD) }]);
  // Nor when the job fails, whoever refuses it.
  for (const given of [
    { plan: { report: { services: [{ ...services[0], options: AWKWARD.POSTGRES_PASSWORD }] } } },
    { plan: { report: { services: [...services, { ...redis, id: 'x', image: '{{x}}' }] } } },
    { plan: { report: { services: [{ ...services[0], env: { ...AWKWARD, BIG: 'x'.repeat(65536) } }] } } },
    { plan: { report: { services } }, stack: ['CREATE_FAILED'] },
  ]) {
    const f = setup(given);
    await f.deliver();
    assert.notEqual(f.failed(), '');
    nowhere(f);
  }
});

// The assignment as the patched runner writes it, whose github.token is this one.
const TOKEN = 'ghs_16C7e42F292c6912E7710c838347Ae178B4a';
const assignment = JSON.stringify({ variables: { 'system.github.token': { value: TOKEN, isSecret: true }, PORT: { value: '5432', isSecret: true } } });

test('a job that puts its GitHub token anywhere but in a value under env: is failed before AWS is told of it, by setting and service', async () => {
  const cache = 'the service cache sets';
  for (const [settings, where] of [
    [{ command: `serve --token "${TOKEN}"` }, `${cache} command with the job's GitHub token`],
    [{ entrypoint: TOKEN }, `${cache} entrypoint with the job's GitHub token`],
    [{ options: `--health-cmd "check ${TOKEN}"` }, `${cache} options with the job's GitHub token`],
    [{ options: `--${TOKEN}` }, `${cache} options with the job's GitHub token`],
    [{ volumes: ['ok:/ok', `${TOKEN}:/data`] }, `${cache} volumes with the job's GitHub token`],
    [{ image: `redis:${TOKEN}` }, `${cache} image with the job's GitHub token`],
    [{ ports: [TOKEN] }, `${cache} ports with the job's GitHub token`],
    [{ env: { [`A_${TOKEN}`]: 'x' } }, `${cache} env with the job's GitHub token in a variable's name`],
    [{ id: `x-${TOKEN}` }, 'a service has the job\'s GitHub token in its name'],
  ]) {
    const t = setup({ plan: { job: assignment, report: { services: [{ ...redis, id: 'db', ports: ['1'] }, { ...redis, ...settings }] } } });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.failed(), `This job can't run with its services on a Fargate capacity: ${where}, which AWS would show. Pass it as a value under env: instead.`);
    assert.deepEqual([t.of('createStack'), t.of('putSecret'), t.of('runTask')], [[], [], []]);
    assert.ok(!JSON.stringify([t.calls, t.logs, t.sent]).includes(TOKEN));
  }
});

test('a job with too many services is told of its GitHub token first, then of a setting, then of the limit', async () => {
  const ten = Array.from({ length: 10 }, (_, i) => ({ ...redis, id: `s${i}`, ports: [] }));
  for (const [last, why] of [[{ command: TOKEN, options: '--init' }, /: the service s9 sets command with the job's GitHub token,/], [{ options: '--init' }, /: the service s9 sets --init\./], [{}, /: it has 10 services,/]]) {
    const t = setup({ plan: { job: assignment, report: { services: [...ten.slice(0, 9), { ...ten[9], ...last }] } } });
    await t.deliver();
    assert.match(t.failed(), why);
  }
});

test('the job\'s GitHub token reaches a service through env:, and a secret as short as a port refuses no job', async () => {
  const services = [{ ...redis, ports: ['5432'], command: 'serve --port 5432', env: { GH_TOKEN: TOKEN } }];
  const t = setup({ plan: { job: assignment, report: { services } } });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.failed(), '');
  assert.equal(environment(t, 'cache').GH_TOKEN, TOKEN);
  assert.ok(!JSON.stringify([t.of('createStack'), t.of('runTask'), t.logs]).includes(TOKEN));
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
  const secret = runnerEntry(put);
  assert.equal(secret.job, '{"token":"job-token"}');
  assert.equal(Buffer.from(secret['.credentials_rsaparams'], 'base64').toString(), 'content of .credentials_rsaparams');
});

// Which version of the patched runner a job gets.
const [V1, V2, V3] = [VERSION, '2.340.0-ba9876543210', '2.341.0-00112233aabb'];
const published = (t) => { for (const v of [V1, V2, V3]) t.objects[`versions/${v}/launcher.tar.gz`] = archive; return t; };
const CANARY = { repo: 'zeroae/canary' };

// From OnlyACompatibleLauncherGetsTheEvaluatedWorkspace at 565089e,
// with this test repo's name. The listener reports no protocol number.
const PRIVATE_DISK = '2.339.1-9ef516219aa2';
const freshMarker = {
  id: 'disk', image: 'zeroae/volume:v1', ports: [], settings: [],
  workspace: '/home/runner/_work/app/app', env: { SAVE: 'false' },
};

function diskRelease(options) {
  const t = setup(options);
  t.objects.live = PRIVATE_DISK + '\n';
  t.objects[`versions/${PRIVATE_DISK}/launcher.tar.gz`] = archive;
  return t;
}

test('the #121 listener gets protocol 1 and its own task gets only the private disk settings', async () => {
  const t = diskRelease({ plan: { report: { services: [freshMarker] } } });
  await t.deliver();
  assert.equal(JSON.parse(t.saw()[0].slice('started '.length)).env.CI_WORKSPACE_VERSION, '1');
  assert.equal(t.logs[0].handoff, 'taken over', t.failed());
  const { archive: link, workspace } = runnerEntry(t.of('putSecret')[0]);
  assert.equal(link, `https://signed.example/versions/${PRIVATE_DISK}/task.tar.gz?for=900`);
  assert.deepEqual(workspace, { path: marker.workspace, env: { SAVE: 'false' } });
  const { managedEBSVolume: disk } = t.of('runTask')[0].volumeConfigurations[0];
  assert.equal(disk.sizeInGiB, 50);
  assert.equal(disk.volumeType, 'gp3');
  assert.equal(disk.encrypted, true);
  assert.equal(disk.terminationPolicy.deleteOnTermination, true);
  assert.equal(disk.snapshotId, undefined);
});

test('the #121 build rejects save requests, mixed reports and unsupported markers before creating a stack', async () => {
  for (const [change, reason] of [
    [{ env: undefined }, /SAVE.*false/],
    [{ env: { SAVE: 'true' } }, /SAVE.*false/],
    [{ env: { SAVE: 'hidden' } }, /SAVE/],
    [{ oidc: true, env: { SAVE: 'true' } }, /workspace/i],
    [{ oidc: false }, /workspace/i],
    [{ workspaceVersion: 2 }, /workspace/i],
    [{ workspaceVersion: 1 }, /workspace/i],
    [{ workspace: '/home/runner/_work/hidden/hidden' }, /workspace/i],
    [{ env: { SAVE: 'false', SIZE: '201' } }, /SIZE/],
    [{ env: { SAVE: 'false', KEY: 'hidden' } }, /KEY/],
    [{ settings: ['credentials'] }, /credentials/],
  ]) {
    const plan = { report: { services: [{ ...freshMarker, ...change }] } };
    const t = diskRelease({ plan });
    await t.deliver();
    assert.match(t.failed(), reason, JSON.stringify(change));
    assert.doesNotMatch(JSON.stringify([t.logs, t.failed()]), /hidden/);
    assert.deepEqual([t.of('createStack'), t.of('putSecret'), t.of('runTask')], [[], [], []]);
  }
});

test('one launcher follows candidate cleanup, delayed promotion and rollback across #121 and v2 jobs', async () => {
  const plan = {};
  const t = diskRelease({ canary: 'app', plan, timed: true });
  const next = async (version, service) => {
    plan.report = { services: [service] };
    assert.equal(await t.next(), version);
    assert.equal(t.logs.find((l) => l.handoff).handoff, 'taken over', t.failed());
    const protocol = JSON.parse(t.saw()[0].slice('started '.length)).env.CI_WORKSPACE_VERSION;
    assert.equal(protocol, version === PRIVATE_DISK ? '1' : '2');
    const { archive: link, workspace } = runnerEntry(t.of('putSecret').at(-1));
    assert.equal(link, `https://signed.example/versions/${version}/task.tar.gz?for=900`);
    const run = t.of('runTask').at(-1);
    if (service === redis) {
      assert.equal(workspace, undefined);
      assert.equal(run.volumeConfigurations, undefined);
    } else {
      assert.equal(workspace.version, version === PRIVATE_DISK ? undefined : 2);
      assert.equal(run.volumeConfigurations[0].managedEBSVolume.encrypted, true);
    }
  };
  await next(PRIVATE_DISK, freshMarker);
  t.objects.candidate = VERSION;
  await next(VERSION, redis);
  await next(VERSION, marker);
  delete t.objects.candidate;
  await next(PRIVATE_DISK, freshMarker);
  await next(PRIVATE_DISK, redis);
  t.objects.live = VERSION;
  await next(VERSION, marker);
  t.objects.live = PRIVATE_DISK;
  await next(PRIVATE_DISK, freshMarker);
});

test('a report like #121 never downgrades another release, even with the same patch hash', async () => {
  const t = diskRelease({ plan: { report: { services: [freshMarker] } } });
  for (const version of [VERSION, '2.340.0-9ef516219aa2']) {
    t.objects.live = version;
    t.objects[`versions/${version}/launcher.tar.gz`] = archive;
    await t.next({ version: PRIVATE_DISK });
    assert.equal(JSON.parse(t.saw()[0].slice('started '.length)).env.CI_WORKSPACE_VERSION, '2');
    assert.match(t.failed(), /patched runner.*workspace/i);
    assert.deepEqual([t.of('createStack'), t.of('putSecret'), t.of('runTask')], [[], [], []]);
  }
});

test('a job uses one version from the launcher to its task, though the pointer changes while it starts', async () => {
  const t = published(setup({ plan: { report: { services: [redis] } }, meanwhile: (objects) => { objects.live = `${V2}\n`; } }));
  assert.equal(await t.next(), V1);
  assert.deepEqual(t.fetched(), [V1]);
  const { archive: link } = runnerEntry(t.of('putSecret')[0]);
  assert.equal(link, `https://signed.example/versions/${V1}/task.tar.gz?for=900`);
  assert.equal(container(t.definition(), 'runner').Environment.find((e) => e.Name === 'CI_RUNNER_VERSION').Value, V1);
});

for (const [pointer, m] of [['live', {}], ['candidate', CANARY]]) {
  for (const [how, shortage] of [
    ['refuses the request', (change) => ({ run: (n) => { change(n); return n < 3 ? refused() : MADE; } })],
    ['stops the task before it starts', (change) => ({ task: (_, n) => { change(n); return n < 3 ? unplaced() : running; } })],
  ]) {
    test(`a job keeps its version through all its attempts, though \`${pointer}\` changes while it waits for capacity: ECS ${how}`, async () => {
      // Before the second attempt, and again before the third.
      const t = published(setup({ canary: 'canary', plan: { report: { services: [redis] } }, timed: true, ...shortage((n) => { t.objects[pointer] = n < 2 ? V2 : V3; }) }));
      t.objects[pointer] = V1;
      // Read by mistake, the other pointer would show too.
      if (pointer === 'candidate') t.objects.live = V2;
      assert.equal(await t.next(m), V1);
      assert.equal(t.of('runTask').length, 3);
      assert.deepEqual(t.of('s3.get'), [pointer, `versions/${V1}/launcher.tar.gz`]);
      // One stack and one secret, so every attempt's task has their version.
      assert.equal(new Set(t.of('runTask').map((i) => i.taskDefinition)).size, 1);
      assert.deepEqual([t.of('createStack').length, t.of('putSecret').length], [1, 1]);
      assert.equal(container(t.definition(), 'runner').Environment.find((e) => e.Name === 'CI_RUNNER_VERSION').Value, V1);
      assert.equal(runnerEntry(t.of('putSecret')[0]).archive, `https://signed.example/versions/${V1}/task.tar.gz?for=900`);
      assert.equal(await t.next(m), V3, 'the next job gets what the pointer says by then');
    });
  }
}

const NO_ARM64 = (version) => `This service job can't run on arm64 now: the CI runners use version ${version} of the patched runner, which was made without arm64. Nothing is wrong with the workflow, so don't change it. Re-run the job once whoever runs the CI runners has moved them to a version with arm64.`;

test('on a version with no arm64 archive, as after a rollback, an arm64 job fails before its first step with a message that says so, and x64 jobs still run', async () => {
  const t = setup({ plan: withCache });
  delete t.objects[`versions/${VERSION}/task-arm64.tar.gz`];
  assert.equal(await t.next(ARM), VERSION);
  assert.equal(t.failed(), NO_ARM64(VERSION));
  assert.deepEqual([t.of('createStack'), t.of('runTask'), t.sent], [[], [], []]);
  assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: t.failed(), version: VERSION }]);
  const asked = t.of('s3.has').length;
  assert.equal(await t.next(), VERSION);
  assert.equal(t.logs[0].handoff, 'taken over');
  assert.equal(t.of('s3.has').length, asked, 'nothing more is asked for an x64 job');
});

test('an arm64 job whose archive can\'t be looked for is retried, and never told that there is none', async () => {
  const t = setup({ plan: withCache });
  t.objects[`versions/${VERSION}/task-arm64.tar.gz`] = new Error('Service Unavailable');
  assert.equal(await t.deliver(ARM), 1);
  assert.equal(t.logs.at(-1).error, 'Service Unavailable');
  assert.deepEqual([t.saw(), t.of('runTask')], [[], []]);
});

test('the look for the arm64 archive ends in time if S3 hangs, and the job is retried', async () => {
  const hangs = { from: 0, aws: true };
  const t = setup({ plan: withCache, timed: true, hangs });
  // From then on.
  Object.defineProperty(t.objects, `versions/${VERSION}/launcher.tar.gz`, { get: () => { hangs.from = LIMIT; return archive; } });
  assert.equal(await t.deliver(ARM), 1);
  assert.equal(t.of('s3.has').length, 1);
  assert.ok(t.left() > LIMIT - 60e3, `${t.left()} ms left`);
});

test('an arm64 job that can\'t run with its services is told that first, whatever its version lacks', async () => {
  const t = setup({ plan: { report: { container: true } } });
  delete t.objects[`versions/${VERSION}/task-arm64.tar.gz`];
  await t.deliver(ARM);
  assert.equal(t.failed(), cant('container: needs Docker'));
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

test('a capacity retry keeps the workspace and a lost reply repeats the same request for the same task', async () => {
  const plan = { report: { services: [{ ...marker, env: { SAVE: 'false', SIZE: '137' } }] } };
  const t = setup({ plan, timed: true, run: (n) => n === 1 ? refused() : { lost: awsError('RequestTimeout', 408), made: MADE } });
  assert.equal(await t.deliver(), 0);
  const [first, second, repeated] = t.of('runTask');
  assert.equal(first.volumeConfigurations[0].managedEBSVolume.sizeInGiB, 137);
  assert.notEqual(first.clientToken, second.clientToken);
  assert.deepEqual(second, { ...first, clientToken: second.clientToken });
  assert.deepEqual(repeated, second);
  assert.deepEqual(t.started, [TASK]);
  assert.equal(t.logs.at(-1).launched, TASK);
});

test('cancelling a workspace job before takeover prevents the request or stops the task', async () => {
  const cancelled = { status: 'completed', conclusion: 'cancelled' };
  for (const launched of [false, true]) {
    const t = setup({ plan: withDisk, ...(launched ? { jobLater: cancelled } : { jobNow: cancelled }) });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.logs[0].handoff, 'cancelled');
    if (launched) assert.equal(t.of('runTask')[0].volumeConfigurations[0].managedEBSVolume.terminationPolicy.deleteOnTermination, true);
    else assert.deepEqual(t.of('runTask'), []);
    assert.deepEqual(t.of('stopTask').map((r) => r.task), launched ? [TASK] : []);
    assert.ok(!t.saw().includes('first step'));
  }
});

test('only the exact marker image gets a workspace on Fargate', async () => {
  const images = ['zeroae/volume:v10', 'zeroae/volume:V1', 'ghcr.io/zeroae/volume:v1'];
  const services = images.map((image, i) => ({ id: 'disk' + i, image, ports: [], settings: [] }));
  const t = setup({ plan: { report: { services } } });
  await t.deliver();
  assert.deepEqual(t.definition().ContainerDefinitions.slice(1).map((c) => c.Image), images);
  assert.equal(t.definition().Volumes, undefined);
  assert.equal(t.of('runTask')[0].volumeConfigurations, undefined);
  assert.equal(runnerEntry(t.of('putSecret')[0]).workspace, undefined);
});

test('an ordinary job never fetches the patched runner, on EC2 even with the service label', async () => {
  const t = setup();
  await t.deliver({ services: undefined });
  assert.equal(t.of('runTask').length, 1);
  assert.equal(t.of('runTask')[0].volumeConfigurations, undefined);
  for (const label of ['ci-spot', 'ci-ondemand']) {
    const e = setup({ plan: withDisk });
    assert.equal(await e.deliver({ label }), 0);
    assert.equal(e.of('createFleet').length, 1);
    assert.deepEqual(e.of('runTask'), []);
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
  assert.deepEqual(Object.keys(started.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').sort(), ['CI_HANDOFF_DIR', 'CI_TASK_ARCH', 'CI_WORKSPACE_VERSION', 'DOTNET_SYSTEM_GLOBALIZATION_INVARIANT', 'HOME', 'PATH', 'TMPDIR']);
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
  assert.deepEqual(JSON.parse(container(t.definition(), 'runner').Environment.find((e) => e.Name === 'SERVICE_LAYOUT').Value), services.map(({ settings, ...s }) => ({ ...s, env: [] })));
});

test('the hook is given options:, command:, entrypoint: and volumes: as declared, to compare', async () => {
  const given = { options: '--health-cmd  "a b"', command: 'x  "y z"', entrypoint: '/bin/x', volumes: ['a:/a:ro', 'b:/b:rw'] };
  const t = setup({ plan: { report: { services: [{ ...redis, ...given }] } } });
  await t.deliver();
  const layout = JSON.parse(container(t.definition(), 'runner').Environment.find((e) => e.Name === 'SERVICE_LAYOUT').Value);
  assert.deepEqual(layout, [{ id: 'cache', image: 'redis', ports: ['6379'], env: [], ...given }]);
});

const healthCheck = async (options) => {
  const t = setup({ plan: { report: { services: [{ ...redis, id: 'db', options }] } } });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.failed(), '', options);
  return container(t.definition(), 'db').HealthCheck;
};

test('a service\'s --health-* options become its health check, with Docker\'s defaults written out for those left out', async () => {
  assert.deepEqual(await healthCheck('--health-cmd pg_isready'), { Command: ['CMD-SHELL', 'pg_isready'], Interval: 30, Timeout: 30, Retries: 3, StartPeriod: 0 });
  assert.deepEqual(
    await healthCheck('--health-cmd "pg_isready -U postgres" --health-interval 10s --health-timeout=5s --health-retries 5 --health-start-period 1m30s'),
    { Command: ['CMD-SHELL', 'pg_isready -U postgres'], Interval: 10, Timeout: 5, Retries: 5, StartPeriod: 90 },
  );
});

test('the runner starts once the services with a health check are healthy, and the others have started', async () => {
  const t = setup({ plan: { report: { services: [{ ...redis, id: 'db', options: '--health-cmd true' }, { ...redis, id: 'plain', ports: [] }, { ...redis, id: 'blank', ports: [], options: ' ' }] } } });
  await t.deliver();
  assert.deepEqual(container(t.definition(), 'runner').DependsOn, [
    { ContainerName: 'db', Condition: 'HEALTHY' }, { ContainerName: 'plain', Condition: 'START' }, { ContainerName: 'blank', Condition: 'START' },
  ]);
  for (const id of ['plain', 'blank']) assert.ok(!('HealthCheck' in container(t.definition(), id)));
});

// What .NET 8 on Linux gave a program for each string, recorded: on EC2, GitHub's
// runner hands `options:` to .NET, which splits it.
test('options: is split into words as on EC2', { concurrency: 8 }, (all) => Promise.all([
  ['--health-cmd "a b"', 'a b'],
  ['--health-cmd="a b"', 'a b'],
  ['  --health-cmd \t x  ', 'x'],
  ['--health-cmd "a""b"', 'a"b'],
  ['--health-cmd a"b c"d', 'ab cd'],
  ['--health-cmd "a \\"quoted\\" b"', 'a "quoted" b'],
  ['--health-cmd a\\b', 'a\\b'],
  ['--health-cmd c\\\\"d e"', 'c\\d e'],
  ['--health-cmd a\\"b', 'a"b'],
  ['--health-cmd "open to the end', 'open to the end'],
  ['--health-cmd trailing\\', 'trailing\\'],
  ['--health-cmd \'one', "'one"],
  ['--health-cmd "echo \'a  b\' | grep $X"', "echo 'a  b' | grep $X"],
  ['--health-cmd "a\nb"', 'a\nb'],
  ['--health-cmd é"日本 🐘"', 'é日本 🐘'],
  // The last one wins, as in Docker.
  ['--health-cmd x --health-cmd y', 'y'],
].map(([options, command]) => all.test(options, async () => {
  assert.deepEqual((await healthCheck(options)).Command, ['CMD-SHELL', command]);
}))));

test('a duration is taken as Docker writes it', { concurrency: 8 }, (all) => Promise.all([
  ['5s', 5], ['300s', 300], ['1m30s', 90], ['5m', 300], ['1.5m', 90], ['.5m', 30], ['90000ms', 90], ['1m500ms500ms', 61],
].map(([duration, seconds]) => all.test(duration, async () => {
  assert.equal((await healthCheck(`--health-cmd x --health-interval ${duration}`)).Interval, seconds);
}))));

// The container of a service with these settings beside its image.
const serviceWith = async (settings) => {
  const t = setup({ plan: { report: { services: [{ ...redis, id: 'db', ...settings }] } } });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.failed(), '');
  return container(t.definition(), 'db');
};

test('command: replaces the image\'s default arguments, split into words as options: is', async () => {
  for (const [command, words] of [
    ['redis-server --appendonly yes', ['redis-server', '--appendonly', 'yes']],
    // As YAML's | and > end one: GitHub's runner trims docker's arguments, which end with it.
    ['redis-server\n--appendonly yes\n', ['redis-server\n--appendonly', 'yes']],
    // What .NET 8 on Linux gives a program, as for options: above.
    ['sh -c "echo \'a  b\' | grep $X" \'one two\' a\\"b ""', ['sh', '-c', "echo 'a  b' | grep $X", "'one", "two'", 'a"b', '']],
  ]) {
    const db = await serviceWith({ command });
    assert.deepEqual(db.Command, words);
    assert.ok(!('EntryPoint' in db), 'the image\'s own stays');
  }
});

test('entrypoint: replaces the image\'s start program, and is one program name, never split', async () => {
  for (const entrypoint of ['/entry.sh', '/opt/my tools/start', '/bin/sh -c']) {
    const db = await serviceWith({ entrypoint });
    assert.deepEqual(db.EntryPoint, [entrypoint]);
    // ECS then drops the image's default command, as Docker does: seen live on 2026-12-25.
    assert.ok(!('Command' in db));
  }
  const db = await serviceWith({ entrypoint: 'sh', command: '-c "exec redis-server"' });
  assert.deepEqual([db.EntryPoint, db.Command], [['sh'], ['-c', 'exec redis-server']]);
});

test('a command: of spaces only leaves the image\'s own, as on EC2', async () => {
  for (const command of [' \t ', '\n']) assert.ok(!('Command' in await serviceWith({ command })));
});

test('services share a named volume, which the job\'s steps find at /mnt/services/<name>, and :ro is for the service only', async () => {
  const t = setup({ plan: { report: { services: [
    { ...redis, id: 'web', volumes: ['site:/usr/share/nginx/html:ro', 'my_Data-2:/var/my data:rw'] },
    { ...redis, id: 'db', ports: [], volumes: ['my_Data-2:/data', 'my_Data-2:/copy'] },
    { ...redis, id: 'plain', ports: [], volumes: [] },
  ] } } });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.failed(), '');
  const d = t.definition();
  // With no host path, each is empty and goes with the task.
  assert.deepEqual(d.Volumes, [{ Name: 'site' }, { Name: 'my_Data-2' }]);
  assert.deepEqual(container(d, 'web').MountPoints, [
    { SourceVolume: 'site', ContainerPath: '/usr/share/nginx/html', ReadOnly: true },
    { SourceVolume: 'my_Data-2', ContainerPath: '/var/my data', ReadOnly: false },
  ]);
  assert.deepEqual(container(d, 'db').MountPoints, [
    { SourceVolume: 'my_Data-2', ContainerPath: '/data', ReadOnly: false },
    { SourceVolume: 'my_Data-2', ContainerPath: '/copy', ReadOnly: false },
  ]);
  assert.ok(!('MountPoints' in container(d, 'plain')));
  assert.deepEqual(container(d, 'runner').MountPoints, [
    { SourceVolume: 'site', ContainerPath: '/mnt/services/site' }, { SourceVolume: 'my_Data-2', ContainerPath: '/mnt/services/my_Data-2' },
  ]);
});

// What makes the volumes writable, before any service that has one starts.
const OPENER = '0-volumes';

test('a service volume named workspace stays separate from the runner disk, even with two services sharing it', async () => {
  const disk = { ...marker, env: { SAVE: 'false', SIZE: '137' } };
  const cache = { ...redis, env: { PASSWORD: 'hidden' }, volumes: ['workspace:/data'], options: '--health-cmd "redis-cli ping"' };
  const web = { id: 'web', image: 'nginx', ports: ['80'], settings: [], volumes: ['workspace:/site:ro', 'service-0:/extra'] };
  const t = setup({ plan: { report: { services: [cache, disk, web] } } });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.logs[0].handoff, 'taken over', t.failed());
  const d = t.definition();
  assert.deepEqual(d.ContainerDefinitions.map((c) => c.Name), ['runner', OPENER, 'cache', 'web']);
  const [run] = t.of('runTask');
  assert.equal(run.volumeConfigurations.length, 1);
  const [{ name, managedEBSVolume }] = run.volumeConfigurations;
  assert.equal(managedEBSVolume.sizeInGiB, 137);
  assert.deepEqual(d.Volumes.filter((v) => v.ConfiguredAtLaunch), [{ Name: name, ConfiguredAtLaunch: true }]);
  assert.equal(new Set(d.Volumes.map((v) => v.Name)).size, 3);
  const [shared, extra] = d.Volumes.filter((v) => !v.ConfiguredAtLaunch).map((v) => v.Name);
  const ordinary = [
    { SourceVolume: shared, ContainerPath: '/mnt/services/workspace' },
    { SourceVolume: extra, ContainerPath: '/mnt/services/service-0' },
  ];
  assert.deepEqual(container(d, 'runner').MountPoints, [...ordinary, { SourceVolume: name, ContainerPath: marker.workspace }]);
  assert.deepEqual(container(d, OPENER).MountPoints, ordinary);
  assert.deepEqual(container(d, 'cache').MountPoints, [{ SourceVolume: shared, ContainerPath: '/data', ReadOnly: false }]);
  assert.deepEqual(container(d, 'web').MountPoints, [
    { SourceVolume: shared, ContainerPath: '/site', ReadOnly: true },
    { SourceVolume: extra, ContainerPath: '/extra', ReadOnly: false },
  ]);
  const layout = JSON.parse(environment(t, 'runner').SERVICE_LAYOUT);
  assert.deepEqual(layout.map((s) => s.volumes), [cache.volumes, undefined, web.volumes]);
  assert.deepEqual(container(d, 'runner').DependsOn, [
    { ContainerName: 'cache', Condition: 'HEALTHY' }, { ContainerName: 'web', Condition: 'START' },
  ]);
  for (const id of ['cache', 'web']) assert.deepEqual(container(d, id).DependsOn, [{ ContainerName: OPENER, Condition: 'SUCCESS' }]);
  const [put] = t.of('putSecret');
  assert.deepEqual(Object.keys(JSON.parse(put.SecretString)).sort(), ['cache.PASSWORD', 'runner']);
  assert.deepEqual(runnerEntry(put).workspace, { version: 2, path: marker.workspace, env: disk.env, restore: false });
  assert.deepEqual(environment(t, 'cache'), { CI: 'true', GITHUB_ACTIONS: 'true', PASSWORD: 'hidden' });
  assert.deepEqual(environment(t, 'web'), { CI: 'true', GITHUB_ACTIONS: 'true' });
  assert.equal(container(d, OPENER).Environment, undefined);
  assert.equal(container(d, OPENER).Secrets, undefined);
  assert.deepEqual(run.overrides.containerOverrides.map((c) => c.name), ['runner']);
  assert.doesNotMatch(JSON.stringify([d, t.logs]), /hidden|"137"/);
});

test('a container of its own makes the volumes writable before the services that mount them start', async () => {
  const t = setup({ plan: { report: { services: [
    { ...redis, id: 'web', volumes: ['site:/www:ro', 'data:/data'], env: { TOKEN: 's3cret' } },
    { ...redis, id: 'db', ports: [], volumes: ['data:/x'], options: '--health-cmd true' },
    { ...redis, id: 'plain', ports: [] },
  ] } } });
  await t.deliver();
  const d = t.definition();
  // Nothing else in it: no secret, no value, no role, no right that a service hasn't.
  const { LogConfiguration, ...opener } = container(d, OPENER);
  assert.deepEqual(opener, {
    Name: OPENER, Image: ENV.RUNNER_IMAGE, Essential: false, User: '0',
    EntryPoint: ['find', '/mnt/services/site', '/mnt/services/data', '-maxdepth', '0', '-perm', '/007', '-exec', 'chmod', 'a+rwx', '{}', '+'],
    MountPoints: [{ SourceVolume: 'site', ContainerPath: '/mnt/services/site' }, { SourceVolume: 'data', ContainerPath: '/mnt/services/data' }],
  });
  assert.deepEqual(LogConfiguration, container(d, 'web').LogConfiguration);
  for (const id of ['web', 'db']) assert.deepEqual(container(d, id).DependsOn, [{ ContainerName: OPENER, Condition: 'SUCCESS' }], id);
  assert.ok(!('DependsOn' in container(d, 'plain')));
  // The runner waits for the services only, and the hook knows of them only.
  assert.deepEqual(container(d, 'runner').DependsOn.map((x) => x.ContainerName), ['web', 'db', 'plain']);
  assert.deepEqual(JSON.parse(container(d, 'runner').Environment.find((e) => e.Name === 'SERVICE_LAYOUT').Value).map((x) => x.id), ['web', 'db', 'plain']);
});

test('only a volume\'s top directory is opened, and not one that its image keeps closed to other users', async () => {
  const t = setup({ plan: { report: { services: [{ ...redis, volumes: ['fresh:/a', 'image:/b', 'sticky:/c', 'closed:/d', 'group:/e'] }] } } });
  await t.deliver();
  // Its command, on folders with the modes that volumes have on Fargate.
  const volumes = path.join(t.tmp, 'volumes');
  const modes = { fresh: 0o755, image: 0o750 | 0o001, sticky: 0o1777, closed: 0o700, group: 0o770 };
  for (const [name, mode] of Object.entries({ ...modes, 'fresh/inside': 0o755 })) {
    fs.mkdirSync(path.join(volumes, name), { recursive: true });
    fs.chmodSync(path.join(volumes, name), mode);
  }
  const [program, ...args] = container(t.definition(), OPENER).EntryPoint.map((a) => a.replace('/mnt/services', volumes));
  execFileSync(program, args);
  const mode = (name) => (fs.statSync(path.join(volumes, name)).mode & 0o7777).toString(8);
  assert.deepEqual([...Object.keys(modes), 'fresh/inside'].map(mode), ['777', '777', '1777', '700', '770', '755']);
  fs.rmSync(path.join(volumes, 'fresh'), { recursive: true });
  assert.throws(() => execFileSync(program, args, { stdio: 'ignore' }), 'it fails if it can\'t open one');
});

test('a task has room for 9 services, or 8 with ordinary volumes, with or without a marker', async () => {
  for (const [length, volumes] of [[9, undefined], [8, ['a:/a']]]) {
    const sidecars = Array.from({ length }, (_, i) => ({ ...redis, id: `s${i}`, ports: [], volumes }));
    for (const services of [sidecars, [...sidecars, marker]]) {
      const t = setup({ plan: { report: { services } } });
      await t.deliver();
      assert.equal(t.logs[0].handoff, 'taken over', t.failed());
      assert.equal(t.definition().ContainerDefinitions.length, 10);
    }
    const extra = { ...redis, id: 'extra' };
    const t = setup({ plan: { report: { services: [...sidecars, marker, extra] } } });
    await t.deliver();
    assert.match(t.failed(), new RegExp(`it has ${length + 1} services, and a task holds at most ${length}`));
    assert.deepEqual([t.of('createStack'), t.of('runTask')], [[], []]);
  }
});

test('a job without volumes gets no container but its services\' and the runner\'s', async () => {
  const t = setup({ plan: { report: { services: [redis, { ...redis, id: 'none', ports: [], volumes: [] }] } } });
  await t.deliver();
  assert.deepEqual(t.definition().ContainerDefinitions.map((c) => c.Name), ['runner', 'cache', 'none']);
  assert.ok(!('Volumes' in t.definition()));
});

// A job that can't run with its services: what it is failed with on GitHub.
const cant = (why) => `This job can't run with its services on a Fargate capacity: ${why}. Use ci-spot or ci-ondemand instead.`;
const tooLarge = (env) => new RegExp(`^This job's secret is too large to hand over: \\d{5,} bytes of at most 65,536\\.${env} The job itself takes \\d+, compressed: its steps, secrets, env:, inputs and matrix\\. Shorten what you can, or use ci-spot or ci-ondemand instead\\.$`);
const TOO_LARGE = tooLarge(' Its services\' env: takes 6\\d{4}, names and JSON escapes included\\.');
const REFUSED = [
  // An older patched runner reports each by its name only, `env` too.
  ...['env', 'options', 'volumes', 'command', 'entrypoint', 'credentials'].map((setting) => [
    `${setting}:`, { report: { services: [redis, { ...redis, id: 'db', ports: [], settings: [setting] }] } }, cant(`the service db sets ${setting}`),
  ]),
  ...[
    ['a host folder', '/srv/s3cret:/data', 'from a host folder or the Docker socket'],
    ['a host folder beside the workflow', './s3cret:/data', 'from a host folder or the Docker socket'],
    ['a host folder with ..', 's3cret/..:/data', 'from a host folder or the Docker socket'],
    ['the Docker socket', '/var/run/docker.sock:/var/run/docker.sock', 'from a host folder or the Docker socket'],
    ['only a path', '/s3cret', 'without a name: write it like data:/path'],
    ['only a path, read-only', '/s3cret:ro', 'without a name: write it like data:/path'],
    ['an empty name', ':/s3cret', 'without a name: write it like data:/path'],
    ['nothing', '', 'without a name: write it like data:/path'],
    ['a dot in the name', 's3cret.db:/data', 'with a name that is not made of up to 255 letters, digits, _ and -'],
    ['a name that is too long', `${'s3cret'.repeat(43)}:/data`, 'with a name that is not made of up to 255 letters, digits, _ and -'],
    ['a path that isn\'t absolute', 'data:s3cret', 'with a path that is not absolute, or is / itself'],
    ['no path', 'data:', 'with a path that is not absolute, or is / itself'],
    ['the root as the path', 'data:/s3cret/..', 'with a path that is not absolute, or is / itself'],
    ['another mode', 'data:/s3cret:z', 'with a mode other than ro or rw'],
    ['an empty mode', 'data:/s3cret:', 'with a mode other than ro or rw'],
    ['two modes', 'data:/s3cret:ro:z', 'with a mode other than ro or rw'],
  ].map(([what, volume, why]) => [`volumes: ${what}`, { report: { services: [redis, { ...redis, id: 'db', ports: [], volumes: ['ok:/ok', volume] }] } }, cant(`the service db sets volumes ${why}`)]),
  ['two volumes at one path', { report: { services: [{ ...redis, volumes: ['a:/s3cret', 'b:/s3cret/'] }] } }, cant('the service cache sets volumes with one path twice')],
  // CloudFormation would resolve it, with the launcher's rights: every string of a
  // job that reaches the template.
  ...Object.entries({
    command: 'echo {{resolve:ssm:s3cret}}', 'command that only its words have': 'echo {"{resolve:ssm:s3cret}}', entrypoint: '/{{resolve:ssm:s3cret}}', options: '--health-cmd {{resolve:ssm:s3cret}}',
    volumes: ['data:/{{resolve:ro'], 'volumes as a name': ['{{resolve:ssm:s3cret}}:/data'], 'volumes as a mode': ['data:/data:{{ resolve:ssm:s3cret}}'],
  }).map(([where, value]) => [`a CloudFormation reference in ${where}`, { report: { services: [redis, { ...redis, id: 'db', ports: [], [where.split(' ')[0]]: value }] } },
    cant(`the service db sets ${where.split(' ')[0]} with {{resolve:...}}, which AWS would replace`)]),
  ['a CloudFormation reference as a port', { report: { services: [{ ...redis, ports: ['{{resolve:ssm:s3cret}}'] }] } }, cant('the service cache sets ports that are not like 6379 or 6379:6379')],
  ['a CloudFormation reference as a service\'s name', { report: { services: [{ ...redis, id: '{{resolve:ssm:x}}' }] } }, cant('a service can\'t be named {{resolve:ssm:x}}')],
  ...[
    ['another option', '--health-cmd x --shm-size s3cret', 'sets --shm-size'],
    ['another option with its value attached', '--env=PASSWORD=s3cret', 'sets --env'],
    ['a short option', '-e PASSWORD=s3cret', 'sets -e'],
    ['a short option with its value attached', '--health-cmd x -ps3cret', 'sets -p'],
    ['--no-healthcheck', '--no-healthcheck', 'sets --no-healthcheck'],
    ['--health-start-interval', '--health-cmd x --health-start-interval 5s', 'sets --health-start-interval'],
    ['a health command in single quotes', '--health-cmd \'pg_isready -U s3cret\'', 'sets -U'],
    ['a word that is no option', '--health-cmd \'echo s3cret\'', 'sets options with a word that is no option: double quotes group words, single quotes don\'t'],
    ['an option and its value in one word', '"--health-cmd s3cret"', 'sets options with a word that is no option: double quotes group words, single quotes don\'t'],
    ['an option with no value', '--health-cmd x --health-retries', 'sets --health-retries without a value'],
    ['a health option without a command', '--health-interval 10s --health-retries 5', 'sets --health-interval without --health-cmd: add one, since Fargate never runs a check built into an image'],
    ['an empty health command', '--health-cmd ""', 'sets --health-cmd to nothing: give it a command, since Fargate never runs a check built into an image'],
    // CloudFormation would resolve it, with the launcher's rights.
    ['a CloudFormation reference in a health command', '--health-cmd "echo {{resolve:secretsmanager:ci-runner/github-app}}"', 'sets options with {{resolve:...}}, which AWS would replace'],
    ['one that only the words have', '--health-cmd "echo {"{resolve:ssm:x}}', 'sets options with {{resolve:...}}, which AWS would replace'],
    ['one in a command that a later one replaces', '--health-cmd "{{resolve:ssm:x}}" --health-cmd x', 'sets options with {{resolve:...}}, which AWS would replace'],
    ...['4s', '301s', '0', '10', '10.5s', '500ms', '-10s', 's3cret', '1h', '""', '1e1s'].map((v) => [`an interval of ${v}`, `--health-cmd x --health-interval ${v}`, 'sets --health-interval to something other than 5 to 300 whole seconds, written like 10s or 1m']),
    ...['1s', '61s'].map((v) => [`a timeout of ${v}`, `--health-cmd x --health-timeout ${v}`, 'sets --health-timeout to something other than 2 to 60 whole seconds, written like 10s or 1m']),
    ...['301s', '5m1s'].map((v) => [`a start period of ${v}`, `--health-cmd x --health-start-period ${v}`, 'sets --health-start-period to something other than 0 to 300 whole seconds, written like 10s or 1m']),
    ...['0', '11', '3s', '-1', '2.5'].map((v) => [`${v} retries`, `--health-cmd x --health-retries ${v}`, 'sets --health-retries to something other than a whole number from 1 to 10']),
  ].map(([what, options, why]) => [`options: ${what}`, { report: { services: [redis, { ...redis, id: 'db', ports: [], options }] } }, cant(`the service db ${why}`)]),
  // The names are in the template: see the image below.
  ['a CloudFormation reference as a variable\'s name', { report: { services: [{ ...redis, env: { OK: 'x', '{{resolve:ssm:x}}': 's3cret' } }] } }, cant('the service cache sets env with a name that is not made of letters, digits, _, . and -')],
  ['a variable with no name', { report: { services: [{ ...redis, env: { '': 's3cret' } }] } }, cant('the service cache sets env with a name that is not made of letters, digits, _, . and -')],
  ['several settings', { report: { services: [{ ...redis, settings: ['env', 'options'] }] } }, cant('the service cache sets env, options')],
  ['a setting nobody knows yet', { report: { services: [{ ...redis, settings: ['gpus'] }] } }, cant('the service cache sets gpus')],
  // A newer patched runner may report one in a field of its own.
  ['a setting reported in a new way', { report: { services: [{ ...redis, health: { cmd: 's3cret' } }] } }, cant('the service cache sets health')],
  ['a different port', { report: { services: [{ ...redis, ports: ['6380:6379'] }] } }, cant('the service cache sets ports with two different numbers')],
  ['UDP', { report: { services: [{ ...redis, id: 'dns', ports: ['53:53/udp'] }] } }, cant('the service dns sets ports with UDP')],
  ['a port out of range', { report: { services: [{ ...redis, ports: ['70000'] }] } }, cant('the service cache sets ports that are not like 6379 or 6379:6379')],
  ['two services on one port', { report: { services: [redis, { ...redis, id: 'other', ports: ['6379:6379'] }] } }, cant('the services cache and other use the same port')],
  ['two services on one port with a marker between them', { report: { services: [redis, marker, { ...redis, id: 'other', ports: ['6379:6379'] }] } }, cant('the services cache and other use the same port')],
  // ECS takes 10 containers in a task.
  ['more services than a task holds', { report: { services: Array.from({ length: 10 }, (_, i) => ({ ...redis, id: `s${i}`, ports: [] })) } }, cant('it has 10 services, and a task holds at most 9')],
  ['more services than a task with volumes holds', { report: { services: Array.from({ length: 9 }, (_, i) => ({ ...redis, id: `s${i}`, ports: [], ...(i === 5 && { volumes: ['a:/a'] }) })) } }, cant('it has 9 services, and a task holds at most 8 if one has volumes')],
  // GitHub's ids start with a letter or _.
  ['a service named as the container that opens the volumes', { report: { services: [{ ...redis, id: '0-volumes' }] } }, cant('a service can\'t be named 0-volumes')],
  ['a service named as our own container', { report: { services: [{ ...redis, id: 'runner' }] } }, cant('a service can\'t be named runner')],
  // CloudFormation would resolve it, with the launcher's rights.
  ['a CloudFormation reference as an image', { report: { services: [{ ...redis, image: '{{resolve:secretsmanager:ci-runner/github-app}}' }] } }, cant('the image of the service cache is not a valid name')],
  ['container:', { report: { container: true } }, cant('container: needs Docker')],
  ['services that don\'t evaluate', { report: { error: 'Unrecognized function' } }, 'GitHub could not evaluate this job\'s services: Unrecognized function'],
  ['a job too large for the secret', { job: JSON.stringify(crypto.randomBytes(60000).toString('base64')) }, tooLarge('')],
  ['env: values too large for the secret', { report: { services: [{ ...redis, env: { A: 'x'.repeat(40000), B: 'x'.repeat(26000) } }] } }, TOO_LARGE],
  ['a command that a template can\'t hold', { report: { services: [{ ...redis, command: 's3cret '.repeat(5000) }] } },
    /^This job's services are too large for one Fargate task: \d{5,} bytes of at most 51,200 in its CloudFormation template\. Declare less for them: .* a shorter command:/],
  ['more variables than a template holds', { report: { services: [{ ...redis, env: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`MY_SERVICE_SETTING_${i}`, 's3cret'])) }] } },
    /^This job's services are too large for one Fargate task: \d{5} bytes of at most 51,200 in its CloudFormation template\. Declare less for them: fewer or shorter names under env:, or a shorter command:, options: or volumes:\. Or use ci-spot or ci-ondemand instead\.$/],
  // 3 bytes each.
  ['env: values too large in bytes, though not in characters', { report: { services: [{ ...redis, env: { A: '日'.repeat(22000) } }] } }, TOO_LARGE],
];
// Together, since each mostly waits for its patched runner to start.
test('a job that can\'t run with its services is failed on GitHub, gets no stack and no task, and is not retried', { concurrency: 8 }, (all) => Promise.all(
  // In the same words on both architectures.
  REFUSED.flatMap(([what, plan, why]) => ARCHES.map(([arch, m]) => all.test(`${what}, on ${arch}`, async () => {
    const t = setup({ plan });
    assert.equal(await t.deliver(m), 0);
    if (why instanceof RegExp) assert.match(t.failed(), why); else assert.equal(t.failed(), why);
    assert.deepEqual([t.of('createStack'), t.of('runTask'), t.sent], [[], [], []]);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: t.failed(), version: VERSION }]);
    assert.deepEqual(t.runners(), []);
  }))),
));

test('a job stack that can\'t be made, or a task that ECS refuses, fails the accepted job with the reason', async () => {
  for (const [given, why] of [
    [{ stack: [new Error('Rate exceeded')] }, /Rate exceeded/],
    [{ stack: ['CREATE_IN_PROGRESS', 'CREATE_FAILED'] }, /too many containers/],
    // What ECS counts isn't documented: about 260 bytes for each variable.
    [{ stack: ['CREATE_FAILED'], stackError: 'Resource handler returned message: "Invalid request provided: Create TaskDefinition: Actual length: \'66179\'. Max allowed length is \'65536\' bytes. (Service: AmazonECS; Status Code: 400)"' },
      /^This job's services are too large for one Fargate task: 66179 bytes of at most 65,536 in its task definition\. Declare less for them: fewer or shorter names/],
    [{ run: { tasks: [], failures: [{ reason: 'MISSING', detail: 'x64' }, { reason: 'MISSING', detail: 'x64' }] } }, /^no task launched: MISSING: x64$/],
  ]) {
    const t = setup({ plan: { report: { services: [redis] } }, ...given });
    assert.equal(await t.deliver(), 0);
    assert.match(t.failed(), why);
    assert.deepEqual(t.sent, []);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: t.failed(), version: VERSION }]);
  }
});

const wait = (logs) => logs.filter((l) => l.no_capacity);
for (const [how, given, arch, m, cpu] of [
  ['refuses the request', { run: (n) => (n < 3 ? refused() : MADE) }],
  ['refuses the request with an error', { run: (n) => (n < 3 ? awsError('ClientException', 400, NO_CAPACITY) : MADE) }],
  ['stops the task before it starts', { task: (_, n) => (n < 3 ? unplaced() : running) }],
  ['stops the task as for a Spot reclaim', { task: (_, n) => (n < 3 ? unplaced({ stopCode: 'SpotInterruption', stoppedReason: 'Your Spot Task was interrupted.' }) : running) }],
].flatMap(([how, given]) => ARCHES.map(([arch, m, cpu]) => [how, given, arch, m, cpu]))) {
  test(`a service job on ${arch} waits out a capacity shortage in which ECS ${how}, and starts once capacity is back`, async () => {
    const t = setup({ plan: withCache, timed: true, ...given });
    assert.equal(await t.deliver(m), 0);
    assert.equal(t.definition().RuntimePlatform.CpuArchitecture, cpu);
    assert.equal(t.failed(), '');
    assert.equal(t.of('runTask').length, 3);
    assert.equal(t.of('createStack').length, 1);
    assert.equal(new Set(t.of('runTask').map((i) => i.clientToken)).size, 3, 'a repeated token would get the first refusal again');
    for (const { clientToken } of t.of('runTask')) assert.match(clientToken, /^[!-~]{1,64}$/);
    // The same request but for its token: one stack, one name, one version.
    assert.equal(new Set(t.of('runTask').map(({ clientToken, ...i }) => JSON.stringify(i))).size, 1);
    assert.deepEqual([...new Set(t.of('s3.get'))], ['live', `versions/${VERSION}/launcher.tar.gz`]);
    assert.deepEqual(t.of('stopTask'), []);
    const [last] = t.started.slice(-1);
    assert.deepEqual(t.logs.filter((l) => l.handoff), [{ repo: 'zeroae/app', job_id: 555, handoff: 'taken over', task: last, version: VERSION }]);
    assert.deepEqual(wait(t.logs).map((l) => [l.repo, l.job_id, l.no_capacity, l.attempt]), [['zeroae/app', 555, 'ci-fargate-spot', 2], ['zeroae/app', 555, 'ci-fargate-spot', 3]]);
    for (const l of wait(t.logs)) assert.match(l.reason, /^(?:no task launched: )?(?:Capacity is unavailable|Your Spot Task was interrupted)/);
    assert.ok(wait(t.logs)[0].waited_s >= 10 && wait(t.logs)[1].waited_s > wait(t.logs)[0].waited_s);
  });
}

// The seconds from the first request for the job's task to each of them.
const requestTimes = (t) => t.times.map((at) => (at - t.times[0]) / 1e3);

test('a job is failed when capacity does not come back in 5 minutes, and no attempt starts after them', async () => {
  for (const [given, m] of [{ run: refused() }, { task: unplaced() }, { task: unplaced({ stopCode: 'SpotInterruption', stoppedReason: undefined }) }].flatMap((g) => ARCHES.map(([, m]) => [g, m]))) {
    const t = setup({ plan: withCache, timed: true, watch: Infinity, ...given });
    assert.equal(await t.deliver(m), 0);
    const times = requestTimes(t);
    assert.ok(times.at(-1) <= 300 && times.at(-1) >= 270, `the last at ${times.at(-1)} s`);
    assert.ok(times.length >= 15, `${times.length} attempts`);
    assert.match(t.failed(), new RegExp(`^AWS had no ci-fargate-spot capacity for this job: its CI runner asked for it ${times.length} times in 3\\d\\d s\\. Re-run it later, or with ci-fargate in its runs-on, which has capacity of its own\\.$`));
    assert.equal(t.of('createStack').length, 1);
    assert.deepEqual(t.of('stopTask'), [], 'every task has ended');
    assert.deepEqual(t.logs.filter((l) => l.handoff), [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: t.failed(), version: VERSION }]);
    assert.equal(wait(t.logs).length, times.length - 1, 'one line for each retry');
    assert.deepEqual([t.sent, t.of('createFleet')], [[], []], 'never queued again, nor moved to another capacity');
    assert.deepEqual([...new Set(t.of('runTask').map((i) => i.capacityProviderStrategy[0].capacityProvider))], ['FARGATE_SPOT']);
  }
});

test('an arm64 service job never asks for the zone where Fargate has no arm64, in any attempt; an x64 one always may use it', async () => {
  for (const [m, subnets] of [[ARM, ['subnet-a', 'subnet-c']], [{}, ['subnet-a', 'subnet-b', 'subnet-c']]]) {
    const t = setup({ plan: withCache, timed: true, zones: 'use1-az1,use1-az3,use1-az4', run: (n) => (n < 3 ? refused() : MADE) });
    await t.deliver(m);
    assert.deepEqual(t.of('runTask').map((i) => i.networkConfiguration.awsvpcConfiguration.subnets), [subnets, subnets, subnets]);
    assert.equal(t.logs.at(-1).launched, t.started[0]);
  }
});

// How the message for a shortage begins, for this many attempts.
const shortOf = (tries) => `AWS had no ci-fargate-spot capacity for this job: its CI runner asked for it ${tries === 1 ? 'once' : `${tries} times`} in `;
const HINT = 'Re-run it later, or with ci-fargate in its runs-on, which has capacity of its own.';
const UNREAD = 'GET /repos/zeroae/app/actions/jobs/555: 502 Bad Gateway';
// A throttled request, which ECS did nothing for.
const throttled = awsError('ThrottlingException', 400, 'Rate exceeded');

test('a GitHub that can\'t be read costs a job that waits for capacity only time', async () => {
  for (const [what, given] of [
    ['between attempts', { run: (n) => (n < 3 ? refused() : MADE) }],
    ['between attempts, as if the job were gone', { run: (n) => (n < 3 ? refused() : MADE), as: 'missing' }],
    ['once ECS stopped the task', { task: (_, n) => (n < 3 ? unplaced() : running) }],
    ['while ECS throttles', { run: (n) => (n < 3 ? throttled : MADE) }],
  ]) {
    const t = setup({ plan: withCache, timed: true, outage: (s) => s > 1 && s < 200 && (given.as || true), ...given });
    assert.equal(await t.deliver(), 0);
    const times = requestTimes(t);
    assert.ok(times.length === 3 && times[1] >= 200 && times[1] < 210, `${what}: ${times}`);
    assert.equal(t.logs.find((l) => l.handoff).handoff, 'taken over', what);
  }
});

test('a job whose GitHub can\'t be read until the 5 minutes end is failed for the shortage, with that as the last thing that went wrong', async () => {
  for (const [given, tries, last] of [
    [{ run: refused(), outage: (s) => s > 40 && s < 303 }, 3, UNREAD],
    [{ run: refused(), outage: (s) => s > 1 && s < 303 && 'missing' }, 1, 'it did not show the job'],
  ]) {
    const t = setup({ plan: withCache, timed: true, ...given });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.of('runTask').length, tries);
    assert.match(t.failed().replace(shortOf(tries), ''), /^30\d s\. /);
    assert.ok(t.failed().startsWith(shortOf(tries)) && t.failed().endsWith(` s. What went wrong last: GitHub could not be read, to tell whether the job was still this CI runner's: ${last}. ${HINT}`), t.failed());
  }
});

test('a job cancelled while GitHub can\'t be read and there is no capacity ends promptly', async () => {
  // A cancellation is noticed once the read under way has ended, and then read from GitHub.
  for (const [most, hangs] of [[10, { from: 0 }], [35, { from: LIMIT - 60e3, slow: true }]]) {
    let at;
    const t = setup({ plan: { ...withCache, cancelled: 'cancel' }, timed: true, run: refused(), hangs, outage: (s) => {
      if (s > 100 && !at) { at = t.waited(); fs.writeFileSync(t.file('cancel'), ''); }
      return s > 20 && t.saw().at(-1) !== 'cancelled';
    } });
    await t.deliver();
    assert.ok(t.waited() - at <= most, `${t.waited() - at} s`);
    assert.equal(t.logs.at(-1).handoff, 'cancelled');
  }
});

test('a wait for capacity that ends for another reason still says that there was none, how often it was asked for, and what to try', async () => {
  const lost = awsError('ServerException', 500, 'Service Unavailable.');
  for (const [given, last] of [
    [{ run: (n) => (n < 4 ? refused() : throttled) }, 'Rate exceeded'],
    [{ run: (n) => { if (n < 4) return refused(); throw lost; } }, 'ECS did not say whether it started the job\'s task: Service Unavailable'],
    // A job stack that took long leaves less time than the 5 minutes.
    [{ run: refused(), spent: 700e3 }, 'no time left to start the task'],
  ]) {
    const t = setup({ plan: withCache, timed: true, watch: Infinity, ...given });
    assert.equal(await t.deliver(), 0);
    const tries = new Set(t.of('runTask').map((i) => i.clientToken)).size;
    assert.ok(t.failed().startsWith(shortOf(tries)) && t.failed().endsWith(` s. What went wrong last: ${last}. ${HINT}`), t.failed());
    assert.equal(t.logs.find((l) => l.handoff).why, t.failed());
  }
});

test('a throttled request is not sent later than 5 minutes after the first one', async () => {
  for (const first of [1, 5, 18, 19, 20, 21]) {
    const t = setup({ plan: withCache, timed: true, watch: Infinity, run: (n) => (n < first ? refused() : throttled) });
    await t.deliver();
    assert.ok(requestTimes(t).at(-1) <= 300 && requestTimes(t).at(-1) >= 270, `from the request ${first} on: ${requestTimes(t).at(-1)} s`);
  }
  // It may be about a task that ECS has: this is no new attempt.
  const t = setup({ plan: withCache, timed: true, watch: Infinity, listed: [], run: (n) => { if (n < 20) return refused(); throw n === 20 ? awsError('ServerException', 500) : throttled; } });
  await t.deliver();
  assert.ok(requestTimes(t).at(-1) > 300, `${requestTimes(t).at(-1)} s`);
});

test('the other Fargate capacity is suggested only to a job that fits its whole vCPU budget', async () => {
  // The budgets of these tests: 24 for ci-fargate-spot, 8 for ci-fargate.
  for (const [label, vcpus, hint] of [
    ['ci-fargate-spot', 8, 'Re-run it later, or with ci-fargate in its runs-on, which has capacity of its own.'],
    ['ci-fargate-spot', 16, 'Re-run it later.'],
    ['ci-fargate', 8, 'Re-run it later, or with ci-fargate-spot in its runs-on, which has capacity of its own.'],
  ]) {
    const t = setup({ plan: withCache, timed: true, run: refused() });
    await t.deliver({ label, vcpus });
    assert.ok(t.failed().startsWith(`AWS had no ${label} capacity for this job: `) && t.failed().endsWith(` s. ${hint}`), t.failed());
  }
});

const LIMIT_REACHED = 'You\u2019ve reached the limit on the number of vCPUs you can run concurrently';
const OWN = '(this is the AWS account\'s own limit, not a lack of capacity: re-run the job later, or have the limit raised)';
for (const [what, given, why] of [
  ['the account\'s limit, as an answer', { run: refused(LIMIT_REACHED) }, `no task launched: ${LIMIT_REACHED} ${OWN}`],
  ['the account\'s limit, as an error', { run: awsError('ThrottlingException', 400, LIMIT_REACHED) }, `${LIMIT_REACHED} ${OWN}`],
  ['the account\'s limit, by a stopped task', { task: unplaced({ stoppedReason: LIMIT_REACHED }) }, `The job's task ended before its first step: ${LIMIT_REACHED} ${OWN}`],
  ['a reason nobody knows, as an answer', { run: refused('Fargate is out of s3cret') }, 'no task launched: Fargate is out of [command of cache]'],
  ['a reason nobody knows, as an error', { run: awsError('ClientException', 400, 'Fargate is out of s3cret') }, 'Fargate is out of [command of cache]'],
  ['a reason nobody knows, by a stopped task', { task: unplaced({ stoppedReason: 'Fargate is out of s3cret' }) }, 'The job\'s task ended before its first step: Fargate is out of [command of cache]'],
  // It had its capacity, and was reclaimed while its services started.
  ['a Spot reclaim', { task: unplaced({ stopCode: 'SpotInterruption', stoppedReason: 'Your Spot Task was interrupted.', pullStartedAt: new Date(T0) }) }, 'The job\'s task ended before its first step: Your Spot Task was interrupted.'],
]) {
  test(`a task that can't start for ${what}, fails its job at once, and is not tried again`, async () => {
    const t = setup({ plan: { report: { services: [{ ...redis, command: 's3cret' }] } }, timed: true, watch: Infinity, ...given });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.failed(), why);
    assert.equal(t.of('runTask').length, 1);
    assert.ok(t.waited() < 30, `${t.waited()} s`);
    assert.equal(t.logs.find((l) => l.handoff).why, why);
  });
}

for (const [sign, task, had] of machineCases) {
  test(`a task stopped as a Spot interruption, with ${sign}, ${had ? 'fails its job: it was reclaimed' : 'is a shortage, and is tried again'}`, async () => {
    const t = setup({ plan: withCache, timed: true, task: (_, n) => (n === 1 ? task : running), ...(had && { watch: Infinity }) });
    await t.deliver();
    assert.equal(t.of('runTask').length, had ? 1 : 2);
    assert.deepEqual(t.logs.filter((l) => l.handoff).map((l) => l.handoff), [had ? 'failed' : 'taken over']);
  });
}

// ECS may say why no machine came of a container too, or only there.
const because = (stoppedReason, reason, ...more) => unplaced({ stoppedReason, containers: [{ name: 'runner', lastStatus: 'STOPPED' }, { name: 'cache', lastStatus: 'STOPPED', reason }, ...more] });
test('a task whose container alone says that there was no capacity is a shortage, and is tried again', async () => {
  for (const reason of [NO_CAPACITY, `ResourceError: ${NO_CAPACITY}`]) {
    const t = setup({ plan: withCache, timed: true, task: (_, n) => (n < 3 ? because('Task failed to start', reason) : running) });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.failed(), '');
    assert.equal(t.of('runTask').length, 3);
    assert.deepEqual(wait(t.logs).map((l) => l.reason), [reason, reason]);
  }
});

test('the account\'s limit is said once, and as its own, wherever ECS gives it', async () => {
  const full = `${LIMIT_REACHED}.`;
  const ended = 'The job\'s task ended before its first step: ';
  for (const plan of [withCache, checked('cache')]) {
    for (const [task, why] of [
      [because(full, full), `${ended}${full} ${OWN}`],
      [because(full, full, { name: 'other', reason: full }), `${ended}${full} ${OWN}`],
      // One may be cut off, or go on.
      [because(LIMIT_REACHED, full), `${ended}${full} ${OWN}`],
      [because(full, LIMIT_REACHED), `${ended}${full} ${OWN}`],
      [because('Task failed to start', full), `${ended}Task failed to start; ${full} ${OWN}`],
    ]) {
      const t = setup({ plan, timed: true, watch: Infinity, task });
      assert.equal(await t.deliver(), 0);
      assert.equal(t.failed(), why);
      assert.equal(t.of('runTask').length, 1);
    }
  }
});

test('the container for the volumes is not blamed for a reason that is about the whole task', async () => {
  const plan = { report: { services: [{ ...redis, volumes: ['data:/data'] }] } };
  for (const task of [because('Task failed to start', NO_CAPACITY, { name: '0-volumes', reason: NO_CAPACITY }),
    unplaced({ stopCode: 'SpotInterruption', stoppedReason: 'Your Spot Task was interrupted.', containers: [{ name: '0-volumes', reason: 'Your Spot Task was interrupted.' }] })]) {
    const short = setup({ plan, timed: true, task: (_, n) => (n === 1 ? task : running) });
    await short.deliver();
    assert.deepEqual([short.failed(), short.of('runTask').length], ['', 2]);
  }
  const t = setup({ plan, timed: true, watch: Infinity, task: because(LIMIT_REACHED, LIMIT_REACHED, { name: '0-volumes', reason: LIMIT_REACHED }) });
  await t.deliver();
  assert.equal(t.failed(), `The job's task ended before its first step: ${LIMIT_REACHED} ${OWN}`);
});

test('a service that ran and failed is still named beside a reason that is about the whole task', async () => {
  const t = setup({ plan: checked('cache'), timed: true, watch: Infinity, task: unplaced({ stoppedReason: 'Task failed to start', containers: [{ name: 'runner' }, { name: 'cache', exitCode: 3, reason: LIMIT_REACHED }] }) });
  await t.deliver();
  assert.equal(t.failed(), `The job's task ended before its first step: Task failed to start; ${LIMIT_REACHED} ${OWN}\ncache exited with code 3, maybe only because the task ended. Its log: ${logOf('cache')}`);
});

test('the line of a new attempt has the reason as ECS gave it, without the values of the services', async () => {
  for (const given of [{ run: (n) => (n === 1 ? refused(`${NO_CAPACITY} for s3cret`) : MADE) }, { task: (_, n) => (n === 1 ? unplaced({ stoppedReason: `${NO_CAPACITY} for s3cret` }) : running) }]) {
    const t = setup({ plan: { report: { services: [{ ...redis, command: 's3cret' }] } }, timed: true, ...given });
    await t.deliver();
    assert.deepEqual(wait(t.logs).map((l) => l.reason), [`${NO_CAPACITY} for [command of cache]`]);
  }
});

test('a new attempt waits until ECS shows that the task before it has ended', async () => {
  const shown = [];
  let looks = 0;
  const t = setup({ plan: withCache, timed: true, task: (_, n) => {
    if (n > 1) return running;
    // Told to stop, still taken down, and twice not to be read.
    const [state] = [['PROVISIONING'], [new Error('Rate exceeded')], ['DEPROVISIONING'], [null], ['DEPROVISIONING'], ['STOPPED']][looks++] || ['STOPPED'];
    shown.push([state, t.of('runTask').length]);
    return typeof state === 'string' ? unplaced({ lastStatus: state }) : state;
  } });
  await t.deliver();
  assert.deepEqual(shown.map(([, requests]) => requests), [1, 1, 1, 1, 1, 1]);
  assert.equal(t.of('runTask').length, 2);
  assert.equal(t.logs.at(-2).handoff, 'taken over');
});

test('a task that ECS never shows as ended gets no second one beside it, and is stopped', async () => {
  let looks = 0;
  for (const task of [
    unplaced({ lastStatus: 'DEPROVISIONING' }),
    () => (looks++ ? new Error('Rate exceeded') : unplaced({ lastStatus: 'DEPROVISIONING' })),
    // Still waiting for its capacity.
    { desiredStatus: 'RUNNING', lastStatus: 'PENDING', containers: [{ name: 'runner', lastStatus: 'PENDING' }] },
  ]) {
    const t = setup({ plan: withCache, timed: true, watch: Infinity, task });
    await t.deliver();
    assert.equal(t.of('runTask').length, 1);
    assert.match(t.failed(), /^AWS had no ci-fargate-spot capacity for this job: its CI runner asked for it once in 3\d\d s\. /);
    assert.deepEqual(t.of('stopTask').map((s) => s.task), [TASK]);
  }
});

test('a task that ECS never shows at all fails the job, and is stopped', async () => {
  const t = setup({ plan: withCache, timed: true, watch: Infinity, task: new Error('Rate exceeded') });
  await t.deliver();
  assert.match(t.failed(), /^ECS did not show the job's task for 30\d s after it was started, so the job could not be handed to it$/);
  assert.deepEqual([t.of('runTask').length, t.of('stopTask').map((s) => s.task)], [1, [TASK]]);
});

// What the client of the launcher sees when a request may have reached ECS or not.
const UNSURE = [
  ['no answer in time', awsError('TimeoutError', undefined, 'The operation was aborted due to timeout')],
  ['a lost connection', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
  ['a server error', awsError('ServerException', 500, 'Service Unavailable. Please try again later.')],
  ['a request cut off', awsError('RequestAbortedException', 400)],
  ['a conflict with a task it has', awsError('ConflictException', 400)],
];
for (const [what, lost] of UNSURE) {
  test(`after ${what}, the same request is sent again with its token, whether ECS started the task or not`, async () => {
    for (const made of [MADE, undefined]) {
      const t = setup({ plan: withCache, timed: true, run: (n) => (n < 3 ? { lost, made } : MADE) });
      await t.deliver();
      const requests = t.of('runTask');
      assert.equal(requests.length, made ? 2 : 3);
      for (const r of requests) assert.deepEqual(r, requests[0]);
      assert.equal(t.started.length, 1, 'one task');
      assert.deepEqual(t.logs.filter((l) => l.handoff), [{ repo: 'zeroae/app', job_id: 555, handoff: 'taken over', task: TASK, version: VERSION }]);
      assert.deepEqual(wait(t.logs), [], 'no shortage');
      assert.equal(t.of('putSecret').length, 1, 'the secret is not touched while a task may start from it');
    }
  });
}

test('a lost answer that was a refusal comes again with its token, and only then is there a new attempt', async () => {
  const t = setup({ plan: withCache, timed: true, run: (n) => (n === 1 ? { lost: awsError('ServerException', 500), made: refused() } : MADE) });
  await t.deliver();
  assert.deepEqual(t.of('runTask').map((i) => i.clientToken.at(-1)), ['1', '1', '2']);
  assert.equal(t.started.length, 1);
});

test('a throttled request is a clear no: it is sent again, and ECS is not searched for a task', async () => {
  const t = setup({ plan: withCache, timed: true, run: (n) => (n < 4 ? throttled : MADE) });
  await t.deliver();
  assert.equal(new Set(t.of('runTask').map((i) => i.clientToken)).size, 1);
  assert.equal(t.started.length, 1);
  const never = setup({ plan: withCache, timed: true, run: throttled });
  await never.deliver();
  assert.equal(never.failed(), 'Rate exceeded');
  assert.deepEqual(never.logs.map((l) => [l.handoff, l.unstopped]), [['failed', undefined]]);
  assert.deepEqual(never.of('listTasks').filter((i) => i.startedBy), []);
});

test('a job whose request never gets a sure answer has its task found by its stack\'s name and stopped, or named in the log', async () => {
  const lost = awsError('ServerException', 500, 'Service Unavailable');
  const unsure = 'ECS did not say whether it started the job\'s task: Service Unavailable';
  for (const [given, end, stops] of [
    [{ listed: [TASK] }, { task: TASK }, [TASK]],
    // ECS shows it a moment late.
    [{ late: 2 }, { task: TASK }, [TASK]],
    [{ listed: [] }, { unstopped: `${unsure}. It shows none started by ${STACK}` }, []],
    [{ listed: new Error('Rate exceeded') }, { unstopped: `${unsure}. Its tasks can't be listed either: Rate exceeded` }, []],
    [{ listed: [TASK], stopFails: new Error('not authorized') }, { unstopped: 'not authorized', task: TASK }, [TASK]],
    // Once it was unsure, a clear no to the same request later doesn't settle it.
    [{ listed: [TASK], run: (n) => { throw n === 1 ? lost : awsError('ThrottlingException', 400, 'Rate exceeded'); } }, { task: TASK }, [TASK]],
    [{ listed: [TASK], run: (n) => { throw n === 1 ? lost : awsError('ClientException', 400, NO_CAPACITY); } }, { task: TASK }, [TASK]],
    [{ listed: [TASK], run: (n) => { throw n === 1 ? lost : awsError('AccessDeniedException', 400, 'denied'); } }, { task: TASK, why: 'denied' }, [TASK]],
  ]) {
    const t = setup({ plan: withCache, timed: true, run: () => { throw lost; }, ...given });
    assert.equal(await t.deliver(), 0);
    assert.equal(new Set(t.of('runTask').map((i) => i.clientToken)).size, 1, 'never a second attempt');
    assert.deepEqual(t.of('stopTask').map((s) => s.task), stops);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: end.why || unsure, ...end, version: VERSION }]);
    assert.equal(t.failed(), end.why || unsure);
  }
});

test('a job cancelled at any point of the wait for capacity ends at once, and gets no other task', async () => {
  // GitHub tells the patched runner, whose session is open.
  const cancel = (t, file) => fs.writeFileSync(file || t.file('cancel'), '');
  for (const [what, given, stops] of [
    ['between two attempts', (at) => ({ run: (n) => { if (n === 2) at(); return refused(); } }), []],
    ['while ECS stops the task', (at) => ({ task: () => { at(); return unplaced({ lastStatus: 'DEPROVISIONING' }); } }), [TASK]],
    ['while the task waits for its capacity', (at) => ({ task: () => { at(); return { desiredStatus: 'RUNNING', lastStatus: 'PENDING' }; } }), [TASK]],
    ['while ECS gives no sure answer', (at) => ({ run: () => { at(); return { lost: awsError('ServerException', 500), made: MADE }; } }), [TASK]],
  ]) {
    let at;
    const t = setup({ plan: { ...withCache, cancelled: 'cancel' }, watch: Infinity, timed: true, ...given(() => { at ??= t.waited(); cancel(t); }) });
    assert.equal(await t.deliver(), 0);
    assert.ok(t.waited() - at <= 10, `${what}: ${t.waited() - at} s`);
    assert.equal(t.failed(), '');
    assert.ok(t.of('runTask').length <= 2, what);
    assert.deepEqual(t.of('stopTask').map((s) => s.task), stops, what);
    assert.equal(t.logs.at(-1).handoff, 'cancelled', what);
  }
});

test('a job that GitHub shows as ended before an attempt gets no task, though its runner was not told', async () => {
  const t = setup({ plan: withCache, timed: true, run: () => { Object.assign(t.job, { status: 'completed', conclusion: 'cancelled' }); return refused(); } });
  await t.deliver();
  assert.equal(t.of('runTask').length, 1);
  assert.equal(t.logs.at(-1).handoff, 'cancelled');
  assert.deepEqual(wait(t.logs), [], 'no attempt, no line');
});

test('other jobs launch beside a service job that waits for capacity, within the budget it leaves, all of which is free once its wait ends', async () => {
  // Both architectures share a capacity's budget and its waiting line.
  for (const [end, given, m, others] of [
    ['failed', {}, {}, {}],
    ['cancelled', { plan: { ...withCache, cancelled: 'cancel' }, watch: Infinity }, {}, {}],
    ['failed', {}, ARM, {}],
    ['cancelled', { plan: { ...withCache, cancelled: 'cancel' }, watch: Infinity }, ARM, ARM],
    ['failed', {}, {}, ARM],
  ]) {
    const line = fakeTable();
    // Ordinary jobs, each with its own copy of the launcher, at the same moment as the
    // service job: a place that only lapsed would still count.
    const other = async (job_id, vcpus, label = MSG.label) => {
      const o = setup({ line });
      await o.deliver({ ...others, job_id, vcpus, label, services: undefined });
      return o.logs[0].launched ? 'launched' : [o.logs[0].deferred, o.logs[0].kept_vcpus];
    };
    let beside;
    const t = setup({ plan: withCache, ...given, line, timed: true, run: async (n) => {
      if (n === 2) {
        beside = [await other(556, 8), await other(557, 2), await other(558, 8, 'ci-fargate')];
        if (end === 'cancelled') fs.writeFileSync(t.file('cancel'), '');
      }
      return refused();
    } });
    await t.deliver({ ...m, vcpus: 16 });
    // 16 for the service job and 8 for the first of the others are the whole 24.
    assert.deepEqual(beside, ['launched', ['0+2 of 24 fargate-spot vCPUs', 24], 'launched'], end);
    assert.equal(t.logs.at(-1).handoff, end);
    assert.equal(await other(557, 2), 'launched', end);
  }
});

// What Fargate shows of a task, as seen live on 2026-12-27: its network interface, and
// while it pulls the images no more than that.
const eni = (status) => ({ attachments: [{ type: 'ElasticNetworkInterface', status }] });
test('an image that takes long to pull is not taken for a lack of capacity, after a shortage either', async () => {
  for (const [refusals, plan] of [[0, withCache], [19, withCache], [0, checked('cache')], [19, checked('cache')]]) {
    let since;
    const t = setup({ plan, timed: true, run: (n) => (n <= refusals ? refused() : MADE), task: () => {
      since ??= t.waited();
      const s = t.waited() - since;
      const pending = { desiredStatus: 'RUNNING', lastStatus: s < 9 ? 'PROVISIONING' : 'PENDING', containers: [{ name: 'runner', lastStatus: 'PENDING' }, { name: 'cache', lastStatus: 'PENDING' }] };
      if (s < 330) return { ...pending, ...eni(s < 3 ? 'PRECREATED' : s < 6 ? 'ATTACHING' : 'ATTACHED') };
      return { ...running, pullStartedAt: new Date(T0), ...eni('ATTACHED') };
    } });
    await t.deliver();
    assert.equal(t.failed(), '');
    assert.equal(t.logs.at(-2).handoff, 'taken over', `${refusals} refusals`);
  }
});

test('the patched runner keeps its session until ECS has a machine for the task', async () => {
  const waits = [{ desiredStatus: 'RUNNING', lastStatus: 'PROVISIONING', ...eni('ATTACHING') }, { desiredStatus: 'RUNNING', lastStatus: 'PENDING', containers: [{ name: 'runner', lastStatus: 'PENDING' }, { name: 'cache', lastStatus: 'PENDING' }] }];
  for (const placed of [
    { ...waits[1], pullStartedAt: new Date(T0) },
    { ...waits[1], ...eni('ATTACHED') },
    { ...waits[1], lastStatus: 'ACTIVATING' },
    { ...waits[1], containers: [{ name: 'runner', lastStatus: 'PENDING' }, { name: 'cache', lastStatus: 'RUNNING' }] },
  ]) {
    const early = [];
    let looks = 0;
    const t = setup({ plan: withCache, task: (file) => {
      if (looks <= waits.length) early.push(fs.existsSync(file('release')));
      return [...waits, placed][Math.min(looks++, waits.length)];
    } });
    await t.deliver();
    assert.deepEqual(early, [false, false, false]);
    assert.equal(t.logs[0].handoff, 'taken over');
  }
});

test('every attempt starts from the one secret, written once, whose link lasts as long as the launcher can run', async () => {
  const t = setup({ plan: withCache, timed: true, run: (n) => (n < 3 ? refused() : MADE) });
  await t.deliver();
  assert.deepEqual(t.calls.map(([op]) => op).filter((op) => ['putSecret', 'runTask'].includes(op)), ['putSecret', 'runTask', 'runTask', 'runTask']);
  // So it can't end before a task that the launcher still waits for has used it.
  const [, limit] = /FunctionName: !Sub "\$\{AWS::StackName\}-launcher"[^]*?\n {6}Timeout: (\d+)/.exec(fs.readFileSync(path.join(__dirname, '../template.yaml'), 'utf8'));
  const [, seconds] = /\?for=(\d+)$/.exec(runnerEntry(t.of('putSecret')[0]).archive);
  assert.ok(Number(seconds) >= Number(limit), `${seconds} s of at least ${limit}`);
});

test('the services have 6 minutes from when their task has its machine, however long ECS took to find one', async () => {
  const pending = { desiredStatus: 'RUNNING', lastStatus: 'PENDING', containers: [{ name: 'runner', lastStatus: 'PENDING' }] };
  for (const [given, longest] of [
    [{}, 400],
    // The last attempt gets its machine late: 60 s after its request at most.
    [{ run: (n) => (n < 20 ? refused() : MADE), place: 40 }, 760],
    [{ place: 280 }, 700],
  ]) {
    let since;
    var t = setup({ plan: checked('db'), watch: Infinity, timed: true, ...given, task: () => {
      since ??= t.waited();
      if (t.waited() - since < (given.place || 0)) return pending;
      return waitingFor({ db: 'UNKNOWN' });
    } });
    await t.deliver();
    const had = t.waited() - since - (given.place || 0);
    const [, said] = /^The job's services were not all healthy (\d+) s after AWS had a machine for its task, and a CI runner can't wait longer:/.exec(t.failed()) || assert.fail(t.failed());
    assert.ok(said >= 355 && said <= 375, `the message says ${said} s`);
    assert.ok(had >= 355 && had <= 375, `${had} s for the services`);
    assert.ok(t.waited() <= longest, `${t.waited()} s in all`);
  }
});

test('only the workspace setup exit from a marked runner tells the author to check the mount and versions', async () => {
  const disk = { ...marker, env: { SAVE: 'false', SIZE: '117' } };
  const cache = { ...redis, options: '--health-cmd true' };
  for (const [services, name, exitCode, expected] of [
    [[disk], 'runner', 78, /workspace.*mount.*version/i],
    [[cache, disk], 'runner', 1, /runner exited with code 1/],
    [[cache], 'runner', 78, /runner exited with code 78/],
    [[cache, disk], 'cache', 78, /cache exited with code 78/],
  ]) {
    const task = name === 'runner'
      ? { lastStatus: 'STOPPED', stopCode: 'EssentialContainerExited', stoppedReason: 'Essential container in task exited', containers: [{ name, exitCode }] }
      : failedToStart({ cache: { exitCode, healthStatus: 'UNKNOWN' } });
    const t = setup({ plan: { report: { services } }, task, watch: Infinity });
    await t.deliver();
    assert.match(t.failed(), expected);
    assert.doesNotMatch(t.failed(), /117|false|_work/);
    assert.equal(t.logs[0].why, t.failed());
  }
});

// ECS's words for a task that ends, once it has stopped or is about to.
const OOM = (id) => `${id} exited with code 137 (OutOfMemoryError: container killed), which by itself doesn't fail the job. Its log: ${logOf(id)}`;
const PULL = 'CannotPullContainerError: failed to resolve ref docker.io/library/rediss:latest: not found';
const unpulled = (id, why = PULL) => `the image of the service ${id} could not be pulled: ${why}`;
for (const [what, task, why] of [
  ['can\'t start, for a wrong image name', { desiredStatus: 'STOPPED', lastStatus: 'PENDING', stopCode: 'TaskFailedToStart', stoppedReason: PULL, containers: [{ name: 'cache', image: 'rediss', reason: PULL }, { name: 'runner', image: 'ci-runner' }] },
    `The job's task ended before its first step: ${unpulled('cache')}`],
  ['stops with its runner', { desiredStatus: 'STOPPED', lastStatus: 'DEPROVISIONING', stopCode: 'EssentialContainerExited', stoppedReason: 'Essential container in task exited', containers: [{ name: 'cache', exitCode: 137, reason: 'OutOfMemoryError: container killed' }, { name: 'runner', exitCode: 22 }] },
    `The job's task ended before its first step: Essential container in task exited; the runner exited with code 22\n${OOM('cache')}`],
]) {
  test(`a task that ${what} before the job's first step fails the job straight away with ECS's reason`, async () => {
    const t = setup({ plan: { report: { services: [redis] } }, watch: Infinity, task });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.failed(), why);
    assert.deepEqual(t.saw().slice(1), ['release', `failed ${why.replaceAll('\n', '\r')}`]);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why, task: TASK, version: VERSION }]);
    assert.deepEqual(t.sent, [], 'GitHub never queues it again');
  });
}

test('an image that Fargate could not pull is told with its service, though it gives the reason for the task alone', async () => {
  const E = 'CannotPullContainerError: ';
  // Seen live on 2026-12-27.
  const NO_TAG = `${E}pull image manifest has been retried 7 time(s): failed to resolve ref public.ecr.aws/docker/library/redis:no-such-tag: public.ecr.aws/docker/library/redis:no-such-tag: not found`;
  const RATE = `${E}pull image manifest has been retried 5 time(s): httpReadSeeker: failed open: unexpected status code https://registry-1.docker.io/v2/library/redis/manifests/sha256:0a: 429 Too Many Requests`;
  const PLATFORM = `${E}pull image manifest has been retried 1 time(s): image Manifest does not contain descriptor matching platform 'linux/amd64'`;
  const TIMEOUT = `${E}failed to copy: Get "https://prod-us-east-1-starport-layer-bucket.s3.us-east-1.amazonaws.com/1": i/o timeout`;
  const OURS = `${E}failed to copy: httpReadSeeker: failed open: unexpected status code https://1.dkr.ecr.us-east-1.amazonaws.com/v2/ci-runner/manifests/sha256:0a: 403 Forbidden`;
  const NO_NETWORK = 'ResourceInitializationError: unable to pull secrets or registry auth: i/o timeout';
  const missing = (image) => `${E}failed to resolve ref ${image}: not found`;
  const maybe = (reason, ids) => `${reason} (maybe the image of ${ids.includes(',') ? 'one of the services' : 'the service'} ${ids})`;
  const ecr = 'public.ecr.aws/docker/library/redis';
  // Said where another service's image has no digest either: ECS may not have come to it.
  const MORE = '; other images weren\'t pulled either and may be wrong too';
  // The image of each, with its digest if it was pulled.
  for (const [reason, { cache, db, web = ['o/web', 'sha256:3'], ours = ['runner'] }, why] of [
    [NO_TAG, { cache: [`${ecr}:no-such-tag`], db: [`${ecr}:7`, 'sha256:1'] }, unpulled('cache', NO_TAG)],
    [NO_TAG, { cache: [`${ecr}:no-such-tag`], db: [`${ecr}:no-such-tag`] }, `${unpulled('cache', NO_TAG)}; ${unpulled('db', NO_TAG)}`],
    // Neither was pulled, and one name holds the other.
    [missing(`${ecr}:7-nope`), { cache: [`${ecr}:7-nope`], db: [`${ecr}:7`] }, unpulled('cache', missing(`${ecr}:7-nope`)) + MORE],
    [missing('us.gcr.io/p/a:1'), { cache: ['us.gcr.io/p/a:1'], db: ['gcr.io/p/a:1'] }, unpulled('cache', missing('us.gcr.io/p/a:1')) + MORE],
    [missing('ghcr.io/o/a.b:1'), { cache: ['ghcr.io/o/a.b:1'], db: ['ghcr.io/o/a-b:1'] }, unpulled('cache', missing('ghcr.io/o/a.b:1')) + MORE],
    [missing('ghcr.io/o/a-b:1'), { cache: ['ghcr.io/o/a-b:1'], db: ['ghcr.io/o/a.b:1'] }, unpulled('cache', missing('ghcr.io/o/a-b:1')) + MORE],
    [missing('docker.io/library/redis:6'), { cache: ['redis:6'], db: ['docker.io/redis:7'] }, unpulled('cache', missing('docker.io/library/redis:6')) + MORE],
    [missing('docker.io/library/rediss:latest'), { cache: ['rediss'], db: ['redis'] }, unpulled('cache') + MORE],
    [missing('ghcr.io/o/a:latest@sha256:0b'), { cache: ['ghcr.io/o/a:latest@sha256:0b'], db: ['o/a'] }, unpulled('cache', missing('ghcr.io/o/a:latest@sha256:0b')) + MORE],
    [missing('docker.io/library/redis:7@sha256:0b'), { cache: ['redis:7@sha256:0b'], db: ['redis:7'] }, unpulled('cache', missing('docker.io/library/redis:7@sha256:0b')) + MORE],
    // Only its repository is named, which others have too.
    [missing('docker.io/library/redis@sha256:0b'), { cache: ['redis:6'], db: ['postgres'] }, unpulled('cache', missing('docker.io/library/redis@sha256:0b')) + MORE],
    [RATE, { cache: ['redis:6'], db: ['postgres:18'] }, unpulled('cache', RATE) + MORE],
    [RATE, { cache: ['redis:6'], db: ['redis:7', 'sha256:1'] }, unpulled('cache', RATE)],
    [RATE, { cache: ['redis:6'], db: ['r.example/redis:7', 'sha256:1'] }, unpulled('cache', RATE)],
    [RATE, { cache: ['redis:6'], db: ['redis:7'], web: ['o/web'] }, maybe(RATE, 'cache, db') + MORE],
    // The tag is cut off, so it looks like that of the other, which was pulled.
    [`${E}failed to resolve ref ${ecr}:7`, { cache: [`${ecr}:7.2`], db: [`${ecr}:7`, 'sha256:1'] }, unpulled('cache', `${E}failed to resolve ref ${ecr}:7`)],
    // One that was pulled isn't blamed, whatever the reason says.
    [RATE, { cache: ['o/other'], db: ['redis:7', 'sha256:1'] }, maybe(RATE, 'cache')],
    // None is named, and it may be the runner's. A digest clears no image of this: ECS shows
    // that of its list.
    [PLATFORM, { cache: ['o/arm', 'sha256:2'], db: ['redis', 'sha256:1'] }, maybe(PLATFORM, 'cache, db, web')],
    [PLATFORM, { cache: ['o/arm'], db: ['redis', 'sha256:1'] }, maybe(PLATFORM, 'cache, db, web')],
    [PLATFORM, { cache: ['o/arm'], db: ['redis'] }, maybe(PLATFORM, 'cache, db, web') + MORE],
    [TIMEOUT, { cache: ['redis', 'sha256:2'], db: ['postgres', 'sha256:1'] }, TIMEOUT],
    [missing('1.dkr.ecr.us-east-1.amazonaws.com/ci-runner:latest'), { cache: ['redis'], db: ['postgres'] }, missing('1.dkr.ecr.us-east-1.amazonaws.com/ci-runner:latest')],
    [OURS, { cache: ['redis'], db: ['postgres'], ours: ['runner', '0-volumes'] }, OURS],
    // One image, spelled in two ways.
    [PLATFORM, { cache: ['redis'], db: ['docker.io/library/redis:latest'] }, maybe(PLATFORM, 'cache, db, web')],
    // It is ECS that says whose it is, if it does.
    [RATE, { cache: ['redis:6'], db: ['redis:7', undefined, RATE] }, unpulled('db', RATE) + MORE],
    [RATE, { cache: ['redis'], db: ['redis:latest', undefined, RATE] }, unpulled('db', RATE)],
    [RATE, { cache: ['redis:6', undefined, RATE], db: ['redis:7', undefined, RATE] }, `${unpulled('cache', RATE)}; ${unpulled('db', RATE)}`],
    // It isn't about an image.
    [NO_NETWORK, { cache: ['redis'], db: ['postgres'] }, NO_NETWORK],
    [NO_CAPACITY, { cache: ['redis'], db: ['postgres'] }, NO_CAPACITY],
  ]) {
    const container = (name, [image, imageDigest, said]) => ({ name, image, imageDigest, reason: said, lastStatus: 'STOPPED' });
    const t = setup({ plan: { report: { services: [redis, { ...redis, id: 'db', ports: [] }, { ...redis, id: 'web', ports: [] }] } }, watch: Infinity, task: {
      desiredStatus: 'STOPPED', lastStatus: 'DEPROVISIONING', stopCode: 'TaskFailedToStart', stoppedReason: reason, pullStartedAt: new Date(T0),
      containers: [...ours.map((name) => container(name, ['1.dkr.ecr.us-east-1.amazonaws.com/ci-runner:latest'])), container('cache', cache), container('db', db), container('web', web)],
    } });
    await t.deliver();
    assert.equal(t.failed(), `The job's task ended before its first step: ${why}`);
  }
});

// ECS's words for an entrypoint: that isn't in the image, as seen live on 2026-12-25.
const cannotStart = (why) => `CannotStartContainerError: ResourceInitializationError: failed to create new container runtime task: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: ${why}`;
for (const [what, settings, reason, others, why] of [
  ['its settings', { entrypoint: '/bin/s3cret -c', volumes: ['a:/s3cret'] }, cannotStart('exec: "/bin/s3cret -c": stat /bin/s3cret -c: no such file or directory'), [],
    'the service cache could not be started (no such file or directory): check its entrypoint and volumes'],
  ['a reason that ends otherwise', { command: 's3cret' }, cannotStart('exec: "s3cret": permission denied: unknown'), [{ name: 'web', exitCode: 137, reason: 'OutOfMemoryError: container killed' }],
    `the service cache could not be started (permission denied): check its command\n${OOM('web')}`],
  ['a reason nobody knows yet', { command: 's3cret' }, cannotStart('exec: "s3cr'), [], 'the service cache could not be started: check its command'],
  ['nothing of its own', {}, cannotStart('exec: "/entry.sh": permission denied'), [], `cache: ${cannotStart('exec: "/entry.sh": permission denied')}`],
]) {
  test(`a service that can't be started, with ${what}, fails the job by name, without the values that ECS quotes`, async () => {
    const task = { desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'TaskFailedToStart', stoppedReason: reason, containers: [{ name: 'runner' }, { name: 'cache', reason }, ...others] };
    const t = setup({ plan: { report: { services: [{ ...redis, ...settings }, { ...redis, id: 'web', ports: [] }] } }, watch: Infinity, task });
    await t.deliver();
    assert.equal(t.failed(), `The job's task ended before its first step: ${why}`);
    assert.equal(t.logs[0].why, t.failed());
  });
}

// Any other reason that quotes a value: made up, as nobody knows all that AWS may say.
const VALUES = { command: 'serve --token "s3cret one" sesame', entrypoint: '/bin/s3cret -x', options: '--health-cmd "check \\"s3cret\\" -q"', volumes: ['s3cret-data:/var/s3cret/'] };
const LONG = `sh -c "${'echo s3cret; '.repeat(200)}"`;
const QUOTED = [
  [VALUES, 'ResourceInitializationError: unable to run [/bin/s3cret -x serve --token s3cret one sesame] in cache', 'ResourceInitializationError: unable to run [[entrypoint of cache] [command of cache]] in cache'],
  [VALUES, 'CannotCreateContainerError: bad args ["serve","--token","s3cret one","sesame"]', 'CannotCreateContainerError: bad args ["[command of cache]","[command of cache]","[command of cache]","[command of cache]"]'],
  [VALUES, 'bad health check CMD-SHELL check "s3cret" -q, or "check \\"s3cret\\" -q"', 'bad health check CMD-SHELL [options of cache], or "[options of cache]"'],
  [VALUES, 'volume s3cret-data can\'t be mounted at /rootfs/var/s3cret: exists', 'volume [volumes of cache] can\'t be mounted at /rootfs[volumes of cache]: exists'],
  [{ command: 'a' }, 'InternalError: exec: "a": is a directory', 'InternalError: exec: "[command of cache]": is a directory'],
  // Cut off by AWS, at its end or before its own words.
  [{ command: LONG }, `InternalError: exec ${LONG.slice(0, 400)}`, 'InternalError: exec [command of cache]'],
  [{ command: LONG }, `InternalError: exec ${LONG.slice(0, 40)}... (Service: AmazonECS)`, 'InternalError: exec [command of cache]... (Service: AmazonECS)'],
  [{ entrypoint: '/s3cret/start' }, `InternalError: ${'x'.repeat(250)}: "/s3cr`, `InternalError: ${'x'.repeat(250)}: "[entrypoint of cache]`],
  // A value that is a word of AWS's own is only taken for ours where it is quoted.
  ...['a', 'start', 'container', '1', 'to start', 'x'].map((command) => [{ command }, 'InternalError: failed to start a container, code 1', 'InternalError: failed to start a container, code 1']),
  [{ entrypoint: 'cache:1', volumes: ['cache:/library'], command: 'docker.io' }, 'CannotPullContainerError: failed to resolve ref docker.io/library/cache:1: not found', 'CannotPullContainerError: failed to resolve ref docker.io/library/cache:1: not found'],
];
test('a value that ECS quotes for a service that ran, or for a job that fails for another service, is in no message', async () => {
  const plan = { report: { services: [...checked('db').report.services, { ...redis, id: 'cache', command: 's3cret-value' }] } };
  const reason = 'OutOfMemoryError: container killed: s3cret-value';
  for (const task of [failedToStart({ cache: { exitCode: 137, reason }, db: { exitCode: 1 } }), waitingFor({ cache: { exitCode: 137, reason }, db: 'UNHEALTHY' })]) {
    const t = setup({ plan, watch: Infinity, task });
    await t.deliver();
    assert.match(t.failed(), /cache exited with code 137 \(OutOfMemoryError: container killed: \[command of cache\]\), which by itself/);
    assert.doesNotMatch(t.failed() + JSON.stringify(t.logs), /s3cret/);
  }
});

test('a reason of ECS or CloudFormation that quotes a service\'s settings names them instead, and any other stays whole', { concurrency: 8 }, (all) => Promise.all(
  QUOTED.flatMap(([settings, reason, shown]) => {
    const plan = { report: { services: [{ ...redis, ...settings }] } };
    const task = { desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'TaskFailedToStart' };
    return Object.entries({
      'the task\'s reason': [{ watch: Infinity, task: { ...task, stoppedReason: reason } }, `The job's task ended before its first step: ${shown}`],
      'a container\'s reason': [{ watch: Infinity, task: { ...task, stoppedReason: 'Task failed', containers: [{ name: 'cache', reason }] } }, `The job's task ended before its first step: Task failed; ${reason.startsWith('CannotPull') ? unpulled('cache', shown) : `cache: ${shown}`}`],
      'the job stack\'s reason': [{ stack: ['CREATE_FAILED'], stackError: reason }, `the job stack ${STACK} failed: ${shown}`],
      'an error of CloudFormation': [{ stack: [new Error(reason)] }, shown],
      'an error of ECS': [{ run: awsError('ClientException', 400, reason) }, shown],
      'a failure of RunTask': [{ run: { tasks: [], failures: [{ reason: 'INVALID', detail: reason }] } }, `no task launched: INVALID: ${shown}`],
    }).map(([where, [given, why]]) => all.test(`${where}: ${shown.slice(0, 80)}, for ${JSON.stringify(settings).slice(0, 40)}`, async () => {
      const t = setup({ plan, ...given });
      await t.deliver();
      assert.equal(t.failed(), why);
      assert.equal(t.logs[0].why, why);
    }));
  }),
));

test('the launcher\'s own words stay whole, though a service sets a value that is among them', async () => {
  const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`MY_SERVICE_SETTING_${i}`, 'x']));
  const hint = /in its (CloudFormation template|task definition)\. Declare less for them: .* Or use ci-spot or ci-ondemand instead\.$/;
  for (const [settings, given, why] of [
    [{ command: 'ci-spot', env: many }, {}, hint],
    [{ command: 'ci-spot' }, { stack: ['CREATE_FAILED'], stackError: 'Actual length: \'66179\'. Max allowed length is \'65536\' bytes.' }, hint],
    [{ command: 'ci-runner' }, { stack: ['CREATE_FAILED'], stackError: 'bad ci-runner' }, new RegExp(`^the job stack ${STACK} failed: bad \\[command of cache\\]$`)],
    [{ command: 'task launched' }, { run: { tasks: [], failures: [{ reason: 'no task launched' }] } }, /^no task launched: no \[command of cache\]$/],
  ]) {
    const t = setup({ plan: { report: { services: [{ ...redis, ...settings }] } }, ...given });
    await t.deliver();
    assert.match(t.failed(), why);
    assert.equal(t.logs[0].why, t.failed());
  }
});

test('when two services can\'t be started, both are named, whichever of them ECS gives the task\'s reason for', async () => {
  const [of, other] = [cannotStart('exec: "s3cret": permission denied'), cannotStart('exec: "/entry.sh": exec format error')];
  for (const [stoppedReason, reason, why] of [
    [other, other, `the service cache could not be started (permission denied): check its command; web: ${other}`],
    [of, other, `the service cache could not be started (permission denied): check its command; web: ${other}`],
    [PULL, PULL, `the service cache could not be started (permission denied): check its command; ${unpulled('web')}`],
    // A reason of the task's own.
    ['Capacity is unavailable at this time.', other, `Capacity is unavailable at this time.; the service cache could not be started (permission denied): check its command; web: ${other}`],
  ]) {
    const task = { desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'TaskFailedToStart', stoppedReason, containers: [{ name: 'cache', reason: of }, { name: 'web', reason }, { name: 'runner' }] };
    const t = setup({ plan: { report: { services: [{ ...redis, command: 's3cret' }, { ...redis, id: 'web', ports: [] }] } }, watch: Infinity, task });
    await t.deliver();
    assert.equal(t.failed(), `The job's task ended before its first step: ${why}`);
  }
});

// ECS keeps such a task as long as a service that doesn't wait for the volumes runs:
// seen live on 2026-12-25.
const opening = (opener, more = {}) => ({ desiredStatus: 'RUNNING', lastStatus: 'PENDING', ...more, containers: [
  { name: 'runner', lastStatus: 'PENDING' }, { name: OPENER, lastStatus: 'STOPPED', healthStatus: 'UNKNOWN', ...opener }, { name: 'cache', lastStatus: 'PENDING' }, { name: 'db', lastStatus: 'RUNNING', healthStatus: 'HEALTHY' },
] });
const withVolume = { report: { services: [{ ...redis, volumes: ['a:/a'] }, { ...redis, id: 'db', ports: [], options: '--health-cmd true' }] } };
const NOT_OPENED = 'The volumes of this job\'s services could not be made writable, so its steps didn\'t run';
for (const [what, task, why] of [
  ['ends with an error, while a service still runs', opening({ exitCode: 1 }), `${NOT_OPENED}: 0-volumes ended with code 1`],
  ['ends with an error, and the task with it', opening({ exitCode: 1 }, { desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'TaskFailedToStart', stoppedReason: 'Task failed to start' }), `${NOT_OPENED}: 0-volumes ended with code 1`],
  ['can\'t start', opening({ reason: cannotStart('exec: "chmod": executable file not found in $PATH') }), `${NOT_OPENED}: ${cannotStart('exec: "chmod": executable file not found in $PATH')}`],
  // Killed, or without its image, while the task goes on.
  ['is killed', opening({ exitCode: 137 }), `${NOT_OPENED}: 0-volumes ended with code 137`],
  ['alone gets no image', opening({ reason: PULL }), `${NOT_OPENED}: ${PULL}`],
  // Not its fault.
  ['is stopped with its task', opening({ exitCode: 143 }, { desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'SpotInterruption', stoppedReason: 'Your Spot Task was interrupted.' }), 'The job\'s task ended before its first step: Your Spot Task was interrupted.'],
  ['has no image, like the runner', opening({ reason: PULL }, { desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'TaskFailedToStart', stoppedReason: PULL }), `The job's task ended before its first step: ${PULL}`],
]) {
  test(`a job whose container for the volumes ${what} fails before its first step, and its task is stopped`, async () => {
    const t = setup({ plan: withVolume, watch: Infinity, task });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.failed(), why);
    assert.deepEqual(t.of('stopTask').map((s) => s.task), [TASK]);
    assert.equal(t.logs[0].handoff, 'failed');
  });
}

test('a reason why the volumes can\'t be opened names volumes: rather than quote one', async () => {
  const report = { services: [{ ...redis, volumes: ['s3cret:/a', 'my-s3cret:/b'] }] };
  const t = setup({ plan: { report }, watch: Infinity, task: opening({ reason: 'CannotCreateContainerError: mount my-s3cret at /mnt/services/s3cret' }) });
  await t.deliver();
  assert.equal(t.failed(), `${NOT_OPENED}: CannotCreateContainerError: mount [volumes of cache] at [volumes of cache]`);
  const plain = setup({ plan: { report: { services: [{ ...redis, volumes: ['data:/a'] }] } }, watch: Infinity, task: opening({ reason: 'CannotCreateContainerError: no /mnt/services/data for data' }) });
  await plain.deliver();
  assert.equal(plain.failed(), `${NOT_OPENED}: CannotCreateContainerError: no [volumes of cache] for data`);
});

test('a job whose volumes can\'t be opened is failed and its task stopped in time, though GitHub hangs from the launch on', async () => {
  // Without a health check, nothing else tells that its task will never take it over.
  for (const options of ['', '--health-cmd true']) for (const ecs of [false, true]) for (const deaf of [false, true]) {
    const hangs = { from: 0 };
    const t = setup({ plan: { deaf, report: { services: [{ ...redis, volumes: ['a:/a'], options }] } }, watch: Infinity, timed: true, hangs, task: () => {
      Object.assign(hangs, { from: LIMIT, ecs });
      return opening({ exitCode: 1 });
    } });
    assert.equal(await t.deliver(), 0);
    assert.ok(t.left() >= 5e3, `${t.left()} ms left`);
    assert.deepEqual(t.of('stopTask').map((s) => s.task), [TASK]);
    assert.deepEqual(t.logs.map((l) => [l.handoff, l.why]), [['failed', `${NOT_OPENED}: 0-volumes ended with code 1`]]);
  }
});

test('the container for the volumes is never named as a service that stopped or could not be started', async () => {
  const ends = (services, stoppedReason = 'Task failed to start') => ({ desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'TaskFailedToStart', stoppedReason,
    containers: [{ name: 'runner' }, { name: OPENER, exitCode: 0, healthStatus: 'UNKNOWN' }, ...services] });
  const reason = cannotStart('exec: "/entry.sh": permission denied');
  for (const [task, why] of [
    [ends([{ name: 'cache', exitCode: 143, healthStatus: 'UNKNOWN' }, { name: 'db', exitCode: 1, healthStatus: 'UNKNOWN' }]), `Task failed to start; the service db stopped while the job waited for its services to be healthy:\ndb exited with code 1. Its log: ${logOf('db')}`],
    [ends([{ name: 'cache', reason }, { name: 'db', exitCode: 143, healthStatus: 'HEALTHY' }], reason), 'the service cache could not be started (permission denied): check its volumes'],
  ]) {
    const t = setup({ plan: withVolume, watch: Infinity, task });
    await t.deliver();
    assert.equal(t.failed(), `The job's task ended before its first step: ${why}`);
  }
});

test('the container for the volumes, done, is no service that the job waits for', async () => {
  const t = setup({ plan: withVolume, task: opening({ exitCode: 0 }) });
  await t.deliver();
  assert.equal(t.logs[0].handoff, 'taken over');
  assert.ok(t.saw().includes('release'), 'its only service with a health check is healthy');
});

// What ECS says of a task whose runner waits for its services' health checks, as
// seen live on 2026-12-25; each service is given as its health, or as more.
const shownAs = (task, runner, services) => ({ desiredStatus: 'RUNNING', ...task, containers: [
  { name: 'runner', lastStatus: 'PENDING', healthStatus: 'UNKNOWN', ...runner },
  ...Object.entries(services).map(([name, s]) => ({ name, lastStatus: 'RUNNING', ...(typeof s === 'string' ? { healthStatus: s } : s) })),
] });
const waitingFor = (services) => shownAs({ lastStatus: 'PENDING' }, {}, services);
const failedToStart = (services) => shownAs({ lastStatus: 'STOPPED', desiredStatus: 'STOPPED', stopCode: 'TaskFailedToStart', stoppedReason: 'Task failed to start' }, { lastStatus: 'STOPPED' }, services);

test('workspace SIZE leaves the service name, exit code and CloudWatch link intact', async () => {
  const disk = { ...marker, env: { SAVE: 'false', SIZE: '1' } };
  const volume = { ...redis, id: 'volume', options: '--health-cmd true' };
  const task = failedToStart({ volume: { exitCode: 1, healthStatus: 'UNKNOWN' } });
  const t = setup({ plan: { report: { services: [disk, volume] } }, task, watch: Infinity });
  await t.deliver();
  assert.equal(t.failed(), `The job's task ended before its first step: Task failed to start; the service volume stopped while the job waited for its services to be healthy:\nvolume exited with code 1. Its log: ${logOf('volume')}`);
});

test('a pull failure keeps its image tag and retry count even when they match SIZE', async () => {
  const disk = { ...marker, env: { SAVE: 'false', SIZE: '16' } };
  const image = 'my-volume:16';
  const reason = `CannotPullContainerError: pull image manifest has been retried 16 time(s): failed to resolve ref docker.io/library/${image}: not found`;
  const task = { ...failedToStart({ cache: { image, lastStatus: 'STOPPED' } }), stoppedReason: reason };
  const t = setup({ plan: { report: { services: [disk, { ...redis, image }] } }, task, watch: Infinity });
  await t.deliver();
  assert.equal(t.failed(), `The job's task ended before its first step: ${unpulled('cache', reason)}`);
});

const checked = (...ids) => ({ report: { services: ids.map((id, i) => ({ ...redis, id, ports: [`${6000 + i}`], options: '--health-cmd true' })) } });
// Shows the task as each of these in turn, then as the last one again and again.
const inTurn = (...shown) => { const left = [...shown]; return () => (left.length > 1 ? left.shift() : left[0]); };

test('the patched runner keeps its session until the services are healthy, so that a cancellation reaches the job at once', async () => {
  for (const last of [
    waitingFor({ db: 'HEALTHY', cache: 'HEALTHY' }),
    // ECS may show the runner started before it shows why: seen 10 s apart.
    shownAs({ lastStatus: 'RUNNING' }, { lastStatus: 'RUNNING' }, { db: 'HEALTHY', cache: 'UNKNOWN' }),
  ]) {
    const early = [];
    let looks = 0;
    const t = setup({ plan: checked('db', 'cache'), watch: 8, task: (file) => {
      looks++;
      if (looks < 6) early.push(fs.existsSync(file('release')));
      const before = [waitingFor({ db: 'UNKNOWN', cache: 'UNKNOWN' }), new Error('Rate exceeded'), null, waitingFor({ db: 'HEALTHY', cache: 'UNKNOWN' })];
      return looks <= before.length ? before[looks - 1] : last;
    } });
    assert.equal(await t.deliver(), 0);
    assert.deepEqual(early, [false, false, false, false, false]);
    assert.ok(t.saw().includes('release'));
    assert.equal(t.logs[0].handoff, 'taken over');
    assert.deepEqual(t.of('stopTask'), []);
  }
});

const stopped = [{ cluster: 'ci-runner', task: TASK, reason: 'ci-runner launcher: the job ended before its first step' }];
test('a marked job waits for the sidecar and stops its task on failure or cancellation', async () => {
  const services = [marker, { ...redis, options: '--health-cmd "redis-cli ping"', volumes: ['workspace:/data'] }];
  for (const cancel of [false, true]) {
    let looks = 0;
    const t = setup({ plan: { report: { services }, cancelled: cancel && 'cancel' }, task: (file) => {
      if (++looks === 2 && cancel) fs.writeFileSync(file('cancel'), '');
      return waitingFor({ cache: looks === 1 || cancel ? 'UNKNOWN' : 'UNHEALTHY' });
    } });
    assert.equal(await t.deliver(), 0);
    assert.ok(looks >= 2);
    assert.ok(!t.saw().includes('release'));
    assert.equal(t.failed(), cancel ? '' : `A service failed before the job's first step:\ncache is unhealthy: its --health-cmd kept failing. Its log: ${logOf('cache')}`);
    assert.equal(t.logs[0].handoff, cancel ? 'cancelled' : 'failed');
    assert.deepEqual(t.of('stopTask'), stopped);
    assert.deepEqual(t.sent, []);
  }
});

for (const [what, task, why] of [
  ['becomes unhealthy', inTurn(waitingFor({ db: 'UNKNOWN', cache: 'HEALTHY' }), waitingFor({ db: 'UNHEALTHY', cache: 'HEALTHY' })),
    `A service failed before the job's first step:\ndb is unhealthy: its --health-cmd kept failing. Its log: ${logOf('db')}`],
  // Seen live on 2026-12-27: ECS shows its health before it shows that it runs.
  ['becomes unhealthy while ECS still shows it as pending', inTurn(waitingFor({ db: { lastStatus: 'PENDING', healthStatus: 'UNHEALTHY' }, cache: { lastStatus: 'PENDING', healthStatus: 'UNKNOWN' } })),
    `A service failed before the job's first step:\ndb is unhealthy: its --health-cmd kept failing. Its log: ${logOf('db')}`],
  ['becomes unhealthy, as another does', inTurn(waitingFor({ db: 'UNHEALTHY', cache: 'UNHEALTHY' })),
    `Services failed before the job's first step:\ndb is unhealthy: its --health-cmd kept failing. Its log: ${logOf('db')}\ncache is unhealthy: its --health-cmd kept failing. Its log: ${logOf('cache')}`],
  ['becomes unhealthy once the runner has started', inTurn(waitingFor({ db: 'HEALTHY', cache: 'HEALTHY' }), shownAs({ lastStatus: 'RUNNING' }, { lastStatus: 'RUNNING' }, { db: 'UNHEALTHY', cache: 'HEALTHY' })),
    `A service failed before the job's first step:\ndb is unhealthy: its --health-cmd kept failing. Its log: ${logOf('db')}`],
  // ECS names no service, and shows them all as stopped: it stopped the others.
  // The one that ends with an error may be the one that ECS stopped.
  ...[0, 1, 143].map((exitCode) => [`ends beside one that ends with ${exitCode}, neither healthy yet,`, inTurn(failedToStart({ db: { exitCode: 0, healthStatus: 'UNKNOWN' }, cache: { exitCode, healthStatus: 'UNKNOWN' } })),
    `The job's task ended before its first step: Task failed to start; one of the services stopped while the job waited for its services to be healthy:\ndb exited with code 0. Its log: ${logOf('db')}\ncache exited with code ${exitCode}. Its log: ${logOf('cache')}`]),
  ['fails beside a healthy one that ends without an error', inTurn(failedToStart({ db: { exitCode: 1, healthStatus: 'UNKNOWN' }, cache: { exitCode: 0, healthStatus: 'HEALTHY' } })),
    `The job's task ended before its first step: Task failed to start; one of the services stopped while the job waited for its services to be healthy:\ndb exited with code 1. Its log: ${logOf('db')}\ncache exited with code 0. Its log: ${logOf('cache')}`],
  ['fails after it was healthy, while another is not yet', inTurn(failedToStart({ db: { exitCode: 2, healthStatus: 'HEALTHY' }, cache: { exitCode: 143, healthStatus: 'UNKNOWN' } })),
    `The job's task ended before its first step: Task failed to start; one of the services stopped while the job waited for its services to be healthy:\ndb exited with code 2. Its log: ${logOf('db')}\ncache exited with code 143. Its log: ${logOf('cache')}`],
  ['fails after the only other one was healthy too', inTurn(failedToStart({ db: { exitCode: 2, healthStatus: 'HEALTHY' }, cache: { exitCode: 143, healthStatus: 'HEALTHY' } })),
    `The job's task ended before its first step: Task failed to start; the service db stopped while the job waited for its services to be healthy:\ndb exited with code 2. Its log: ${logOf('db')}`],
  ['ends without an error before it is healthy', inTurn(failedToStart({ db: { exitCode: 0, healthStatus: 'UNKNOWN' }, cache: { exitCode: 137, healthStatus: 'HEALTHY' } })),
    `The job's task ended before its first step: Task failed to start; the service db stopped while the job waited for its services to be healthy:\ndb exited with code 0. Its log: ${logOf('db')}`],
  ['is stopped by a signal, as the other one is,', inTurn(failedToStart({ db: { exitCode: 143, healthStatus: 'HEALTHY' }, cache: { exitCode: 137, healthStatus: 'HEALTHY' } })),
    `The job's task ended before its first step: Task failed to start; one of the services stopped while the job waited for its services to be healthy:\ndb exited with code 143. Its log: ${logOf('db')}\ncache exited with code 137. Its log: ${logOf('cache')}`],
]) {
  test(`a service that ${what} fails the job before its first step, by name, and its task is stopped`, async () => {
    const t = setup({ plan: checked('db', 'cache'), watch: Infinity, task });
    assert.equal(await t.deliver(), 0);
    assert.equal(t.failed(), why);
    assert.deepEqual(t.of('stopTask'), stopped);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why, task: TASK, version: VERSION }]);
    assert.deepEqual(t.sent, [], 'GitHub never queues it again');
  });
}

// The proof's service, on a candidate, with a volume so that the task has all its kinds of containers.
const PROOF = { ...redis, id: 'postgres', ports: ['5432:5432'], env: { POSTGRES_PASSWORD: 'of-the-proof' }, options: '--health-cmd "pg_isready -h localhost -U postgres" --health-interval 5s', volumes: ['data:/data'] };
const proving = (given) => {
  const t = published(setup({ canary: 'canary', plan: { report: { services: [PROOF] } }, ...given }));
  t.objects.candidate = `${V2}\n`;
  return t;
};

test('a candidate runs a service with a password, a health check and a volume, and only the runner is told the version', async () => {
  const t = proving();
  assert.equal(await t.next(CANARY), V2);
  assert.equal(t.logs[0].handoff, 'taken over');
  const d = t.definition();
  assert.deepEqual(d.ContainerDefinitions.map((c) => [c.Name, (c.Environment || []).filter((e) => e.Name === 'CI_RUNNER_VERSION').map((e) => e.Value)]), [['runner', [V2]], ['0-volumes', []], ['postgres', []]]);
  assert.deepEqual(environment(t, 'postgres'), { CI: 'true', GITHUB_ACTIONS: 'true', POSTGRES_PASSWORD: 'of-the-proof' });
  assert.equal(container(d, 'postgres').HealthCheck.Command[1], 'pg_isready -h localhost -U postgres');
  assert.deepEqual(container(d, 'runner').DependsOn, [{ ContainerName: 'postgres', Condition: 'HEALTHY' }]);
  assert.ok(!JSON.stringify([t.of('createStack'), t.of('runTask'), t.logs]).includes('of-the-proof'));
});

for (const [what, last, watch, handoff, stops] of [['becomes healthy', 'HEALTHY', 3, 'taken over', 0], ['becomes unhealthy', 'UNHEALTHY', Infinity, 'failed', 1]]) {
  test(`a job keeps its version while its service ${what}, though both pointers change meanwhile`, async () => {
    let looks = 0;
    const t = proving({ watch, task: () => {
      Object.assign(t.objects, { candidate: `${V3}\n`, live: `${V3}\n` });
      return waitingFor({ postgres: ++looks < 3 ? 'UNKNOWN' : last });
    } });
    assert.equal(await t.next(CANARY), V2);
    assert.deepEqual([t.logs[0].handoff, t.of('stopTask').length], [handoff, stops]);
    assert.deepEqual(t.fetched(), [V2]);
    assert.equal(runnerEntry(t.of('putSecret')[0]).archive, `https://signed.example/versions/${V2}/task.tar.gz?for=900`);
    // The next one, on the same copy, gets what the pointer says by then.
    assert.equal(await t.next(CANARY), V3);
  });
}

test('a service that stops without a health check is not blamed for a task that failed to start', async () => {
  const plan = { report: { services: [...checked('db').report.services, { ...redis, id: 'plain' }] } };
  const t = setup({ plan, watch: Infinity, task: failedToStart({ db: { exitCode: 0, healthStatus: 'UNKNOWN' }, plain: { exitCode: 1, healthStatus: 'UNKNOWN' } }) });
  await t.deliver();
  assert.equal(t.failed(), `The job's task ended before its first step: Task failed to start; the service db stopped while the job waited for its services to be healthy:\ndb exited with code 0. Its log: ${logOf('db')}`);
});

test('a service that stops the job is named beside one that is no reason for it: without a health check, however it ended', async () => {
  const plan = { report: { services: [...checked('db').report.services, { ...redis, id: 'plain' }] } };
  const oom = { exitCode: 137, reason: 'OutOfMemoryError: container killed', healthStatus: 'UNKNOWN' };
  const t = setup({ plan, watch: Infinity, task: failedToStart({ plain: oom, db: { exitCode: 3, healthStatus: 'UNKNOWN' } }) });
  await t.deliver();
  assert.equal(t.failed(), `The job's task ended before its first step: Task failed to start; the service db stopped while the job waited for its services to be healthy:\ndb exited with code 3. Its log: ${logOf('db')}\n${OOM('plain')}`);
  const both = setup({ plan, watch: Infinity, task: failedToStart({ plain: { exitCode: 1, healthStatus: 'UNKNOWN' }, db: oom }) });
  await both.deliver();
  assert.equal(both.failed(), `The job's task ended before its first step: Task failed to start\ndb exited with code 137 (OutOfMemoryError: container killed). Its log: ${logOf('db')}`);
});

test('the link to a service\'s log opens the stream that its container writes to, and holds the region, the log group and the stream only', async () => {
  const id = '_My-db_2-';
  const t = setup({ plan: checked(id), watch: Infinity, task: failedToStart({ [id]: { exitCode: 1, healthStatus: 'UNKNOWN' } }) });
  await t.deliver();
  const [link] = /https:\S+$/.exec(t.failed());
  const options = container(t.definition(), id).LogConfiguration.Options;
  const [, group, stream] = /^https:\/\/us-east-1\.console\.aws\.amazon\.com\/cloudwatch\/home\?region=us-east-1#logsV2:log-groups\/log-group\/([^/]+)\/log-events\/([^/]+)$/.exec(link)
    .map((part) => decodeURIComponent(decodeURIComponent(part.replaceAll('$', '%'))));
  assert.equal(group, options['awslogs-group']);
  assert.equal(stream, `${options['awslogs-stream-prefix']}/${id}/new1`);
});

// An image with no arm64 version, as ECS showed it on 2026-12-25 (#95): `NO_PLATFORM` for
// one published for a list of architectures, on the task alone, and exit code 255 for one
// built for x64 only, whose program can't run.
const NO_PLATFORM = 'CannotPullContainerError: pull image manifest has been retried 7 time(s): image Manifest does not contain descriptor matching platform \'linux/arm64 v8\'';
const IBM = 'public.ecr.aws/docker/library/ibmjava:8-jre';
const INSTEAD = 'Use another image, or x64 instead of arm64 in runs-on.';
const noVersion = (id, image) => `the image of the service ${id}, ${image}, has no arm64 version. ${INSTEAD}`;
const [none, yes] = [{ lastStatus: 'STOPPED', healthStatus: 'UNKNOWN' }, { exitCode: 143, lastStatus: 'STOPPED', healthStatus: 'UNKNOWN' }];
const notPulled = (services, runner) => shownAs({ lastStatus: 'STOPPED', desiredStatus: 'STOPPED', stopCode: 'TaskFailedToStart', stoppedReason: NO_PLATFORM }, { lastStatus: 'STOPPED', ...runner }, services);
const java = { ...redis, id: 'java', image: IBM, ports: [] };
const healthy = { ...java, options: '--health-cmd true' };
for (const [what, services, task, why] of [
  ['its one service\'s, without a health check', [java], notPulled({ java: none }), noVersion('java', IBM)],
  ['its one service\'s, with a health check', [healthy], notPulled({ java: none }), noVersion('java', IBM)],
  ['its one service\'s, beside a volume marker', [java, marker], notPulled({ java: none }), noVersion('java', IBM)],
  // ECS says neither which image nor which service.
  ['that of one of two services', [redis, java], notPulled({ cache: none, java: none }), `the image of one of its services has no arm64 version, and AWS doesn't say which: cache (redis), java (${IBM}). ${INSTEAD}`],
  ['that of one of two, while the other ran', [{ ...redis, options: '--health-cmd true' }, java], notPulled({ cache: yes, java: none }), `the image of one of its services has no arm64 version, and AWS doesn't say which: cache (redis), java (${IBM}). ${INSTEAD}`],
  ['that of a service whose container says so', [redis, java], notPulled({ cache: none, java: { ...none, reason: NO_PLATFORM } }), noVersion('java', IBM)],
  ['that of two services whose containers say so', [redis, java], { ...notPulled({ cache: { ...none, reason: NO_PLATFORM }, java: { ...none, reason: NO_PLATFORM } }), stoppedReason: 'Task failed to start' },
    `Task failed to start; ${noVersion('cache', 'redis')}; ${noVersion('java', IBM)}`],
  ['that of a service whose container says so, cut off', [redis, java], notPulled({ cache: none, java: { ...none, reason: NO_PLATFORM.slice(0, -10) } }), noVersion('java', IBM)],
  // Fargate shows a digest of such an image too, that of its list: seen live on 2026-12-27.
  ['its one service\'s, which has a digest', [java], notPulled({ java: { ...none, image: IBM, imageDigest: 'sha256:2' } }), noVersion('java', IBM)],
  ['that of one of two services, which both have a digest', [redis, java], notPulled({ cache: { ...none, image: 'redis', imageDigest: 'sha256:1' }, java: { ...none, image: IBM, imageDigest: 'sha256:2' } }),
    `the image of one of its services has no arm64 version, and AWS doesn't say which: cache (redis), java (${IBM}). ${INSTEAD}`],
  ['that of one of two services, of which one has a digest', [redis, java], notPulled({ cache: { ...none, image: 'redis', imageDigest: 'sha256:1' }, java: { ...none, image: IBM } }),
    `the image of one of its services has no arm64 version, and AWS doesn't say which: cache (redis), java (${IBM}). ${INSTEAD}`],
  // Its container has another reason: that is no doubt about whose image it is.
  ['its one service\'s, which has another reason too', [java], notPulled({ java: { ...none, image: IBM, reason: 'ResourceInitializationError: unable to pull secrets' } }),
    `${noVersion('java', IBM)}; java: ResourceInitializationError: unable to pull secrets`],
  // ECS tells of one image, and hadn't come to the other's. A list has it already.
  ['that of a service whose container says so, while another\'s was not pulled either', [redis, java], notPulled({ cache: { ...none, image: 'redis' }, java: { ...none, image: IBM, reason: NO_PLATFORM } }),
    `${noVersion('java', IBM)}; other images weren't pulled either and may be wrong too`],
  ['that of a service whose container says so, while the other\'s was pulled', [redis, java], notPulled({ cache: { ...none, image: 'redis', imageDigest: 'sha256:1' }, java: { ...none, image: IBM, reason: NO_PLATFORM } }), noVersion('java', IBM)],
  // Not a service's: ECS says so of the runner.
  ['the runner\'s own', [java], notPulled({ java: none }, { reason: NO_PLATFORM }), NO_PLATFORM],
  ['the runner\'s own in a job without services', [], notPulled({}), NO_PLATFORM],
]) {
  test(`an arm64 job that an image has no arm64 version for, ${what}, fails with that, and is no lack of capacity`, async () => {
    // Whether or not ECS has shown before that it has a machine for the task.
    for (const before of [[], [{ desiredStatus: 'RUNNING', lastStatus: 'PENDING', containers: [] }]]) {
      const t = setup({ plan: { report: { services } }, watch: Infinity, timed: true, task: inTurn(...before, task) });
      assert.equal(await t.deliver(ARM), 0);
      assert.equal(t.failed(), `The job's task ended before its first step: ${why}`);
      assert.equal(t.of('runTask').length, 1);
      assert.deepEqual(wait(t.logs), []);
    }
  });
}

// How a service exited, as each architecture's job is told: never on x64 that its image
// may be why, which would be a wrong cause there.
const MAY = ' (its image may have no arm64 version)';
for (const [arch, m, , , may] of [[...ARCHES[0], ''], [...ARCHES[1], MAY]]) {
  test(`a service that exits and so fails an ${arch} job is named with its exit code${may && ', and its image as a reason that there may be'}`, async () => {
    const ended = 'The job\'s task ended before its first step: Task failed to start; ';
    const waited = 'stopped while the job waited for its services to be healthy:';
    // 255 is how an image built for x64 only ended on arm64 (#95), but any program may.
    for (const [task, why] of [
      // One that ended without an error did run, and so may one that a signal stopped.
      ...[[255, may], [1, may], [0, ''], [137, ''], [143, '']].map(([exitCode, said]) => [failedToStart({ db: { exitCode, healthStatus: 'UNKNOWN' } }), `${ended}the service db ${waited}\ndb exited with code ${exitCode}${said}. Its log: ${logOf('db')}`]),
      // ECS says why, or has shown that its program ran.
      [failedToStart({ db: { exitCode: 137, reason: 'OutOfMemoryError: container killed', healthStatus: 'UNKNOWN' } }), `The job's task ended before its first step: Task failed to start\ndb exited with code 137 (OutOfMemoryError: container killed). Its log: ${logOf('db')}`],
      [failedToStart({ db: { exitCode: 2, healthStatus: 'HEALTHY' } }), `${ended}the service db ${waited}\ndb exited with code 2. Its log: ${logOf('db')}`],
    ]) {
      const t = setup({ plan: checked('db'), watch: Infinity, task });
      await t.deliver(m);
      assert.equal(t.failed(), why);
    }
  });

  test(`a service that exits beside an unhealthy one is told the same way on ${arch}`, async () => {
    const t = setup({ plan: checked('db', 'cache'), watch: Infinity, task: waitingFor({ db: 'UNHEALTHY', cache: { exitCode: 255, lastStatus: 'STOPPED', healthStatus: 'UNKNOWN' } }) });
    await t.deliver(m);
    assert.equal(t.failed(), `Services failed before the job's first step:\ndb is unhealthy: its --health-cmd kept failing. Its log: ${logOf('db')}\ncache exited with code 255${may}. Its log: ${logOf('cache')}`);
  });
}

test('an arm64 service whose program can\'t be executed is told of its image first, and of its settings only for an image that has an arm64 version', async () => {
  const reason = cannotStart('exec: "/entry.sh": exec format error');
  const mayLack = 'the service cache could not be started (exec format error): its image, redis, may have no arm64 version';
  for (const [m, settings, said] of [
    [ARM, {}, mayLack],
    [ARM, { entrypoint: '/entry.sh', command: 'x' }, `${mayLack}. If it has one, check its entrypoint and command`],
    [{}, {}, `cache: ${reason}`],
    [{}, { entrypoint: '/entry.sh' }, 'the service cache could not be started (exec format error): check its entrypoint'],
  ]) {
    const task = failedToStart({ cache: { reason } });
    const t = setup({ plan: { report: { services: [{ ...redis, ...settings }] } }, watch: Infinity, task: { ...task, stoppedReason: reason } });
    await t.deliver(m);
    assert.equal(t.failed(), `The job's task ended before its first step: ${said}`);
  }
  // Any other error has nothing to do with the architecture.
  const denied = cannotStart('exec: "/entry.sh": permission denied');
  const t = setup({ plan: { report: { services: [{ ...redis, entrypoint: '/entry.sh' }] } }, watch: Infinity, task: failedToStart({ cache: { reason: denied } }) });
  await t.deliver(ARM);
  assert.equal(t.failed(), 'The job\'s task ended before its first step: Task failed to start; the service cache could not be started (permission denied): check its entrypoint');
});

test('on x64 an image with no version for it is told in AWS\'s words, as ever', async () => {
  const reason = NO_PLATFORM.replace('arm64 v8', 'amd64');
  for (const [container, why] of [[none, reason], [{ ...none, reason }, unpulled('java', reason)]]) {
    const t = setup({ plan: { report: { services: [java] } }, watch: Infinity, task: { ...notPulled({ java: container }), stoppedReason: reason } });
    await t.deliver();
    assert.equal(t.failed(), `The job's task ended before its first step: ${why}`);
  }
});

// The four of them: no health check, or one.
const four = { report: { services: [...checked('db', 'cache').report.services, { ...redis, id: 'web', ports: [], command: 's3cret' }, { ...redis, id: 'plain', ports: [] }] } };
const other = 'CannotPullContainerError: pull image manifest has been retried 1 time(s): failed to resolve ref docker.io/library/nope:1: pull access denied';
const timedOut = (state) => `ContainerRuntimeTimeoutError: Could not transition to ${state}; timed out after waiting 1m`;
for (const [what, task, why] of [
  ['two wrong images', { ...failedToStart({ web: { reason: PULL }, plain: { reason: other } }), stoppedReason: PULL },
    `The job's task ended before its first step: ${unpulled('web')}; ${unpulled('plain', other)}`],
  ['one wrong image of two services', { ...failedToStart({ web: { reason: PULL }, plain: { reason: PULL } }), stoppedReason: 'Task failed to start' },
    `The job's task ended before its first step: Task failed to start; ${unpulled('web')}; ${unpulled('plain')}`],
  // The container's reason may be cut off where the task's goes on.
  ['a reason that the task gives in full', { ...failedToStart({ web: { reason: PULL.slice(0, 50) } }), stoppedReason: PULL },
    `The job's task ended before its first step: ${PULL}; ${unpulled('web', PULL.slice(0, 50))}`],
  // ECS may have stopped db for it: only an error of its own is worth a look.
  ['a wrong image, beside services that ended with it', { ...failedToStart({ web: { reason: PULL }, db: { exitCode: 1, healthStatus: 'UNKNOWN' }, cache: { exitCode: 143, healthStatus: 'UNKNOWN' }, plain: { exitCode: 1 } }), stoppedReason: PULL },
    `The job's task ended before its first step: ${unpulled('web')}\ndb exited with code 1, maybe only because the task ended. Its log: ${logOf('db')}`],
  // Only one that was healthy is known to have run: ECS gives neither an exit code.
  ['services that ECS could not start or stop in time', failedToStart({ db: { lastStatus: 'STOPPED', healthStatus: 'HEALTHY', reason: timedOut('stopped') }, cache: { lastStatus: 'STOPPED', healthStatus: 'UNKNOWN', reason: timedOut('running') } }),
    `The job's task ended before its first step: Task failed to start; cache: ${timedOut('running')}\ndb: ${timedOut('stopped')}. Its log: ${logOf('db')}`],
  ['an unhealthy service, beside others that failed and one that may prepare files', waitingFor({ plain: { exitCode: 1, lastStatus: 'STOPPED' }, db: 'UNHEALTHY', cache: { exitCode: 0, lastStatus: 'STOPPED', healthStatus: 'UNKNOWN' }, web: { lastStatus: 'STOPPED', reason: cannotStart('exec: "s3cret": permission denied') } }),
    `Services failed before the job's first step:\ndb is unhealthy: its --health-cmd kept failing. Its log: ${logOf('db')}\ncache exited with code 0. Its log: ${logOf('cache')}\nthe service web could not be started (permission denied): check its command`],
]) {
  test(`a job that fails for ${what} names every service that failed, and links the log of each that ran`, async () => {
    const t = setup({ plan: four, watch: Infinity, task });
    await t.deliver();
    assert.equal(t.failed(), why);
    assert.equal(t.logs[0].why, why);
  });
}

test('a long list of failed services arrives whole: GitHub\'s runner cuts a message off after 4,096 characters', async () => {
  // Nine services, the most a job has, and reasons of ECS as long as those may be.
  const named = (length) => Array.from({ length: 9 }, (_, i) => `service-${i}-`.padEnd(length, 'x'));
  const long = `CannotPullContainerError: ${'the registry says so '.repeat(47)}not found`;
  const oom = `OutOfMemoryError: ${'s3cret '.repeat(140)}killed`;
  const all = (of, names) => Object.fromEntries(names.map((id) => [id, of]));
  const plan = (names) => ({ report: { services: checked(...names).report.services.map((s) => ({ ...s, command: 's3cret'.repeat(3) })) } });
  for (const [ids, of, said, links, show = failedToStart] of [
    [named(99), { exitCode: 1, healthStatus: 'UNKNOWN' }, 'exited with code 1', 9],
    [named(60), { exitCode: 137, reason: oom, healthStatus: 'UNKNOWN' }, 'exited with code 137 (OutOfMemoryError', 9],
    [named(99), { reason: long }, 'could not be pulled: CannotPullContainerError', 0],
    [named(80), 'UNHEALTHY', 'is unhealthy', 9, waitingFor],
  ]) {
    const task = show(all(of, ids));
    const t = setup({ plan: plan(ids), watch: Infinity, task });
    await t.deliver();
    const message = t.failed();
    assert.ok(message.length <= 4096, `${message.length} characters`);
    for (const id of ids) {
      assert.ok(message.split('\n').some((line) => line.includes(`${id} `)), id);
      if (links) assert.ok(message.split('\n').some((line) => line.endsWith(` ${logOf(id)}`)), `the link of ${id}`);
    }
    assert.equal(message.split(said).length - 1, 9);
    if (task.containers[1].reason) assert.equal(message.split(/(?:not found|killed)/).length - 1, 9, 'a reason\'s end says the most');
  }
  // ECS takes a name of 255 characters. Its link then has no room.
  const names = named(255);
  const t = setup({ plan: plan(names), watch: Infinity, task: failedToStart(all({ exitCode: 137, reason: oom, healthStatus: 'UNKNOWN' }, names)) });
  await t.deliver();
  assert.ok(t.failed().length <= 4096, `${t.failed().length} characters`);
  for (const id of names) assert.ok(t.failed().includes(`\n${id} exited with code 137`));
  assert.ok(t.failed().endsWith('\nTheir logs are in /ecs/ci-runner-runner, each in the stream runner/<service>/new1.'));
});

test('a service that is still not healthy when the launcher\'s time runs out fails the job by name, and is not left as not seen', async () => {
  // What ECS says is unknown too if it can't be asked.
  // One that never ran, as far as ECS has said, has no log.
  const running = 'db is still not healthy. Its log: ' + logOf('db');
  for (const [task, lines] of [
    [waitingFor({ db: 'UNKNOWN', cache: 'HEALTHY' }), [running]],
    [waitingFor({ db: 'UNKNOWN', cache: { lastStatus: 'PENDING', healthStatus: 'UNKNOWN' } }), [running, 'cache is still not healthy']],
    [waitingFor({ db: { exitCode: 4, lastStatus: 'STOPPED', healthStatus: 'UNKNOWN' }, cache: 'UNKNOWN' }), [`db exited with code 4. Its log: ${logOf('db')}`, `cache is still not healthy. Its log: ${logOf('cache')}`]],
  ]) {
    let time = 450e3;
    const t = setup({ plan: checked('db', 'cache'), watch: Infinity, task: () => { time -= 100e3; if (task instanceof Error) throw task; return task; }, remaining: () => time });
    assert.equal(await t.deliver(), 0);
    const [what, ...rest] = t.failed().split('\n');
    assert.match(what, /^The job's services were not all healthy \d+ s after AWS had a machine for its task, and a CI runner can't wait longer:$/);
    assert.deepEqual(rest, lines);
    assert.deepEqual(t.of('stopTask'), stopped);
    assert.deepEqual(t.logs.map((l) => [l.handoff, l.why, l.unreported]), [['failed', t.failed(), undefined]]);
  }
});

test('a job whose task ended while GitHub could not be read is failed for that end, not for services that took too long', async () => {
  const hangs = { from: 0 };
  const t = setup({ plan: checked('db', 'cache'), watch: Infinity, timed: true, hangs, task: () => {
    hangs.from = LIMIT;
    return failedToStart({ db: { exitCode: 1, healthStatus: 'UNKNOWN' }, cache: { exitCode: 143, healthStatus: 'HEALTHY' } });
  } });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.logs[0].why, `The job's task ended before its first step: Task failed to start; the service db stopped while the job waited for its services to be healthy:\ndb exited with code 1. Its log: ${logOf('db')}`);
});

test('a job whose service is not healthy in time is failed and its task stopped before the launcher\'s own time runs out, whatever hangs', { concurrency: 8 }, (all) => Promise.all(
  // Whenever it starts to: long before, as a last look begins, or in what follows.
  [430, 100, 96, 93, 90, 75, 65, 63, 62, 61, 60, 50, 40, 30].flatMap((seconds) => [
    ['GitHub', false, false], ['GitHub, the report included,', false, true], ['all of GitHub and ECS', true, true],
  ].map(([what, ecs, deaf]) => all.test(`${what} from ${seconds} s before`, async () => {
    const t = setup({ plan: { ...checked('db'), deaf }, watch: Infinity, timed: true, task: waitingFor({ db: 'UNKNOWN' }), hangs: { from: seconds * 1e3, ecs }, spent: 450e3 });
    assert.equal(await t.deliver(), 0);
    assert.ok(t.left() >= 5e3, `${t.left()} ms left`);
    assert.deepEqual(t.of('stopTask'), stopped);
    assert.deepEqual(t.logs.map((l) => l.handoff), ['failed']);
    assert.match(t.logs[0].why, /^The job's services were not all healthy \d+ s after .*\ndb is still not healthy/);
    if (!deaf) assert.equal(t.failed(), t.logs[0].why);
  }))),
));

// The job's launch with what GitHub, ECS or AWS does that is slow. The handoff at its
// worst takes 210 s: 180 of waiting for the job, and 30 more once GitHub shows it as given.
test('a job is failed, and its task stopped, before the launcher\'s own time runs out, whatever is slow and whenever', { concurrency: 8 }, async (all) => {
  const lost = awsError('ServerException', 500, 'Service Unavailable');
  const pending = { desiredStatus: 'RUNNING', lastStatus: 'PENDING', containers: [{ name: 'runner', lastStatus: 'PENDING' }] };
  const late = (last) => (n) => (n < 20 ? refused() : last);
  const waits = {
    'the job stack': { plan: withCache, stack: ['CREATE_IN_PROGRESS'] },
    'capacity, refused': { plan: withCache, run: refused() },
    'capacity, with a task': { plan: withCache, task: pending },
    'capacity, throttled': { plan: withCache, run: throttled },
    'capacity, refused and then throttled': { plan: withCache, run: late(throttled) },
    'the end of an attempt': { plan: withCache, task: unplaced({ lastStatus: 'DEPROVISIONING' }) },
    'a sure answer': { plan: withCache, run: () => ({ lost }), listed: [TASK] },
    'the services after all of these': { plan: checked('db'), run: late(MADE), task: waitingFor({ db: 'UNKNOWN' }) },
  };
  const slow = {
    nothing: { hangs: { from: 0 } },
    'GitHub fails': { hangs: { from: 0 }, outage: () => true },
    'GitHub hangs': { hangs: {} },
    'all hang': { hangs: { ecs: true, aws: true } },
    'all answer late': { hangs: { ecs: true, aws: true, slow: true } },
  };
  await Promise.all(Object.entries(waits).flatMap(([wait, given]) => Object.entries(slow).flatMap(([what, { hangs, outage }]) => (
    // From the start on, in the middle of a wait, and about when the watch ends.
    'from' in hangs ? [0] : [685, 660, 420, 390, 130, 95, 74, 66, 61, 55, 48]
  ).map((seconds) => all.test(`${wait}: ${what} from ${seconds} s before`, async () => {
    const t = setup({ watch: Infinity, timed: true, spent: 210e3, ...given, plan: { ...given.plan, deaf: 'from' in hangs ? undefined : true }, hangs: { from: seconds * 1e3, ...hangs }, outage });
    assert.equal(await t.deliver(), 0);
    assert.ok(t.left() >= 5e3, `${t.left()} ms left`);
    const lines = t.logs.filter((l) => l.handoff);
    assert.deepEqual(lines.map((l) => l.handoff), ['failed']);
    assert.ok(!t.times.length || t.times.at(-1) - t.times[0] <= 300e3, 'no attempt starts after 5 minutes');
    // Each task that ECS may still run is told to stop, or named in the log.
    if (wait !== 'the job stack' && t.started.length) assert.ok(t.of('stopTask').length === 1 || lines[0].unstopped, JSON.stringify(lines));
  })))));
});

test('each call to AWS before the task has a time limit: with all of them as slow as that, the job still gets its task', async () => {
  // From the first read of the pointers on. A call without a limit would take for ever.
  for (const m of [undefined, CANARY]) {
    const t = published(setup({ canary: 'canary', plan: withCache, timed: true, spent: 210e3, hangs: { from: Infinity, aws: true, github: false, slow: true } }));
    t.objects.candidate = `${V2}\n`;
    assert.equal(await t.deliver(m), 0);
    assert.ok(t.left() >= 5e3, `${t.left()} ms left`);
    assert.deepEqual(t.logs.filter((l) => l.handoff).map((l) => [l.handoff, l.version]), [['taken over', m ? V2 : V1]]);
    assert.equal(t.of('putSecret').length, 1);
  }
});

test('a job whose services are healthy, but that has no time left to be seen starting, is left to its task', async () => {
  let time = 450e3;
  const t = setup({ plan: checked('db'), watch: Infinity, task: () => { time -= 200e3; return waitingFor({ db: 'HEALTHY' }); }, remaining: () => time });
  await t.deliver();
  assert.equal(t.logs[0].handoff, 'not seen');
  assert.deepEqual(t.of('stopTask'), []);
});

test('a job cancelled while it waits for a service to be healthy ends as cancelled, and its task is stopped', async () => {
  // The patched runner has the session, so GitHub tells it.
  let looks = 0;
  const t = setup({ plan: { ...checked('db'), cancelled: 'cancel' }, watch: Infinity, task: (file) => {
    if (++looks === 2) fs.writeFileSync(file('cancel'), '');
    return waitingFor({ db: 'UNKNOWN' });
  } });
  assert.equal(await t.deliver(), 0);
  assert.equal(t.failed(), '');
  assert.ok(!t.saw().includes('release'));
  assert.deepEqual(t.of('stopTask'), stopped);
  assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'cancelled', task: TASK, version: VERSION }]);
});

test('a task that can\'t be stopped is named in the log: the sweeper stops it later', async () => {
  const t = setup({ plan: checked('db'), watch: Infinity, task: waitingFor({ db: 'UNHEALTHY' }), stopFails: new Error('not authorized to perform: ecs:StopTask') });
  assert.equal(await t.deliver(), 0);
  assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: t.failed(), unstopped: 'not authorized to perform: ecs:StopTask', task: TASK, version: VERSION }]);
});

test('a task that is still up, or that ECS doesn\'t show, or whose job has started, never fails the job', async () => {
  for (const [task, watch] of [
    // A Spot reclaim's 2-minute warning: the runner still runs.
    [{ desiredStatus: 'STOPPED', lastStatus: 'RUNNING', stopCode: 'SpotInterruption' }, 3],
    // ECS may not show it at first, or not answer.
    [inTurn(null, null, null, running), 0],
    [inTurn(new Error('Rate exceeded'), new Error('Rate exceeded'), running), 0],
    // A job as short as the time between two looks.
    [{ desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'EssentialContainerExited', pullStartedAt: new Date(T0) }, 0],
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
    assert.deepEqual(t.sent, [{ ...MSG, first_seen: T0, read: true, line_from: T0, delay: 300 }]);
    assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, unassigned: 'GitHub gave the runner another job' }]);
  }
});

test('a job whose step GitHub shows only once its task has ended was taken over', async () => {
  const t = setup({ watch: 1, task: { desiredStatus: 'STOPPED', lastStatus: 'STOPPED', stopCode: 'EssentialContainerExited', pullStartedAt: new Date(T0) } });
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

test('a patched runner that dies while a service becomes healthy loses the job, whose task is stopped', async () => {
  const t = setup({ plan: { ...checked('db'), crashes: 'crash' }, watch: Infinity, task: (file) => {
    fs.writeFileSync(file('crash'), '');
    return waitingFor({ db: 'UNKNOWN' });
  } });
  assert.equal(await t.deliver(), 0);
  assert.deepEqual(t.of('stopTask'), stopped);
  assert.deepEqual(t.logs, [{ repo: 'zeroae/app', job_id: 555, handoff: 'failed', why: 'the patched runner stopped while it held the job: Out of memory.', unreported: true, task: TASK, version: VERSION }]);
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
  const t = setup({ plan: { cancelled: 'failing' }, run: refused('MISSING') });
  assert.equal(await t.deliver(), 0);
  assert.deepEqual([t.failed(), t.logs], ['', [{ repo: 'zeroae/app', job_id: 555, handoff: 'cancelled', version: VERSION }]]);
});

test('a job whose first step the launcher has no time left to see is left to its task', async () => {
  let time = LIMIT;
  const t = setup({ plan: withCache, watch: Infinity, task: () => { time -= 300e3; return running; }, remaining: () => time });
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
  assert.deepEqual(t.sent, [{ ...MSG, first_seen: T0, read: true, line_from: T0, delay: 300 }]);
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
const serviceTask = async (m) => {
  const t = setup({ plan: { report: { services: [redis] } } });
  await t.deliver({ ...m, vcpus: 16 });
  const [{ tags }] = t.of('runTask');
  return { taskArn: TASK, tags, desiredStatus: 'RUNNING', lastStatus: 'RUNNING', createdAt: new Date(T0) };
};

test('a service job\'s task counts towards its capacity\'s vCPU budget by its size', async () => {
  // Of either architecture, for a job of either.
  for (const [running, next] of [[{}, {}], [ARM, ARM], [ARM, {}], [{}, ARM]]) {
    // Another job's.
    const task = await serviceTask(running);
    task.tags = task.tags.map((x) => (x.key === 'ci-runner:job-id' ? { ...x, value: '556' } : x));
    const t = setup({ tasks: [task] });
    await t.deliver({ ...next, vcpus: 16 });
    assert.equal(t.logs[0].deferred, '16+16 of 24 fargate-spot vCPUs');
  }
});

test('the sweeper stops a service job\'s task after 2 hours', async () => {
  const task = await serviceTask();
  const stopped = [];
  const sweep = (minutes) => sweeper.createHandler({
    ec2: { describe: async () => [], describeVolumes: async () => ({ Volumes: [] }), terminate: assert.fail },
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
