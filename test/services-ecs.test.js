'use strict';
// A job stack against real CloudFormation, ECS and Secrets Manager shapes, from
// aws/aws-emulator (./aws-emulator.js): CloudFormation takes the template and
// its tags, ECS the task definition and the RunTask that names it. The
// emulator's CloudFormation makes no task definition in its ECS, so the test
// registers the template's there.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { skip, startEmulator, network } = require('./aws-emulator.js');
const { archive, jitConfig } = require('./patched-runner.js');
const { createServices } = require('../functions/services.js');
const { temp } = require('./temp.js');

let aws;
let net;
before(async () => {
  if (skip) return;
  aws = await startEmulator();
  net = await network(aws, ['use1-az1']);
  await aws.ecs('CreateCluster', { clusterName: 'ci-runner', capacityProviders: ['FARGATE', 'FARGATE_SPOT'] });
});
after(() => { if (aws) aws.stop(); });

const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:x';
// A task definition as the template writes it, as ECS's own API takes it.
const asEcs = (x) => {
  if (Array.isArray(x)) return x.map(asEcs);
  if (x === null || typeof x !== 'object') return x;
  if (x.Ref) return 'us-east-1';
  if (x['Fn::Sub']) return x['Fn::Sub'].replace('${Secret}', SECRET_ARN);
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [/^[A-Z]/.test(k) ? k[0].toLowerCase() + k.slice(1) : k, asEcs(v)]));
};

const tags = { 'ci-runner:stack': 'ci-runner', 'ci-runner:runner': 'ci-runner-20261224120000-555', 'ci-runner:job-id': '555', 'ci-runner:job-name': 'build _x64_ a_' };

const marker = { id: 'disk', image: 'zeroae/volume:v1', workspaceVersion: 2, ports: [], settings: [], env: { SAVE: 'false' }, workspace: '/home/runner/_work/app/app' };

