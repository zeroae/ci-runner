'use strict';
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {randomUUID} = require('node:crypto');
const {gzipSync} = require('node:zlib');
const {setTimeout: sleep} = require('node:timers/promises');
const {jobTemplate} = require('./job-stack');

async function listen(root, token, name, label, repo, job) {
  fs.cpSync(__dirname + '/bin', root + '/bin', {recursive: true});
  const exe = root + '/bin/Runner.Listener';
  // The listener needs no Lambda role credentials. Its config and diagnostics stay local.
  const options = {cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...(job ? {PROBE_ASSIGNED_JOB:job} : {}),
    PATH: process.env.PATH, HOME: root, PROBE_DIR: root, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1',
  }};
  const config = spawn(exe, ['configure', '--unattended', '--replace', '--disableupdate',
    '--url', 'https://github.com/' + repo, '--token', token, '--name', name, '--labels', label,
    ...(name === label ? ['--no-default-labels'] : [])], options);
  config.stdout.resume();
  config.stderr.on('data', chunk => {
    const type = chunk.toString().match(/[A-Za-z]+Exception/);
    if (type) console.log('Configuration error type', type[0]);
  });
  if ((await once(config, 'close'))[0] !== 0) throw Error('Runner configuration failed');
  const child = spawn(exe, ['run', '--once'], options);
  child.stdout.on('data', chunk => {
    if (chunk.toString().includes('Listening for Jobs')) console.log('Listener ready', name);
  });
  child.stderr.resume();
  return child;
}

async function closeListener(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  const kill = setTimeout(() => child.kill('SIGKILL'), 8000);
  try {
    await closed;
  } finally {
    clearTimeout(kill);
  }
}

function createHandler({env, register, launch, status, stop, cleanup, wait, now}) {
  return async state => {
    const {slot} = state;
    if (!/^\d{1,18}$/.test(slot)) throw Error('Invalid slot');
    const root = fs.mkdtempSync('/tmp/probe-');
    const read = file => fs.existsSync(root + '/' + file) ? fs.readFileSync(root + '/' + file, 'utf8') : '';
    let child, task = state.task, job = state.job, nonce;
    async function cancelled() {
      if (read('cancel') !== job) return false;
      console.log('GitHub cancellation', slot, job);
      await stop(task);
      return true;
    }
    try {
      if (task && await status(task) === 'STOPPED') return {done:true};
      const name = env.RUNNER_LABEL + '-' + slot;
      // Only the first invocation advertises the shared canary label.
      child = await register(root, name, task ? name : env.RUNNER_LABEL, job);
      let deadline = now() + (task ? 120000 : 240000);
      let running = Boolean(task);
      while (!task && !read('id')) {
        if (child.exitCode !== null || now() >= deadline) throw Error('No assignment');
        await wait(250);
      }
      if (!task) {
        job = read('id');
        nonce = randomUUID();
        const payload = gzipSync(fs.readFileSync(root + '/job')).toString('base64');
        if (payload.length > 65536) throw Error('Assignment exceeds secret size limit');
        task = await launch({nonce, slot, services: JSON.parse(read('services'))}, payload);
        console.log('Launched', slot, job, task.split('/').at(-1));
      }
      while (true) {
        if (await cancelled()) return {done:true};
        const current = await status(task);
        if (current === 'STOPPED') return {done:true};
        if (!running && current === 'RUNNING') {
          fs.writeFileSync(root + '/running', '');
          running = true;
          deadline = now() + 60000;
          console.log('Worker running', slot, job);
        }
        if (running && now() >= deadline) {
          // Check once more after session shutdown so a cancellation accepted
          // between DescribeTasks and listener exit is not lost on rollover.
          await closeListener(child);
          if (await cancelled()) return {done:true};
          console.log('Yielding listener', slot, job);
          return {slot, job, task, done:false};
        }
        if (child.exitCode !== null || now() > deadline) {
          if (await cancelled()) return {done:true};
          throw Error('Listener exited or worker startup timed out');
        }
        await wait(1000);
      }
    } catch (error) {
      if (nonce && !task) await cleanup(nonce);
      // Never put diagnostics, process arguments or job contents in state history.
      console.error('Dispatch failed', error.name, error.$metadata?.requestId);
      throw Error('Dispatch failed: ' + (error.name === 'Error' && !error.cmd ? error.message.slice(0, 100) : error.name));
    } finally {
      try {
        await closeListener(child);
      } finally {
        fs.rmSync(root, {recursive:true, force:true});
      }
    }
  };
}
exports.createHandler = createHandler;
exports.handler = async state => {
  const ECS = require('@aws-sdk/client-ecs');
  const SM = require('@aws-sdk/client-secrets-manager');
  const CF = require('@aws-sdk/client-cloudformation');
  const ecs = new ECS.ECSClient();
  const sm = new SM.SecretsManagerClient();
  const cf = new CF.CloudFormationClient();
  const env = process.env;
  const cluster = env.CLUSTER;
  const family = env.RUNNER_LABEL + '-job';
  return createHandler({
    env, wait:sleep, now:Date.now,
    register: async (root, name, label, job) => {
      const {SecretString} = await sm.send(new SM.GetSecretValueCommand({SecretId: env.REGISTRATION}));
      return listen(root, SecretString, name, label, env.CANARY_REPO, job);
    },
    launch: async (layout, payload) => {
      const {taskDefinition} = await ecs.send(new ECS.DescribeTaskDefinitionCommand({taskDefinition:env.BLUEPRINT}));
      const template = jobTemplate(taskDefinition, layout, family);
      const token = layout.nonce;
      const StackName = family + '-' + token;
      await cf.send(new CF.CreateStackCommand({StackName, TemplateBody: JSON.stringify(template),
        ClientRequestToken:token, TimeoutInMinutes:8, OnFailure:'DELETE',
        Tags:[{Key:'ci-runner:stack',Value:env.RUNNER_LABEL}]}));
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
        cluster, taskDefinition: output('Definition'), launchType:'FARGATE', count:1,
        clientToken:token, startedBy:token, networkConfiguration:{awsvpcConfiguration:{
          assignPublicIp:'ENABLED', subnets:[env.SUBNET], securityGroups:[env.JOB_GROUP],
        }},
      }));
      if (!result.tasks?.length) throw Error('Task launch failed');
      return result.tasks[0].taskArn;
    },
    status: async task => {
      const result = await ecs.send(new ECS.DescribeTasksCommand({cluster, tasks:[task]}));
      const current = result.tasks?.[0];
      if (!current) throw Error('Assigned task missing');
      return current.desiredStatus === 'STOPPED' ? 'STOPPED' : current.lastStatus;
    },
    stop: task => ecs.send(new ECS.StopTaskCommand({cluster, task, reason:'GitHub job cancellation'})),
    cleanup: nonce => cf.send(new CF.DeleteStackCommand({StackName:family + '-' + nonce})),
  })(state);
};
