'use strict';

const { createHandler } = require('../functions/sweeper.js');

// The same disks, snapshots, claims and tasks used by the job. A stopped
// task no longer owns its private copy.
function volumeSweep(broker, now, disks = new Map()) {
  const { env, catalog, ecs } = broker.deps;
  const logs = [];
  const ec2 = {
    ...broker.ec2,
    describe: async () => [],
    describeVolumes: async () => ({ Volumes: structuredClone([...disks.values()]) }),
    deleteVolume: async ({ VolumeId }) => disks.delete(VolumeId),
    async deleteSnapshot({ SnapshotId }) {
      const i = broker.snapshots.findIndex((s) => s.SnapshotId === SnapshotId);
      if (i < 0) throw Object.assign(new Error('gone'), { name: 'InvalidSnapshot.NotFound' });
      broker.snapshots.splice(i, 1);
    },
  };
  const sweep = createHandler({
    env: { ...env, CLUSTER: 'ci-runner' }, catalog, now, ec2, ecs,
    secret: { get: async () => ({}) },
    cloudformation: { describeStacks: async () => ({ Stacks: [] }) },
    log: (line) => { if (line.startsWith('{')) logs.push(JSON.parse(line)); },
  });
  return { sweep, logs, ec2 };
}

module.exports = { volumeSweep };
