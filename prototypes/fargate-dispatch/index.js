'use strict';
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {randomUUID} = require('node:crypto');
const {gzipSync} = require('node:zlib');
const {setTimeout: sleep} = require('node:timers/promises');
const {jobTemplate} = require('./job-stack');

const {createLiveHandler} = require('../../functions/launcher.js');

async function acquire(root, jitConfig) {
  fs.cpSync(__dirname + '/bin', root + '/bin', {recursive: true});
  // The native dispatcher stays busy and renews while Lambda owns the job.
  const child = spawn(root + '/bin/Runner.Listener', ['run', '--jitconfig', jitConfig], {
    cwd:root, stdio:'ignore', killSignal:'SIGKILL',
    env:{PATH:process.env.PATH, HOME:root, CI_PLAN_JOB:root, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT:'1'},
  });
  const closed = once(child, 'close').catch(() => {});
  const active = () => child.pid && child.exitCode === null && child.signalCode === null &&
    !fs.existsSync(root + '/stopped');
  const close = async () => {
    fs.writeFileSync(root + '/done', '');
    await Promise.race([closed, sleep(5000, undefined, {ref:false})]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  };
  const deadline = Date.now() + 180000;
  while (active() && Date.now() < deadline) {
    if (fs.existsSync(root + '/ready')) {
      console.log('Launcher renewed through', fs.readFileSync(root + '/renewed', 'utf8'));
      return {active, closed, close, release:() => fs.writeFileSync(root + '/release', '')};
    }
    await sleep(200);
  }
  await close();
  throw Error('Listener failed before first renewal');
}

// The stock worker cannot start setup until the executor has renewed. Keep
// renewing across session release, even when ECS is slow to start the task.
async function confirmTakeover(lease, readJob, runnerId, remaining, pause = sleep) {
  lease.release();
  while (lease.active() && remaining() > 20000) {
    let job;
    try {
      job = await readJob();
    } catch {
      await pause(5000);
      continue;
    }
    if (!job || job.runner_id !== runnerId) return 'assignment changed';
    if (job.steps?.some(step => step.started_at)) return 'worker started';
    if (job.status === 'completed') return 'completed without steps';
    await pause(3000);
  }
  return 'takeover unconfirmed';
}
exports.confirmTakeover = confirmTakeover;

function serviceRunner({register = acquire, launch, delay = sleep, probeSeconds = 360, remaining}) {
  return async (request, environment, jitConfig, readJob) => {
    const root = fs.mkdtempSync('/tmp/probe-');
    let lease;
    try {
      lease = await register(root, jitConfig);
      const read = (name, encoding = 'utf8') => fs.readFileSync(root + '/' + name, encoding);
      const bootstrap = {job:read('job')};
      for (const name of ['.runner', '.credentials', '.credentials_rsaparams']) bootstrap[name] = read(name, 'base64');
      const payload = gzipSync(JSON.stringify(bootstrap)).toString('base64');
      if (payload.length > 65536) throw Error('Assignment exceeds secret size limit');
      const layout = {nonce:randomUUID(), services:JSON.parse(read('services'))};
      const tags = Object.fromEntries(request.tags.map(t => [t.key, t.value]));
      const runnerId = Number(tags['ci-runner:runner-id']);
      const guard = async () => {
        const job = await readJob();
        if (!lease.active() || job?.status !== 'in_progress' || job.runner_id !== runnerId) {
          throw Error('Job no longer assigned to this listener');
        }
        if (remaining() < 30000) throw Error('Insufficient time for handoff');
      };
      // Only the first attempt of queue.sh lease simulates a slow ECS launch.
      if (tags['ci-runner:labels'].split(' ').some(l => /^ci-job-\d+-1-lease-0$/.test(l))) {
        console.log(`Lease probe: delaying launch ${probeSeconds}s`);
        for (let i = 0; i < probeSeconds; i += 60) {
          if (remaining() < 90000) throw Error('Insufficient time for probe');
          await Promise.race([delay(60000), lease.closed]);
          await guard();
          console.log('Launcher renewed through', read('renewed').trim());
        }
      }
      const result = await launch(layout, payload, request, environment, guard);
      // Never route a post-launch observation error into the launcher's
      // failed-launch path, which would unregister the running executor.
      try {
        console.log('Handoff:', await confirmTakeover(lease, readJob, runnerId, remaining));
      } catch {
        console.warn('Unable to confirm takeover after launch');
      }
      return result;
    } finally {
      try {
        if (lease) await lease.close();
      } finally {
        fs.rmSync(root, {recursive:true, force:true});
      }
    }
  };
}
exports.serviceRunner = serviceRunner;

// STOPPED is also routed to the launcher. The classic family has no child stack.
function stoppedStack(event, env) {
  const d = event.detail;
  if (event.source === 'aws.ecs' && event['detail-type'] === 'ECS Task State Change' &&
      d?.clusterArn === env.CLUSTER_ARN && d.group === 'family:' + env.STACK_NAME + '-job' &&
      d.lastStatus === 'STOPPED' && /^[a-f0-9-]{36}$/.test(d.startedBy)) {
    return env.STACK_NAME + '-job-' + d.startedBy;
  }
}
exports.stoppedStack = stoppedStack;

async function launch(layout, payload, request, environment, guard) {
  const ECS = require('@aws-sdk/client-ecs');
  const SM = require('@aws-sdk/client-secrets-manager');
  const CF = require('@aws-sdk/client-cloudformation');
  const ecs = new ECS.ECSClient();
  const sm = new SM.SecretsManagerClient();
  const cf = new CF.CloudFormationClient();
  const env = process.env;
  const family = env.STACK_NAME + '-job';
  const {taskDefinition} = await ecs.send(new ECS.DescribeTaskDefinitionCommand({taskDefinition:env.BLUEPRINT}));
  const template = jobTemplate(taskDefinition, layout, family);
  const token = layout.nonce;
  const StackName = family + '-' + token;
  await cf.send(new CF.CreateStackCommand({StackName, TemplateBody: JSON.stringify(template),
    ClientRequestToken:token, TimeoutInMinutes:8, OnFailure:'DELETE',
    Tags:[{Key:'ci-runner:stack',Value:env.STACK_NAME}]}));
  try {
    let stack;
    for (let i = 0; i < 60; i++) {
      stack = (await cf.send(new CF.DescribeStacksCommand({StackName}))).Stacks[0];
      if (stack.StackStatus !== 'CREATE_IN_PROGRESS') break;
      await sleep(2000);
    }
    if (stack.StackStatus !== 'CREATE_COMPLETE') throw Error('Job stack failed');
    const output = key => stack.Outputs.find(o => o.OutputKey === key).OutputValue;
    await sm.send(new SM.PutSecretValueCommand({SecretId:output('Bootstrap'), SecretString:payload}));
    await guard();
    const result = await ecs.send(new ECS.RunTaskCommand({
      ...request, taskDefinition:output('Definition'), clientToken:token, startedBy:token,
      overrides:{...request.overrides, containerOverrides:[{name:'executor', environment}]},
    }));
    if (!result.tasks?.length) throw Error('Task launch failed');
    return result;
  } catch (error) {
    await cf.send(new CF.DeleteStackCommand({StackName}));
    throw error;
  }
}

exports.handler = async (event, context) => {
  const StackName = stoppedStack(event, process.env);
  if (StackName) {
    const {CloudFormationClient, DeleteStackCommand} = require('@aws-sdk/client-cloudformation');
    await new CloudFormationClient().send(new DeleteStackCommand({StackName}));
    console.log('Reconciled stopped job', StackName);
    return;
  }
  const launcher = createLiveHandler(serviceRunner({
    launch, probeSeconds:Number(process.env.LEASE_PROBE_SECONDS), remaining:() => context.getRemainingTimeInMillis(),
  }));
  return launcher(event);
};
