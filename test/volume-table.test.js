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
  for (const name of ['Key', 'Item', 'ExpressionAttributeValues']) {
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
  await aws.dynamodb('CreateTable', {
    TableName, BillingMode: table.match(/BillingMode: (\S+)/)[1],
    AttributeDefinitions: [...table.matchAll(/AttributeName: (\w+), AttributeType: (\w)/g)].map(([, AttributeName, AttributeType]) => ({ AttributeName, AttributeType })),
    KeySchema: [...table.matchAll(/AttributeName: (\w+), KeyType: (\w+)/g)].map(([, AttributeName, KeyType]) => ({ AttributeName, KeyType })),
  });
  while ((await aws.dynamodb('DescribeTable', { TableName })).Table.TableStatus !== 'ACTIVE') await new Promise((r) => setTimeout(r, 20));
  return {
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
  const winner = volumeJob({ catalog });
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

  await t.test('a concurrent change fences the save, and a receipt makes both keys readable together', async () => {
    const { handler, request, snapshots } = volumeBroker(winner);
    const active = { ...row, save: true };
    const { update } = catalog;
    for (const change of [{ runner_id: 78 }, { runner_name: 'replacement' }, { task: 'replacement' }, { revision: 3 }, { state: 'ended' }]) {
      await catalog.put({ TableName, Item: active });
      catalog.update = async (i) => {
        await catalog.put({ TableName, Item: { ...active, ...change } });
        return update(i);
      };
      assert.deepEqual(await handler(request()), { error: 'superseded' });
      assert.equal(snapshots.length, 0);
    }
    catalog.update = update;
    await catalog.put({ TableName, Item: active });
    const result = await handler(request());
    assert.equal(result.state, 'pending', JSON.stringify(result));
    const saved = await readVolume(catalog, TableName, row.pk);
    assert.equal(saved.claim, result.receipt);
    assert.equal(saved.snapshot, 'snap-1');
    assert.deepEqual((await readVolume(catalog, TableName, 'pending/' + row.destination)).attempts, new Set([row.pk]));
    assert.equal(await readVolume(catalog, TableName, row.destination), undefined);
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
  await catalog.put({ TableName, Item: { pk: 'readers/' + snapshot, retiring: true } });
  const next = volumeJob({ catalog, job: 557, check: 989 });
  next.ec2.snapshots.set(snapshot, disk);
  await next.launch();
  assert.equal(next.ecs.requests.length, 1, JSON.stringify(next.logs));
  assert.equal(next.ecs.requests[0].volumeConfigurations[0].managedEBSVolume.snapshotId, undefined);
  assert.deepEqual(await readGuard(), { pk: 'readers/' + snapshot, retiring: true });
});
