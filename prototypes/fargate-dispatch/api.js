'use strict';
const { createHandler } = require('../../functions/webhook.js');

// A separate repository hook keeps the proof off the live App webhook. Its
// deliveries lack installation.id, so use the App installation pinned at deploy.
function receiver({env, readKey, send, log = console.log}) {
  return createHandler({
    env, log,
    secret: { get: async () => ({webhook_secret:await readKey()}) },
    routingLabels(repo, job) {
      if (repo.full_name !== env.CANARY_REPO || !Array.isArray(job.labels)) return [];
      const labels = job.labels.map(l => l.toLowerCase());
      if (!labels.includes(env.STACK_NAME) || !labels.includes('ci-fargate') || !labels.includes('x64')) return [];
      if (labels.filter(l => l === 'ci-services').length > 1) return [];
      return labels.filter(l => l !== env.STACK_NAME && l !== 'ci-services');
    },
    queue: {send: job => send({...job, installation_id:Number(env.INSTALLATION_ID)})},
    // This disposable stack has no Spot capacity or reclaim notifier.
    notifier: {send: async () => {}},
  });
}
exports.receiver = receiver;
let live;
exports.handler = async event => {
  if (!live) {
    const {SQSClient, SendMessageCommand} = require('@aws-sdk/client-sqs');
    const {SecretsManagerClient, GetSecretValueCommand} = require('@aws-sdk/client-secrets-manager');
    const sqs = new SQSClient();
    const sm = new SecretsManagerClient();
    live = receiver({
      env:process.env,
      readKey: async () => (await sm.send(new GetSecretValueCommand({SecretId:process.env.GITHUB_KEY}))).SecretString,
      send: job => sqs.send(new SendMessageCommand({QueueUrl:process.env.QUEUE_URL, MessageBody:JSON.stringify(job)})),
    });
  }
  return live(event);
};
