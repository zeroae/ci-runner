'use strict';
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {randomUUID} = require('node:crypto');
const {gzipSync} = require('node:zlib');
const {setTimeout: sleep} = require('node:timers/promises');
const {jobTemplate} = require('./job-stack');

async function acquire(root, token, name, labels, repo) {
  fs.cpSync(__dirname + '/bin', root + '/bin', {recursive: true});
  // Keep Lambda credentials out of the child and runner diagnostics out of logs.
  async function run(args) {
    const child = spawn(root + '/bin/Runner.Listener', args, {
      cwd:root, stdio:'ignore', timeout:args[0] === 'configure' ? 60000 : 180000, killSignal:'SIGKILL',
      env: {PATH:process.env.PATH, HOME:root, CI_PLAN_JOB:root, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT:'1'},
    });
    if ((await once(child, 'close'))[0] !== 0) throw Error('Listener failed during ' + args[0]);
  }
  await run(['configure', '--unattended', '--ephemeral', '--disableupdate',
    '--url', 'https://github.com/' + repo, '--token', token, '--name', name, '--labels', labels]);
  await run(['run']);
}

function createHandler({env, register, launch}) {
  return async ({slot, label}) => {
    if (!/^\d{1,18}$/.test(slot) || !/^ci-job-\d+-\d+-[a-z0-9_-]+$/.test(label)) throw Error('Invalid job');
    const root = fs.mkdtempSync('/tmp/probe-');
    try {
      await register(root, env.RUNNER_LABEL + '-' + slot, env.RUNNER_LABEL + ',' + label);
      const read = (name, encoding = 'utf8') => fs.readFileSync(root + '/' + name, encoding);
      const bootstrap = {job:read('job')};
      for (const name of ['.runner', '.credentials', '.credentials_rsaparams']) bootstrap[name] = read(name, 'base64');
      const payload = gzipSync(JSON.stringify(bootstrap)).toString('base64');
      if (payload.length > 65536) throw Error('Assignment exceeds secret size limit');
      const task = await launch({nonce:randomUUID(), services:JSON.parse(read('services'))}, payload);
      console.log('Handed off', slot, task.split('/').at(-1));
    } finally {
      fs.rmSync(root, {recursive:true, force:true});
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
    env,
    register: async (root, name, label) => {
      const {SecretString} = await sm.send(new SM.GetSecretValueCommand({SecretId: env.REGISTRATION}));
      return acquire(root, SecretString, name, label, env.CANARY_REPO);
    },
    launch: async (layout, payload) => {
      const {taskDefinition} = await ecs.send(new ECS.DescribeTaskDefinitionCommand({taskDefinition:env.BLUEPRINT}));
      const template = jobTemplate(taskDefinition, layout, family);
      const token = layout.nonce;
      const StackName = family + '-' + token;
      await cf.send(new CF.CreateStackCommand({StackName, TemplateBody: JSON.stringify(template),
        ClientRequestToken:token, TimeoutInMinutes:8, OnFailure:'DELETE',
        Tags:[{Key:'ci-runner:stack',Value:env.RUNNER_LABEL}]}));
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
          cluster, taskDefinition: output('Definition'), launchType:'FARGATE', count:1,
          clientToken:token, startedBy:token, networkConfiguration:{awsvpcConfiguration:{
            assignPublicIp:'ENABLED', subnets:[env.SUBNET], securityGroups:[env.JOB_GROUP],
          }},
        }));
        if (!result.tasks?.length) throw Error('Task launch failed');
        return result.tasks[0].taskArn;
      } catch (error) {
        await cf.send(new CF.DeleteStackCommand({StackName}));
        throw error;
      }
    },
  })(state);
};