// Launches one job; `steps` are its steps on GitHub, and
// `running` is called with the task once it is started, and answers what GitHub
// says of the job from then on, if that changes. `arch` is the job's architecture.
async function launchJob(jobId, steps, running = async () => {}, arch = 'x64', declaration) {
  const tmp = temp('services-');
  const seen = path.join(tmp, 'seen');
  const services = declaration ?? [
    { id: 'cache', image: 'redis:7-alpine', ports: ['6379:6379'], settings: [], env: { 'a.dotted-name': 'x', EMPTY: '' }, options: '--health-cmd "redis-cli ping" --health-interval 5s',
      entrypoint: 'docker-entrypoint.sh', command: 'redis-server --dir "/my data"', volumes: ['shared:/my data', 'only-1:/x:ro'] },
    { id: '_web-1', image: 'public.ecr.aws/nginx/nginx', ports: ['80'], settings: [], volumes: ['shared:/usr/share/nginx/html:ro'] },
  ];
  let template;
  let job = { status: 'in_progress', runner_id: 77, steps };
  const launch = createServices({
    s3: { get: async (key) => (key === 'live' ? Buffer.from('2.339.1-0123456789ab\n') : archive), has: async () => true, link: async () => 'https://signed.example/' },
    cloudformation: {
      // The emulator, unlike CloudFormation, takes a container's DependsOn
      // Condition for one of the template's, so it gets those of these names.
      createStack: async (i) => {
        template = JSON.parse(i.TemplateBody);
        return aws.cloudformation('CreateStack', { ...i, TemplateBody: JSON.stringify({ ...template, Conditions: { START: { 'Fn::Equals': ['a', 'a'] }, HEALTHY: { 'Fn::Equals': ['a', 'a'] }, SUCCESS: { 'Fn::Equals': ['a', 'a'] } } }) });
      },
      describeStacks: (i) => aws.cloudformation('DescribeStacks', i),
    },
    // The SDK adds the token itself.
    jobSecret: { put: (i) => aws.secretsmanager('PutSecretValue', { ClientRequestToken: '0123456789abcdef0123456789abcdef', ...i }) },
    ecs: {
      runTask: async (i) => {
        const { taskDefinition } = await aws.ecs('RegisterTaskDefinition', asEcs(template.Resources.TaskDefinition.Properties));
        assert.ok(i.taskDefinition.endsWith(`:task-definition/ci-runner-job-20261224120000-${jobId}:1`), 'the stack\'s output');
        const r = await aws.ecs('RunTask', { ...i, taskDefinition: taskDefinition.taskDefinitionArn });
        job = { ...job, ...await running(r.tasks[0].taskArn) };
        return r;
      },
      describeTasks: (i) => aws.ecs('DescribeTasks', i),
      stopTask: (i) => aws.ecs('StopTask', i),
    },
    env: {
      PATH: process.env.PATH, STACK_NAME: 'ci-runner', RUNNER_IMAGE: '000000000000.dkr.ecr.us-east-1.amazonaws.com/ci-runner:latest',
      RUNNER_LOG_GROUP: '/ecs/ci-runner-runner', EXECUTION_ROLE_ARN: 'arn:aws:iam::000000000000:role/PowerUserPB-ci-runner-runner-exec',
      VOLUME_ROLE_ARN: 'arn:aws:iam::000000000000:role/PowerUserPB-ci-runner-volumes', WORKSPACE_MAX_GIB: '200',
    },
    now: Date.now, sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, Math.min(ms, 100)); }), tmp,
  });
  const r = await launch({
    repo: 'zeroae/app', name: `ci-runner-20261224120000-${jobId}`, runnerId: 77, arch, remaining: () => 900e3,
    jitConfig: jitConfig({ report: { services }, seen }),
    readJob: async () => job,
    request: {
      cluster: 'ci-runner', count: 1, capacityProviderStrategy: [{ capacityProvider: 'FARGATE_SPOT', weight: 1 }],
      networkConfiguration: { awsvpcConfiguration: { subnets: net.subnets, securityGroups: [net.sg], assignPublicIp: 'ENABLED' } },
      overrides: { cpu: '2048', memory: '8192', containerOverrides: [{ name: 'runner', environment: [{ name: 'MAKEFLAGS', value: '-j2' }] }] },
      tags: Object.entries(tags).map(([key, value]) => ({ key, value })),
    },
  });
  return { r, saw: fs.readFileSync(seen, 'utf8') };
}

test('AWS accepts the marker-only stack and task request with a volume configured at launch', { skip }, async () => {
  const { r } = await launchJob(562, [{ started_at: '2026-12-24T12:00:50Z' }], undefined, 'arm64', [marker]);
  assert.equal(r.handoff, 'taken over', r.why || r.failure);
  const [task] = (await aws.ecs('DescribeTasks', { cluster: 'ci-runner', tasks: [r.task] })).tasks;
  assert.deepEqual(task.containers.map((c) => c.name), ['runner']);
  const { taskDefinition: d } = await aws.ecs('DescribeTaskDefinition', { taskDefinition: task.taskDefinitionArn });
  assert.deepEqual(d.volumes, [{ name: 'workspace', configuredAtLaunch: true }]);
  assert.equal(d.containerDefinitions[0].mountPoints[0].containerPath, marker.workspace);
});

test('ECS starts the runner with a private disk beside a service volume named workspace', { skip }, async () => {
  const cache = { id: 'cache', image: 'redis:7-alpine', ports: ['6379'], settings: [], volumes: ['workspace:/data'] };
  const { r } = await launchJob(563, [{ started_at: '2026-12-24T12:00:50Z' }], undefined, 'x64', [cache, marker]);
  assert.equal(r.handoff, 'taken over', r.why || r.failure);
  const [task] = (await aws.ecs('DescribeTasks', { cluster: 'ci-runner', tasks: [r.task] })).tasks;
  assert.deepEqual(task.containers.map((c) => c.name).sort(), ['0-volumes', 'cache', 'runner']);
  const { taskDefinition: d } = await aws.ecs('DescribeTaskDefinition', { taskDefinition: task.taskDefinitionArn });
  const disk = d.volumes.find((v) => v.configuredAtLaunch).name;
  const shared = d.volumes.find((v) => !v.configuredAtLaunch).name;
  assert.notEqual(disk, shared);
  assert.deepEqual(d.containerDefinitions.map((c) => c.mountPoints.map((m) => [m.sourceVolume, m.containerPath])), [
    [[shared, '/mnt/services/workspace'], [disk, marker.workspace]],
    [[shared, '/mnt/services/workspace']],
    [[shared, '/data']],
  ]);
});

