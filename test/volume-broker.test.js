'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { claims, fakeFetch, sign, stranger, NOW } = require('./oidc.js');
const { volumeJob } = require('./volume-job.js');
const { volumeBroker, saveOperation } = require('./volume-save.js');
const { createHandler } = require('../functions/volume-broker.js');

test('only a signed, private org token for this volume broker can identify an attempt', async () => {
  const logs = [], reads = [];
  const handler = createHandler({
    now: () => NOW, env: { STACK_NAME: 'ci-runner', GITHUB_ORG_ID: '11018406' },
    fetch: fakeFetch(), log: (line) => logs.push(JSON.parse(line)),
    catalog: { get: async ({ Key }) => { reads.push(Key.pk); return {}; } },
  });
  const token = (over, key) => sign(claims({ aud: 'ci-runner-volumes', check_run_id: '987', repository: 'private-name', ...over }), { key });
  for (const [over, error = 'bad_token', key] of [
    [{ iss: 'not-github' }], [{}, 'bad_token', stranger], [{ exp: NOW / 1000 - 61 }], [{ nbf: NOW / 1000 + 61 }],
    [{ aud: 'sts.amazonaws.com' }], [{ aud: 'ci-runner-artifacts' }], [{ aud: 'other-volumes' }],
    [{ repository_owner_id: '999' }, 'wrong_org'], [{ repository_owner_id: ['11018406'] }, 'wrong_org'],
    [{ repository_visibility: 'public' }, 'public_repo'],
    [{ check_run_id: undefined }], [{ check_run_id: ['987'] }], [{ check_run_id: '0' }],
  ]) {
    assert.deepEqual(await handler({ token: token(over, key) }), { error });
  }
  assert.deepEqual(reads, []);
  assert.doesNotMatch(JSON.stringify(logs), /private-name|987|not-github|eyJ/);
  assert.deepEqual(await handler({ token: token() }), { error: 'ineligible' });
  assert.deepEqual(reads, ['attempt/777/42/2/987']);
});

async function writer() {
  const t = volumeJob({ writer: true });
  await t.launch();
  const broker = volumeBroker(t);
  const row = t.catalog.items.get(broker.attempt);
  assert.equal(row.save, true);
  return { ...t, ...broker, row };
}

test('the request cannot choose a disk or destination or change the attempt and its eligibility', async () => {
  const { request, handler, row, logs } = await writer();
  for (const key of ['volume', 'destination', 'task', 'save', 'runner', 'snapshot', 'op']) {
    assert.deepEqual(await handler({ ...request(), [key]: 'private-override' }), { error: 'bad_request' });
  }
  for (const over of [
    { repository_id: '111' }, { repository: 'zeroae/private-override' }, { run_id: '331' }, { run_attempt: '1' },
    { check_run_id: '555' }, { sha: 'b'.repeat(40) }, { ref: 'refs/tags/main' }, { ref: 'refs/heads/topic' },
    { event_name: 'pull_request_target' }, { event_name: 'workflow_dispatch' }, { event_name: 'pull_request' },
  ]) assert.deepEqual(await handler(request(over)), { error: 'ineligible' });
  for (const change of [
    { save: false }, { eligible: false }, { destination: null }, { default_branch: 'topic' },
    { event_name: 'pull_request_target' }, { task: null }, { run_attempt: '1' }, { state: 'ended' }, { state: 'launching' },
  ]) {
    const original = { ...row };
    Object.assign(row, change);
    assert.deepEqual(await handler(request()), { error: 'ineligible' }, JSON.stringify(change));
    Object.assign(row, original);
  }
  assert.doesNotMatch(JSON.stringify(logs), /private-override|eyJ|zeroae/);
});

