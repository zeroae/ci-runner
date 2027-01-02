'use strict';
// One signed delivery, evaluated assignment and GitHub App view. Later jobs
// can share the catalog, and the broker can read the same job and ECS tasks.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { archive, jitConfig } = require('./patched-runner.js');
const { temp } = require('./temp.js');
const { fakeTable } = require('./waiting-table.js');
const webhook = require('../functions/webhook.js');
const launcher = require('../functions/launcher.js');
const { createServices } = require('../functions/services.js');

const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const env = {
  GITHUB_ORG: 'zeroae', RUNNER_GROUP: 'ci-runner', STACK_NAME: 'ci-runner', CLUSTER: 'ci-runner',
  FARGATE_VCPU_CAP: '24', FARGATE_SPOT_VCPU_CAP: '24', SUBNET_IDS: 'subnet-a', SUBNET_AZ_IDS: 'use1-az1',
  VOLUME_TABLE: 'ci-runner-volumes', WORKSPACE_MAX_GIB: '200', VOLUME_ROLE_ARN: 'arn:volume-role',
  BROKER_INVOKER_ROLE_ARN: 'arn:aws:iam::123456789012:role/PowerUserPB-ci-runner-broker-invoker', BROKER_REGION: 'us-east-1',
  RUNNER_IMAGE: 'runner:latest', RUNNER_LOG_GROUP: '/ecs/runner', EXECUTION_ROLE_ARN: 'arn:aws:iam::000000000000:role/PowerUserPB-ci-runner-runner-exec', PATH: process.env.PATH,
};

