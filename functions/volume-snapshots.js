'use strict';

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
      const tags = snapshot.Tags?.filter((tag) => tag.Key?.toLowerCase() === Key);
      return tags?.length === 1 && tags[0].Key === Key && tags[0].Value === Value;
    });
}

// Only a complete, unambiguous listing can establish the result of an
// interrupted CreateSnapshot. Distinguish no result from a conflict.
async function findClaim(env, ec2, row) {
  let snapshot, NextToken;
  do {
    const page = await ec2.describeSnapshots({
      OwnerIds: ['self'], Filters: [{ Name: 'tag:ci-runner:claim', Values: [row.claim] }], NextToken,
    });
    if (!Array.isArray(page?.Snapshots)) return;
    for (const found of page.Snapshots) {
      if (snapshot || !ownedSnapshot(env, row, found)) return;
      snapshot = found;
    }
    NextToken = page.NextToken;
  } while (NextToken);
  return { snapshot };
}

module.exports = { snapshotTags, ownedSnapshot, findClaim };
