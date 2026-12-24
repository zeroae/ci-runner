'use strict';
// A job stack against real CloudFormation, ECS and Secrets Manager shapes, from
// aws/aws-emulator (./aws-emulator.js): CloudFormation takes the template and
// its tags, ECS the task definition and the RunTask that names it. The
// emulator's CloudFormation makes no task definition in its ECS, so the test
// registers the template's there.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { skip, startEmulator, network } = require('./aws-emulator.js');
const { archive, jitConfig } = require('./patched-runner.js');
const { createServices } = require('../functions/services.js');

let aws;
let net;
before(async () => {
  if (skip) return;
  aws = await startEmulator();
  net = await network(aws, ['use1-az1']);
  await aws.ecs('CreateCluster', { clusterName: 'ci-runner', capacityProviders: ['FARGATE', 'FARGATE_SPOT'] });
});
after(() => { if (aws) aws.stop(); });

// CloudFormation speaks the query protocol, so the AWS CLI asks it.
function cli(service, op, input) {
  const env = { ...process.env, ...aws.cliEnv };
  delete env.AWS_PROFILE;
  const r = spawnSync('aws', [service, op, '--cli-input-json', JSON.stringify(input), '--output', 'json'], { env, encoding: 'utf8' });
  if (r.status) throw new Error(r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : {};
}

// A task definition as the template writes it, as ECS's own API takes it.
const asEcs = (x) => {
  if (Array.isArray(x)) return x.map(asEcs);
  if (x === null || typeof x !== 'object') return x;
  if (x.Ref) return x.Ref === 'AWS::Region' ? 'us-east-1' : 'arn:aws:secretsmanager:us-east-1:000000000000:secret:x';
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [/^[A-Z]/.test(k) ? k[0].toLowerCase() + k.slice(1) : k, asEcs(v)]));
};

test('AWS accepts a job stack and starts its task, with the services beside the runner', { skip }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'services-'));
  const services = [
    { id: 'cache', image: 'redis:7-alpine', ports: ['6379:6379'], settings: [] },
    { id: '_web-1', image: 'public.ecr.aws/nginx/nginx', ports: ['80'], settings: [] },
  ];
  let template;
  const launch = createServices({
    s3: { get: async (key) => (key === 'live' ? Buffer.from('2.339.1-0123456789ab\n') : archive), link: async () => 'https://signed.example/' },
    cloudformation: {
      // The emulator, unlike CloudFormation, takes a container's DependsOn
      // Condition for one of the template's, so it gets one of that name.
      createStack: async (i) => {
        template = JSON.parse(i.TemplateBody);
        return cli('cloudformation', 'create-stack', { ...i, TemplateBody: JSON.stringify({ ...template, Conditions: { START: { 'Fn::Equals': ['a', 'a'] } } }) });
      },
      describeStacks: async (i) => cli('cloudformation', 'describe-stacks', i),
      describeStackEvents: async (i) => cli('cloudformation', 'describe-stack-events', i),
    },
    jobSecret: { put: async (i) => cli('secretsmanager', 'put-secret-value', i) },
    ecs: {
      runTask: async (i) => {
        const { taskDefinition } = await aws.ecs('RegisterTaskDefinition', asEcs(template.Resources.TaskDefinition.Properties));
        assert.match(i.taskDefinition, /:task-definition\/ci-runner-job-20261224120000-555:1$/, 'the stack\'s output');
        return aws.ecs('RunTask', { ...i, taskDefinition: taskDefinition.taskDefinitionArn });
      },
    },
    env: {
      STACK_NAME: 'ci-runner', RUNNER_IMAGE: '000000000000.dkr.ecr.us-east-1.amazonaws.com/ci-runner:latest',
      RUNNER_LOG_GROUP: '/ecs/ci-runner-runner', EXECUTION_ROLE_ARN: 'arn:aws:iam::000000000000:role/PowerUserPB-ci-runner-runner-exec',
    },
    now: Date.now, sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, Math.min(ms, 100)); }), tmp,
  });
  const tags = { 'ci-runner:stack': 'ci-runner', 'ci-runner:runner': 'ci-runner-20261224120000-555', 'ci-runner:job-id': '555', 'ci-runner:job-name': 'build _x64_ a_' };
  const r = await launch({
    name: 'ci-runner-20261224120000-555', runnerId: 77, arch: 'x64', remaining: () => 450e3,
    jitConfig: jitConfig({ report: { services }, seen: path.join(tmp, 'seen') }),
    readJob: async () => ({ status: 'in_progress', runner_id: 77, steps: [{ started_at: '2026-12-24T12:00:50Z' }] }),
    request: {
      cluster: 'ci-runner', count: 1, capacityProviderStrategy: [{ capacityProvider: 'FARGATE_SPOT', weight: 1 }],
      networkConfiguration: { awsvpcConfiguration: { subnets: net.subnets, securityGroups: [net.sg], assignPublicIp: 'ENABLED' } },
      overrides: { cpu: '2048', memory: '8192', containerOverrides: [{ name: 'runner', environment: [{ name: 'MAKEFLAGS', value: '-j2' }] }] },
      tags: Object.entries(tags).map(([key, value]) => ({ key, value })),
    },
  });
  assert.ok(r.task, r.failure);
  const [task] = (await aws.ecs('DescribeTasks', { cluster: 'ci-runner', tasks: [r.task], include: ['TAGS'] })).tasks;
  assert.deepEqual(task.containers.map((c) => c.name).sort(), ['_web-1', 'cache', 'runner']);
  assert.deepEqual(Object.fromEntries(task.tags.map((t) => [t.key, t.value])), tags);
  const { taskDefinition } = await aws.ecs('DescribeTaskDefinition', { taskDefinition: task.taskDefinitionArn });
  assert.equal(taskDefinition.family, 'ci-runner-job-20261224120000-555');
  assert.equal(taskDefinition.taskRoleArn, undefined);
  assert.equal(taskDefinition.ephemeralStorage.sizeInGiB, 50);
  const { SecretString } = cli('secretsmanager', 'get-secret-value', { SecretId: 'ci-runner-job-20261224120000-555' });
  assert.match(SecretString, /^H4sI/);
});
