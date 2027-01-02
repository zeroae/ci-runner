'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { volumeJob, fakeCatalog } = require('./volume-job.js');
const { volumeBroker } = require('./volume-save.js');
const { volumeSweep } = require('./volume-sweep.js');
const { createHandler } = require('../functions/volume-publisher.js');

const week = 7 * 86400e3;
const quota = 'quota/123';

function lifecycle() {
  const catalog = fakeCatalog();
  const snapshots = [];
  const disks = new Map();
  const jobs = new Map();
  let now = Date.parse('2027-01-01T12:00:00Z');
  const clock = () => now;
  async function launch(writer = true, options = {}, configure = () => {}) {
    const n = jobs.size;
    const t = volumeJob({ writer, catalog, job: 555 + n, check: 987 + n, runner: 77 + n, start: now, ...options });
    for (const s of snapshots) t.ec2.snapshots.set(s.SnapshotId, s);
    jobs.set('/repos/zeroae/app/actions/jobs/' + (555 + n), t.github);
    configure(t);
    await t.launch();
    const b = volumeBroker(t, { snapshots, diskId: 'vol-' + (n + 1) });
    disks.set(b.disk.VolumeId, { ...b.disk, CreateTime: new Date(t.now()) });
    const { fetch } = b.deps;
    const publish = createHandler({
      ...b.deps, now: clock,
      fetch: (url, init) => (jobs.get(new URL(url).pathname)?.fetch || fetch)(url, init),
    });
    const save = () => b.handler(b.request());
    const row = () => catalog.items.get(b.attempt);
    const { destination } = row();
    const head = () => catalog.items.get(destination);
    const stop = (interrupted = false) => {
      t.ecs.tasks.clear();
      if (interrupted) Object.assign(disks.get(b.disk.VolumeId), { State: 'available', Attachments: [] });
      else if (t.ecs.requests.at(-1).volumeConfigurations[0].managedEBSVolume.terminationPolicy.deleteOnTermination) {
        disks.delete(b.disk.VolumeId);
      }
    };
    const finish = async (conclusion = 'success') => {
      Object.assign(t.github.job, { status: 'completed', conclusion });
      stop();
      for (const s of snapshots) if (s.VolumeId === b.disk.VolumeId) s.State = 'completed';
      await publish();
    };
    return { job: t, attempt: b.attempt, outcomes: b.logs, deps: b.deps, setTime: t.setTime, row, head, destination, publish, save, finish, stop,
      ...volumeSweep(b, clock, disks) };
  }
  return { launch, catalog, snapshots, disks, advance: (ms) => { now += ms; } };
}

test('a pause after the first push drains pending and uncertain saves, then resumes from the surviving generation', async () => {
  const { launch, advance, snapshots, catalog } = lifecycle();
  const x64 = await launch();
  const arm = await launch(true, { arch: 'arm64' });
  const receipt = await x64.save();
  assert.equal(receipt.state, 'pending');
  // EC2 accepted the other request, but the reply was lost before the
  // snapshot became visible. The broker must never repeat the creation.
  const { createSnapshot, describeSnapshots } = arm.deps.ec2;
  arm.deps.ec2.createSnapshot = async (input) => {
    await createSnapshot(input);
    throw new Error('lost response');
  };
  arm.deps.ec2.describeSnapshots = async () => ({ Snapshots: [] });
  assert.deepEqual(await arm.save(), { error: 'uncertain' });
  const claim = arm.row().claim;

  x64.deps.env.VOLUME_SAVES = arm.deps.env.VOLUME_SAVES = 'paused';
  assert.deepEqual(await x64.save(), receipt);
  arm.deps.ec2.describeSnapshots = describeSnapshots;
  assert.deepEqual(await arm.save(), { state: 'pending', receipt: claim });
  assert.equal(snapshots.length, 2);
  await x64.finish();
  await arm.finish('cancelled');
  await x64.sweep();
  assert.deepEqual(snapshots.map((s) => s.SnapshotId), ['snap-1']);
  assert.equal(arm.head(), undefined);
  assert.equal(x64.head().generation, 1);
  assert.deepEqual(catalog.items.get(quota).histories, new Set([x64.destination]));

  const job = await launch();
  assert.equal(job.row().source.snapshot, 'snap-1');
  const before = structuredClone(catalog.items);
  for (const mode of ['paused', undefined]) {
    job.deps.env.VOLUME_SAVES = mode;
    assert.deepEqual(await job.save(), { error: 'paused' });
    assert.deepEqual(catalog.items, before);
    assert.equal(snapshots.length, 1);
  }
  await job.finish();
  const resumed = await launch();
  assert.equal(resumed.row().source.snapshot, 'snap-1');
  assert.equal((await resumed.save()).state, 'pending');
  await resumed.finish();
  assert.equal(resumed.head().generation, 2);
  advance(week);
  await resumed.sweep();
  await resumed.sweep();
  assert.deepEqual(snapshots, []);
  assert.deepEqual([...catalog.items.values()], [{ pk: x64.destination, generation: 3 }]);
});

