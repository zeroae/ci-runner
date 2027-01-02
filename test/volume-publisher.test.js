'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { volumeJob, fakeCatalog } = require('./volume-job.js');
const { volumeBroker, saveOperation } = require('./volume-save.js');
const { createHandler } = require('../functions/volume-publisher.js');

async function writer({ catalog = fakeCatalog(), snapshots = [], jobs = new Map() } = {}) {
  const n = jobs.size;
  const t = volumeJob({ writer: true, catalog, job: 555 + n, check: 987 + n, runner: 77 + n });
  for (const snapshot of snapshots) t.ec2.snapshots.set(snapshot.SnapshotId, snapshot);
  await t.launch();
  const broker = volumeBroker(t, { snapshots, diskId: 'vol-' + String(n + 1).padStart(17, '0') });
  jobs.set('/repos/zeroae/app/actions/jobs/' + (555 + n), t.github);
  const { fetch } = broker.deps;
  broker.deps.fetch = (url, init) => (jobs.get(new URL(url).pathname)?.fetch || fetch)(url, init);
  const { destination } = t.catalog.items.get(broker.attempt);
  const save = () => broker.handler(broker.request());
  const finish = (conclusion = 'success') => Object.assign(t.github.job, { status: 'completed', conclusion });
  const publish = () => createHandler(broker.deps)();
  const head = () => t.catalog.items.get(destination);
  const attempt = () => t.catalog.items.get(broker.attempt);
  const pending = () => t.catalog.items.get('pending/' + destination)?.attempts;
  return { ...t, ...broker, jobs, save, finish, publish, head, attempt, pending };
}

test('a final success and a completed snapshot can arrive in either order', async () => {
  for (const githubFirst of [true, false]) {
    const t = await writer();
    assert.equal((await t.save()).state, 'pending');
    const complete = () => { t.snapshots[0].State = 'completed'; };
    if (githubFirst) t.finish();
    else complete();
    await t.publish();
    assert.equal(t.head(), undefined);
    assert.deepEqual(t.pending(), new Set([t.attempt().pk]));
    if (githubFirst) complete();
    else t.finish();
    await t.publish();
    assert.equal(t.head().snapshot, 'snap-1');
    assert.equal(t.head().generation, 1);
    assert.equal(t.pending(), undefined);
    assert.deepEqual(t.logs.at(-1), { attempt: 'attempt/123/444/2/987', state: 'published', generation: 1 });
  }
});

test('a failed or cancelled writer and a snapshot error are terminal even if later evidence looks successful', async () => {
  for (const failure of ['failure', 'cancelled', 'timed_out', 'snapshot']) {
    const t = await writer();
    const { receipt } = await t.save();
    if (failure === 'snapshot') t.snapshots[0].State = 'error';
    else t.finish(failure);
    await t.publish();
    assert.equal(t.attempt().state, 'abandoned', failure);
    assert.equal(t.attempt().claim, receipt);
    assert.equal(t.attempt().snapshot, 'snap-1');
    assert.equal(t.pending(), undefined);
    assert.deepEqual(t.logs.at(-1), {
      attempt: t.attempt().pk, state: 'abandoned', reason: failure === 'snapshot' ? 'snapshot_error' : 'job_unsuccessful',
    });
    t.finish();
    t.snapshots[0].State = 'completed';
    assert.ok((await t.save()).error);
    await t.publish();
    assert.equal(t.head(), undefined);
    assert.equal(t.snapshots.length, 1);
  }
});

test('only the App-confirmed job and the exact owned, encrypted disk can publish', async () => {
  const t = await writer();
  await t.save();
  t.finish();
  const { job, run, repository } = t.github;
  const [snapshot] = t.snapshots;
  snapshot.State = 'completed';
  for (const [record, changes] of [
    [t.attempt(), { save: false }], [t.attempt(), { eligible: false }], [t.attempt(), { task: null }],
    [t.attempt(), { event_name: 'pull_request_target' }], [t.attempt(), { ref: 'refs/tags/main' }],
    [t.attempt(), { destination: 'history/124/wrong' }], [t.attempt(), { started: undefined }],
    [repository, { id: 124 }], [repository, { visibility: 'internal' }], [repository, { full_name: 'other' }],
    [repository, { private: false }], [repository, { default_branch: 'topic' }],
    [run, { id: 333 }], [run, { run_attempt: 3 }], [run, { event: 'pull_request_target' }],
    [run, { repository: { ...run.repository, id: 124 } }], [run, { head_sha: 'b'.repeat(40) }],
    [job, { id: 999 }], [job, { run_attempt: 1 }], [job, { run_id: 333 }], [job, { runner_id: 78 }],
    [job, { runner_name: 'another-runner' }], [job, { head_sha: 'b'.repeat(40) }], [job, { head_branch: 'other' }],
    [job, { check_run_url: 'https://api.github.com/repos/zeroae/app/check-runs/555' }],
    [job, { status: 'in_progress' }], [job, { conclusion: null }],
    [snapshot, { VolumeId: 'vol-other' }], [snapshot, { Encrypted: false }], [snapshot, { VolumeSize: 0 }],
    [snapshot, { SnapshotId: 'snap-other' }], [snapshot, { OwnerId: 'other' }], [snapshot, { StorageTier: 'archive' }],
    ...snapshot.Tags.map((tag) => [tag, { Value: 'wrong' }]),
    [snapshot, { Tags: [...snapshot.Tags, { Key: 'ci-runner:claim', Value: 'wrong' }] }],
  ]) {
    const original = { ...record };
    Object.assign(record, changes);
    await t.publish();
    assert.equal(t.head(), undefined, JSON.stringify(changes));
    assert.equal(t.attempt().state, 'pending');
    for (const key of Object.keys(changes)) record[key] = original[key];
  }
  await t.publish();
  assert.equal(t.head().snapshot, 'snap-1');
});

