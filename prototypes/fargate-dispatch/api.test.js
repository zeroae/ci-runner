'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHmac, randomUUID} = require('node:crypto');
const {writeFileSync} = require('node:fs');
const {gunzipSync} = require('node:zlib');
const {createHandler} = require('./api');
const {jobTemplate} = require('./job-stack');
const {createHandler: dispatcher} = require('./index');

const {createHandler: classic} = require('../../functions/webhook');

function setup() {
  const calls = [];
  const handler = createHandler({
    env: {RUNNER_LABEL: 'probe', CLUSTER_ARN: 'test-cluster', CANARY_REPO:'example/repo'},
    readKey: async () => 'test-key',
    start: async job => calls.push(job),
    remove: async params => calls.push(['DeleteStack',params]),
  });
  const regular = classic({
    env: {GITHUB_ORG:'example', STACK_NAME:'ci-runner'},
    secret: {get:async () => ({webhook_secret:'test-key'})},
    queue: {send:async job => calls.push({capacity:job.label})},
    log: () => {},
  });
  return {handler, regular, calls};
}

function queued(labels) {
  const body = JSON.stringify({action:'queued',
    repository:{private:true,visibility:'private',owner:{login:'example'},full_name:'example/repo'},
    workflow_job:{id:42,run_id:12,run_attempt:3,labels:['self-hosted', ...labels]}});
  const signature = createHmac('sha256','test-key').update(body).digest('hex');
  return {body, headers:{'x-hub-signature-256':'sha256=' + signature, 'x-github-event':'workflow_job'}};
}

const label = 'ci-job-12-3-service-0';

test('the same delivery reaches exactly one deployment for each supported shape', async () => {
  const {handler,regular,calls} = setup();
  const events = [queued(['probe',label])];
  for (const capacity of ['ci-fargate','ci-fargate-spot','ci-ondemand','ci-spot']) {
    events.push(queued([capacity,'ci-cpu-2','x64','ci-job-12-3-classic-0']));
  }
  for (const event of events) await Promise.all([handler(event), regular(event)]);
  assert.deepEqual(calls,[{slot:'42',label},{capacity:'ci-fargate'},{capacity:'ci-fargate-spot'},
    {capacity:'ci-ondemand'},{capacity:'ci-spot'}]);
});

test('unsigned, ambiguous and stale deliveries cannot start a service runner', async () => {
  const {handler,regular,calls} = setup();
  const event = queued(['probe',label]);
  assert.equal((await handler({...event,body:event.body+' '})).statusCode,403);
  for (const labels of [['probe'],['probe','ci-fargate','ci-cpu-2','x64',label],
      ['probe','ci-job-12-2-service-0'],['probe',label,label],['probe',label+',extra']]) {
    await Promise.all([handler(queued(labels)), regular(queued(labels))]);
  }
  assert.deepEqual(calls,[]);
});

test('one ephemeral runner hands off once without putting its bootstrap in the task definition', async () => {
  let dir;
  const handle = dispatcher({
    env:{RUNNER_LABEL:'probe'},
    register:async (root,name,labels) => {
      dir = root;
      assert.deepEqual([name,labels],['probe-42','probe,'+label]);
      writeFileSync(root+'/services','[{"image":"public.ecr.aws/nginx/nginx:stable","ports":["80:80"],"volumes":[]}]');
      writeFileSync(root+'/job','private assignment');
      for (const name of ['.runner','.credentials','.credentials_rsaparams']) writeFileSync(root+'/'+name,'test');
    },
    launch:async (layout,payload) => {
      const bootstrap = JSON.parse(gunzipSync(Buffer.from(payload,'base64')));
      assert.equal(bootstrap.job,'private assignment');
      assert.equal(bootstrap['.runner'],Buffer.from('test').toString('base64'));
      const template = jobTemplate({containerDefinitions:[{name:'executor',environment:[],logConfiguration:{}}]},layout,'probe-job');
      assert.ok(!JSON.stringify(template).includes(payload));
      const task = template.Resources.Definition.Properties;
      assert.equal(task.TaskRoleArn,undefined);
      assert.deepEqual(task.ContainerDefinitions.map(c=>c.Name),['sidecar-0','executor']);
      return 'task';
    },
  });
  assert.equal(await handle({slot:'42',label}),undefined);
  assert.equal(require('node:fs').existsSync(dir),false);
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

test('a failed handoff still removes the local runner configuration', async () => {
  let dir;
  const handler = dispatcher({
    env:{RUNNER_LABEL:'probe'},
    register:async root => {
      dir = root;
      writeFileSync(root+'/.runner','test');
      throw Error('No assignment');
    },
    launch:async () => assert.fail('no job to launch'),
  });
  await assert.rejects(handler({slot:'42',label}),/No assignment/);
  assert.equal(require('node:fs').existsSync(dir),false);
});