test('expiry fences late writers from both the empty and published generations through recreation', async () => {
  const { launch, advance, catalog } = lifecycle();
  const empty = await launch();
  const first = await launch();
  await first.save();
  await first.finish();
  const old = await launch();
  assert.equal(old.row().generation, 1);
  advance(week + 60000);
  for (const t of [old, empty]) {
    t.setTime(first.head().expiresAt - 1000);
    assert.equal((await t.save()).state, 'pending');
  }
  await first.sweep();
  assert.equal(first.head()?.snapshot, undefined);
  assert.deepEqual(catalog.items.get(quota).histories, new Set([first.destination]));
  await empty.finish();
  assert.equal(empty.row().state, 'abandoned');
  assert.equal(empty.outcomes.find((l) => l.attempt === empty.attempt && l.state === 'abandoned').reason, 'superseded');
  assert.equal(first.head()?.snapshot, undefined);
  const fresh = await launch();
  assert.equal(fresh.row().source, null);
  await fresh.save();
  await fresh.finish();
  const winner = structuredClone(fresh.head());
  assert.ok(winner.generation > 1);

  await old.finish();
  assert.equal(old.row().state, 'abandoned');
  assert.equal(old.outcomes.find((l) => l.attempt === old.attempt && l.state === 'abandoned').reason, 'superseded');
  assert.deepEqual(first.head(), winner);
});

test('only the winner survives replacement, cancellation and failure, then expiry leaves just the generation fence', async () => {
  const { launch, advance, catalog, snapshots, disks } = lifecycle();
  const first = await launch();
  const receipt = await first.save();
  await first.finish();
  for (const conclusion of ['failure', 'cancelled', 'success']) {
    const t = await launch();
    assert.equal(t.row().source.snapshot, first.head().snapshot);
    assert.equal((await t.save()).state, 'pending');
    await t.finish(conclusion);
  }
  assert.equal(first.head().snapshot, 'snap-4');
  assert.equal(disks.size, 0);
  await first.sweep();
  assert.deepEqual(snapshots.map((s) => s.SnapshotId), ['snap-4']);
  assert.ok(first.logs.some((l) => l.attempt === first.attempt && l.state === 'retired'));
  assert.ok(first.logs.every((l) => !JSON.stringify(l).includes(receipt.receipt)));
  assert.deepEqual([...catalog.items.keys()].sort(), ['attempt/123/444/2/990', first.destination, quota]);
  advance(week);
  await first.sweep();
  await first.sweep();
  assert.deepEqual(snapshots, []);
  assert.deepEqual([...catalog.items.values()], [{ pk: first.destination, generation: 3 }]);
});

test('an interrupted creation stays recoverable until abandonment and a complete ownership check', async () => {
  const { launch, advance, snapshots, catalog, disks } = lifecycle();
  const job = await launch();
  const { createSnapshot } = job.deps.ec2;
  const { describeSnapshots } = job.ec2;
  job.deps.ec2.createSnapshot = async (input) => {
    await createSnapshot(input);
    throw new Error('lost private response');
  };
  job.deps.ec2.describeSnapshots = async () => ({ Snapshots: [] });
  assert.equal((await job.save()).error, 'uncertain');
  job.stop(true);
  await job.sweep();
  assert.equal(disks.size, 1);
  assert.equal(job.row().state, 'claiming');
  assert.equal(snapshots.length, 1);
  advance(31 * 60e3);
  await job.publish();
  assert.equal(job.row().state, 'abandoned');
  assert.equal(job.row().snapshot, undefined);
  const [snapshot] = snapshots;
  job.ec2.describeSnapshots = async ({ NextToken }) => NextToken
    ? { Snapshots: [{ ...snapshot, SnapshotId: 'snap-2' }] } : { Snapshots: [snapshot], NextToken: 'more' };
  await job.sweep();
  assert.equal(snapshots.length, 1);
  assert.equal(disks.size, 0);
  job.ec2.describeSnapshots = async ({ NextToken }) => {
    if (NextToken) throw new Error('ghs_private');
    return { Snapshots: [snapshot], NextToken: 'more' };
  };
  await assert.rejects(job.sweep(), /Could not clean/);
  assert.equal(snapshots.length, 1);
  job.ec2.describeSnapshots = describeSnapshots;
  await job.sweep();
  assert.deepEqual(snapshots, []);
  assert.equal(catalog.items.size, 0);
});

