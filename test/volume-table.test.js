'use strict';
// Check the actual DynamoDB condition expressions, including changing a NULL
// task to an ARN. Use the emulator's wire protocol for the document client's
// attribute values and transactions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { skip, startEmulator } = require('./aws-emulator.js');
const { build } = require('../scripts/build-template.js');
const { volumeBroker } = require('./volume-save.js');
const { volumeJob } = require('./volume-job.js');
const { attemptKey, readVolume, matchesJob } = require('../functions/volumes.js');

function mapValues(obj, fn) {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, fn(v)]));
}
const encode = (v) => {
  if (v === null) return { NULL: true };
  if (typeof v === 'boolean') return { BOOL: v };
  if (typeof v === 'number') return { N: String(v) };
  if (v instanceof Set) return { SS: [...v] };
  if (typeof v === 'object') return { M: mapValues(v, encode) };
  return { S: v };
};
const decode = (v) => v.NULL ? null : v.N ? Number(v.N) : v.M ? mapValues(v.M, decode) : v.SS ? new Set(v.SS) : v.S ?? v.BOOL;

function encodeItem(input) {
  const wire = { ...input };
  for (const name of ['Key', 'Item', 'ExpressionAttributeValues', 'ExclusiveStartKey']) {
    if (wire[name]) wire[name] = mapValues(wire[name], encode);
  }
  return wire;
}

const TableName = 'ci-runner-volumes';
async function tableFor(t) {
  const aws = await startEmulator();
  t.after(() => aws.stop());
  const template = build(path.join(__dirname, '..', 'template.yaml'));
  const table = template.split(/^  VolumeTable:$/m)[1].split(/^  \S/m)[0];
  const [base, index] = table.split('GlobalSecondaryIndexes:');
  const keys = (s) => [...s.matchAll(/AttributeName: (\w+), KeyType: (\w+)/g)].map(([, AttributeName, KeyType]) => ({ AttributeName, KeyType }));
  await aws.dynamodb('CreateTable', {
    TableName, BillingMode: table.match(/BillingMode: (\S+)/)[1],
    AttributeDefinitions: [...table.matchAll(/AttributeName: (\w+), AttributeType: (\w)/g)].map(([, AttributeName, AttributeType]) => ({ AttributeName, AttributeType })),
    KeySchema: keys(base),
    GlobalSecondaryIndexes: [{
      IndexName: index.match(/IndexName: (\S+)/)[1], KeySchema: keys(index),
      Projection: { ProjectionType: index.match(/ProjectionType: (\w+)/)[1] },
    }],
  });
  while ((await aws.dynamodb('DescribeTable', { TableName })).Table.TableStatus !== 'ACTIVE') await new Promise((r) => setTimeout(r, 20));
  return {
    async scan(input) {
      const page = await aws.dynamodb('Scan', encodeItem({ ...input, Limit: 10 }));
      return { Items: page.Items.map((item) => mapValues(item, decode)),
        LastEvaluatedKey: page.LastEvaluatedKey && mapValues(page.LastEvaluatedKey, decode) };
    },
    async query(input) {
      const page = await aws.dynamodb('Query', encodeItem(input));
      return { Items: page.Items.map((item) => mapValues(item, decode)),
        LastEvaluatedKey: page.LastEvaluatedKey && mapValues(page.LastEvaluatedKey, decode) };
    },
    async get({ Key, ...input }) {
      const { Item } = await aws.dynamodb('GetItem', { ...input, Key: mapValues(Key, encode) });
      return { Item: Item && mapValues(Item, decode) };
    },
    put: (i) => aws.dynamodb('PutItem', encodeItem(i)),
    update: (i) => aws.dynamodb('UpdateItem', encodeItem(i)),
    transactWrite: ({ TransactItems }) => aws.dynamodb('TransactWriteItems', {
      TransactItems: TransactItems.map((op) => mapValues(op, encodeItem)),
    }).catch((error) => {
      // The SDK strips the wire namespace from DynamoDB exceptions.
      error.name = error.name.split('#').at(-1);
      throw error;
    }),
  };
}