test('the GitHub App still sees this private default branch push and the exact job running on this CI runner', async () => {
  const { github: { job, run, repository }, handler, request, row } = await writer();
  for (const [record, change] of [
    [repository, { private: false }], [repository, { visibility: 'internal' }], [repository, { full_name: 'zeroae/other' }],
    [repository, { default_branch: 'new' }], [repository, { id: 777 }],
    [run, { id: 777 }], [run, { run_attempt: 1 }], [run, { head_branch: 'new' }], [run, { event: 'pull_request_target' }],
    [run, { repository: { ...run.repository, id: 777 } }], [run, { head_sha: 'b'.repeat(40) }],
    [job, { status: 'completed' }], [job, { conclusion: 'cancelled' }], [job, { runner_id: 888 }],
    [job, { runner_name: 'wrong' }], [job, { id: 222 }], [job, { run_attempt: 1 }], [job, { check_run_url: 'wrong' }],
    [job, { head_sha: 'b'.repeat(40) }], [job, { head_branch: 'topic' }],
  ]) {
    const original = { ...record };
    Object.assign(record, change);
    assert.deepEqual(await handler(request()), { error: 'job' }, JSON.stringify(change));
    for (const k of Object.keys(change)) record[k] = original[k];
  }
  assert.equal(row.state, 'active');
});

test('the current running task must have exactly one attached workspace disk owned by this launch', async () => {
  const { request, handler, task, disk, row } = await writer();
  const [attachment] = task.attachments;
  for (const [resource, change] of [
    [task, { taskArn: 'stale' }], [task, { lastStatus: 'STOPPED' }], [task, { desiredStatus: 'STOPPED' }],
    [task, { startedBy: 'other' }], [task, { tags: [] }], [task, { attachments: [] }],
    [task, { attachments: [attachment, attachment] }], [attachment, { status: 'DETACHING' }],
    [attachment, { type: 'ElasticNetworkInterface' }], [attachment.details[0], { value: 'other' }],
    [attachment.details[1], { value: 'vol-99999999999999999' }], [attachment, { details: [...attachment.details, attachment.details[1]] }],
    [disk, { State: 'available' }], [disk, { Encrypted: false }], [disk, { VolumeId: 'vol-99999999999999999' }],
    [disk, { Tags: [...disk.Tags, { Key: 'CI-Runner:purpose', Value: 'other' }] }],
    [task, { tags: [...task.tags, { key: 'CI-Runner:runner', value: 'other' }] }],
    [disk.Tags[0], { Key: disk.Tags[0].Key.toUpperCase() }],
    ...disk.Tags.map(tag => [tag, { Value: 'other' }]),
    ...task.tags.filter(tag => /:(stack|runner|runner-id|job-id)$/.test(tag.key)).map(tag => [tag, { value: 'other' }]),
  ]) {
    const original = { ...resource };
    Object.assign(resource, change);
    assert.deepEqual(await handler(request()), { error: 'workspace' }, JSON.stringify(change));
    Object.assign(resource, original);
  }
  assert.equal(row.state, 'active');
});

test('a receipt identifies one tagged pending snapshot by attempt and destination without publishing', async () => {
  const { handler, request, catalog, attempt, disk, snapshots, row, logs } = await writer();
  const { destination, runner_name } = row;
  const result = await handler(request());
  assert.equal(result?.state, 'pending', JSON.stringify(result));
  assert.match(result.receipt, /^[a-f0-9-]{36}$/);
  assert.deepEqual(snapshots, [{
    SnapshotId: 'snap-1', VolumeId: disk.VolumeId, State: 'pending', VolumeSize: 50, Encrypted: true, OwnerId: '123456789012',
    Tags: [
      { Key: 'ci-runner:stack', Value: 'ci-runner' }, { Key: 'ci-runner:purpose', Value: 'workspace' },
      { Key: 'ci-runner:runner', Value: runner_name }, { Key: 'ci-runner:attempt', Value: attempt },
      { Key: 'ci-runner:claim', Value: result.receipt },
    ],
  }]);
  const saved = catalog.items.get(attempt);
  assert.equal(saved.state, 'pending');
  assert.equal(saved.snapshot, 'snap-1');
  assert.equal(saved.disk, disk.VolumeId);
  assert.equal(saved.claim, result.receipt);
  assert.equal(saved.destination, destination);
  assert.equal(saved.generation, null);
  assert.ok(saved.started >= row.created);
  assert.deepEqual(catalog.items.get('pending/' + destination), { pk: 'pending/' + destination, attempts: new Set([attempt]) });
  assert.equal(catalog.items.size, 3);
  assert.deepEqual(logs, [{ attempt, state: 'pending', receipt: result.receipt }]);
});

