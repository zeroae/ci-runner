'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHmac, randomUUID} = require('node:crypto');
const {writeFileSync} = require('node:fs');
const {gunzipSync} = require('node:zlib');
const {createHandler} = require('./api');
const {jobTemplate} = require('./job-stack');
const {createHandler: dispatcher} = require('./index');

function setup() {
  const calls = [];
  const handler = createHandler({
    env: {RUNNER_LABEL: 'probe', CLUSTER_ARN: 'test-cluster', CANARY_REPO:'example/repo', MACHINE:'flow'},
    readKey: async () => 'test-key',
    start: async params => calls.push(params),
    remove: async params => calls.push(['DeleteStack',params]),
  });
  return {handler, calls};
}

test('only a signed matching webhook starts an execution and its input contains only the slot', async () => {
  const {handler,calls} = setup();
  const body = JSON.stringify({action:'queued', repository:{private:true,full_name:'example/repo'},
    workflow_job:{id:42,labels:['probe']}});
  const signature = createHmac('sha256','test-key').update(body).digest('hex');
  const headers = {'x-hub-signature-256':'sha256=' + signature, 'x-github-event':'workflow_job'};
  assert.equal((await handler({headers,body:body+' '})).statusCode,403);
  assert.equal((await handler({headers,body})).statusCode,202);
  assert.deepEqual(calls,[{stateMachineArn:'flow',name:'42',input:'{"slot":"42"}'}]);
});

test('the initial invocation delivers the job separately from the definition and orchestration state', async () => {
  const job = randomUUID();
  let time = 0;
  const handle = dispatcher({
    env:{RUNNER_LABEL:'probe'},now:()=>time,
    wait:async ms => { time += ms; },
    register:async (root,name,label) => {
      assert.deepEqual([name,label],['probe-7','probe']);
      writeFileSync(root+'/services','[{"image":"public.ecr.aws/nginx/nginx:stable","ports":["80:80"],"volumes":[]}]');
      writeFileSync(root+'/job','private assignment');
      writeFileSync(root+'/id',job);
      const child = new (require('node:events').EventEmitter)();
      child.exitCode = child.signalCode = null;
      child.kill = signal => {
        assert.equal(time,60000);
        child.signalCode = signal;
        child.emit('close');
      };
      return child;
    },
    launch:async (layout,payload) => {
      assert.equal(gunzipSync(Buffer.from(payload,'base64')).toString(),'private assignment');
      const template = jobTemplate({containerDefinitions:[{name:'executor',environment:[],logConfiguration:{}}]},layout,'probe-job');
      assert.ok(!JSON.stringify(template).includes(payload));
      const task = template.Resources.Definition.Properties;
      assert.equal(task.TaskRoleArn,undefined);
      assert.deepEqual(task.ContainerDefinitions.map(c=>c.Name),['sidecar-0','executor']);
      return 'task';
    },
    status:async ()=>'RUNNING',
  });
  assert.deepEqual(await handle({slot:'7'}),{slot:'7',job,task:'task',done:false});
});

test('a later listener can cancel only the original assignment without relaunching it', async () => {
  const state = {slot:'7',job:randomUUID(),task:'task'};
  for (const matches of [true,false]) {
    const stopped = [];
    let checks = 0;
    const handle = dispatcher({
      env:{RUNNER_LABEL:'probe'},now:()=>0,
      register:async (root,name,label) => {
        assert.equal(name,label);
        writeFileSync(root+'/cancel',matches ? state.job : randomUUID());
        return {exitCode:0};
      },
      status:async ()=>checks++ ? 'STOPPED' : 'RUNNING',
      stop:async task=>stopped.push(task),
    });
    assert.deepEqual(await handle(state),{done:true});
    assert.deepEqual(stopped,matches ? ['task'] : []);
  }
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

test('a cancellation received during listener shutdown is checked before the next invocation', async () => {
  const {EventEmitter} = require('node:events');
  const state = {slot:'7',job:randomUUID(),task:'task'};
  const stopped = [];
  let time = 0;
  const handle = dispatcher({
    env:{RUNNER_LABEL:'probe'},
    now:()=>time,
    register:async (root,name,label,assigned) => {
      assert.equal(assigned,state.job);
      const child = new EventEmitter();
      child.exitCode = child.signalCode = null;
      child.kill = signal => {
        assert.equal(signal,'SIGTERM');
        writeFileSync(root+'/cancel',state.job);
        child.signalCode = signal;
        child.emit('close');
      };
      return child;
    },
    wait:async () => { time += 120000; },
    status:async ()=>'RUNNING',
    stop:async task=>stopped.push(task),
  });
  assert.deepEqual(await handle(state),{done:true});
  assert.deepEqual(stopped,['task']);
});
