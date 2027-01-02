'use strict';
const { settle, releaseSlot } = require('./volume-quota.js');
const { createJobReader } = require('./volume-github.js');
const { ownedSnapshot } = require('./volume-snapshots.js');
const { createSaves, isWriter } = require('./volume-save.js');
const { RETENTION_MS, readVolume } = require('./volumes.js');

// Count from the broker's claim, including time spent waiting for EC2 to
// show the snapshot or an invocation to finish registering its identity.
const RECOVERY_MS = 30 * 60e3;
const ATTEMPT_KEY = /^attempt(\/[1-9]\d*){4}$/;

function createHandler(deps) {
  const { env, catalog, ec2, now, log } = deps;
  const TableName = env.VOLUME_TABLE;
  const { recover } = createSaves(deps);
  const readJob = createJobReader(deps);
  const read = (pk) => readVolume(catalog, TableName, pk);
  const retry = (attempt, reason) => log(JSON.stringify({ attempt, state: 'retry', reason }));

  async function resolve(row, reason, snapshot) {
    const state = reason ? 'abandoned' : 'published';
    const generation = (row.generation ?? 0) + 1;
    const pending = row.state === 'pending';
    const TransactItems = [{ Update: {
      TableName, Key: { pk: row.pk },
      UpdateExpression: 'SET #state = :result',
      ConditionExpression: '#state = :from AND #claim = :claim AND '
        + (pending ? '#snapshot = :snapshot' : 'attribute_not_exists(#snapshot)'),
      ExpressionAttributeNames: { '#state': 'state', '#claim': 'claim', '#snapshot': 'snapshot' },
      ExpressionAttributeValues: {
        ':from': row.state, ':result': state, ':claim': row.claim, ...(pending && { ':snapshot': row.snapshot }),
      },
    } }];
    if (pending) TransactItems.push({ Update: {
      TableName, Key: { pk: 'pending/' + row.destination },
      UpdateExpression: 'DELETE #attempts :attempts',
      ExpressionAttributeNames: { '#attempts': 'attempts' },
      ExpressionAttributeValues: { ':attempts': new Set([row.pk]) },
    } });
    const expired = !reason && row.expired;
    if (!reason) TransactItems.push({
      Update: {
        TableName, Key: { pk: row.destination },
        ConditionExpression: row.generation === null ? 'attribute_not_exists(pk)'
          : '#generation = :previous' + (expired ? ' AND #snapshot = :old AND expiresAt <= :at' : ''),
        UpdateExpression: 'SET #generation = :next, #snapshot = :snapshot, sizeInGiB = :size, expiresAt = :expiry, repo = :repo',
        ExpressionAttributeNames: { '#generation': 'generation', '#snapshot': 'snapshot' },
        ExpressionAttributeValues: {
          ...(row.generation !== null && { ':previous': row.generation }),
          ...(expired && { ':old': expired.snapshot, ':at': expired.at }),
          ':next': generation, ':snapshot': row.snapshot, ':size': snapshot.VolumeSize,
          ':expiry': now() + RETENTION_MS, ':repo': row.repo,
        },
      },
    });
    // A restore can refresh the history or leave its new deadline with
    // the readers. Only a writer that started cold on expiry needs both.
    const guardIndex = TransactItems.length;
    if (expired) TransactItems.push({ ConditionCheck: {
      TableName, Key: { pk: 'readers/' + expired.snapshot },
      ConditionExpression: 'attribute_not_exists(expiresAt) OR expiresAt <= :at',
      ExpressionAttributeValues: { ':at': expired.at },
    } });
    TransactItems.push(settle(TableName, row));
    try {
      await catalog.transactWrite({ TransactItems });
    } catch (error) {
      // A lost reply and a concurrent winner can both look like a failed
      // transaction. The attempt records the outcome even after replacement.
      const current = await read(row.pk);
      if (current?.claim !== row.claim) return;
      if (current.state === row.state) {
        if (!reason) {
          const head = await read(row.destination);
          const recorded = expired && error.name === 'TransactionCanceledException'
            && error.CancellationReasons?.[guardIndex]?.Code === 'ConditionalCheckFailed';
          if ((head?.generation ?? null) !== row.generation || recorded || (expired && head.expiresAt > expired.at)) {
            return resolve(row, 'superseded');
          }
        }
        throw error;
      }
      if (current.state !== state) return;
    }
    log(JSON.stringify({ attempt: row.pk, state, ...(reason ? { reason } : { generation }) }));
    if (reason) await releaseSlot(catalog, TableName, row.destination);
  }

  async function check(pk) {
    let row = await read(pk);
    if (row?.state !== 'pending' && row?.state !== 'claiming') return;
    const deadline = (Number.isSafeInteger(row.started) ? row.started : row.created) + RECOVERY_MS;
    if (now() >= deadline) return resolve(row, 'expired');
    if (!isWriter(row, pk) || !row.claim || !row.disk || !Number.isSafeInteger(row.started)
      || (row.generation !== null && (!Number.isSafeInteger(row.generation) || row.generation < 1))) return retry(pk, 'binding');
    if (row.state === 'claiming') row = await recover(row);
    if (row.state !== 'pending') return retry(pk, 'claim');

    // Either terminal failure ends the save even when the other service
    // is unavailable. Only two positive answers authorize publication.
    const [job, { Snapshots, NextToken }] = await Promise.all([
      readJob(row).catch(() => null),
      ec2.describeSnapshots({ OwnerIds: ['self'], SnapshotIds: [row.snapshot] }).catch(() => ({})),
    ]);
    if (job?.status === 'completed' && job.conclusion && job.conclusion !== 'success') return resolve(row, 'job_unsuccessful');
    const snapshot = !NextToken && Snapshots?.length === 1 && Snapshots[0];
    if (now() >= deadline) return resolve(row, 'expired');
    if (!ownedSnapshot(env, row, snapshot) || snapshot.SnapshotId !== row.snapshot) return retry(pk, 'ownership');
    if (snapshot.State === 'error') return resolve(row, 'snapshot_error');
    if (job?.status !== 'completed' || job.conclusion !== 'success') return retry(pk, 'job');
    if (snapshot.State !== 'completed' || snapshot.StorageTier === 'archive'
      || !Number.isSafeInteger(snapshot.VolumeSize) || snapshot.VolumeSize <= 0) return retry(pk, 'snapshot');
    return resolve(row, null, snapshot);
  }

  // The index is only a source of keys. The consistent read and the
  // transaction handle stale pages and overlapping schedules. Limit each
  // page to bound concurrent GitHub requests.
  async function processState(state) {
    let ExclusiveStartKey;
    do {
      const page = await catalog.query({
        TableName, IndexName: 'by-state', Limit: 4, ExclusiveStartKey, KeyConditionExpression: '#state = :state',
        ExpressionAttributeNames: { '#state': 'state' }, ExpressionAttributeValues: { ':state': state },
      });
      await Promise.all(page.Items.map(async ({ pk }) => {
        if (!ATTEMPT_KEY.test(pk)) return;
        try {
          await check(pk);
        } catch {
          retry(pk, 'unavailable');
        }
      }));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
  }

  return async () => {
    try {
      await Promise.all([processState('pending'), processState('claiming')]);
    } catch {
      throw new Error('Could not list volume saves.');
    }
  };
}

module.exports = { createHandler };

let live;
module.exports.handler = async (event) => {
  if (!live) {
    const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
    const { DynamoDBDocument } = require('@aws-sdk/lib-dynamodb');
    const { SecretsManager } = require('@aws-sdk/client-secrets-manager');
    const { EC2 } = require('@aws-sdk/client-ec2');
    const sm = new SecretsManager({});
    const env = process.env;
    live = createHandler({
      secret: { get: async () => JSON.parse((await sm.getSecretValue({ SecretId: env.SECRET_ARN })).SecretString) },
      fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) }),
      catalog: DynamoDBDocument.from(new DynamoDBClient({})),
      ec2: new EC2({}),
      env, now: Date.now, log: console.log,
    });
  }
  return live(event);
};
