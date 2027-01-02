'use strict';
// Continue a volumeJob launch with the GitHub token its job could request.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { claims, sign, JWKS_URL, fakeFetch } = require('./oidc.js');
const { createHandler } = require('../functions/volume-broker.js');
const { attemptKey } = require('../functions/volumes.js');

// Deleting an older snapshot must never recycle another snapshot's ID.
const sequences = new WeakMap();

function volumeBroker(t, { snapshots = [], diskId = 'vol-0123456789abcdef0' } = {}) {
  const { assignment, secret, now, github, catalog, ecs } = t;
  const env = {
    STACK_NAME: 'ci-runner', GITHUB_ORG_ID: '11018406', ACCOUNT_ID: '123456789012',
    VOLUME_TABLE: 'ci-runner-volumes', VOLUME_SAVES: 'enabled',
  };
  const request = (over) => {
    const seconds = Math.floor(now() / 1000);
    const { repository, repository_id, run_id, run_attempt, check_run_id, sha, ref, event_name } = assignment;
    return { token: sign(claims({
      repository, repository_id, run_id, run_attempt, check_run_id, sha, ref, event_name,
      iat: seconds - 10, nbf: seconds - 10, exp: seconds + 290, aud: 'ci-runner-volumes', ...over,
    })) };
  };
  const attempt = attemptKey(assignment);
  const task = [...ecs.tasks.values()].at(-1);
  const { name, managedEBSVolume: volume } = ecs.requests.at(-1).volumeConfigurations[0];
  const disk = {
    VolumeId: diskId, State: 'in-use', Encrypted: volume.encrypted, Size: volume.sizeInGiB,
    Tags: volume.tagSpecifications[0].tags.map(({ key, value }) => ({ Key: key, Value: value })),
  };
  task.attachments = [{
    type: 'AmazonElasticBlockStorage', status: 'ATTACHED',
    details: [{ name: 'volumeName', value: name }, { name: 'volumeId', value: disk.VolumeId }],
  }];
  const ec2 = {
    async describeSnapshots({ OwnerIds, Filters = [], SnapshotIds }) {
      assert.deepEqual(OwnerIds, ['self']);
      const found = snapshots.filter((s) => s.OwnerId === env.ACCOUNT_ID && (!SnapshotIds || SnapshotIds.includes(s.SnapshotId))
        && Filters.every(({ Name, Values }) =>
          s.Tags.some(({ Key, Value }) => Name === 'tag:' + Key && Values.includes(Value))));
      return { Snapshots: structuredClone(found) };
    },
    async createSnapshot({ VolumeId, TagSpecifications }) {
      assert.equal(VolumeId, disk.VolumeId);
      assert.equal(TagSpecifications[0].ResourceType, 'snapshot');
      const id = (sequences.get(snapshots) ?? snapshots.length) + 1;
      sequences.set(snapshots, id);
      const snapshot = {
        SnapshotId: 'snap-' + id, VolumeId, Encrypted: disk.Encrypted, VolumeSize: disk.Size,
        State: 'pending', OwnerId: env.ACCOUNT_ID, Tags: TagSpecifications[0].Tags,
      };
      snapshots.push(snapshot);
      return structuredClone(snapshot);
    },
    async describeVolumes({ VolumeIds }) {
      return { Volumes: VolumeIds.includes(disk.VolumeId) ? [structuredClone(disk)] : [] };
    },
  };
  const keys = fakeFetch();
  const logs = [];
  const deps = {
    sleep: () => new Promise((resolve) => setImmediate(resolve)), randomUUID, secret, now, env, catalog, ecs, ec2, log: (line) => logs.push(JSON.parse(line)),
    fetch: (url, init) => url === JWKS_URL ? keys(url) : github.fetch(url, init),
  };
  return { snapshots, attempt, task, disk, ec2, deps, logs, request, handler: createHandler(deps) };
}

// Both writes now use transactions. Identify the cut by its observable
// effect on the launch, so a retry exercises the same failure.
function saveOperation(name, input) {
  if (name !== 'transactWrite') return name;
  const values = input.TransactItems[0].Update?.ExpressionAttributeValues;
  return values?.[':active'] ? 'claim' : values?.[':pending'] ? 'receipt' : name;
}

module.exports = { volumeBroker, saveOperation };