test('the catalog accepts one runner and a consistent lookup by signed attempt returns its current binding', { skip }, async (t) => {
  const catalog = await tableFor(t);
  const winner = volumeJob({ writer: true, catalog });
  await winner.launch();
  const stale = volumeJob({ catalog, runner: 78 });
  await stale.launch();
  assert.equal(winner.ecs.requests.length, 1, JSON.stringify(winner.logs));
  assert.equal(stale.ecs.requests.length, 0);
  const claims = { repository_id: '123', run_id: '444', run_attempt: '2', check_run_id: '987' };
  const row = await readVolume(catalog, TableName, attemptKey(claims));
  assert.equal(row.state, 'active', JSON.stringify(winner.logs));
  assert.equal(row.task, winner.ecs.tasks.keys().next().value);
  assert.equal(matchesJob(row, winner.github.job), true);
  assert.equal(matchesJob(row, stale.github.job), false);
  assert.equal(await readVolume(catalog, TableName, attemptKey({ ...claims, run_attempt: '1' })), undefined);

  await t.test('a concurrent change fences the save, and a receipt makes both keys readable together', async (t) => {
    const { handler, request, snapshots, deps } = volumeBroker(winner);
    assert.equal(row.save, true);
    const { transactWrite } = catalog;
    for (const change of [{ runner_id: 78 }, { runner_name: 'replacement' }, { task: 'replacement' }, { revision: 3 }, { state: 'ended' }]) {
      await catalog.put({ TableName, Item: row });
      catalog.transactWrite = async (i) => {
        await catalog.put({ TableName, Item: { ...row, ...change } });
        return transactWrite(i);
      };
      assert.deepEqual(await handler(request()), { error: 'superseded' });
      assert.equal(snapshots.length, 0);
    }
    catalog.transactWrite = transactWrite;
    await catalog.put({ TableName, Item: row });
    const result = await handler(request());
    assert.equal(result.state, 'pending', JSON.stringify(result));
    const saved = await readVolume(catalog, TableName, row.pk);
    assert.equal(saved.claim, result.receipt);
    assert.equal(saved.snapshot, 'snap-1');
    assert.deepEqual((await readVolume(catalog, TableName, 'pending/' + row.destination)).attempts, new Set([row.pk]));
    assert.equal(await readVolume(catalog, TableName, row.destination), undefined);
    await t.test('the scheduled publisher discovers the receipt and makes the completed disk readable exactly once', async () => {
      Object.assign(winner.github.job, { status: 'completed', conclusion: 'success' });
      snapshots[0].State = 'completed';
      const publish = require('../functions/volume-publisher.js').createHandler(deps);
      await publish();
      await publish();
      const head = await readVolume(catalog, TableName, row.destination);
      assert.equal(head?.generation, 1);
      assert.equal(head.snapshot, 'snap-1');
      assert.equal(head.sizeInGiB, 50);
      assert.equal(head.repo, 'zeroae/app');
      assert.equal(head.expiresAt, winner.now() + 7 * 86400e3);
      assert.equal((await readVolume(catalog, TableName, row.pk)).state, 'published');
      assert.equal((await readVolume(catalog, TableName, 'pending/' + row.destination))?.attempts, undefined);
    });
  });
});

