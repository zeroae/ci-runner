'use strict';
// Check the actual DynamoDB condition expressions, including changing a NULL
// task to an ARN. Use the emulator's wire protocol for the document client's
// scalar attributes in a cold launch.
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
  if (v instanceof Set) return { SS: [...v] };
  if (v === null) return { NULL: true };
  if (typeof v === 'boolean') return { BOOL: v };
  if (typeof v === 'number') return { N: String(v) };
  return { S: v };
};
const decode = (v) => v.SS ? new Set(v.SS) : v.NULL ? null : v.N ? Number(v.N) : v.S ?? v.BOOL;

test('the catalog accepts one runner and a consistent lookup by signed attempt returns its current binding', { skip }, async (t) => {
  const aws = await startEmulator();
  t.after(() => aws.stop());
  const template = build(path.join(__dirname, '..', 'template.yaml'));
  const table = template.split(/^  VolumeTable:$/m)[1].split(/^  \S/m)[0];
  const TableName = 'ci-runner-volumes';
  await aws.dynamodb('CreateTable', {
    TableName, BillingMode: table.match(/BillingMode: (\S+)/)[1],
    AttributeDefinitions: [...table.matchAll(/AttributeName: (\w+), AttributeType: (\w)/g)].map(([, AttributeName, AttributeType]) => ({ AttributeName, AttributeType })),
    KeySchema: [...table.matchAll(/AttributeName: (\w+), KeyType: (\w+)/g)].map(([, AttributeName, KeyType]) => ({ AttributeName, KeyType })),
  });
  while ((await aws.dynamodb('DescribeTable', { TableName })).Table.TableStatus !== 'ACTIVE') await new Promise((r) => setTimeout(r, 20));
  const update = ({ Key, ExpressionAttributeValues, ...input }) => ({
    ...input, Key: mapValues(Key, encode), ExpressionAttributeValues: mapValues(ExpressionAttributeValues, encode),
  });
  const catalog = {
    update: (input) => aws.dynamodb('UpdateItem', update(input)),
    transactWrite: ({ TransactItems }) => aws.dynamodb('TransactWriteItems', {
      TransactItems: TransactItems.map(({ Update }) => ({ Update: update(Update) })),
    }),
    async get({ Key, ...input }) {
      const { Item } = await aws.dynamodb('GetItem', { ...input, Key: mapValues(Key, encode) });
      return { Item: Item && mapValues(Item, decode) };
    },
    put({ Item, ExpressionAttributeValues: values, ...input }) {
      return aws.dynamodb('PutItem', {
        ...input, Item: mapValues(Item, encode), ...(values && { ExpressionAttributeValues: mapValues(values, encode) }),
      });
    },
  };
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
