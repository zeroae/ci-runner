const crypto = require('node:crypto');

function createHandler({ env, readSecret, run, describe, stop, cfn, blueprint, list, updateService }) {
  async function launch(taskDefinition, group, token, overrides) {
    const response = await run({
      cluster: env.CLUSTER, taskDefinition, launchType: 'FARGATE', count: 1,
      clientToken: token, startedBy: token,
      networkConfiguration: { awsvpcConfiguration: {
        assignPublicIp: 'ENABLED', subnets: [env.SUBNET], securityGroups: [group],
      } }, overrides,
    });
    if (!response.tasks?.[0]) throw new Error('ECS launch failed: ' + JSON.stringify(response.failures));
    return { task: response.tasks[0].taskArn };
  }
  return async event => {
    // EventBridge can finish cleanup even when the dispatcher has gone away.
    if (event.source === 'aws.ecs' && event['detail-type'] === 'ECS Task State Change') {
      const d = event.detail;
      if (d.clusterArn === env.CLUSTER_ARN && d.group === 'family:' + env.RUNNER_LABEL + '-job' &&
          d.lastStatus === 'STOPPED' && /^[a-f0-9-]{36}$/.test(d.startedBy)) {
        const name = env.RUNNER_LABEL + '-job-' + d.startedBy;
        await cfn('DeleteStack', {StackName: name});
        console.log('Reconciled stopped job', name);
      }
      return;
    }
    const webhook = event.rawPath === '/github';
    const body = Buffer.from(event.body ?? '', event.isBase64Encoded ? 'base64' : 'utf8');
    const key = await readSecret(webhook ? env.GITHUB_KEY : env.HOOK_KEY);
    const expected = crypto.createHmac('sha256', key).update(body).digest();
    const signature = webhook ? event.headers['x-hub-signature-256']?.replace(/^sha256=/, '') : event.headers['x-probe-signature'];
    if (!/^[a-f0-9]{64}$/.test(signature) || !crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return {statusCode: 403};
    const p = JSON.parse(body);
    if (webhook) {
      if (event.headers['x-github-event'] !== 'workflow_job' || p.action !== 'queued' ||
          !p.repository?.private || p.repository.full_name !== env.CANARY_REPO ||
          !p.workflow_job.labels.includes(env.RUNNER_LABEL)) return {statusCode: 200, body: 'ignored'};
      await updateService({cluster: env.CLUSTER, service: env.LISTENER_SERVICE, desiredCount: 1});
      console.log('Requested one listener for job', p.workflow_job.id);
      return {statusCode: 202, body: 'queued'};
    }
    if (p.op === 'start') {
      if (![1, 2].includes(p.slot) || !p.services?.length || p.services.length > 5 ||
          !p.certificate?.startsWith('-----BEGIN CERTIFICATE-----') ||
          !/^10\.\d+\.\d+\.\d+$/.test(p.listener) ||
          !/^[a-f0-9-]{36}$/.test(p.nonce)) return {statusCode: 422, body:'Invalid job request'};
      const template = jobTemplate(await blueprint(env.BLUEPRINT), p, env.RUNNER_LABEL + '-job');
      const stack = env.RUNNER_LABEL + '-job-' + p.nonce;
      try {
        await cfn('CreateStack', {StackName:stack, TemplateBody:JSON.stringify(template),
          ClientRequestToken:p.nonce, TimeoutInMinutes:8, OnFailure:'DELETE',
          Tags:[{Key:'ci-runner:stack',Value:env.RUNNER_LABEL}]});
      } catch (e) {
        if (e.name !== 'AlreadyExistsException') throw e;
      }
      console.log('Job stack', stack, p.services.map(s=>s.image));
      return {statusCode:200, body:JSON.stringify({task:stack})};
    }
    const prefix = env.RUNNER_LABEL + '-job-';
    if (!['status','stop'].includes(p.op) || !p.task?.startsWith(prefix)) return {statusCode:400};
    const nonce = p.task.slice(prefix.length);
    if (!/^[a-f0-9-]{36}$/.test(nonce)) return {statusCode:400};
    if (p.op === 'stop') {
      const running = await list({cluster:env.CLUSTER, startedBy:nonce});
      for (const task of running.taskArns ?? []) await stop({cluster:env.CLUSTER, task, reason:'Actions job cleanup'});
      await cfn('DeleteStack',{StackName:p.task});
      return {statusCode:200, body:'{}'};
    }
    const {Stacks:[stack]} = await cfn('DescribeStacks',{StackName:p.task});
    if (stack.StackStatus === 'CREATE_IN_PROGRESS') return {statusCode:200, body:'{}'};
    if (stack.StackStatus !== 'CREATE_COMPLETE') return {statusCode:200, body:JSON.stringify({stopped:stack.StackStatus})};
    const definition = stack.Outputs.find(o=>o.OutputKey === 'Definition').OutputValue;
    const {task:arn} = await launch(definition, env.JOB_GROUP, nonce, {});
    const task = (await describe({cluster:env.CLUSTER, tasks:[arn]})).tasks?.[0];
    const ip = task?.containers.find(c=>c.name === 'executor')?.networkInterfaces?.[0]?.privateIpv4Address;
    const secret = stack.Outputs.find(o => o.OutputKey === 'Bootstrap').OutputValue;
    const proof = crypto.createHash('sha256').update(await readSecret(secret)).digest('hex');
    return {statusCode:200, body:JSON.stringify({arn, ip, proof, stopped:task?.stoppedReason})};
  };
}
exports.createHandler = createHandler;
let live;
exports.handler = async event => {
  if (!live) {
    const ECS = require('@aws-sdk/client-ecs');
    const SM = require('@aws-sdk/client-secrets-manager');
    const ecs = new ECS.ECSClient();
    const sm = new SM.SecretsManagerClient();
    const keys = new Map();
    const CF = require('@aws-sdk/client-cloudformation');
    const cf = new CF.CloudFormationClient();
    live = createHandler({
      env: process.env,
      cfn: (op, input) => cf.send(new CF[op+'Command'](input)),
      blueprint: async arn => (await ecs.send(new ECS.DescribeTaskDefinitionCommand({taskDefinition:arn}))).taskDefinition,
      updateService: p => ecs.send(new ECS.UpdateServiceCommand(p)),
      list: p => ecs.send(new ECS.ListTasksCommand(p)),
      readSecret: async id => {
        if (id !== process.env.GITHUB_KEY && id !== process.env.HOOK_KEY) {
          return (await sm.send(new SM.GetSecretValueCommand({SecretId:id}))).SecretString;
        }
        if (!keys.has(id)) keys.set(id, (await sm.send(new SM.GetSecretValueCommand({SecretId:id}))).SecretString);
        return keys.get(id);
      },
      run: p => ecs.send(new ECS.RunTaskCommand(p)), describe: p => ecs.send(new ECS.DescribeTasksCommand(p)),
      stop: p => ecs.send(new ECS.StopTaskCommand(p)),
    });
  }
  return live(event);
};