test('a selection transaction adds just this launch to the readers and cannot race retirement', { skip }, async (t) => {
  const catalog = await tableFor(t);
  const first = volumeJob({ catalog });
  await first.launch();
  const { destination } = await readVolume(catalog, TableName, 'attempt/123/444/2/987');
  const snapshot = 'snap-1234567890abcdef0';
  const readGuard = () => readVolume(catalog, TableName, 'readers/' + snapshot);
  const disk = { SnapshotId: snapshot, Encrypted: true, VolumeSize: 64, State: 'completed' };
  await catalog.put({ TableName, Item: { pk: destination, generation: 5, snapshot, sizeInGiB: 64, expiresAt: first.now() + 3600e3 } });
  await catalog.put({ TableName, Item: { pk: 'readers/' + snapshot, readers: new Set(['other']) } });
  const reader = volumeJob({ catalog, job: 556, check: 988 });
  reader.ec2.snapshots.set(snapshot, disk);
  let during;
  const { runTask } = reader.ecs;
  reader.ecs.runTask = async (i) => {
    during = await readGuard();
    return runTask(i);
  };
  await reader.launch();
  assert.deepEqual(during?.readers, new Set(['other', 'ci-runner-20270101120000-556']), JSON.stringify(reader.logs));
  assert.deepEqual((await readGuard()).readers, new Set(['other']));
  assert.equal((await readVolume(catalog, TableName, destination)).expiresAt, Date.parse(reader.github.job.steps[0].started_at) + 7 * 86400e3);
  await catalog.put({ TableName, Item: { pk: 'readers/' + snapshot, retiring: true } });
  const next = volumeJob({ catalog, job: 557, check: 989 });
  next.ec2.snapshots.set(snapshot, disk);
  await next.launch();
  assert.equal(next.ecs.requests.length, 1, JSON.stringify(next.logs));
  assert.equal(next.ecs.requests[0].volumeConfigurations[0].managedEBSVolume.snapshotId, undefined);
  assert.deepEqual(await readGuard(), { pk: 'readers/' + snapshot, retiring: true });
});

test('publication compares the launch generation and removes just the resolved writer, even after a lost reply', { skip }, async (t) => {
  const catalog = await tableFor(t);
  const seed = volumeJob({ catalog });
  await seed.launch();
  const read = (pk) => readVolume(catalog, TableName, pk);
  const { destination } = await read('attempt/123/444/2/987');
  const previous = { pk: destination, generation: 7, snapshot: 'snap-old', sizeInGiB: 60, expiresAt: seed.now() + 86400e3 };
  await catalog.put({ TableName, Item: previous });
  const snapshots = [];
  const writers = [];
  for (const n of [1, 2]) {
    const launch = volumeJob({ writer: true, catalog, job: 555 + n, check: 987 + n, runner: 77 + n });
    launch.ec2.snapshots.set('snap-old', { SnapshotId: 'snap-old', VolumeSize: 60, State: 'completed', Encrypted: true });
    await launch.launch();
    const broker = volumeBroker(launch, { snapshots, diskId: 'vol-' + n });
    const active = await read(broker.attempt);
    assert.equal(active.source.snapshot, 'snap-old');
    assert.equal(active.save, true);
    assert.equal((await broker.handler(broker.request())).state, 'pending');
    Object.assign(launch.github.job, { status: 'completed', conclusion: 'success' });
    writers.push(broker);
  }
  const [slow, fast] = writers;
  const { transactWrite } = catalog;
  // The first reply is lost. The same conditional commit cannot apply twice.
  catalog.transactWrite = async (input) => {
    await transactWrite(input);
    return transactWrite(input);
  };
  const { createHandler } = require('../functions/volume-publisher.js');
  snapshots[1].State = 'completed';
  await createHandler(fast.deps)();
  const winner = await read(destination);
  assert.equal(winner.generation, 8, JSON.stringify(fast.logs));
  assert.equal(winner.snapshot, 'snap-2');
  assert.equal(winner.sizeInGiB, 60);
  assert.deepEqual((await read('pending/' + destination)).attempts, new Set([slow.attempt]));
  assert.equal((await read(fast.attempt)).state, 'published');
  assert.ok(fast.logs.some((l) => l.state === 'published' && l.generation === 8));
  catalog.transactWrite = transactWrite;
  snapshots[0].State = 'completed';
  await createHandler(slow.deps)();
  assert.equal((await read(slow.attempt)).state, 'abandoned');
  assert.equal((await read('pending/' + destination))?.attempts, undefined);
  assert.deepEqual(await read(destination), winner);
});