test('two first writers and two replacements each yield one winner and one owned loser', async () => {
  const first = await writer();
  const writers = [];
  for (let generation = 1; generation <= 2; generation++) {
    const a = generation === 1 ? first : await writer(first);
    const b = await writer(first);
    writers.push(a, b);
    const previous = structuredClone(first.head());
    for (const t of [a, b]) {
      assert.equal(t.attempt().generation, previous?.generation ?? null);
      assert.equal(t.attempt().source?.snapshot, previous?.snapshot);
      assert.equal((await t.save()).state, 'pending');
      t.finish();
    }
    await first.publish();
    assert.deepEqual(first.head(), previous);
    assert.deepEqual(first.pending(), new Set([a.attempt().pk, b.attempt().pk]));
    for (const snapshot of first.snapshots) snapshot.State = 'completed';
    await Promise.all([a.publish(), b.publish()]);
    const head = first.head();
    assert.equal(head.generation, generation);
    const [winner, loser] = a.attempt().snapshot === head.snapshot ? [a, b] : [b, a];
    assert.equal(winner.attempt().state, 'published');
    assert.equal(loser.attempt().state, 'abandoned');
    assert.equal(first.pending(), undefined);
    await loser.publish();
    assert.deepEqual(first.head(), head);
  }
  const reader = await writer(first);
  assert.equal(reader.attempt().source.snapshot, first.head().snapshot);
  assert.equal(reader.attempt().source.generation, 2);
  assert.equal(first.snapshots.length, 4);
  for (const t of writers) {
    const owned = first.snapshots.filter((s) => s.VolumeId === t.disk.VolumeId);
    assert.deepEqual(owned.map((s) => s.SnapshotId), [t.attempt().snapshot]);
  }
});

// The original Lambda can do no more work after the cut. A cold publisher
// gets the responses of the real adapters again, without a broker replay.
function interrupt(t, service, operation, after) {
  const restore = [];
  let offline = false;
  for (const adapter of [t.catalog, t.ec2]) {
    for (const [name, method] of Object.entries(adapter)) {
      if (typeof method !== 'function') continue;
      restore.push(() => { adapter[name] = method; });
      adapter[name] = async (input) => {
        if (!offline) {
          if (adapter !== service || saveOperation(name, input) !== operation) return method(input);
          if (after) await method(input);
          offline = true;
        }
        throw new Error('lost with ghs_secret');
      };
    }
  }
  return () => {
    assert.ok(offline, operation);
    for (const reset of restore) reset();
  };
}

test('a fresh publisher recovers a broker cut at any write without a replay or another snapshot', async () => {
  for (const stage of ['claim', 'createSnapshot', 'receipt']) {
    for (const after of [false, true]) {
      const t = await writer();
      const restart = interrupt(t, stage === 'createSnapshot' ? t.ec2 : t.catalog, stage, after);
      assert.ok((await t.save()).error);
      restart();
      t.finish();
      t.ecs.tasks.clear();
      const created = (stage === 'createSnapshot' && after) || stage === 'receipt';
      if (created) t.snapshots[0].State = 'completed';
      await t.publish();
      t.deps.now = () => t.now() + 30 * 60e3;
      await t.publish();
      assert.equal(t.snapshots.length, created ? 1 : 0);
      assert.equal(t.head()?.snapshot, created ? 'snap-1' : undefined, stage);
      const unclaimed = stage === 'claim' && !after;
      assert.equal(t.attempt().state, created ? 'published' : unclaimed ? 'active' : 'abandoned', stage);
      assert.equal(t.pending(), undefined);
      assert.doesNotMatch(JSON.stringify(t.logs), /ghs_|zeroae|eyJ|raw-assignment/);
    }
  }
});