function fakeCatalog() {
  const items = new Map();
  const reads = [];
  return {
    items, reads,
    async query({ TableName, IndexName, ExpressionAttributeValues: v, Limit, ExclusiveStartKey }) {
      assert.equal(TableName, env.VOLUME_TABLE);
      assert.equal(IndexName, 'by-state');
      const rows = [...items.values()].filter(({ state, pk }) =>
        state === v[':state'] && (!ExclusiveStartKey || pk > ExclusiveStartKey.pk));
      rows.sort((a, b) => a.pk < b.pk ? -1 : 1);
      const Items = rows.slice(0, Limit).map(({ pk, state }) => ({ pk, state }));
      return { Items, ...(rows.length > Limit && { LastEvaluatedKey: Items.at(-1) }) };
    },
    async get({ TableName, Key, ConsistentRead }) {
      assert.equal(TableName, env.VOLUME_TABLE);
      assert.equal(ConsistentRead, true);
      reads.push(Key.pk);
      return { Item: structuredClone(items.get(Key.pk)) };
    },
    async scan({ TableName, ExclusiveStartKey }) {
      assert.equal(TableName, env.VOLUME_TABLE);
      const rows = [...items.values()];
      const start = ExclusiveStartKey ? rows.findIndex((r) => r.pk === ExclusiveStartKey.pk) + 1 : 0;
      const page = rows.slice(start, start + 2);
      const Items = structuredClone(page);
      return { Items, ...(start + 2 < rows.length && { LastEvaluatedKey: { pk: page[1].pk } }) };
    },
    async update({ TableName, Key, ExpressionAttributeValues: v }) {
      assert.equal(TableName, env.VOLUME_TABLE);
      if (Key.pk.startsWith('history/')) {
        const head = items.get(Key.pk);
        if (head?.generation !== v[':generation'] || head.snapshot !== v[':snapshot'] || head.expiresAt >= v[':expiry']) {
          throw Object.assign(new Error('changed'), { name: 'ConditionalCheckFailedException' });
        }
        items.set(Key.pk, { ...head, expiresAt: v[':expiry'] });
        return;
      }
      if (Key.pk.startsWith('readers/')) {
        const guard = items.get(Key.pk);
        if (!guard?.readers) throw Object.assign(new Error('gone'), { name: 'ConditionalCheckFailedException' });
        for (const reader of v[':reader']) guard.readers.delete(reader);
        if (!guard.readers.size) delete guard.readers;
        return;
      }
      assert.fail('unexpected update');
    },
    async transactWrite({ TransactItems }) {
      const conflict = () => Object.assign(new Error('transaction cancelled'), { name: 'TransactionCanceledException' });
      const [{ Delete: remove, ConditionCheck: terminal }] = TransactItems;
      if (remove) {
        const row = items.get(remove.Key.pk);
        const entries = remove.ExpressionAttributeNames['#entries'];
        const v = remove.ExpressionAttributeValues;
        if (entries ? row?.[entries] || row?.retiring : row?.state !== v[':state'] || row.snapshot !== v[':snapshot']
          || (v[':runner'] ? row.runner_name !== v[':runner'] : row.claim !== v[':claim'])) throw conflict();
        const guard = TransactItems[1]?.Delete;
        if (guard && items.get(guard.Key.pk)?.retiring !== v[':claim']) throw conflict();
        if (guard) items.delete(guard.Key.pk);
        items.delete(remove.Key.pk);
        return;
      }
      if (terminal?.Key.pk.startsWith('attempt/')) {
        const [, { ConditionCheck: check }, { Update: mark }] = TransactItems;
        const row = items.get(terminal.Key.pk);
        const v = terminal.ExpressionAttributeValues;
        const guard = items.get(mark.Key.pk);
        if (row?.state !== v[':state'] || row.claim !== v[':claim'] || row.destination !== v[':destination']
          || row.snapshot !== v[':snapshot'] || items.get(check.Key.pk)?.snapshot === check.ExpressionAttributeValues[':snapshot']
          || guard?.readers || (guard?.retiring && guard.retiring !== row.claim)) throw conflict();
        items.set(mark.Key.pk, { ...mark.Key, retiring: row.claim });
        return;
      }
      const first = TransactItems[0].Update;
      if (first?.Key.pk.startsWith('readers/')) {
        const guard = items.get(first.Key.pk);
        const v = first.ExpressionAttributeValues;
        if (!guard?.readers?.has(v[':runner']) || guard.expiresAt >= v[':expiry']) throw conflict();
        Object.assign(guard, { destination: v[':destination'], generation: v[':generation'], expiresAt: v[':expiry'] });
        return;
      }
      if (first?.Key.pk.startsWith('history/')) {
        const [{ Update: expiry }, { ConditionCheck: guard } = {}] = TransactItems;
        const head = items.get(expiry.Key.pk);
        const v = expiry.ExpressionAttributeValues;
        if (v[':expiry']) {
          if (head?.generation !== v[':generation'] || head.snapshot !== v[':snapshot'] || head.expiresAt >= v[':expiry']) {
            throw Object.assign(conflict(), { CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] });
          }
          head.expiresAt = v[':expiry'];
          return;
        }
        if (head?.generation !== v[':previous'] || head.snapshot !== v[':snapshot'] || head.expiresAt > v[':now']
          || items.get(guard.Key.pk)?.readers) throw conflict();
        items.set(head.pk, { pk: head.pk, generation: v[':next'] });
        return;
      }
      if (TransactItems[0].ConditionCheck && TransactItems[1].Update) {
        const [{ ConditionCheck: check }, { Update: release }] = TransactItems;
        const quota = items.get(release.Key.pk);
        const dest = check.Key.pk;
        if (items.get(dest)?.snapshot || quota?.[dest] || !quota?.histories?.has(dest)) throw conflict();
        quota.histories.delete(dest);
        if (!quota.histories.size) delete quota.histories;
        return;
      }
      if (TransactItems[0].ConditionCheck) {
        const [{ ConditionCheck: check }, { Put: put }, { Update: update }] = TransactItems;
        const head = items.get(check.Key.pk);
        const values = check.ExpressionAttributeValues;
        const guard = items.get(update.Key.pk);
        if (!head || head.generation !== values[':generation'] || head.snapshot !== values[':snapshot']
          || head.sizeInGiB !== values[':size'] || head.expiresAt <= values[':now']
          || items.has(put.Item.pk) || (guard && Object.hasOwn(guard, 'retiring'))) {
          throw Object.assign(new Error('condition failed'), { name: 'TransactionCanceledException' });
        }
        const readers = new Set([...(guard?.readers || []), ...update.ExpressionAttributeValues[':reader']]);
        items.set(update.Key.pk, { ...guard, ...update.Key, readers });
        items.set(put.Item.pk, structuredClone(put.Item));
        return;
      }
      const [{ Update: attempt }, { Update: index } = {}] = TransactItems;
      const row = items.get(attempt.Key.pk);
      const v = attempt.ExpressionAttributeValues;
      if (v[':active']) {
        const q = index.ExpressionAttributeValues;
        const quota = structuredClone(items.get(index.Key.pk) ?? index.Key);
        quota.histories ??= new Set();
        const dest = q[':destination'];
        if (row?.state !== v[':active'] || row.runner_id !== v[':runner'] || row.runner_name !== v[':name'] || row.task !== v[':task']
          || row.revision !== v[':revision'] || !row.eligible || !row.save || row.destination !== v[':destination'] || row.claim
          || (quota.histories.size >= q[':limit'] && !quota.histories.has(dest))) {
          throw Object.assign(new Error('condition failed'), { name: 'TransactionCanceledException' });
        }
        quota.histories.add(dest);
        (quota[dest] ??= new Set()).add(v[':claim']);
        items.set(quota.pk, quota);
        items.set(row.pk, { ...row, state: v[':claiming'], disk: v[':disk'], claim: v[':claim'], started: v[':started'] });
        return;
      }
      if (v[':result']) {
        const quota = items.get(TransactItems.at(-1).Update.Key.pk);
        const history = TransactItems.find(({ Update }) => Update?.Key.pk.startsWith('history/'))?.Update;
        if (!quota?.[row?.destination]?.has(v[':claim'])) throw conflict();
        if (row?.state !== v[':from'] || row.claim !== v[':claim'] || row.snapshot !== v[':snapshot']) throw conflict();
        if (history) {
          const values = history.ExpressionAttributeValues;
          const head = items.get(history.Key.pk);
          if (Object.hasOwn(values, ':previous') ? head?.generation !== values[':previous'] : head) throw conflict();
          if (values[':old'] && (head.snapshot !== values[':old'] || head.expiresAt > values[':at'])) throw conflict();
          const guard = TransactItems.find((op) => op.ConditionCheck)?.ConditionCheck;
          if (guard && items.get(guard.Key.pk)?.expiresAt > guard.ExpressionAttributeValues[':at']) {
            throw Object.assign(conflict(), { CancellationReasons: TransactItems.map((op) => ({
              Code: op.ConditionCheck ? 'ConditionalCheckFailed' : 'None',
            })) });
          }
          items.set(history.Key.pk, {
            ...history.Key, generation: values[':next'], snapshot: values[':snapshot'], sizeInGiB: values[':size'],
            repo: values[':repo'], expiresAt: values[':expiry'],
          });
        }
        quota[row.destination].delete(row.claim);
        if (!quota[row.destination].size) delete quota[row.destination];
        if (index?.Key.pk.startsWith('pending/')) {
          const pending = items.get(index.Key.pk);
          for (const pk of index.ExpressionAttributeValues[':attempts']) pending.attempts.delete(pk);
          if (!pending.attempts.size) delete pending.attempts;
        }
        items.set(row.pk, { ...row, state: v[':result'] });
        return;
      }
      if (row?.state !== v[':claiming'] || row.claim !== v[':claim'] || row.snapshot) throw new Error('transaction cancelled');
      const pk = index.Key.pk;
      const attempts = new Set(items.get(pk)?.attempts);
      for (const id of index.ExpressionAttributeValues[':attempts']) attempts.add(id);
      items.set(row.pk, { ...row, state: v[':pending'], snapshot: v[':snapshot'] });
      items.set(pk, { pk, attempts });
    },
    async put({ TableName, Item, ExpressionAttributeValues: values }) {
      assert.equal(TableName, env.VOLUME_TABLE);
      const old = items.get(Item.pk);
      const allowed = values ? old && old.runner_id === values[':runner'] && old.state === values[':state']
        && old.task === values[':task'] && old.revision === values[':revision'] : !old;
      if (!allowed) throw Object.assign(new Error('condition failed'), { name: 'ConditionalCheckFailedException' });
      items.set(Item.pk, structuredClone(Item));
      return {};
    },
  };
}

