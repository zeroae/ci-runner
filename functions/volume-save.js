'use strict';
const { attemptKey, readVolume } = require('./volumes.js');

function isWriter(row, attempt) {
  return row?.pk === attempt && attemptKey(row) === attempt
    && row.eligible === true && row.save === true && row.destination?.startsWith(`history/${row.repository_id}/`)
    && row.event_name === 'push' && row.default_branch && row.ref === 'refs/heads/' + row.default_branch
    && row.task && row.runner_id && row.runner_name && row.family;
}

// The claim freezes the launcher's binding. A pending save changes neither
// the observed generation on the attempt nor the published history.
function snapshotTags(stack, row) {
  return [
    { Key: 'ci-runner:stack', Value: stack }, { Key: 'ci-runner:purpose', Value: 'workspace' },
    { Key: 'ci-runner:runner', Value: row.runner_name }, { Key: 'ci-runner:attempt', Value: row.pk },
    { Key: 'ci-runner:claim', Value: row.claim },
  ];
}

function ownedSnapshot(env, row, snapshot) {
  return snapshot?.SnapshotId && snapshot.VolumeId === row.disk && snapshot.OwnerId === env.ACCOUNT_ID
    && snapshot.Encrypted === true && snapshotTags(env.STACK_NAME, row).every(({ Key, Value }) => {
      const tags = snapshot.Tags?.filter((tag) => tag.Key === Key);
      return tags?.length === 1 && tags[0].Value === Value;
    });
}

function createSaves({ env, catalog, ec2, randomUUID, now, sleep }) {
  const TableName = env.VOLUME_TABLE;

  async function pending(row, snapshot) {
    // A strongly consistent GetItem on either key sees a complete save.
    // ADD keeps competing writers discoverable at the same destination.
    try {
      await catalog.transactWrite({ TransactItems: [
        { Update: {
          TableName, Key: { pk: row.pk },
          UpdateExpression: 'SET #state = :pending, #snapshot = :snapshot',
          ConditionExpression: '#state = :claiming AND #claim = :claim AND attribute_not_exists(#snapshot)',
          ExpressionAttributeNames: { '#state': 'state', '#claim': 'claim', '#snapshot': 'snapshot' },
          ExpressionAttributeValues: { ':claiming': 'claiming', ':claim': row.claim, ':pending': 'pending', ':snapshot': snapshot },
        } },
        { Update: {
          TableName, Key: { pk: 'pending/' + row.destination },
          UpdateExpression: 'ADD #attempts :attempts',
          ExpressionAttributeNames: { '#attempts': 'attempts' },
          ExpressionAttributeValues: { ':attempts': new Set([row.pk]) },
        } },
      ] });
    } catch (e) {
      // The reply may be lost or another reconciler may have won.
      const current = await readVolume(catalog, TableName, row.pk);
      if (current?.state === 'pending' && current.claim === row.claim && current.snapshot === snapshot) return current;
      throw e;
    }
    return { ...row, state: 'pending', snapshot };
  }

  // A crash before the call and a crash after EC2 accepted it can look
  // identical for a while. Absence never authorizes another CreateSnapshot.
  // The independent publisher can keep reconciling after the task is gone.
  async function recover(row) {
    if (row.state !== 'claiming' || !row.claim || !row.disk) return row;
    let snapshot, NextToken;
    do {
      const page = await ec2.describeSnapshots({
        OwnerIds: ['self'], Filters: [{ Name: 'tag:ci-runner:claim', Values: [row.claim] }], NextToken,
      });
      for (const found of page.Snapshots) {
        if (snapshot) return row;
        snapshot = found;
      }
      NextToken = page.NextToken;
    } while (NextToken);
    if (!ownedSnapshot(env, row, snapshot)) return row;
    return pending(row, snapshot.SnapshotId);
  }

  async function follow(row) {
    // Bound the wait for a concurrent creator. A slow or interrupted claim
    // stays discoverable even when the caller can no longer wait.
    for (const delay of [100, 300, 600]) {
      if (row?.state !== 'claiming') break;
      await sleep(delay);
      row = await readVolume(catalog, TableName, row.pk);
    }
    return row && recover(row);
  }

  async function save(row, disk) {
    const claim = randomUUID();
    const started = now();
    try {
      await catalog.update({
        TableName, Key: { pk: row.pk },
        UpdateExpression: 'SET #state = :claiming, #claim = :claim, #disk = :disk, #started = :started',
        ConditionExpression: '#state = :active AND runner_id = :runner AND runner_name = :name AND #revision = :revision AND #task = :task'
          + ' AND #save = :yes AND eligible = :yes AND #destination = :destination AND attribute_not_exists(#claim)',
        ExpressionAttributeNames: {
          '#state': 'state', '#claim': 'claim', '#disk': 'disk', '#started': 'started', '#revision': 'revision',
          '#task': 'task', '#save': 'save', '#destination': 'destination',
        },
        ExpressionAttributeValues: {
          ':active': 'active', ':runner': row.runner_id, ':name': row.runner_name, ':revision': row.revision, ':task': row.task,
          ':yes': true, ':destination': row.destination, ':claiming': 'claiming', ':claim': claim, ':disk': disk, ':started': started,
        },
      });
    } catch (e) {
      const current = await readVolume(catalog, TableName, row.pk);
      if (!current || current.runner_id !== row.runner_id || current.runner_name !== row.runner_name || current.task !== row.task
        || current.revision !== row.revision || current.destination !== row.destination || !current.eligible || !current.save) return;
      if (current.state === 'active') throw e;
      // Only this invocation knows this new UUID and it hasn't called EC2
      // yet. An SDK retry of a committed update fails its own condition.
      if (current.state !== 'claiming' || current.claim !== claim || current.disk !== disk) return follow(current);
    }
    const claimed = { ...row, state: 'claiming', disk, claim, started };
    let created;
    try {
      created = await ec2.createSnapshot({
        VolumeId: disk,
        TagSpecifications: [{ ResourceType: 'snapshot', Tags: snapshotTags(env.STACK_NAME, claimed) }],
      });
    } catch {
      return recover(claimed);
    }
    if (!created?.SnapshotId) return recover(claimed);
    return pending(claimed, created.SnapshotId);
  }
  return { save, follow, recover };
}

module.exports = { createSaves, isWriter, ownedSnapshot };
