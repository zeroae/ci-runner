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
  // Use the launcher's ephemeral JIT config. Never forward the Lambda role
  // environment, or put runner diagnostics in CloudWatch.
  const child = spawn(root + '/bin/Runner.Listener', ['run', '--jitconfig', jitConfig], {
    cwd:root, stdio:'ignore', timeout:180000, killSignal:'SIGKILL',
    env:{PATH:process.env.PATH, HOME:root, CI_PLAN_JOB:root, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT:'1'},
  });
  if ((await once(child, 'close'))[0] !== 0) throw Error('Listener failed during acquisition');
}

function serviceRunner({register = acquire, launch, delay = sleep, probeSeconds = 360}) {
  return async (request, environment, jitConfig) => {
    const root = fs.mkdtempSync('/tmp/probe-');
    try {
      await register(root, jitConfig);
      const read = (name, encoding = 'utf8') => fs.readFileSync(root + '/' + name, encoding);
      const bootstrap = {job:read('job')};
      for (const name of ['.runner', '.credentials', '.credentials_rsaparams']) bootstrap[name] = read(name, 'base64');
      const payload = gzipSync(JSON.stringify(bootstrap)).toString('base64');
      if (payload.length > 65536) throw Error('Assignment exceeds secret size limit');
      const layout = {nonce:randomUUID(), services:JSON.parse(read('services'))};
      // Only the first attempt of queue.sh lease simulates a slow ECS launch.
      // Leave renewal to the native dispatcher, including on the late task.
      const labels = request.tags?.find(t => t.key === 'ci-runner:labels')?.value || '';
      if (labels.split(' ').some(l => /^ci-job-\d+-1-lease-0$/.test(l))) {
        const job = JSON.parse(bootstrap.job);
        const until = Date.parse(job.lockedUntil ?? job.LockedUntil);
        console.log(`Lease probe: delaying launch ${probeSeconds}s, assignment deadline`,
          until > 0 ? new Date(until).toISOString() : 'unavailable');
        await delay(probeSeconds * 1000);
      }
      return await launch(layout, payload, request, environment);
    } finally {
      fs.rmSync(root, {recursive:true, force:true});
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

async function launch(layout, payload, request, environment) {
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

let launcher;
exports.handler = async event => {
  const StackName = stoppedStack(event, process.env);
  if (StackName) {
    const {CloudFormationClient, DeleteStackCommand} = require('@aws-sdk/client-cloudformation');
    await new CloudFormationClient().send(new DeleteStackCommand({StackName}));
    console.log('Reconciled stopped job', StackName);
    return;
  }
  if (!launcher) launcher = createLiveHandler(serviceRunner({launch, probeSeconds: Number(process.env.LEASE_PROBE_SECONDS)}));
  return launcher(event);
};
