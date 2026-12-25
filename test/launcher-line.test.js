'use strict';
// The launcher's waiting line against real DynamoDB shapes, from
// aws/aws-emulator (./aws-emulator.js): the emulator validates each request as
// DynamoDB does (key schema, attribute types, expressions and reserved words).
// The launcher survives a failing table, so a request DynamoDB refuses shows
// only as a no_line log line: the test asserts there is none.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { skip, startEmulator } = require('./aws-emulator.js');
const { createHandler } = require('../functions/launcher.js');

const PEM = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
const template = fs.readFileSync(path.join(__dirname, '..', 'template.yaml'), 'utf8');
let aws;

// The table as template.yaml makes it.
before(async () => {
  if (skip) return;
  aws = await startEmulator();
  const body = template.split(/^ {2}WaitingTable:$/m)[1].split(/^ {2}\S/m)[0];
  await aws.dynamodb('CreateTable', {
    TableName: 'ci-runner-waiting', BillingMode: body.match(/BillingMode: (\S+)/)[1],
    AttributeDefinitions: [...body.matchAll(/AttributeName: (\w+), AttributeType: (\w)/g)].map(([, AttributeName, AttributeType]) => ({ AttributeName, AttributeType })),
    KeySchema: [...body.matchAll(/AttributeName: (\w+), KeyType: (\w+)/g)].map(([, AttributeName, KeyType]) => ({ AttributeName, KeyType })),
  });
  while ((await aws.dynamodb('DescribeTable', { TableName: 'ci-runner-waiting' })).Table.TableStatus !== 'ACTIVE') await new Promise((r) => { setTimeout(r, 20); });
});
after(() => { if (aws) aws.stop(); });

test('the line works on a real table: a large job launches before the small ones that came later', { skip }, async () => {
  const logs = [];
  const launched = [];
  const machines = [{ vcpus: 20, name: 'ci-runner-old' }];
  let t = Date.parse('2026-11-12T12:00:00Z');
  const last = new Map();
  const tag = (Key, Value) => ({ Key: `ci-runner:${Key}`, Value: String(Value) });
  const handler = createHandler({
    secret: { get: async () => ({ app_id: 42, private_key: PEM }) },
    fetch: async (url, init = {}) => {
      const p = new URL(url).pathname;
      const json = p.endsWith('/access_tokens') ? { token: 't', expires_at: new Date(t + 3600e3).toISOString() }
        : p.includes('/actions/jobs/') ? { status: 'queued' }
          : p.endsWith('/runner-groups') ? { runner_groups: [{ id: 3, name: 'ci-runner' }] }
            : { runner: { id: 77 }, encoded_jit_config: 'ZW5jb2RlZGppdA==' };
      return { ok: true, status: init.method === 'POST' ? 201 : 200, json: async () => json };
    },
    ec2: {
      describeInstances: async () => ({ Reservations: [{ Instances: machines.map((x, i) => ({ InstanceId: `i-${i}`, State: { Name: 'running' }, Tags: [tag('capacity', 'ci-spot'), tag('vcpus', x.vcpus), tag('runner', x.name)] })) }] }),
      createLaunchTemplateVersion: async () => ({ LaunchTemplateVersion: { VersionNumber: 9 } }),
      createFleet: async (i) => { launched.push(Object.fromEntries(i.TagSpecifications[0].Tags.map((x) => [x.Key.slice('ci-runner:'.length), x.Value]))); return { Instances: [{ InstanceIds: ['i-new'] }] }; },
      deleteLaunchTemplateVersions: async () => ({}),
    },
    dynamodb: { putItem: (i) => aws.dynamodb('PutItem', i), query: (i) => aws.dynamodb('Query', i), deleteItem: (i) => aws.dynamodb('DeleteItem', i) },
    sqs: { sendMessage: async ({ MessageBody }) => { const m = JSON.parse(MessageBody); last.set(m.job_id, m); return {}; } },
    now: () => t, log: (l) => logs.push(JSON.parse(l)),
    env: {
      GITHUB_ORG: 'zeroae', RUNNER_GROUP: 'ci-runner', STACK_NAME: 'ci-runner', LAUNCH_TEMPLATE_ID: 'lt-1', SUBNET_IDS: 'subnet-a',
      QUEUE_URL: 'https://sqs.example/jobs', SPOT_VCPU_CAP: '24', WAITING_TABLE: 'ci-runner-waiting',
    },
  });
  const check = async (job_id, vcpus, seconds) => {
    t += seconds * 1000;
    const m = last.get(job_id) || { repo: 'zeroae/app', job_id, run_id: 1, head_sha: 'a', job_name: 'j', label: 'ci-spot', vcpus, arch: 'x64', labels: ['self-hosted'], installation_id: 181 };
    assert.deepEqual(await handler({ Records: [{ messageId: 'm', body: JSON.stringify(m) }] }), { batchItemFailures: [] });
  };
  // The large job comes first, but has the higher id: the ids say nothing of the order.
  await check(609, 8, 0);
  await check(602, 2, 5);
  await check(603, 2, 5);
  assert.deepEqual(launched, [], '20 of 24 held, and the first in line needs 8');
  assert.deepEqual(logs.map((l) => l.ahead_vcpus), [undefined, 8, 10]);
  machines[0].vcpus = 14; // 14+8 = 22: room for the large job and one small one
  await check(609, 8, 50);
  await check(602, 2, 5);
  await check(603, 2, 5);
  assert.deepEqual(launched.map((x) => x['job-id']), ['609', '602']);
  assert.deepEqual([logs.at(-1).deferred, logs.at(-1).ahead_vcpus], ['14+2 of 24 spot vCPUs', 10], 'both count before EC2 lists them');
  machines.push(...launched.map((x) => ({ vcpus: Number(x.vcpus), name: x.runner })));
  await check(603, 2, 5);
  assert.deepEqual([logs.at(-1).deferred, logs.at(-1).ahead_vcpus], ['24+2 of 24 spot vCPUs', undefined], 'and once after');
  assert.deepEqual(logs.filter((l) => l.no_line), [], 'DynamoDB took every request');
});
