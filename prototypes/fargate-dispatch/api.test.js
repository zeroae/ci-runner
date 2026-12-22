'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHmac, randomUUID} = require('node:crypto');
const {writeFileSync} = require('node:fs');
const {gunzipSync} = require('node:zlib');
const {receiver} = require('./api');
const {jobTemplate} = require('./job-stack');
const {serviceRunner, stoppedStack, confirmTakeover} = require('./index');

const {createHandler: classic} = require('../../functions/webhook');

function setup(send) {
  const calls = [];
  const handler = receiver({
    env: {STACK_NAME:'probe', GITHUB_ORG:'example', CANARY_REPO:'example/repo', INSTALLATION_ID:'13'},
    readKey: async () => 'test-key',
    send: send || (async job => calls.push(job)),
    log: () => {},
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

const shape = ['probe','ci-fargate','ci-cpu-2','x64'];

test('the isolated stack leaves unscoped jobs to their existing deployment', async () => {
  const {handler,regular,calls} = setup();
  for (const capacity of ['ci-spot','ci-ondemand','ci-fargate-spot','ci-fargate']) {
    const labels = [capacity,'ci-cpu-2','x64',label];
    assert.equal((await handler(queued(labels))).statusCode,200);
    assert.equal((await regular(queued(labels))).statusCode,202);
    assert.deepEqual(calls.splice(0),[{capacity}]);
    const service = queued([...labels,'ci-services']);
    assert.equal((await regular(service)).statusCode,200);
    assert.equal((await handler(service)).statusCode,200);
    assert.deepEqual(calls,[]);
  }
});

test('classic and service jobs share a queue and keep all labels for JIT registration', async () => {
  const {handler,regular,calls} = setup();
  for (const extra of [[], ['ci-services']]) {
    const labels = [...shape, ...extra, label];
    const event = queued(labels);
    assert.equal((await regular(event)).statusCode,200);
    assert.equal((await handler(event)).statusCode,202);
    assert.equal(calls.at(-1).installation_id,13);
    assert.deepEqual(calls.at(-1).labels,['self-hosted',...labels]);
  }
  assert.equal(calls.length,2);
  assert.ok(calls.every(m => m.vcpus === 2 && m.arch === 'x64' && m.label === 'ci-fargate'));
});

test('an SQS failure cannot produce an accepted response', async () => {
  const {handler} = setup(async () => { throw Error('queue unavailable'); });
  await assert.rejects(handler(queued([...shape,'ci-services',label])), /queue unavailable/);
});

test('invalid signatures, wrong shapes and stale job labels do not reach SQS', async () => {
  const {handler,calls} = setup();
  const event = queued([...shape,'ci-services',label]);
  assert.equal((await handler({...event,body:event.body+' '})).statusCode,401);
  for (const labels of [shape,shape.slice(1).concat(label),[...shape,'ci-services','ci-services',label],
      [...shape,'ci-job-12-2-service-0'],[...shape,label,label],['probe','ci-fargate','ci-cpu-2','arm64',label]]) {
    assert.equal((await handler(queued(labels))).statusCode,200);
  }
  assert.deepEqual(calls,[]);
});

test('one ephemeral runner hands off once without putting its bootstrap in the task definition', async () => {
  let dir;
  const handle = serviceRunner({
    remaining:() => 90000,
    register:async (root,jit) => {
      dir = root;
      assert.equal(jit,'test-jit');
      writeFileSync(root+'/services','[{"image":"public.ecr.aws/nginx/nginx:stable","ports":["80:80"],"volumes":[]}]');
      writeFileSync(root+'/job','private assignment');
      for (const name of ['.runner','.credentials','.credentials_rsaparams']) writeFileSync(root+'/'+name,'test');
      return {active:() => true,release:() => {},close:async () => {}};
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
  assert.equal(await handle(request('1-service'), [], 'test-jit', async () => started),'task');
  assert.equal(require('node:fs').existsSync(dir),false);
});

function request(key) {
  return {tags:[
    {key:'ci-runner:labels',value:'self-hosted ci-services ci-job-123-'+key+'-0'},
    {key:'ci-runner:runner-id',value:'77'},
  ]};
}
const assigned = {status:'in_progress',runner_id:77};
const started = {...assigned,steps:[{name:'Set up job',started_at:'2026-12-22T00:00:00Z'}]};

function fakeService(events, {lease, ...options} = {}) {
  return serviceRunner({
    remaining:() => 900000,
    register:async root => {
      events.push('assigned');
      writeFileSync(root+'/services','[]');
      writeFileSync(root+'/job','{}');
      writeFileSync(root+'/renewed','deadline');
      for (const name of ['.runner','.credentials','.credentials_rsaparams']) writeFileSync(root+'/'+name,'test');
      return {
        active:() => true,
        closed:new Promise(() => {}),
        release:() => events.push('release'),
        close:async () => events.push('close'),
        ...lease,
      };
    },
    delay:async ms => events.push(ms),
    launch:async (layout,payload,req,env,guard) => {
      await guard();
      events.push('launch');
      return 'task';
    },
    ...options,
  });
}

for (const probeSeconds of [360, 720]) {
  test(`only the first lease probe attempt waits ${probeSeconds}s before launch`, async () => {
    for (const key of ['1-lease','2-lease','1-service']) {
      const events = [];
      const handle = fakeService(events, {probeSeconds});
      await handle(request(key), [], 'test-jit', async () => events.includes('launch') ? started : assigned);
      const waits = key === '1-lease' ? Array(probeSeconds / 60).fill(60000) : [];
      assert.deepEqual(events, ['assigned',...waits,'launch','release','close']);
    }
  });
}

test('a lost, completed or reassigned job cannot launch a late task', async () => {
  for (const job of [null, {...assigned,status:'completed'}, {...assigned,runner_id:78}]) {
    const events = [];
    await assert.rejects(fakeService(events)(request('1-service'), [], 'jit', async () => job), /no longer assigned/);
    assert.deepEqual(events,['assigned','close']);
  }
});

test('listener exit interrupts the launch delay even if GitHub still shows the job assigned', async () => {
  const events = [];
  const handle = fakeService(events, {
    lease:{active:() => false,closed:Promise.resolve()},
    delay:() => new Promise(() => {}),
  });
  await assert.rejects(handle(request('1-lease'), [], 'jit', async () => assigned), /no longer assigned/);
  assert.deepEqual(events,['assigned','close']);
});

test('insufficient time for handoff stops the launch before ECS', async () => {
  const events = [];
  const handle = fakeService(events, {remaining:() => 29000});
  await assert.rejects(handle(request('1-service'), [], 'jit', async () => assigned), /Insufficient time/);
  assert.deepEqual(events,['assigned','close']);
});

test('keep renewing across session release until the matching executor starts setup', async () => {
  const events = [];
  const lease = {active:() => true,release:() => events.push('release')};
  const jobs = [{...assigned,steps:[{started_at:null}]},started];
  assert.equal(await confirmTakeover(lease,async () => jobs.shift(),77,() => 40000,
    async ms => events.push(ms)), 'worker started');
  assert.deepEqual(events,['release',3000]);
  assert.equal(await confirmTakeover(lease,async () => started,78,() => 40000),'assignment changed');
  assert.equal(await confirmTakeover(lease,async () => ({...assigned,status:'completed'}),77,() => 40000),
    'completed without steps');
  assert.equal(await confirmTakeover(lease,async () => assigned,77,() => 10000),'takeover unconfirmed');
});

test('a transient GitHub error preserves the lease while the worker starts', async () => {
  const events = [];
  const lease = {active:() => true,release:() => events.push('release')};
  const result = await confirmTakeover(lease,async () => {
    if (events.length === 1) throw Error('GitHub unavailable');
    return started;
  },77,() => 60000,async ms => events.push(ms));
  assert.deepEqual(events,['release',5000]);
  assert.equal(result,'worker started');
});

test('running out of time after launch still returns the live task and closes the lease', async () => {
  const events = [];
  const handle = fakeService(events,{remaining:() => events.includes('launch') ? 15000 : 90000});
  const result = await handle(request('1-service'), [], 'jit', async () => assigned);
  assert.equal(result,'task');
  assert.deepEqual(events,['assigned','launch','release','close']);
});

test('only a stopped worker in this cluster can trigger cleanup of its own job stack', async () => {
  const env = {CLUSTER_ARN:'test-cluster', STACK_NAME:'probe'};
  const startedBy = randomUUID();
  const stopped = {clusterArn: 'test-cluster', lastStatus: 'STOPPED', group: 'family:probe-job', startedBy};
  const notify = detail => stoppedStack({source: 'aws.ecs', 'detail-type': 'ECS Task State Change', detail}, env);
  for (const override of [
    {clusterArn: 'other'}, {group: 'service:dispatcher'}, {lastStatus: 'RUNNING'}, {startedBy: 'other'},
  ]) assert.equal(notify({...stopped, ...override}), undefined);
  assert.equal(notify(stopped),'probe-job-' + startedBy);
});

test('a failed handoff still removes the local runner configuration', async () => {
  let dir;
  const handler = serviceRunner({
    register:async root => {
      dir = root;
      writeFileSync(root+'/.runner','test');
      throw Error('No assignment');
    },
    launch:async () => assert.fail('no job to launch'),
  });
  await assert.rejects(handler({}, [], 'test-jit'),/No assignment/);
  assert.equal(require('node:fs').existsSync(dir),false);
});