test('interrupted launches and abandoned claims without snapshots need quiet task evidence and a grace period', async () => {
  const { launch, advance, catalog } = lifecycle();
  const job = await launch();
  const other = await launch(false);
  job.deps.ec2.createSnapshot = async () => { throw new Error('offline'); };
  await job.save();
  job.stop();
  other.stop();
  advance(31 * 60e3);
  await job.publish();
  await job.sweep();
  assert.equal(job.row().state, 'abandoned');
  assert.equal(other.row().state, 'active');
  advance(2 * 3600e3);
  job.deps.ecs.listTasks = async ({ startedBy }) => ({ taskArns: startedBy ? ['late'] : [] });
  await job.sweep();
  assert.ok(job.row() && other.row());
  job.deps.ecs.listTasks = async () => ({ taskArns: [] });
  await job.sweep();
  assert.deepEqual([...catalog.items.keys()], []);
});

test('a pause, publication and sweep during capacity retry preserve the selected disk until takeover or cancellation', async () => {
  for (const cancel of [false, true]) {
    const { launch, catalog, snapshots, advance } = lifecycle();
    const first = await launch();
    await first.save();
    await first.finish();
    const replacement = await launch();
    await replacement.save();
    const late = await launch();
    const reader = volumeJob({ catalog, job: 888, check: 888, runner: 888 });
    reader.ec2.snapshots.set('snap-1', snapshots[0]);
    const { runTask } = reader.ecs;
    const requests = [];
    const guard = 'readers/snap-1';
    let during, nextExpiry, skipped;
    reader.ecs.runTask = async (i) => {
      requests.push(i.volumeConfigurations[0].managedEBSVolume.snapshotId);
      if (requests.length > 1) return runTask(i);
      late.deps.env.VOLUME_SAVES = 'paused';
      skipped = await late.save();
      await late.finish();
      await replacement.finish();
      nextExpiry = first.head().expiresAt;
      await first.sweep();
      during = [first.head().snapshot, snapshots.map((s) => s.SnapshotId), catalog.items.get(guard)?.readers?.size];
      if (cancel) Object.assign(reader.github.job, { status: 'completed', conclusion: 'cancelled' });
      return { tasks: [], failures: [{ reason: 'Capacity is unavailable at this time' }] };
    };
    await reader.launch();
    assert.deepEqual(skipped, { error: 'paused' });
    assert.deepEqual(during, ['snap-2', ['snap-1', 'snap-2'], 1]);
    assert.deepEqual(requests, cancel ? ['snap-1'] : ['snap-1', 'snap-1']);
    assert.equal(reader.logs.find((l) => l.handoff)?.handoff, cancel ? 'cancelled' : 'taken over');
    assert.equal(catalog.items.get(guard)?.readers, undefined);
    assert.equal(first.head().expiresAt, nextExpiry);
    advance(3 * 3600e3);
    await first.sweep();
    assert.deepEqual(snapshots.map((s) => s.SnapshotId), ['snap-2']);
    assert.deepEqual([...catalog.items.keys()].sort(), [replacement.attempt, first.destination, quota]);
    assert.equal((await launch(false)).row().source.snapshot, 'snap-2');
  }
});

test('a reader selected just before expiry can finish and refresh its own generation', async () => {
  const { launch, catalog, snapshots, advance } = lifecycle();
  const first = await launch();
  await first.save();
  await first.finish();
  const before = first.head().expiresAt;
  const reader = volumeJob({ catalog, job: 899, check: 899, runner: 899, start: before - 10000 });
  reader.ec2.snapshots.set('snap-1', snapshots[0]);
  const { runTask } = reader.ecs;
  reader.ecs.runTask = async (input) => {
    advance(week + 1000);
    reader.setTime(before + 1000);
    await first.sweep();
    return runTask(input);
  };
  await reader.launch();
  assert.equal(reader.logs.find((l) => l.handoff)?.handoff, 'taken over');
  await first.sweep();
  assert.ok(first.head().expiresAt > before);
  assert.equal(first.head().snapshot, 'snap-1');
  assert.equal(snapshots.length, 1);
});