test('a changed binding after verification invalidates the claim even if all other fields match', async () => {
  const { catalog, request, handler, snapshots, attempt, row } = await writer();
  const { transactWrite } = catalog;
  for (const change of [
    { state: 'ended' }, { task: 'another-task' }, { revision: 3 }, { runner_name: 'replacement' }, { runner_id: 78 }, { save: false },
    { eligible: false }, { destination: 'history/123/another' },
  ]) {
    const newer = { ...row, ...change };
    catalog.transactWrite = async (i) => {
      catalog.items.set(attempt, newer);
      return transactWrite(i);
    };
    assert.deepEqual(await handler(request()), { error: 'superseded' }, JSON.stringify(change));
    assert.deepEqual([...catalog.items.values()], [newer]);
    assert.deepEqual(snapshots, []);
    catalog.items.set(attempt, row);
  }
});

test('concurrent requests and a lost acknowledgement all recover the same receipt', async () => {
  const { catalog, request, handler, snapshots, attempt, github, task } = await writer();
  const replies = await Promise.all(Array.from({ length: 4 }, () => handler(request())));
  assert.equal(replies[0].state, 'pending');
  for (const reply of replies) assert.deepEqual(reply, replies[0]);
  const saved = structuredClone(catalog.items);
  github.job.status = 'completed';
  task.lastStatus = 'STOPPED';
  assert.deepEqual(await handler(request()), replies[0]);
  assert.deepEqual(await handler(request({ sha: 'b'.repeat(40) })), { error: 'ineligible' });
  assert.deepEqual(catalog.items, saved);
  assert.equal(catalog.items.get(attempt).claim, replies[0].receipt);
  assert.equal(catalog.items.size, 3);
  assert.equal(snapshots.length, 1);
});

test('a cold retry after interruption at either side of every write only adopts a proven snapshot', async () => {
  for (const operation of ['claim', 'createSnapshot', 'receipt']) {
    for (const after of [false, true]) {
      const { request, handler, deps, catalog, ec2, row, attempt, snapshots, logs } = await writer();
      const history = { pk: row.destination, generation: 42, snapshot: 'snap-previous', sizeInGiB: 50 };
      catalog.items.set(row.destination, structuredClone(history));
      row.generation = 42;
      const stage = operation + (after ? ' after' : ' before');
      let offline = false;
      const calls = [];
      // Simulate the Lambda going away. Keep only the writes that reached
      // the service, and start a fresh handler against that durable state.
      for (const [service, op] of [[catalog, 'get'], [catalog, 'transactWrite'],
        [ec2, 'createSnapshot'], [ec2, 'describeSnapshots']]) {
        const call = service[op];
        service[op] = async (i) => {
          if (!offline) {
            const step = saveOperation(op, i);
            calls.push(step);
            if (step !== operation || calls.filter((v) => v === step).length > 1) return call(i);
            if (after) await call(i);
            offline = true;
          }
          throw new Error('secret response with ghs_credentials');
        };
      }
      assert.ok((await handler(request())).error, stage);
      assert.equal(offline, true, stage);
      offline = false;
      const reply = await createHandler(deps)(request());
      const current = catalog.items.get(attempt);
      const noEvidence = (operation === 'claim' && after) || (operation === 'createSnapshot' && !after);
      if (noEvidence) {
        assert.deepEqual(reply, { error: 'uncertain' }, stage);
        assert.equal(current.state, 'claiming');
        assert.ok(current.disk && current.claim && current.started);
        assert.equal(current.snapshot, undefined);
        assert.equal(snapshots.length, 0);
        assert.equal(catalog.items.size, 3);
      } else {
        assert.deepEqual(reply, { state: 'pending', receipt: current.claim }, stage);
        assert.equal(current.state, 'pending');
        assert.equal(snapshots.length, 1);
        assert.equal(current.snapshot, snapshots[0].SnapshotId);
        assert.deepEqual(catalog.items.get('pending/' + row.destination).attempts, new Set([attempt]));
        assert.equal(catalog.items.size, 4);
      }
      if (noEvidence || operation === 'createSnapshot' || operation === 'receipt' && !after) {
        assert.ok(calls.includes('describeSnapshots'), stage);
      }
      assert.ok(calls.filter((v) => v === 'createSnapshot').length <= 1, stage);
      assert.deepEqual(catalog.items.get(row.destination), history);
      assert.equal(current.generation, 42);
      assert.doesNotMatch(JSON.stringify([logs, ...catalog.items.values()]), /ghs_|secret response|eyJ|raw-assignment/);
    }
  }
});

