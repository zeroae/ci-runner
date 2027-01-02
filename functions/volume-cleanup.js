'use strict';
const { ownedSnapshot, findClaim } = require('./volume-snapshots.js');
const { releaseSlot } = require('./volume-quota.js');

const ATTEMPT_KEY = /^attempt(\/[1-9]\d*){4}$/;
const historyKey = /^history\/[1-9]\d*\/[a-f0-9]{64}$/;
const snapshotId = /^snap-[a-f0-9]+$/;

// A scan is discovery only. Independent pages are not a consistent
// snapshot, even with ConsistentRead. Recheck at every mutation.
async function listCatalog(catalog, TableName) {
  const rows = new Map();
  let ExclusiveStartKey;
  do {
    const page = await catalog.scan({
      TableName, ConsistentRead: true, ExclusiveStartKey, Select: 'SPECIFIC_ATTRIBUTES',
      ProjectionExpression: 'pk, readers, retiring, #snapshot, #generation, expiresAt, histories, #attempts, '
        + '#state, #claim, #disk, runner_name, #destination',
      ExpressionAttributeNames: {
        '#snapshot': 'snapshot', '#generation': 'generation', '#attempts': 'attempts', '#state': 'state',
        '#claim': 'claim', '#disk': 'disk', '#destination': 'destination',
      },
    });
    if (!Array.isArray(page.Items)) throw new Error('Incomplete catalog');
    for (const row of page.Items) rows.set(row.pk, row);
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return rows;
}

async function sweepCatalog({ catalog, ec2, env, now, log, launchTime, live, launchGone }, rows) {
  const TableName = env.VOLUME_TABLE;
  const key = (pk) => ({ TableName, Key: { pk } });
  async function commit(TransactItems) {
    try {
      await catalog.transactWrite({ TransactItems });
      return true;
    } catch (e) {
      if (e.name !== 'TransactionCanceledException') throw e;
      return false;
    }
  }

  const report = (row, state) => log(JSON.stringify({ attempt: row.pk, state }));

  async function forget(row) {
    if (!await launchGone(row.runner_name, live)) return;
    if (await commit([{ Delete: {
      ...key(row.pk),
      ConditionExpression: '#state = :state AND runner_name = :runner AND attribute_not_exists(#snapshot)',
      ExpressionAttributeNames: { '#state': 'state', '#snapshot': 'snapshot' },
      ExpressionAttributeValues: { ':state': row.state, ':runner': row.runner_name },
    } }])) report(row, 'cleared');
  }

  const retiring = new Map();
  for (const { pk, retiring: claim } of rows.values()) {
    if (claim && pk.startsWith('readers/')) retiring.set(claim, pk.slice(8));
  }

  async function retire(row) {
    if (!env.ACCOUNT_ID) throw new Error('Missing snapshot owner.');
    const { destination, claim } = row;
    let snapshot = row.snapshot ?? retiring.get(claim);
    if (!snapshot && row.state === 'abandoned') {
      const found = await findClaim(env, ec2, row);
      if (!found) return report(row, 'deferred');
      if (!found.snapshot) return forget(row);
      snapshot = found.snapshot.SnapshotId;
    }
    if (!snapshotId.test(snapshot) || rows.get(destination)?.snapshot === snapshot) return;
    const result = await ec2.describeSnapshots({ OwnerIds: ['self'], SnapshotIds: [snapshot] }).catch((e) => {
      if (e.name !== 'InvalidSnapshot.NotFound') throw e;
      return null;
    });
    if (result && (result.NextToken || result.Snapshots?.length !== 1 || result.Snapshots[0].SnapshotId !== snapshot
      || !ownedSnapshot(env, row, result.Snapshots[0]))) return report(row, 'deferred');

    // The broker cannot return to a terminal attempt. Prove it is still
    // terminal, unpublished and unprotected in the SAME transaction that
    // excludes future readers. A lost reply leaves the same claim retryable.
    const terminal = {
      ...key(row.pk),
      ConditionExpression: '#state = :state AND #claim = :claim AND #destination = :destination AND '
        + (row.snapshot ? '#snapshot = :snapshot' : 'attribute_not_exists(#snapshot)'),
      ExpressionAttributeNames: { '#state': 'state', '#claim': 'claim', '#destination': 'destination', '#snapshot': 'snapshot' },
      ExpressionAttributeValues: { ':state': row.state, ':claim': claim, ':destination': destination, ...(row.snapshot && { ':snapshot': snapshot }) },
    };
    const guard = key('readers/' + snapshot);
    const claimed = await commit([
      { ConditionCheck: terminal },
      { ConditionCheck: {
        ...key(destination), ConditionExpression: 'attribute_not_exists(#snapshot) OR #snapshot <> :snapshot',
        ExpressionAttributeNames: { '#snapshot': 'snapshot' }, ExpressionAttributeValues: { ':snapshot': snapshot },
      } },
      { Update: {
        ...guard, UpdateExpression: 'SET retiring = :claim',
        ConditionExpression: 'attribute_not_exists(readers) AND (attribute_not_exists(retiring) OR retiring = :claim)',
        ExpressionAttributeValues: { ':claim': claim },
      } },
    ]);
    if (!claimed) return;
    if (result) await ec2.deleteSnapshot({ SnapshotId: snapshot }).catch((e) => {
      if (e.name !== 'InvalidSnapshot.NotFound') throw e;
    });
    if (await commit([
      { Delete: terminal },
      { Delete: { ...guard, ConditionExpression: 'retiring = :claim', ExpressionAttributeValues: { ':claim': claim } } },
    ])) report(row, 'retired');
  }

  // Keep only a generation counter after expiry. Deleting the key would
  // make both absence and generation 1 reusable by a delayed publisher.
  for (const row of rows.values()) {
    if (!historyKey.test(row.pk) || !snapshotId.test(row.snapshot) || !(row.expiresAt <= now())) continue;
    const expired = await commit([
      { Update: {
        ...key(row.pk),
        UpdateExpression: 'SET #generation = :next REMOVE #snapshot, sizeInGiB, expiresAt, repo',
        ConditionExpression: '#generation = :previous AND #snapshot = :snapshot AND expiresAt <= :now',
        ExpressionAttributeNames: { '#generation': 'generation', '#snapshot': 'snapshot' },
        ExpressionAttributeValues: {
          ':previous': row.generation, ':next': row.generation + 1, ':snapshot': row.snapshot, ':now': now(),
        },
      } },
      { ConditionCheck: { ...key('readers/' + row.snapshot), ConditionExpression: 'attribute_not_exists(readers)' } },
    ]);
    if (expired) delete row.snapshot;
  }
  for (const row of rows.values()) {
    if (!/^quota\/[1-9]\d*$/.test(row.pk)) continue;
    for (const dest of row.histories || []) {
      if (historyKey.test(dest) && dest.split('/')[1] === row.pk.slice(6) && !rows.get(dest)?.snapshot) {
        await releaseSlot(catalog, TableName, dest);
      }
    }
  }

  // A single EC2 failure must not strand all the later attempts.
  let failed = false;
  for (const row of rows.values()) {
    if (ATTEMPT_KEY.test(row.pk)) {
      try {
        if (['launching', 'active', 'ended'].includes(row.state)) await forget(row);
        if (['published', 'abandoned'].includes(row.state)
          && historyKey.test(row.destination) && row.destination.split('/')[1] === row.pk.split('/')[1]
          && row.claim && row.disk && launchTime(row.runner_name) !== undefined && !live.has(row.runner_name)) {
          await retire(row);
        }
      } catch {
        failed = true;
        report(row, 'cleanup_failed');
      }
      continue;
    }
    let entries;
    if (row.pk.startsWith('pending/') && historyKey.test(row.pk.slice(8))) entries = 'attempts';
    if (/^quota\/[1-9]\d*$/.test(row.pk)) entries = 'histories';
    if (/^readers\/snap-[a-f0-9]+$/.test(row.pk)) entries = 'readers';
    if (entries && !row[entries] && !row.retiring) {
      await commit([{ Delete: {
        ...key(row.pk), ConditionExpression: 'attribute_not_exists(#entries) AND attribute_not_exists(retiring)',
        ExpressionAttributeNames: { '#entries': entries },
      } }]);
    }
  }
  if (failed) throw new Error('Volume cleanup failed.');
}

module.exports = { listCatalog, sweepCatalog };