function volumeJob({ catalog = fakeCatalog(), writer = false, repo = 'zeroae/app', id = 123, branch = 'main', arch = 'x64',
  s3, canary = '', ticking = false,
  capacity = 'ci-fargate', cpu = 2, workflow = 'build.yml', jobId = 'compile', markerId = 'disk',
  start = Date.parse('2027-01-01T12:00:00Z'), runId = 444, attempt = 2, job = 555, check = 987, runner = 77, sha = 'a'.repeat(40) } = {}) {
  const tmp = temp('volume-');
  const seen = path.join(tmp, 'seen');
  let clock = start;
  const now = () => ticking ? clock++ : clock;
  const logs = [], sent = [], requests = [], templates = [], secrets = [];
  const log = (line) => logs.push(JSON.parse(line));
  const secret = { get: async () => ({ app_id: 42, private_key: key, webhook_secret: 'signed' }) };
  const repository = { id, full_name: repo, owner: { login: 'zeroae' }, visibility: 'private', private: true, default_branch: branch };
  const run = { id: runId, run_attempt: attempt, head_sha: sha, head_branch: branch, event: 'push',
    path: '.github/workflows/' + workflow, repository: { id, full_name: repo, private: true } };
  const queued = {
    id: job, run_id: runId, run_attempt: attempt, head_sha: sha, head_branch: branch, status: 'queued',
    check_run_url: `https://api.github.com/repos/${repo}/check-runs/${check}`, name: 'display (x64)',
    labels: ['self-hosted', capacity, 'ci-cpu-' + cpu, arch, 'ci-services', `ci-job-${runId}-${attempt}-any-label-0`],
  };
  const delivery = { action: 'queued', repository: structuredClone(repository), workflow_job: queued, installation: { id: 181 } };
  const assigned = { ...queued, status: 'in_progress', runner_id: runner, steps: [] };
  const ref = 'refs/heads/' + branch;
  const assignment = {
    repository: repo, repository_id: String(id), run_id: String(runId), run_attempt: String(attempt),
    check_run_id: String(check), job: jobId, event_name: 'push', ref, sha, workflow_ref: repo + '/' + run.path + '@' + ref,
    event_ref: ref, after: sha, default_branch: branch,
  };
  const name = repo.split('/')[1];
  const marker = { id: markerId, image: 'zeroae/volume:v1', workspaceVersion: 2, settings: [], ports: [],
    ...(writer ? { oidc: true } : { env: { SAVE: 'false' } }),
    workspace: `/home/runner/_work/${name}/${name}` };
  const plan = { seen, report: { assignment, services: [marker] }, job: JSON.stringify({
    variables: { 'system.github.token': { value: 'ghs_assignment' } }, other: 'raw-assignment',
  }) };
  const github = { repository, run, job: assigned, queued: true };
  const saw = () => fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8') : '';
  const file = (f) => path.join(JSON.parse(saw().split('\n')[0].slice('started '.length)).env.CI_HANDOFF_DIR, f);
  github.fetch = async (url, init) => {
    const p = new URL(url).pathname;
    const ok = (body) => ({ ok: true, status: 200, json: async () => structuredClone(body) });
    if (p.endsWith('/access_tokens')) return ok({ token: 'ghs_install', expires_at: new Date(clock + 3600e3).toISOString() });
    if (p.endsWith('/runner-groups')) return ok({ runner_groups: [{ id: 3, name: 'ci-runner' }] });
    if (p.endsWith('/generate-jitconfig')) {
      github.queued = false;
      github.job.runner_name ??= JSON.parse(init.body).name;
      return ok({ runner: { id: runner }, encoded_jit_config: jitConfig(plan) });
    }
    if (p === '/repos/' + repo) return ok(github.repository);
    if (p === `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}`) return ok(github.run);
    if (p === `/repos/${repo}/actions/jobs/${job}`) {
      if (github.queued) return ok(queued);
      if (saw().includes('failed ')) Object.assign(assigned, { status: 'completed', conclusion: 'failure' });
      if (saw() && fs.existsSync(file('release'))) assigned.steps = [{ started_at: new Date(clock).toISOString() }];
      return ok(github.job);
    }
    if (init.method === 'DELETE') return ok({});
    throw new Error('unexpected ' + p);
  };
  const tasks = new Map();
  const tokens = new Map();
  const ecs = {
    tasks, requests,
    async listTasks() { return { taskArns: [] }; },
    async runTask(i) {
      requests.push(i);
      if (!tokens.has(i.clientToken)) {
        const taskArn = 'arn:aws:ecs:us-east-1:1:task/ci-runner/new' + (tasks.size + 1);
        tasks.set(taskArn, { taskArn, startedBy: i.startedBy, tags: i.tags, lastStatus: 'RUNNING', desiredStatus: 'RUNNING' });
        tokens.set(i.clientToken, taskArn);
      }
      return { tasks: [{ taskArn: tokens.get(i.clientToken) }] };
    },
    async describeTasks(i) { return { tasks: i.tasks.map((arn) => structuredClone(tasks.get(arn))) }; },
    async stopTask(i) { tasks.get(i.task).desiredStatus = 'STOPPED'; return {}; },
  };
  const snapshots = new Map();
  const ec2 = {
    snapshots,
    async describeSnapshots({ SnapshotIds, OwnerIds }) {
      assert.deepEqual(OwnerIds, ['self']);
      const snapshot = snapshots.get(SnapshotIds[0]);
      if (!snapshot) throw Object.assign(new Error('missing'), { name: 'InvalidSnapshot.NotFound' });
      return { Snapshots: [structuredClone(snapshot)] };
    },
  };
  const launchServiceJob = createServices({
    catalog, ec2, ecs, env: { ...env, CANARY_REPO: canary }, tmp, now,
    sleep: async (ms) => {
      const events = saw();
      if (!events || !fs.existsSync(file('ready')) || (fs.existsSync(file('failed')) && !events.includes('failed '))) {
        return new Promise((r) => setTimeout(r, 5));
      }
      clock += ms;
      await new Promise((r) => setImmediate(r));
    },
    s3: s3 ?? { get: async (key) => key === 'live' ? '2.339.1-0123456789ab' : archive, has: async () => true, link: async () => 'https://signed.example' },
    cloudformation: {
      createStack: async (i) => { templates.push(i.TemplateBody); },
      describeStacks: async () => ({ Stacks: [{ StackStatus: 'CREATE_COMPLETE', Outputs: [
        { OutputKey: 'Secret', OutputValue: 'secret' }, { OutputKey: 'TaskDefinition', OutputValue: 'task-definition' },
      ] }] }),
    },
    jobSecret: { put: async (i) => { secrets.push(i.SecretString); } },
  });
  const handle = launcher.createHandler({
    secret, fetch: (...args) => github.fetch(...args), ecs, env, now, log, launchServiceJob, dynamodb: fakeTable(),
    sqs: { sendMessage: async (i) => sent.push(JSON.parse(i.MessageBody)), changeMessageVisibility: async () => {} },
  });
  const enqueue = async () => {
    const body = JSON.stringify(delivery);
    const signature = 'sha256=' + crypto.createHmac('sha256', 'signed').update(body).digest('hex');
    let message;
    const receive = webhook.createHandler({ secret, env, log, queue: { send: async (m) => { message = m; } } });
    const result = await receive({ body, headers: { 'x-hub-signature-256': signature, 'x-github-event': 'workflow_job' } });
    assert.equal(result.statusCode, 202);
    return message;
  };
  const launch = async (message) => {
    const body = JSON.stringify(message ?? await enqueue());
    const result = await handle({ Records: [{ body, messageId: '1' }] }, { getRemainingTimeInMillis: () => 900e3 });
    assert.deepEqual(result.batchItemFailures, [], JSON.stringify(logs));
  };
  return { launch, enqueue, github, secret, ec2, ecs, catalog, now, setTime: (ms) => { clock = ms; }, plan, delivery, assignment, marker, logs, templates, secrets, sent };
}

module.exports = { fakeCatalog, volumeJob };
