const crypto = require('node:crypto');

function createHandler({env, readKey, start, remove}) {
  return async event => {
    if (event.source === 'aws.ecs' && event['detail-type'] === 'ECS Task State Change') {
      const d = event.detail;
      if (d.clusterArn === env.CLUSTER_ARN && d.group === 'family:' + env.RUNNER_LABEL + '-job' &&
          d.lastStatus === 'STOPPED' && /^[a-f0-9-]{36}$/.test(d.startedBy)) {
        await remove({StackName: env.RUNNER_LABEL + '-job-' + d.startedBy});
        console.log('Reconciled stopped job', d.startedBy);
      }
      return;
    }
    const body = Buffer.from(event.body ?? '', event.isBase64Encoded ? 'base64' : 'utf8');
    const signature = event.headers['x-hub-signature-256']?.replace(/^sha256=/, '');
    if (!/^[a-f0-9]{64}$/.test(signature)) return {statusCode: 403};
    const expected = crypto.createHmac('sha256', await readKey()).update(body).digest();
    if (!crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return {statusCode: 403};
    const p = JSON.parse(body);
    if (event.headers['x-github-event'] !== 'workflow_job' || p.action !== 'queued' ||
        !p.repository?.private || p.repository.full_name !== env.CANARY_REPO ||
        !p.workflow_job.labels.includes(env.RUNNER_LABEL)) return {statusCode: 200, body: 'ignored'};
    // A webhook signals demand. Only the assignment tells us which job we got.
    const slot = String(p.workflow_job.id);
    if (!/^\d{1,18}$/.test(slot)) return {statusCode: 400};
    try {
      await start({stateMachineArn: env.MACHINE, name: slot, input: JSON.stringify({slot})});
    } catch (e) {
      if (e.name !== 'ExecutionAlreadyExists') throw e;
    }
    return {statusCode: 202, body: 'queued'};
  };
}
exports.createHandler = createHandler;
let live;
exports.handler = async event => {
  if (!live) {
    const {SFNClient, StartExecutionCommand} = require('@aws-sdk/client-sfn');
    const {SecretsManagerClient, GetSecretValueCommand} = require('@aws-sdk/client-secrets-manager');
    const {CloudFormationClient, DeleteStackCommand} = require('@aws-sdk/client-cloudformation');
    const sf = new SFNClient();
    const sm = new SecretsManagerClient();
    const cf = new CloudFormationClient();
    live = createHandler({
      env: process.env,
      readKey: async () => (await sm.send(new GetSecretValueCommand({SecretId: process.env.GITHUB_KEY}))).SecretString,
      start: p => sf.send(new StartExecutionCommand(p)),
      remove: p => cf.send(new DeleteStackCommand(p)),
    });
  }
  return live(event);
};