test('the quota, retirement guard and generation fence hold together in the real table expressions', { skip }, async (t) => {
  const catalog = await tableFor(t);
  const read = (pk) => readVolume(catalog, TableName, pk);
  const quota = 'quota/123';
  const histories = new Set(Array.from({ length: 99 }, (_, n) => 'history/123/' + String(n).padStart(64, '0')));
  await catalog.put({ TableName, Item: { pk: quota, histories } });
  const snapshots = [];
  const writers = [];
  for (const [i, jobId] of ['one', 'two', 'one'].entries()) {
    const job = volumeJob({ writer: true, catalog, jobId, job: 555 + i, check: 987 + i });
    await job.launch();
    const broker = volumeBroker(job, { snapshots, diskId: 'vol-' + (i + 1) });
    writers.push({ job, ...broker });
  }
  const [a, b, c] = writers;
  assert.equal((await a.handler(a.request())).state, 'pending');
  assert.deepEqual(await b.handler(b.request()), { error: 'quota' });
  assert.equal((await c.handler(c.request())).state, 'pending');
  assert.equal(snapshots.length, 2);
  const { destination } = await read(a.attempt);
  histories.add(destination);
  assert.deepEqual((await read(quota)).histories, histories);
  for (const [writer, conclusion] of [[a, 'success'], [c, 'cancelled']]) {
    Object.assign(writer.job.github.job, { status: 'completed', conclusion });
    writer.job.ecs.tasks.clear();
    snapshots[0].State = 'completed';
    await require('../functions/volume-publisher.js').createHandler(writer.deps)();
  }
  assert.equal((await read(destination)).snapshot, 'snap-1');
  assert.deepEqual(await read(quota), { pk: quota, histories });
  // Keep the other 99 places occupied during catalog reconciliation.
  for (const pk of histories) {
    if (pk !== destination) await catalog.put({ TableName, Item: { pk, snapshot: 'snap-ff', generation: 1 } });
  }
  const { sweep } = require('./volume-sweep.js').volumeSweep(a, () => a.job.now() + 8 * 86400e3);
  for (const id of ['snap-1', 'snap-2']) {
    await catalog.put({ TableName, Item: { pk: 'readers/' + id, readers: new Set(['busy']) } });
  }
  await sweep();
  assert.equal(snapshots.length, 2);
  assert.equal((await read(destination)).generation, 1);
  for (const id of ['snap-1', 'snap-2']) await catalog.put({ TableName, Item: { pk: 'readers/' + id } });
  await sweep();
  assert.deepEqual(snapshots, []);
  assert.deepEqual(await read(destination), { pk: destination, generation: 2 });
  histories.delete(destination);
  assert.deepEqual(await read(quota), { pk: quota, histories });
  for (const key of [a.attempt, b.attempt, c.attempt, 'readers/snap-1', 'readers/snap-2', 'pending/' + destination]) {
    assert.equal(await read(key), undefined, key);
  }
});

test('a sweep retries a confirmed restore at takeover time after the launcher exhausts its refresh budget', { skip }, async (t) => {
  const catalog = await tableFor(t);
  const first = volumeJob({ catalog });
  await first.launch();
  const { destination } = await readVolume(catalog, TableName, 'attempt/123/444/2/987');
  const snapshot = 'snap-1234567890abcdef0';
  const expiresAt = first.now() + 60000;
  const read = (pk) => readVolume(catalog, TableName, pk);
  const guard = 'readers/' + snapshot;
  await catalog.put({ TableName, Item: { pk: destination, generation: 5, snapshot, sizeInGiB: 64, expiresAt } });
  const reader = volumeJob({ catalog, job: 556, check: 988 });
  reader.ec2.snapshots.set(snapshot, { SnapshotId: snapshot, Encrypted: true, VolumeSize: 64, State: 'completed' });
  const { update, transactWrite } = catalog;
  let calls = 0;
  catalog.update = async (input) => {
    calls++;
    throw new Error('transient failure before commit');
  };
  let interrupted = false;
  catalog.transactWrite = async (i) => {
    if (!interrupted && i.TransactItems[0].Update?.Key.pk === guard) {
      interrupted = true;
      throw new Error('first recovery write could not reach the catalog');
    }
    return transactWrite(i);
  };
  await reader.launch();
  const outcome = reader.logs.find((l) => l.handoff);
  assert.equal(outcome.handoff, 'taken over');
  assert.equal(outcome.volumeCleanupPending, true);
  assert.ok(calls >= 2 && calls <= 3);
  assert.equal((await read(destination)).expiresAt, expiresAt);
  assert.equal((await read(guard))?.readers?.size, 1);
  const expiry = Date.parse(reader.github.job.steps[0].started_at) + 7 * 86400e3;
  assert.equal((await read(guard)).expiresAt, expiry);
  const broker = volumeBroker(reader);
  reader.ecs.tasks.clear();
  catalog.update = update;
  let now = expiresAt + 3 * 3600e3;
  const { sweep } = require('./volume-sweep.js').volumeSweep(broker, () => now);
  catalog.transactWrite = async (i) => {
    if (i.TransactItems[0].Update?.Key.pk === destination) throw new Error('offline');
    return transactWrite(i);
  };
  await assert.rejects(sweep());
  assert.equal((await read(guard))?.readers?.size, 1);
  catalog.transactWrite = transactWrite;
  await sweep();
  await sweep();
  assert.equal((await read(destination)).expiresAt, expiry);
  assert.equal(await read(guard), undefined);
  now = expiry;
  await sweep();
  assert.deepEqual(await read(destination), { pk: destination, generation: 6 });
});