test('a lost service response, including a repeated conditional claim, can return a durable receipt', async () => {
  for (const operation of ['claim', 'createSnapshot', 'receipt']) {
    const { request, handler, catalog, ec2, snapshots, attempt } = await writer();
    const service = operation === 'createSnapshot' ? ec2 : catalog;
    const name = service === ec2 ? operation : 'transactWrite';
    const call = service[name];
    service[name] = async (i) => {
      if (saveOperation(name, i) !== operation) return call(i);
      await call(i);
      if (operation === 'claim') return call(i);
      throw new Error('lost reply');
    };
    const result = await handler(request());
    assert.equal(result.state, 'pending', operation);
    assert.equal(result.receipt, catalog.items.get(attempt).claim);
    assert.equal(catalog.items.get(attempt).snapshot, 'snap-1');
    assert.equal(catalog.items.size, 3);
    assert.equal(snapshots.length, 1);
  }
});

test('the publisher can recover exactly one owned snapshot across pages after the task is gone', async () => {
  const { createSaves } = require('../functions/volume-save.js');
  const { request, handler, deps, catalog, ec2, attempt, snapshots, task } = await writer();
  const { transactWrite } = catalog;
  catalog.transactWrite = async (i) => {
    if (saveOperation('transactWrite', i) === 'receipt') throw new Error('unavailable');
    return transactWrite(i);
  };
  assert.ok((await handler(request())).error);
  const claimed = structuredClone(catalog.items.get(attempt));
  assert.equal(claimed.state, 'claiming');
  task.lastStatus = 'STOPPED';
  catalog.transactWrite = transactWrite;
  const [snapshot] = snapshots;
  const { recover } = createSaves({ catalog, ec2, env: deps.env });
  const other = { ...snapshot, SnapshotId: 'snap-other' };
  for (const change of [
    { OwnerId: '123' }, { Encrypted: false }, { VolumeId: 'vol-other' }, { SnapshotId: undefined },
    ...snapshot.Tags.map((_, i) => ({ Tags: snapshot.Tags.filter((v, index) => i !== index) })),
  ]) {
    ec2.describeSnapshots = async () => ({ Snapshots: [{ ...snapshot, ...change }] });
    assert.equal((await recover(claimed)).state, 'claiming');
  }
  ec2.describeSnapshots = async ({ NextToken }) => NextToken
    ? { Snapshots: [other] } : { Snapshots: [snapshot], NextToken: 'more' };
  assert.equal((await recover(claimed)).state, 'claiming');
  assert.deepEqual([...catalog.items.values()], [claimed, {
    pk: 'quota/123', histories: new Set([claimed.destination]), [claimed.destination]: new Set([claimed.claim]),
  }]);
  ec2.describeSnapshots = async ({ NextToken }) => NextToken
    ? { Snapshots: [snapshot] } : { Snapshots: [], NextToken: 'last' };
  const pending = await recover(claimed);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.snapshot, 'snap-1');
  assert.deepEqual(await recover(claimed), pending);
  assert.deepEqual(catalog.items.get(attempt), pending);
  assert.equal(snapshots.length, 1);
  assert.equal(catalog.items.size, 3);
});