test('interruption around recovery, publication or rejection leaves one durable outcome', async () => {
  for (const stage of ['recovery', 'publication', 'rejection', 'expiry']) {
    for (const after of [false, true]) {
      const t = await writer();
      const claimed = stage === 'recovery' || stage === 'expiry';
      if (claimed) {
        const restart = interrupt(t, t.catalog, 'receipt', false);
        assert.ok((await t.save()).error);
        restart();
      } else assert.equal((await t.save()).state, 'pending');
      t.finish(stage === 'rejection' ? 'failure' : 'success');
      t.snapshots[0].State = 'completed';
      if (stage === 'expiry') t.deps.now = () => t.now() + 30 * 60e3;
      const restart = interrupt(t, t.catalog, claimed && stage === 'recovery' ? 'receipt' : 'transactWrite', after);
      await t.publish();
      restart();
      await t.publish();
      await t.publish();
      const won = stage === 'publication' || stage === 'recovery';
      assert.equal(t.attempt().state, won ? 'published' : 'abandoned');
      assert.equal(t.head()?.generation, won ? 1 : undefined);
      assert.equal(t.pending(), undefined);
      assert.equal(t.snapshots.length, 1);
      assert.ok(t.snapshots[0].Tags.some((tag) => tag.Key === 'ci-runner:claim' && tag.Value === t.attempt().claim));
      assert.doesNotMatch(JSON.stringify(t.logs), /ghs_|zeroae|eyJ|raw-assignment/);
    }
  }
});

test('a cancellation or missing evidence after a Spot reclaim leaves the last publication readable', async () => {
  const first = await writer();
  await first.save();
  first.finish();
  first.snapshots[0].State = 'completed';
  await first.publish();
  const original = structuredClone(first.head());
  const lost = await writer(first);
  const reclaimed = await writer(first);
  const unknown = await writer(first);
  const unfinished = await writer(first);
  const replacements = [lost, reclaimed, unknown, unfinished];
  for (const t of replacements) assert.equal((await t.save()).state, 'pending');
  for (const snapshot of first.snapshots.slice(1, 4)) snapshot.State = 'completed';
  // The publisher sees GitHub's cancellation or lack of final success.
  // Neither a task stop code nor a notifier event decides publication.
  reclaimed.finish('cancelled');
  unknown.github.fetch = async () => { throw new Error('ghs_private-response'); };
  unfinished.finish();
  await first.publish();
  assert.equal(reclaimed.attempt().state, 'abandoned');
  assert.ok(first.logs.some((l) => l.attempt === reclaimed.attempt().pk && l.reason === 'job_unsuccessful'));
  assert.equal(unknown.attempt().state, 'pending');
  assert.equal(lost.attempt().state, 'pending');
  assert.equal(unfinished.attempt().state, 'pending');
  const reader = await writer(first);
  assert.equal(reader.attempt().source.snapshot, 'snap-1');
  // Each fake launcher advances its own clock while waiting for takeover.
  const lastClaim = Math.max(...replacements.map((t) => t.attempt().started));
  first.deps.now = () => lastClaim + 30 * 60e3;
  await first.publish();
  for (const t of replacements) assert.equal(t.attempt().state, 'abandoned', t.attempt().pk);
  assert.equal(first.pending(), undefined);
  assert.deepEqual(first.head(), original);
  assert.equal((await writer(first)).attempt().source.snapshot, 'snap-1');
  assert.equal(first.snapshots.length, 5);
  assert.doesNotMatch(JSON.stringify(first.logs), /private-response/);
  assert.ok(first.logs.some((l) => l.attempt === lost.attempt().pk && l.state === 'retry' && l.reason === 'job'));
});

test('a slow final read cannot carry publication past the recovery deadline', async () => {
  const t = await writer();
  await t.save();
  t.finish();
  t.snapshots[0].State = 'completed';
  let elapsed = 30 * 60e3 - 1;
  t.deps.now = () => t.now() + elapsed;
  const { describeSnapshots } = t.ec2;
  t.ec2.describeSnapshots = (i) => {
    elapsed += 1000;
    return describeSnapshots(i);
  };
  await t.publish();
  assert.equal(t.head(), undefined);
  assert.equal(t.attempt().state, 'abandoned');
});