test('a replacement published after the scan survives a stale expiry request', async () => {
  const { launch, catalog, snapshots, advance } = lifecycle();
  const first = await launch();
  await first.save();
  await first.finish();
  advance(week);
  const next = await launch();
  assert.equal(next.row().source, null);
  await next.save();
  const { transactWrite } = catalog;
  catalog.transactWrite = async (input) => {
    if (input.TransactItems[0].Update?.Key.pk === first.destination) {
      catalog.transactWrite = transactWrite;
      await next.finish();
    }
    return transactWrite(input);
  };
  await first.sweep();
  await first.sweep();
  assert.equal(first.head().snapshot, 'snap-2');
  assert.deepEqual(snapshots.map((s) => s.SnapshotId), ['snap-2']);
});

test('lost replies before and after each retirement write and EC2 deletion are retryable', async () => {
  for (const stage of ['retiring', 'deleting', 'clearing']) for (const after of [false, true]) {
    const { launch, catalog, snapshots } = lifecycle();
    const job = await launch();
    await job.save();
    await job.finish('failure');
    const { transactWrite } = catalog;
    const { deleteSnapshot, describeSnapshots } = job.ec2;
    const cut = async (action) => {
      if (after) await action();
      throw new Error('lost ghs_private');
    };
    catalog.transactWrite = async (input) => {
      const first = input.TransactItems[0];
      if ((stage === 'retiring' && first.ConditionCheck?.Key.pk === job.attempt)
        || (stage === 'clearing' && first.Delete?.Key.pk === job.attempt)) return cut(() => transactWrite(input));
      return transactWrite(input);
    };
    job.ec2.deleteSnapshot = (input) => stage === 'deleting' ? cut(() => deleteSnapshot(input)) : deleteSnapshot(input);
    await assert.rejects(job.sweep(), /Could not clean/);
    assert.equal(snapshots.length, Number(stage === 'retiring' || (stage === 'deleting' && !after)));
    catalog.transactWrite = transactWrite;
    job.ec2.deleteSnapshot = deleteSnapshot;
    job.ec2.describeSnapshots = async (i) => {
      if (snapshots.length) return describeSnapshots(i);
      throw Object.assign(new Error('gone'), { name: 'InvalidSnapshot.NotFound' });
    };
    await job.sweep();
    await job.sweep();
    assert.equal(snapshots.length, 0, stage);
    assert.deepEqual([...catalog.items.keys()], [], stage);
    assert.doesNotMatch(JSON.stringify(job.logs), /ghs_|zeroae|eyJ|raw-assignment/);
  }
});

test('ownership must be exact and a partial catalog or uncertain task cannot authorize deletion', async () => {
  const { launch, catalog, snapshots } = lifecycle();
  const job = await launch();
  await job.save();
  await job.finish('cancelled');
  const [original] = snapshots;
  const { describeSnapshots } = job.ec2;
  for (const bad of [
    { OwnerId: 'other' }, { Encrypted: false }, { VolumeId: 'vol-other' }, { SnapshotId: 'snap-999' },
    ...original.Tags.map((tag) => ({ Tags: original.Tags.map((t) => t === tag ? { ...t, Value: 'other' } : t) })),
    { Tags: [...original.Tags, { Key: 'CI-RUNNER:stack', Value: 'other' }] },
  ]) {
    job.ec2.describeSnapshots = async () => ({ Snapshots: [{ ...original, ...bad }] });
    await job.sweep();
    assert.equal(snapshots.length, 1);
  }
  job.ec2.describeSnapshots = async () => ({ Snapshots: [original], NextToken: 'more' });
  await job.sweep();
  job.ec2.describeSnapshots = describeSnapshots;
  const { scan } = catalog;
  catalog.scan = async (i) => {
    if (i.ExclusiveStartKey) throw new Error('ghs_private');
    return { ...await scan(i), LastEvaluatedKey: { pk: job.attempt } };
  };
  await assert.rejects(job.sweep(), /Cannot list/);
  catalog.scan = scan;
  const { ecs } = job.deps;
  ecs.listTasks = async () => ({ taskArns: ['task'] });
  ecs.describeTasks = async () => ({ tasks: [{ taskArn: 'task', lastStatus: 'RUNNING', tags: [] }] });
  await job.sweep();
  assert.deepEqual(snapshots, [original]);
  ecs.describeTasks = async () => ({ tasks: [], failures: [{ reason: 'MISSING' }] });
  await assert.rejects(job.sweep(), /incomplete DescribeTasks/);
  assert.deepEqual(snapshots, [original]);
  ecs.listTasks = async () => ({ taskArns: [] });
  job.ec2.deleteSnapshot = async () => {
    snapshots.pop();
    throw Object.assign(new Error('gone'), { name: 'InvalidSnapshot.NotFound' });
  };
  await job.sweep();
  assert.deepEqual(snapshots, []);
  assert.equal(catalog.items.size, 0);
});