test('the bundled Lambda never lets the SDK retry a lost CreateSnapshot response', async () => {
  const { build } = require('../scripts/build-template.js');
  const { join } = require('node:path');
  const { request, deps, snapshots, catalog, attempt, ec2 } = await writer();
  const source = build(join(__dirname, '..', 'template.yaml')).split(/^  VolumeBrokerFunction:$/m)[1];
  const code = JSON.parse(source.match(/ZipFile: (".*")/)[1]);
  const app = await deps.secret.get();
  const SecretString = JSON.stringify({ app_id: app.app_id, private_key: app.private_key.export({ type: 'pkcs8', format: 'pem' }) });
  const sdk = {
    'client-secrets-manager': { SecretsManager: class { async getSecretValue() { return { SecretString }; } } },
    'client-ecs': { ECS: class { constructor() { return deps.ecs; } } },
    'client-dynamodb': { DynamoDBClient: class {} },
    'lib-dynamodb': { DynamoDBDocument: { from: () => catalog } },
    'client-ec2': { EC2: class {
      constructor({ maxAttempts = 3 }) {
        return {
          ...ec2,
          async createSnapshot(i) {
            for (let n = 0; n < maxAttempts; n++) await ec2.createSnapshot(i);
            throw new Error('lost response with credentials');
          },
        };
      }
    } },
  };
  const mod = { exports: {} };
  const load = (name) => name.startsWith('node:') ? require(name) : sdk[name.slice('@aws-sdk/'.length)];
  new Function('module', 'exports', 'require', 'fetch', 'process', 'console', 'Date', code)(
    mod, mod.exports, load, deps.fetch, { env: deps.env }, { log: deps.log }, { now: deps.now });
  const reply = await mod.exports.handler(request({ check_run_id: 987 }));
  assert.equal(reply.state, 'pending', JSON.stringify(reply));
  assert.equal(catalog.items.get(attempt).snapshot, 'snap-1');
  assert.equal(snapshots.length, 1);
});

test('two jobs can each register a pending save for the same destination', async () => {
  const first = await writer();
  const second = volumeJob({ writer: true, catalog: first.catalog, job: 556, check: 988, runner: 78 });
  await second.launch();
  const other = volumeBroker(second, { snapshots: first.snapshots, diskId: 'vol-11111111111111111' });
  const [a, b] = await Promise.all([first.handler(first.request()), other.handler(other.request())]);
  assert.equal(a.state, 'pending');
  assert.equal(b.state, 'pending');
  assert.notEqual(a.receipt, b.receipt);
  const { items } = first.catalog;
  assert.deepEqual(items.get('pending/' + first.row.destination).attempts, new Set([first.attempt, other.attempt]));
  assert.equal(items.size, 4);
  assert.equal(first.snapshots.length, 2);
  for (const { attempt, disk } of [first, other]) {
    const snapshot = first.snapshots.find((s) => s.SnapshotId === items.get(attempt).snapshot);
    assert.equal(snapshot.VolumeId, disk.VolumeId);
    assert.ok(snapshot.Tags.some((tag) => tag.Key === 'ci-runner:attempt' && tag.Value === attempt));
  }
});

test('a late receipt cannot revive an abandoned claim', async () => {
  const { request, handler, catalog, attempt, snapshots } = await writer();
  const { transactWrite } = catalog;
  catalog.transactWrite = (i) => {
    if (saveOperation('transactWrite', i) === 'receipt') catalog.items.get(attempt).state = 'abandoned';
    return transactWrite(i);
  };
  assert.ok((await handler(request())).error);
  assert.deepEqual(await handler(request()), { error: 'ineligible' });
  assert.equal(catalog.items.size, 2);
  const abandoned = catalog.items.get(attempt);
  assert.equal(abandoned.state, 'abandoned');
  assert.equal(abandoned.snapshot, undefined);
  assert.equal(snapshots.length, 1);
  assert.ok(snapshots[0].Tags.some((tag) => tag.Key === 'ci-runner:claim' && tag.Value === abandoned.claim));
});

test('a transient conflict on repository quota retries the same conditional claim without repeating snapshot creation', async () => {
  const { catalog, handler, request, snapshots, row } = await writer();
  const { transactWrite } = catalog;
  catalog.transactWrite = async (i) => {
    catalog.transactWrite = transactWrite;
    throw Object.assign(new Error('conflict'), {
      name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }],
    });
  };
  const result = await handler(request());
  assert.equal(result.state, 'pending');
  assert.deepEqual([...catalog.items.get('quota/123')[row.destination]], [result.receipt]);
  assert.equal(snapshots.length, 1);
});