test('AWS accepts a job stack and starts its task, with the services beside the runner', { skip }, async () => {
  const { r } = await launchJob(555, [{ started_at: '2026-12-24T12:00:50Z' }]);
  assert.equal(r.handoff, 'taken over', r.why || r.failure);
  const [task] = (await aws.ecs('DescribeTasks', { cluster: 'ci-runner', tasks: [r.task], include: ['TAGS'] })).tasks;
  assert.deepEqual(task.containers.map((c) => c.name).sort(), ['0-volumes', '_web-1', 'cache', 'runner']);
  assert.deepEqual(Object.fromEntries(task.tags.map((t) => [t.key, t.value])), tags);
  const { taskDefinition } = await aws.ecs('DescribeTaskDefinition', { taskDefinition: task.taskDefinitionArn });
  assert.equal(taskDefinition.family, 'ci-runner-job-20261224120000-555');
  assert.equal(taskDefinition.taskRoleArn, undefined);
  assert.equal(taskDefinition.ephemeralStorage.sizeInGiB, 50);
  const cache = taskDefinition.containerDefinitions.find((c) => c.name === 'cache');
  assert.deepEqual(cache.secrets.map((s) => [s.name, s.valueFrom]), [['a.dotted-name', `${SECRET_ARN}:cache.a.dotted-name::`], ['EMPTY', `${SECRET_ARN}:cache.EMPTY::`]]);
  assert.deepEqual(cache.healthCheck, { command: ['CMD-SHELL', 'redis-cli ping'], interval: 5, timeout: 30, retries: 3, startPeriod: 0 });
  assert.deepEqual(taskDefinition.containerDefinitions[0].dependsOn, [{ containerName: 'cache', condition: 'HEALTHY' }, { containerName: '_web-1', condition: 'START' }]);
  assert.deepEqual(cache.dependsOn, [{ containerName: '0-volumes', condition: 'SUCCESS' }]);
  assert.deepEqual([cache.entryPoint, cache.command], [['docker-entrypoint.sh'], ['redis-server', '--dir', '/my data']]);
  assert.deepEqual(taskDefinition.volumes.map((v) => v.name), ['shared', 'only-1']);
  assert.deepEqual(taskDefinition.containerDefinitions.map((c) => c.mountPoints.map((m) => [m.sourceVolume, m.containerPath, Boolean(m.readOnly)])), [
    [['shared', '/mnt/services/shared', false], ['only-1', '/mnt/services/only-1', false]],
    [['shared', '/mnt/services/shared', false], ['only-1', '/mnt/services/only-1', false]],
    [['shared', '/my data', false], ['only-1', '/x', true]],
    [['shared', '/usr/share/nginx/html', true]],
  ]);
  const { SecretString } = await aws.secretsmanager('GetSecretValue', { SecretId: 'ci-runner-job-20261224120000-555' });
  const { runner, ...values } = JSON.parse(SecretString);
  assert.match(runner, /^H4sI/);
  assert.deepEqual(values, { 'cache.a.dotted-name': 'x', 'cache.EMPTY': '' });
});

for (const [i, [arch, cpu]] of [['x64', 'X86_64'], ['arm64', 'ARM64']].entries()) {
  test(`ECS runs the task of an ${arch} service job as ${cpu}`, { skip }, async () => {
    const { r } = await launchJob(560 + i, [{ started_at: '2026-12-24T12:00:50Z' }], undefined, arch);
    assert.equal(r.handoff, 'taken over', r.why || r.failure);
    const [task] = (await aws.ecs('DescribeTasks', { cluster: 'ci-runner', tasks: [r.task] })).tasks;
    const { taskDefinition } = await aws.ecs('DescribeTaskDefinition', { taskDefinition: task.taskDefinitionArn });
    assert.deepEqual(taskDefinition.runtimePlatform, { cpuArchitecture: cpu, operatingSystemFamily: 'LINUX' });
  });
}