test('a reader arriving after discovery or a newly published pointer blocks retirement in the transaction', async () => {
  for (const race of ['reader', 'publication']) {
    const { launch, catalog, snapshots } = lifecycle();
    const job = await launch();
    await job.save();
    await job.finish('failure');
    const { transactWrite } = catalog;
    const guard = 'readers/snap-1';
    catalog.transactWrite = async (i) => {
      if (i.TransactItems[0].ConditionCheck?.Key.pk === job.attempt) {
        catalog.transactWrite = transactWrite;
        if (race === 'reader') catalog.items.set(guard, { pk: guard, readers: new Set(['busy']) });
        else catalog.items.set(job.destination, { pk: job.destination, snapshot: 'snap-1' });
      }
      return transactWrite(i);
    };
    await job.sweep();
    assert.equal(snapshots.length, 1);
    assert.equal(catalog.items.get(guard)?.retiring, undefined);
    assert.equal(job.row().state, 'abandoned');
  }
});

test('after a lost quota release the sweeper cannot free the place from under a new claim', async () => {
  for (const race of ['new claim', 'no claim']) {
    const { launch, catalog } = lifecycle();
    const failed = await launch();
    await failed.save();
    const { transactWrite } = catalog;
    catalog.transactWrite = async (i) => {
      if (i.TransactItems[0].ConditionCheck?.Key.pk === failed.destination) throw new Error('lost with ghs_private');
      return transactWrite(i);
    };
    await failed.finish('failure');
    assert.equal(failed.row().state, 'abandoned');
    assert.deepEqual(catalog.items.get(quota).histories, new Set([failed.destination]));
    const fresh = await launch();
    catalog.transactWrite = async (i) => {
      if (race === 'new claim' && i.TransactItems[0].ConditionCheck?.Key.pk === fresh.destination) {
        catalog.transactWrite = transactWrite;
        await fresh.save();
      }
      return transactWrite(i);
    };
    await failed.sweep();
    if (race === 'new claim') {
      assert.equal(fresh.row().state, 'pending');
      assert.deepEqual(catalog.items.get(quota).histories, new Set([fresh.destination]));
      await fresh.finish();
      assert.equal(fresh.head().snapshot, fresh.row().snapshot);
    } else {
      assert.equal(catalog.items.get(quota)?.histories, undefined);
    }
  }
});

test('a failed deletion is reported by attempt and leaves other abandoned snapshots reclaimable', async () => {
  const { launch, snapshots, catalog } = lifecycle();
  const a = await launch();
  const b = await launch();
  for (const job of [a, b]) {
    await job.save();
    await job.finish('failure');
  }
  const { deleteSnapshot } = a.ec2;
  a.ec2.deleteSnapshot = (i) => {
    if (i.SnapshotId === 'snap-1') return Promise.reject(new Error('ghs_private'));
    return deleteSnapshot(i);
  };
  await assert.rejects(a.sweep(), /Could not clean/);
  assert.deepEqual(snapshots.map((s) => s.SnapshotId), ['snap-1']);
  assert.ok(a.logs.some((l) => l.attempt === a.attempt && l.state === 'cleanup_failed'));
  assert.ok(a.logs.some((l) => l.attempt === b.attempt && l.state === 'retired'));
  assert.doesNotMatch(JSON.stringify(a.logs), /ghs_private/);
  a.ec2.deleteSnapshot = deleteSnapshot;
  await a.sweep();
  assert.deepEqual(snapshots, []);
  assert.equal(catalog.items.size, 0);
});