test('a later page gets its turn past an unavailable job and stale index entries', async () => {
  const t = await writer();
  const later = await writer(t);
  await t.save();
  await later.save();
  later.finish();
  later.snapshots[1].State = 'completed';
  t.github.fetch = async () => { throw new Error('ghs_private'); };
  const { query } = t.catalog;
  t.catalog.query = (input) => query({ ...input, Limit: 1 });
  await later.publish();
  assert.equal(t.head()?.snapshot, 'snap-2');
  assert.deepEqual(t.pending(), new Set([t.attempt().pk]));
  assert.doesNotMatch(JSON.stringify(later.logs), /ghs_/);

  const saved = structuredClone(t.catalog.items);
  t.catalog.query = async () => ({ Items: [{ pk: later.attempt().pk }, { pk: 'attempt/ghs_private' }] });
  await later.publish();
  assert.deepEqual(t.catalog.items, saved);
  assert.doesNotMatch(JSON.stringify(later.logs), /ghs_/);
});

test('a terminal disk error rejects the save even while GitHub is unavailable', async () => {
  const t = await writer();
  await t.save();
  t.snapshots[0].State = 'error';
  t.github.fetch = async () => { throw new Error('ghs_private'); };
  await t.publish();
  assert.equal(t.attempt().state, 'abandoned');
  assert.equal(t.logs.at(-1).reason, 'snapshot_error');
  assert.equal(t.pending(), undefined);
  assert.doesNotMatch(JSON.stringify(t.logs), /ghs_/);
});

test('an in-flight success cannot revive a pending save abandoned by another invocation', async () => {
  const t = await writer();
  await t.save();
  t.finish();
  t.snapshots[0].State = 'completed';
  const { transactWrite } = t.catalog;
  t.catalog.transactWrite = async (input) => {
    t.catalog.transactWrite = transactWrite;
    await createHandler({ ...t.deps, now: () => t.now() + 30 * 60e3 })();
    return transactWrite(input);
  };
  await t.publish();
  assert.equal(t.attempt().state, 'abandoned');
  assert.equal(t.pending(), undefined);
  assert.equal(t.head(), undefined);
  assert.equal(t.logs.some((l) => l.state === 'published'), false);
});

test('two possible snapshots never turn an interrupted claim into a publication', async () => {
  const t = await writer();
  const restart = interrupt(t, t.catalog, 'receipt', false);
  assert.ok((await t.save()).error);
  restart();
  t.finish();
  const [snapshot] = t.snapshots;
  snapshot.State = 'completed';
  const { claim, disk } = t.attempt();
  const other = { ...snapshot, SnapshotId: 'snap-other' };
  t.ec2.describeSnapshots = async ({ NextToken }) => NextToken
    ? { Snapshots: [other] } : { Snapshots: [snapshot], NextToken: 'last' };
  await t.publish();
  assert.equal(t.attempt().state, 'claiming');
  t.deps.now = () => t.now() + 30 * 60e3;
  await t.publish();
  assert.equal(t.attempt().state, 'abandoned');
  assert.equal(t.attempt().claim, claim);
  assert.equal(t.attempt().disk, disk);
  assert.equal(t.attempt().snapshot, undefined);
  assert.equal(t.head(), undefined);
  assert.equal(t.pending(), undefined);
});

test('competing claims share the last place until the final failure, including an interrupted creation', async () => {
  const a = await writer();
  const b = await writer(a);
  const { catalog } = a;
  const pk = 'quota/123';
  const histories = new Set(Array.from({ length: 99 }, (_, i) => 'history/123/' + String(i).padStart(64, '0')));
  catalog.items.set(pk, { pk, histories });
  b.ec2.createSnapshot = async () => { throw new Error('interrupted'); };
  const [saved, lost] = await Promise.all([a.save(), b.save()]);
  assert.equal(saved.state, 'pending');
  assert.equal(lost.error, 'uncertain');
  assert.equal(catalog.items.get(pk).histories.size, 100);
  a.finish('failure');
  await a.publish();
  assert.equal(a.attempt().state, 'abandoned');
  assert.equal(b.attempt().state, 'claiming');
  assert.equal(catalog.items.get(pk).histories.size, 100);
  b.deps.now = () => b.now() + 30 * 60e3;
  await b.publish();
  assert.equal(b.attempt().state, 'abandoned');
  assert.deepEqual(catalog.items.get(pk), { pk, histories });
});

test('publication at the limit keeps the place for replacements and losing writers cannot release it', async () => {
  const a = await writer();
  const pk = 'quota/123';
  const histories = new Set(Array.from({ length: 99 }, (_, i) => 'history/123/' + String(i).padStart(64, '0')));
  a.catalog.items.set(pk, { pk, histories });
  for (const [n, conclusion] of ['success', 'success', 'cancelled'].entries()) {
    const job = n ? await writer(a) : a;
    assert.equal((await job.save()).state, 'pending');
    job.snapshots.at(-1).State = 'completed';
    job.finish(conclusion);
    await job.publish();
    assert.equal(job.head().generation, n ? 2 : 1);
    assert.deepEqual(job.catalog.items.get(pk), { pk, histories: new Set([...histories, job.head().pk]) });
  }
});
