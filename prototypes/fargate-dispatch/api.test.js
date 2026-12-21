'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHmac, randomUUID} = require('node:crypto');
const {execFileSync} = require('node:child_process');

// Exercise the exact CloudFormation inline function including job-stack.js.
const template = execFileSync('python3', ['build.py'], {cwd: __dirname, encoding: 'utf8'});
const source = JSON.parse(template.match(/Code: \{ZipFile: (.*)\}/)[1]);
const lambda = {};
new Function('require', 'exports', source)(require, lambda);

function setup() {
  const calls = [];
  const handler = lambda.createHandler({
    env: {RUNNER_LABEL: 'probe', CLUSTER_ARN: 'test-cluster'},
    readSecret: async () => 'test-key',
    blueprint: async () => ({containerDefinitions: [
      {name: 'executor', environment: [], logConfiguration: {}},
    ]}),
    cfn: async (op, params) => calls.push([op, params]),
  });
  return {handler, calls};
}

test('each slot directs its worker to a different port on the same dispatcher', async () => {
  const {handler, calls} = setup();
  for (const slot of [1, 2, 3]) {
    const body = JSON.stringify({
      op: 'start', nonce: randomUUID(), listener: '10.1.1.1', slot,
      services: [{image: 'public.ecr.aws/nginx/nginx:stable', ports: ['80:80'], volumes: []}],
      certificate: '-----BEGIN CERTIFICATE-----',
    });
    const signature = createHmac('sha256', 'test-key').update(body).digest('hex');
    const result = await handler({body, rawPath: '/task', headers: {'x-probe-signature': signature}});
    assert.equal(result.statusCode, slot === 3 ? 422 : 200);
  }
  const workers = calls.map(([op, params]) => {
    assert.equal(op, 'CreateStack');
    const definition = JSON.parse(params.TemplateBody).Resources.Definition.Properties;
    const executor = definition.ContainerDefinitions.find(c => c.Name === 'executor');
    const env = Object.fromEntries(executor.Environment.map(e => [e.Name, e.Value]));
    return [env.RUNNER_LABEL, env.DISPATCH_ADDRESS, env.DISPATCH_PORT];
  });
  assert.deepEqual(workers, [['probe-1', '10.1.1.1', '9443'], ['probe-2', '10.1.1.1', '9444']]);
});

test('only a stopped worker in this cluster can trigger cleanup of its own job stack', async () => {
  const {handler, calls} = setup();
  const startedBy = randomUUID();
  const stopped = {clusterArn: 'test-cluster', lastStatus: 'STOPPED', group: 'family:probe-job', startedBy};
  const notify = detail => handler({source: 'aws.ecs', 'detail-type': 'ECS Task State Change', detail});
  for (const override of [
    {clusterArn: 'other'}, {group: 'service:dispatcher'}, {lastStatus: 'RUNNING'}, {startedBy: 'other'},
  ]) await notify({...stopped, ...override});
  assert.deepEqual(calls, []);
  await notify(stopped);
  assert.deepEqual(calls, [['DeleteStack', {StackName: 'probe-job-' + startedBy}]]);
});