test('a missing snapshot list defers an abandoned claim until a complete lookup', async () => {
  for (const created of [true, false]) {
    const { launch, snapshots, advance } = lifecycle();
    const job = await launch();
    const { createSnapshot } = job.deps.ec2;
    job.deps.ec2.createSnapshot = async (input) => {
      if (created) await createSnapshot(input);
      throw new Error('unknown outcome');
    };
    job.deps.ec2.describeSnapshots = async () => ({});
    assert.deepEqual(await job.save(), { error: 'uncertain' });
    assert.deepEqual(await job.save(), { error: 'uncertain' });
    job.stop();
    advance(3 * 3600e3);
    await job.publish();
    const { describeSnapshots } = job.ec2;
    job.ec2.describeSnapshots = async () => ({});
    await job.sweep();
    assert.equal(job.row().state, 'abandoned');
    assert.equal(snapshots.length, Number(created));
    assert.equal(job.logs.at(-1).state, 'deferred');
    job.ec2.describeSnapshots = describeSnapshots;
    await job.sweep();
    assert.equal(job.row(), undefined);
    assert.deepEqual(snapshots, []);
  }
});

test('an uncertain source lets a writer build cold but cannot replace a larger published disk', async () => {
  const { launch, snapshots, advance, catalog } = lifecycle();
  const first = await launch(true, {}, (t) => { t.marker.env = { SIZE: '100' }; });
  await first.save();
  await first.finish();
  const original = structuredClone(first.head());
  assert.equal(original.sizeInGiB, 100);
  for (const reason of ['throttle', 'incomplete', 'selection exhausted', 'missing']) {
    const { transactWrite } = catalog;
    const writer = await launch(true, {}, (t) => {
      if (reason === 'throttle') t.ec2.describeSnapshots = async () => { throw new Error('private sdk details'); };
      if (reason === 'incomplete') t.ec2.describeSnapshots = async () => ({});
      if (reason === 'selection exhausted') catalog.transactWrite = async () => {
        throw Object.assign(new Error(), { name: 'TransactionCanceledException' });
      };
      if (reason === 'missing') {
        snapshots.pop();
        t.ec2.snapshots.clear();
      }
    });
    catalog.transactWrite = transactWrite;
    const { job } = writer;
    const handoff = job.logs.find((l) => l.handoff);
    assert.equal(handoff.handoff, 'taken over');
    assert.doesNotMatch(JSON.stringify(job.logs), /private sdk details|raw-assignment|ghs_/);
    assert.equal(job.ecs.requests[0].volumeConfigurations[0].managedEBSVolume.sizeInGiB, 50);
    const plan = require('./volume-worker.js').bootstrap(job).workspace;
    assert.equal(plan.restore, false);
    const result = await writer.save();
    await writer.finish();
    advance(3 * 3600e3);
    await writer.sweep();
    if (reason === 'missing') {
      assert.equal(handoff.volumeSaveSkipped, undefined);
      assert.equal(result.state, 'pending');
      assert.equal(writer.head().sizeInGiB, 50);
      assert.equal(writer.head().generation, 2);
    } else {
      assert.equal(handoff.attempt, writer.attempt);
      assert.equal(handoff.job_id, job.github.job.id);
      assert.equal(handoff.volumeSaveSkipped, reason === 'selection exhausted' ? 'selection_exhausted' : 'snapshot_unverified');
      assert.deepEqual(writer.head(), original, reason);
      assert.equal(plan.save, false);
      assert.deepEqual(result, { error: 'ineligible' });
      assert.deepEqual(snapshots.map((s) => s.SnapshotId), [original.snapshot]);
    }
  }
});

test('a delayed restore refresh cannot roll back a newer expiry or revive a replaced publication', async () => {
  for (const changed of ['newer expiry', 'published', 'expired']) {
    const { launch, catalog, advance, snapshots } = lifecycle();
    const first = await launch();
    await first.save();
    await first.finish();
    advance(86400e3);
    const { update } = catalog;
    catalog.update = async () => { throw new Error('unavailable'); };
    const reader = await launch(false);
    reader.stop();
    catalog.update = update;
    const guard = 'readers/snap-1';
    assert.ok(catalog.items.get(guard).expiresAt > first.head().expiresAt);
    advance(3 * 3600e3);
    if (changed === 'newer expiry') {
      const next = await launch(false);
      next.stop();
    } else if (changed === 'published') {
      const next = await launch();
      await next.save();
      await next.finish();
    } else {
      advance(week);
    }
    const latest = structuredClone(first.head());
    await first.sweep();
    await first.sweep();
    assert.equal(catalog.items.has(guard), false);
    if (changed === 'expired') {
      assert.deepEqual(first.head(), { pk: first.destination, generation: 2 });
      assert.deepEqual(snapshots, []);
    } else {
      assert.deepEqual(first.head(), latest);
      assert.deepEqual(snapshots.map((s) => s.SnapshotId), [latest.snapshot]);
    }
  }
});