test('a task that ECS ends before the job\'s first step fails the job with ECS\'s reason', { skip }, async () => {
  const { r, saw } = await launchJob(556, [], async (task) => { await aws.ecs('StopTask', { cluster: 'ci-runner', task, reason: 'no such image' }); });
  assert.deepEqual([r.handoff, r.why], ['failed', 'The job\'s task ended before its first step: no such image']);
  assert.match(saw, /failed The job's task ended before its first step: no such image/);
});

test('the task of a job cancelled before its first step is stopped, with a reason that ECS takes', { skip }, async () => {
  const { r } = await launchJob(557, [], async () => ({ status: 'completed', conclusion: 'cancelled' }));
  assert.deepEqual([r.handoff, r.unstopped], ['cancelled', undefined]);
  const [task] = (await aws.ecs('DescribeTasks', { cluster: 'ci-runner', tasks: [r.task] })).tasks;
  assert.deepEqual([task.desiredStatus, task.stoppedReason], ['STOPPED', 'ci-runner launcher: the job ended before its first step']);
});

test('ECS takes the managed restore request for a larger private copy of a completed EC2 snapshot', { skip }, async () => {
  const { volumeJob } = require('./volume-job.js');
  const writer = volumeJob();
  await writer.launch();
  const { catalog } = writer;
  const { destination } = catalog.items.get('attempt/123/444/2/987');
  const volume = await aws.ec2({ Action: 'CreateVolume', AvailabilityZone: 'us-east-1a', Size: 73, Encrypted: true, VolumeType: 'gp3' });
  const pending = await aws.ec2({ Action: 'CreateSnapshot', VolumeId: volume.match(/<volumeId>([^<]+)/)[1] });
  const snapshot = pending.match(/<snapshotId>([^<]+)/)[1];
  catalog.items.set(destination, { pk: destination, generation: 1, snapshot, sizeInGiB: 73, expiresAt: writer.now() + 3600e3 });
  const reader = volumeJob({ catalog, job: 567, check: 988 });
  reader.marker.env.SIZE = '100';
  reader.ec2.describeSnapshots = async ({ OwnerIds, SnapshotIds }) => {
    const xml = await aws.ec2({ Action: 'DescribeSnapshots', 'Owner.1': OwnerIds[0], 'SnapshotId.1': SnapshotIds[0] });
    return { Snapshots: [{
      SnapshotId: xml.match(/<snapshotId>([^<]+)/)[1], State: xml.match(/<status>([^<]+)/)[1],
      Encrypted: xml.includes('<encrypted>true</encrypted>'), VolumeSize: Number(xml.match(/<volumeSize>([^<]+)/)[1]),
    }] };
  };
  // Seed a ready publication before the launcher is called. It never waits.
  for (let i = 0; i < 50; i++) {
    const { Snapshots } = await reader.ec2.describeSnapshots({ OwnerIds: ['self'], SnapshotIds: [snapshot] });
    if (Snapshots[0].State === 'completed') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await reader.launch();
  const [request] = reader.ecs.requests;
  assert.equal(request.volumeConfigurations[0].managedEBSVolume.snapshotId, snapshot);
  assert.equal(request.volumeConfigurations[0].managedEBSVolume.sizeInGiB, 100);
  const definition = JSON.parse(reader.templates[0]).Resources.TaskDefinition.Properties;
  const { taskDefinition } = await aws.ecs('RegisterTaskDefinition', asEcs(definition));
  const result = await aws.ecs('RunTask', {
    ...request, taskDefinition: taskDefinition.taskDefinitionArn,
    networkConfiguration: { awsvpcConfiguration: { subnets: net.subnets, securityGroups: [net.sg], assignPublicIp: 'ENABLED' } },
  });
  assert.equal(result.tasks.length, 1);
});