test('an expired writer must still see expiry at commit, including a restore recorded on the reader', { skip }, async (t) => {
  const catalog = await tableFor(t);
  const read = (pk) => readVolume(catalog, TableName, pk);
  for (const [i, race] of ['direct', 'recorded', 'expired', 'already recorded'].entries()) {
    const seed = volumeJob({ catalog, jobId: 'build' + i, job: 600 + i, check: 600 + i });
    await seed.launch();
    const { destination } = await read(attemptKey(seed.assignment));
    const snapshot = 'snap-abc' + i;
    const head = { pk: destination, snapshot, generation: 5, sizeInGiB: 100, expiresAt: seed.now() };
    const guard = { pk: 'readers/' + snapshot, readers: new Set([seed.github.job.runner_name]) };
    const confirmed = { ...guard, destination, generation: 5, expiresAt: seed.now() + 6 * 86400e3 };
    const put = (Item) => catalog.put({ TableName, Item });
    await put(head);
    const warm = race === 'already recorded';
    await put(warm ? confirmed : guard);
    const writer = volumeJob({ catalog, writer: true, jobId: 'build' + i, job: 700 + i, check: 700 + i, start: seed.now() + 1000 });
    writer.ec2.snapshots.set(snapshot, { SnapshotId: snapshot, VolumeSize: 100, State: 'completed', Encrypted: true });
    await writer.launch();
    const broker = volumeBroker(writer);
    assert.equal(broker.disk.Size, warm ? 100 : 50);
    assert.equal((await read(broker.attempt)).source?.snapshot, warm ? snapshot : undefined);
    assert.equal((await broker.handler(broker.request())).state, 'pending');
    Object.assign(writer.github.job, { status: 'completed', conclusion: 'success' });
    broker.snapshots[0].State = 'completed';
    const { transactWrite } = catalog;
    catalog.transactWrite = async (input) => {
      catalog.transactWrite = transactWrite;
      if (race === 'direct') await put({ ...head, expiresAt: confirmed.expiresAt });
      if (race === 'recorded') await put(confirmed);
      return transactWrite(input);
    };
    const publish = require('../functions/volume-publisher.js').createHandler(broker.deps);
    await publish();
    const wins = warm || race === 'expired';
    assert.equal((await read(destination)).snapshot, wins ? 'snap-1' : snapshot, race);
    if (race === 'recorded') {
      // The emulator adapter omits cancellation reasons. Let the scheduled
      // sweep confirm the refresh before the publisher checks again.
      await require('./volume-sweep.js').volumeSweep(broker, writer.now).sweep();
      await publish();
    }
    assert.equal((await read(broker.attempt)).state, wins ? 'published' : 'abandoned', race);
  }
});