async function recordedRestore(untilExpiry = 60000) {
  const fixture = lifecycle();
  const { launch, catalog, advance } = fixture;
  const first = await launch(true, {}, (t) => { t.marker.env = { SIZE: '100' }; });
  await first.save();
  await first.finish();
  const before = first.head().expiresAt;
  advance(week - untilExpiry);
  const { update } = catalog;
  catalog.update = async () => { throw new Error('history unavailable'); };
  const reader = await launch(false);
  reader.stop();
  catalog.update = update;
  assert.equal(first.head().expiresAt, before);
  assert.ok(catalog.items.get('readers/snap-1').expiresAt > before);
  advance(61000);
  return { ...fixture, first };
}

test('a writer before the next sweep inherits a confirmed restore even after the old expiry', async () => {
  const { launch, catalog, advance, snapshots, disks, first } = await recordedRestore();
  const next = await launch();
  const disk = next.job.ecs.requests[0].volumeConfigurations[0].managedEBSVolume;
  assert.deepEqual([disk.snapshotId, disk.sizeInGiB], ['snap-1', 100]);
  assert.equal(next.row().source.generation, 1);
  assert.equal((await next.save()).state, 'pending');
  await first.sweep();
  await next.finish();
  assert.deepEqual([first.head().generation, first.head().snapshot, first.head().sizeInGiB], [2, 'snap-2', 100]);
  advance(3 * 3600e3);
  await first.sweep();
  await first.sweep();
  assert.deepEqual(snapshots.map((s) => s.SnapshotId), ['snap-2']);
  assert.deepEqual([...catalog.items.keys()].sort(), [next.attempt, first.destination, quota]);
  assert.equal(disks.size, 0);
});

test('a writer crossing the old expiry during selection inherits the recorded restore', async () => {
  const { launch, first } = await recordedRestore(65000);
  const expiry = first.head().expiresAt;
  const next = await launch(true, { ticking: true }, (t) => {
    // Finish assignment verification one millisecond before expiry.
    const { fetch } = t.github;
    t.github.fetch = async (url, init) => {
      const reply = await fetch(url, init);
      if (url.endsWith('/attempts/2')) t.setTime(expiry - 1);
      return reply;
    };
  });
  const disk = next.job.ecs.requests[0].volumeConfigurations[0].managedEBSVolume;
  assert.deepEqual([disk.snapshotId, disk.sizeInGiB], ['snap-1', 100]);
  assert.equal((await next.save()).state, 'pending');
});

test('a cold receipt loses to a restore confirmed between observing expiry and publication', async () => {
  for (const refresh of ['direct', 'recorded', 'swept']) {
    const { launch, catalog, advance, snapshots, disks } = lifecycle();
    const first = await launch(true, {}, (t) => { t.marker.env = { SIZE: '100' }; });
    await first.save();
    await first.finish();
    const before = first.head().expiresAt;
    advance(week - 60000);
    let cold;
    const { update } = catalog;
    const reader = await launch(false, {}, (t) => {
      const { runTask } = t.ecs;
      t.ecs.runTask = async (input) => {
        advance(61000);
        t.setTime(before + 1000);
        cold = await launch();
        if (refresh !== 'direct') catalog.update = async () => { throw new Error('offline'); };
        return runTask(input);
      };
    });
    catalog.update = update;
    reader.stop();
    assert.equal(reader.row().source.snapshot, 'snap-1');
    assert.equal(cold.row().source, null);
    assert.equal((await cold.save()).state, 'pending');
    assert.equal(snapshots.at(-1).VolumeSize, 50);
    if (refresh === 'swept') await first.sweep();
    await cold.finish();
    assert.equal(first.head().snapshot, 'snap-1', refresh);
    assert.equal(cold.row().state, 'abandoned');
    advance(3 * 3600e3);
    await first.sweep();
    await first.sweep();
    assert.equal(first.head().expiresAt, Date.parse(reader.job.github.job.steps[0].started_at) + week);
    assert.deepEqual(snapshots.map((s) => s.SnapshotId), ['snap-1']);
    assert.deepEqual([...catalog.items.keys()].sort(), [first.attempt, first.destination, quota]);
    assert.equal(disks.size, 0);
  }
});

test('a sweep can apply a restore and remove its guard during the next selection', async () => {
  const { launch, catalog, advance, first } = await recordedRestore();
  advance(3 * 3600e3);
  const { get } = catalog;
  catalog.get = async (input) => {
    const row = await get(input);
    if (input.Key.pk === first.destination) {
      catalog.get = get;
      await first.sweep();
      await first.sweep();
    }
    return row;
  };
  const reader = await launch(false);
  assert.equal(reader.row().source?.snapshot, 'snap-1');
  assert.equal(reader.row().save, false);
  assert.equal(catalog.items.get('readers/snap-1').expiresAt, undefined);
});

test('an ordinary refresh or publication after the scan can win replay without failing the sweep', async () => {
  for (const publish of [false, true]) {
    const { launch, catalog, advance, first, snapshots } = await recordedRestore(86400e3);
    advance(3 * 3600e3);
    const { scan } = catalog;
    let latest;
    catalog.scan = async (input) => {
      const page = await scan(input);
      if (!page.LastEvaluatedKey) {
        catalog.scan = scan;
        const next = await launch(publish);
        if (publish) await next.save();
        await next.finish();
        latest = structuredClone(next.head());
      }
      return page;
    };
    await first.sweep();
    assert.equal(catalog.items.get('readers/snap-1')?.readers, undefined);
    assert.equal(latest.snapshot, publish ? 'snap-2' : 'snap-1');
    await first.sweep();
    assert.deepEqual(first.head(), latest);
    assert.deepEqual(snapshots.map((s) => s.SnapshotId), [latest.snapshot]);
  }
});

test('an uncertain replay protects its reader while unrelated stale readers are released', async () => {
  for (const code of ['TransactionConflict', undefined]) {
    const { catalog, advance, first } = await recordedRestore();
    const guard = 'readers/snap-1';
    const expiry = catalog.items.get(guard).expiresAt;
    const other = 'readers/snap-2';
    const old = 'ci-runner-20270101120000-999';
    const young = 'ci-runner-20270108145900-998';
    const live = 'ci-runner-20270101120000-997';
    catalog.items.set(other, { pk: other, readers: new Set([old, young, live]) });
    advance(3 * 3600e3);
    first.job.ecs.listTasks = async ({ startedBy }) => ({ taskArns: startedBy?.endsWith('-997') ? ['active'] : [] });
    const { transactWrite } = catalog;
    catalog.transactWrite = async (input) => {
      if (input.TransactItems[0].Update?.ExpressionAttributeValues[':expiry']) {
        throw Object.assign(new Error('private service details'), {
          name: 'TransactionCanceledException', CancellationReasons: code && [{ Code: code }],
        });
      }
      return transactWrite(input);
    };
    await assert.rejects(first.sweep(), /^Error: Could not refresh the restored workspace\.$/);
    assert.equal(catalog.items.get(guard).readers.size, 1);
    assert.deepEqual(catalog.items.get(other).readers, new Set([young, live]));
    assert.ok(first.head().expiresAt < expiry);
    catalog.transactWrite = transactWrite;
    first.job.ecs.listTasks = async () => ({ taskArns: [] });
    advance(3 * 3600e3);
    await first.sweep();
    await first.sweep();
    assert.equal(first.head().expiresAt, expiry);
    assert.equal(catalog.items.has(guard), false);
    assert.equal(catalog.items.has(other), false);
  }
});

test('a missing history in the scan still requires a fenced refresh before reader release', async () => {
  const { catalog, advance, first } = await recordedRestore();
  advance(3 * 3600e3);
  const guard = 'readers/snap-1';
  const expiry = catalog.items.get(guard).expiresAt;
  const { scan } = catalog;
  catalog.scan = async (input) => {
    const page = await scan(input);
    return { ...page, Items: page.Items.filter((row) => row.pk !== first.destination) };
  };
  await first.sweep();
  assert.equal(first.head().expiresAt, expiry);
  assert.equal(catalog.items.get(guard)?.readers, undefined);
  await first.sweep();
  assert.equal(catalog.items.has(guard), false);
  assert.equal(first.head().snapshot, 'snap-1');
});
