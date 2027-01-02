'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { gunzipSync } = require('node:zlib');
const { volumeJob } = require('./volume-job.js');
const { archive } = require('./patched-runner.js');
const { bootstrap, resume } = require('./volume-worker.js');

const attempt = 'attempt/123/444/2/988';
const snapshot = 'snap-0123456789abcdef0';
const disk = (request) => request.volumeConfigurations[0].managedEBSVolume;
const workspace = (secret) => JSON.parse(gunzipSync(Buffer.from(JSON.parse(secret).runner, 'base64'))).workspace;

const diskOnly = '2.339.1-9ef516219aa2';
const current = '2.339.1-aef1ae95ac8f';

function runnerBucket() {
  const pointers = { live: diskOnly, candidate: current };
  return {
    pointers,
    async get(key) {
      if (key in pointers) return pointers[key];
      if (key === 'candidate') throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      assert.ok([diskOnly, current].some((version) => key === `versions/${version}/launcher.tar.gz`));
      return archive;
    },
    has: async () => true,
    link: async (key) => `https://signed.example/${key}`,
  };
}

test('a #121 report with v2 assignment evidence cannot select a history or start a task', async () => {
  const t = volumeJob({ s3: runnerBucket() });
  delete t.marker.workspaceVersion;
  await t.launch();
  assert.deepEqual(t.catalog.reads, []);
  assert.equal(t.catalog.items.size, 0);
  assert.match(t.logs.find((l) => l.handoff)?.why, /workspace/i);
  assert.deepEqual([t.templates, t.secrets, t.ecs.requests], [[], [], []]);
});

// Seed the same public history a previous job selected, then launch a
// different job from the renamed repository.
async function reader(options = {}) {
  const first = volumeJob({ arch: options.arch });
  await first.launch();
  const { catalog } = first;
  const { destination } = catalog.items.get('attempt/123/444/2/987');
  const head = { pk: destination, generation: 42, snapshot, sizeInGiB: 73, expiresAt: first.now() + 86400e3 };
  catalog.items.set(destination, head);
  const t = volumeJob({ catalog, job: 556, check: 988, repo: 'zeroae/renamed', ...options });
  t.ec2.snapshots.set(snapshot, { SnapshotId: snapshot, State: 'completed', VolumeSize: 73, Encrypted: true });
  return { ...t, head };
}

test('a live #121 disk stays private through a v2 canary restore, candidate cleanup and a capacity retry', async () => {
  const s3 = runnerBucket();
  const canary = 'renamed';
  const candidate = await reader({ s3, canary, writer: true });
  const live = volumeJob({ s3, canary, id: 321, job: 557, check: 989, arch: 'arm64', capacity: 'ci-fargate-spot' });
  delete live.plan.report.assignment;
  delete live.marker.workspaceVersion;
  live.marker.env.SIZE = '117';
  live.plan.report.services.push({ id: 'cache', image: 'redis', ports: [], settings: [], volumes: ['workspace:/data'] });
  // Keep the live listener holding its job until the candidate has taken
  // over. Lose the first reply, then replace the unplaced task after promotion.
  const { runTask } = live.ecs;
  live.ecs.runTask = async (input) => {
    const reply = await runTask(input);
    if (live.ecs.requests.length === 1) {
      await candidate.launch();
      delete s3.pointers.candidate;
      s3.pointers.live = current;
      Object.assign(live.ecs.tasks.get(reply.tasks[0].taskArn), {
        lastStatus: 'STOPPED', desiredStatus: 'STOPPED', stopCode: 'SpotInterruption',
      });
      throw new Error('connection reset');
    }
    return reply;
  };
  await live.launch();

  assert.equal(candidate.logs.find((l) => l.handoff)?.version, current);
  assert.equal(candidate.logs.find((l) => l.handoff)?.handoff, 'taken over');
  assert.equal(bootstrap(candidate).archive, `https://signed.example/versions/${current}/task.tar.gz`);
  assert.equal(disk(candidate.ecs.requests[0]).snapshotId, snapshot);
  assert.equal(bootstrap(candidate).workspace.save.attempt, attempt);
  assert.equal(live.logs.find((l) => l.handoff)?.handoff, 'taken over');
  assert.equal(live.logs.find((l) => l.handoff)?.version, diskOnly);
  assert.deepEqual(live.catalog.reads, []);
  assert.equal(live.catalog.items.size, 0);
  assert.equal(live.secrets.length, 1);
  assert.equal(bootstrap(live).archive, `https://signed.example/versions/${diskOnly}/task-arm64.tar.gz`);
  assert.deepEqual(bootstrap(live).workspace, { path: live.marker.workspace, env: { SAVE: 'false', SIZE: '117' } });
  const [first, repeated, replacement] = live.ecs.requests;
  assert.deepEqual(repeated, first);
  assert.notEqual(replacement.clientToken, first.clientToken);
  assert.deepEqual(replacement, { ...first, clientToken: replacement.clientToken });
  assert.equal(disk(first).sizeInGiB, 117);
  assert.equal(disk(first).encrypted, true);
  assert.equal(disk(first).snapshotId, undefined);
  const { ContainerDefinitions: containers } = JSON.parse(live.templates[0]).Resources.TaskDefinition.Properties;
  assert.deepEqual(containers.map((c) => c.Name), ['runner', '0-volumes', 'cache']);
  assert.deepEqual(containers.filter((c) => c.MountPoints.some((m) => m.SourceVolume === 'workspace')).map((c) => c.Name), ['runner']);
  // The v2 startup script must reject a v1 bootstrap if the task archives get crossed.
  assert.equal(resume(live).status, 78);
});

test('both Fargate capacities and architectures restore the published disk to the current checkout while a save is pending', async () => {
  for (const capacity of ['ci-fargate', 'ci-fargate-spot']) for (const arch of ['x64', 'arm64']) {
    const t = await reader({ capacity, arch });
    t.catalog.items.set('pending/' + t.head.pk, { snapshot: 'snap-2', generation: 42 });
    await t.launch();
    const [request] = t.ecs.requests;
    assert.equal(disk(request).snapshotId, snapshot, JSON.stringify(t.logs));
    assert.equal(disk(request).sizeInGiB, 73);
    assert.equal(disk(request).encrypted, true);
    assert.equal(disk(request).terminationPolicy.deleteOnTermination, true);
    assert.equal(request.capacityProviderStrategy[0].capacityProvider, capacity === 'ci-fargate' ? 'FARGATE' : 'FARGATE_SPOT');
    const plan = workspace(t.secrets[0]);
    assert.equal(plan.restore, true);
    assert.equal(plan.sizeInGiB, 73);
    assert.equal(plan.path, '/home/runner/_work/renamed/renamed');
    assert.equal(t.catalog.items.get(attempt).save, false);
    assert.equal(t.catalog.items.get(t.head.pk).expiresAt, Date.parse(t.github.job.steps[0].started_at) + 7 * 86400e3);
    assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'taken over');
  }
});

test('expired, incomplete, unavailable and missing publications start cold without changing history', async () => {
  for (const problem of ['expired', 'pending', 'error', 'archived', 'unencrypted', 'size mismatch', 'missing', 'throttle', 'other snapshot', 'ineligible']) {
    const t = await reader();
    if (problem === 'expired') t.head.expiresAt = t.now();
    if (problem === 'ineligible') t.github.run.event = t.assignment.event_name = 'workflow_dispatch';
    let looked = false;
    t.ec2.describeSnapshots = async () => {
      looked = true;
      if (['missing', 'throttle'].includes(problem)) {
        throw Object.assign(new Error('private sdk details'), { name: problem === 'missing' ? 'InvalidSnapshot.NotFound' : 'Throttling' });
      }
      return { Snapshots: [{
        SnapshotId: problem === 'other snapshot' ? 'snap-other' : snapshot, State: ['pending', 'error'].includes(problem) ? problem : 'completed',
        Encrypted: problem !== 'unencrypted', VolumeSize: problem === 'size mismatch' ? 70 : 73,
        StorageTier: problem === 'archived' ? 'archive' : 'standard',
      }] };
    };
    const before = structuredClone(t.head);
    await t.launch();
    assert.equal(disk(t.ecs.requests[0]).snapshotId, undefined, problem);
    assert.equal(disk(t.ecs.requests[0]).sizeInGiB, 50);
    assert.equal(workspace(t.secrets[0]).restore, false);
    const row = t.catalog.items.get(attempt);
    assert.equal(row.source, null);
    assert.equal(row.generation, problem === 'ineligible' ? null : 42);
    assert.deepEqual(t.catalog.items.get(before.pk), before);
    assert.equal(looked, !['expired', 'ineligible'].includes(problem));
    assert.doesNotMatch(JSON.stringify(t.logs), /private sdk details/);
  }
});

test('a restore can grow to the ceiling, but never shrinks or silently exceeds a lowered ceiling', async () => {
  for (const size of [73, 200, 72, 201, undefined]) {
    const t = await reader();
    if (size) t.marker.env.SIZE = String(size);
    else {
      t.head.sizeInGiB = 201;
      t.ec2.snapshots.get(snapshot).VolumeSize = 201;
    }
    await t.launch();
    if (size === 200 || size === 73) {
      assert.equal(disk(t.ecs.requests[0]).sizeInGiB, size);
      assert.equal(workspace(t.secrets[0]).sizeInGiB, size);
      assert.equal(disk(t.ecs.requests[0]).snapshotId, snapshot);
    } else {
      assert.equal(t.templates.length, 0);
      assert.equal(t.ecs.requests.length, 0);
      const { why } = t.logs.find((l) => l.handoff);
      assert.match(why, size === 201 ? /SIZE/ : /SIZE.*fresh history.*marker/i);
      assert.doesNotMatch(why, /72|73|201/);
    }
  }
});

const guard = 'readers/' + snapshot;
const runnerName = 'ci-runner-20270101120000-556';
const readers = (t) => t.catalog.items.get(guard)?.readers;

test('the same reader protects the same generation through a lost reply, replacement and capacity retry, until takeover', async () => {
  const t = await reader();
  const { runTask, describeTasks } = t.ecs;
  const observed = [];
  t.ecs.runTask = async (input) => {
    observed.push([readers(t)?.has(runnerName), t.catalog.items.get(attempt).generation]);
    const result = await runTask(input);
    if (observed.length === 1) {
      t.catalog.items.set(t.head.pk, { ...t.head, generation: 43, snapshot: 'snap-43' });
      throw new Error('lost reply');
    }
    return result;
  };
  t.ecs.describeTasks = async (input) => {
    const result = await describeTasks(input);
    if (input.tasks[0].endsWith('new1')) Object.assign(result.tasks[0], { lastStatus: 'STOPPED', stopCode: 'SpotInterruption' });
    return result;
  };
  await t.launch();
  assert.deepEqual(observed, [[true, 42], [true, 42], [true, 42]]);
  const [first, replay, next] = t.ecs.requests;
  assert.deepEqual(replay, first);
  assert.notEqual(next.clientToken, first.clientToken);
  assert.deepEqual(disk(next), disk(first));
  assert.equal(disk(next).snapshotId, snapshot);
  assert.equal(t.catalog.items.get(attempt).source.snapshot, snapshot);
  assert.equal(readers(t), undefined);
  assert.equal(t.catalog.items.get(t.head.pk).generation, 43);
});

test('a publication or cleanup winning selection cannot leave a reader of a replaced or retiring snapshot', async () => {
  for (const race of ['published', 'retired', 'expired', 'lost response']) {
    const t = await reader();
    const { transactWrite } = t.catalog;
    t.catalog.transactWrite = async (i) => {
      if (race === 'published') {
        t.catalog.items.set(t.head.pk, { ...t.head, generation: 43, snapshot: 'snap-43' });
        t.ec2.snapshots.set('snap-43', { ...t.ec2.snapshots.get(snapshot), SnapshotId: 'snap-43' });
      }
      if (race === 'expired') t.head.expiresAt = t.now();
      if (race === 'retired') t.catalog.items.set(guard, { pk: guard, retiring: true });
      await transactWrite(i);
      if (race === 'lost response') throw new Error('lost response');
    };
    await t.launch();
    assert.equal(t.ecs.requests.length, 1, race + JSON.stringify(t.logs));
    assert.equal(disk(t.ecs.requests[0]).snapshotId, { published: 'snap-43', 'lost response': snapshot }[race]);
    assert.equal(readers(t), undefined, race);
    assert.equal(t.catalog.items.get(attempt).generation, race === 'published' ? 43 : 42);
  }
});

test('a cancelled launch releases only once ECS has ruled out a live reader, including on a lost reply', async () => {
  for (const when of ['before request', 'refused', 'stopping', 'stopped', 'uncertain']) {
    const t = await reader();
    const expiry = t.head.expiresAt;
    const cancel = () => Object.assign(t.github.job, { status: 'completed', conclusion: 'cancelled' });
    const { transactWrite } = t.catalog;
    const { runTask, describeTasks } = t.ecs;
    t.catalog.transactWrite = async (i) => {
      await transactWrite(i);
      if (when === 'before request') cancel();
    };
    t.ecs.runTask = async (i) => {
      if (when === 'refused') {
        cancel();
        return { tasks: [], failures: [{ reason: 'Capacity is unavailable at this time' }] };
      }
      const reply = await runTask(i);
      if (when === 'uncertain') {
        cancel();
        throw new Error('reset');
      }
      return reply;
    };
    t.ecs.describeTasks = async (i) => {
      cancel();
      if (when === 'stopped') t.ecs.tasks.get(i.tasks[0]).lastStatus = 'STOPPED';
      return describeTasks(i);
    };
    await t.launch();
    assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'cancelled', when);
    assert.equal(t.catalog.items.get(attempt).state, 'ended');
    assert.equal(t.catalog.items.get(t.head.pk).expiresAt, expiry);
    assert.equal(!!readers(t)?.has(runnerName), ['stopping', 'uncertain'].includes(when), when);
  }
});

test('a launcher cannot send a restore to a patched runner supporting only fresh disks', async () => {
  const t = await reader();
  delete t.marker.workspaceVersion;
  await t.launch();
  assert.equal(t.ecs.requests.length, 0);
  assert.match(t.logs.find((l) => l.handoff)?.why, /patched runner.*workspace/i);
  assert.equal(readers(t), undefined);
});

test('a confirmed disappearance before a disk can be created retries cold once, with the original observed generation', async () => {
  for (const when of ['refusal', 'exception', 'stopped', 'transient']) {
    const t = await reader();
    const { runTask, describeTasks } = t.ecs;
    const reason = 'ResourceInitializationError: InvalidSnapshot.NotFound';
    t.ecs.runTask = async (i) => {
      if (!t.ecs.requests.length) {
        t.ec2.snapshots.clear();
        if (when === 'transient') t.ec2.describeSnapshots = async () => { throw new Error('throttled'); };
        if (when !== 'stopped') {
          t.ecs.requests.push(i);
          if (when === 'exception') throw Object.assign(new Error(reason), { $metadata: { httpStatusCode: 400 } });
          return { tasks: [], failures: [{ reason }] };
        }
      }
      return runTask(i);
    };
    let polls = 0;
    t.ecs.describeTasks = async (i) => {
      const result = await describeTasks(i);
      if (when === 'stopped' && i.tasks[0].endsWith('new1')) {
        const attachments = [{ type: 'ElasticNetworkInterface', status: 'ATTACHED' }];
        Object.assign(result.tasks[0], ++polls === 1 ? { lastStatus: 'PENDING', attachments } : {
          lastStatus: polls === 2 ? 'DEPROVISIONING' : 'STOPPED', stopCode: 'TaskFailedToStart', stoppedReason: reason,
        });
      }
      return result;
    };
    await t.launch();
    assert.equal(t.ecs.requests.length, when === 'transient' ? 1 : 2, when + JSON.stringify(t.logs));
    assert.equal(t.catalog.items.get(attempt).generation, 42);
    assert.equal(t.catalog.items.get(t.head.pk).snapshot, snapshot);
    assert.equal(readers(t), undefined);
    if (when === 'transient') continue;
    if (when === 'stopped') assert.equal(polls, 3);
    const [first, cold] = t.ecs.requests;
    assert.notEqual(first.clientToken, cold.clientToken);
    assert.equal(disk(cold).snapshotId, undefined);
    assert.equal(disk(cold).sizeInGiB, 50);
    assert.equal(workspace(t.secrets.at(-1)).restore, false);
    assert.equal(t.catalog.items.get(attempt).source, null);
    assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'taken over');
  }
});

test('a lost launcher leaves its reader protected through delayed, incomplete and stopping ECS evidence', async () => {
  const t = await reader();
  // Interrupt immediately after the transaction. No other durable launch
  // state is needed to find this reader again.
  const { transactWrite } = t.catalog;
  let saved;
  t.catalog.transactWrite = async (i) => {
    await transactWrite(i);
    saved = structuredClone(t.catalog.items.get(guard));
  };
  await t.launch();
  t.catalog.items.clear();
  t.catalog.items.set(guard, saved);
  const task = [...t.ecs.tasks.values()][0];
  let age = 21;
  const logs = [];
  const sweep = require('../functions/sweeper.js').createHandler({
    catalog: t.catalog,
    env: { STACK_NAME: 'ci-runner', VOLUME_TABLE: 'ci-runner-volumes', CLUSTER: 'ci-runner' },
    log: (line) => logs.push(line), now: () => t.now() + age * 60e3,
    ec2: { describe: async () => [], describeVolumes: async () => ({ Volumes: [] }) },
    ecs: t.ecs, secret: { get: async () => ({}) },
    cloudformation: { describeStacks: async () => ({ Stacks: [] }) },
  });
  await sweep();
  assert.ok(readers(t).has(runnerName));
  age = 150;
  // The inventory still omitted the task, but ECS can now find it by
  // the family that was sent with every capacity attempt.
  t.ecs.listTasks = async ({ startedBy }) => ({ taskArns: startedBy === task.startedBy ? [task.taskArn] : [] });
  await sweep();
  assert.ok(readers(t)?.has(runnerName));
  t.ecs.listTasks = async ({ desiredStatus }) => ({ taskArns: desiredStatus === task.desiredStatus ? [task.taskArn] : [] });
  await sweep();
  assert.ok(readers(t).has(runnerName));
  Object.assign(task, { desiredStatus: 'STOPPED', lastStatus: 'DEPROVISIONING' });
  await sweep();
  assert.ok(readers(t).has(runnerName));
  const { describeTasks } = t.ecs;
  t.ecs.describeTasks = async () => ({ tasks: [], failures: [{ reason: 'MISSING' }] });
  await assert.rejects(sweep(), /incomplete DescribeTasks/);
  assert.ok(readers(t).has(runnerName));
  t.ecs.describeTasks = describeTasks;
  task.lastStatus = 'STOPPED';
  const newer = 'ci-runner-20270101142900-999';
  saved.readers.add(newer);
  await sweep();
  assert.deepEqual(readers(t), new Set([newer]));
  age = 310;
  t.ecs.listTasks = async () => ({ taskArns: [] });
  await sweep();
  await sweep();
  assert.equal(readers(t), undefined);
});

test('an unreadable history permits only a cold build, never an assumed empty generation', async () => {
  const t = await reader();
  const original = structuredClone(t.head);
  t.catalog.get = async () => { throw new Error('private catalog outage'); };
  await t.launch();
  assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'taken over');
  assert.equal(disk(t.ecs.requests[0]).snapshotId, undefined);
  assert.deepEqual(t.catalog.items.get(original.pk), original);
  assert.equal(t.catalog.items.has(attempt), false);
  assert.doesNotMatch(JSON.stringify(t.logs), /private catalog outage/);
});

test('an incomplete task reply cannot authorize a second task or release a possible reader', async () => {
  const t = await reader();
  const { runTask } = t.ecs;
  t.ecs.runTask = async (i) => {
    const answer = await runTask(i);
    return t.ecs.requests.length === 1 ? { tasks: [{}] } : answer;
  };
  await t.launch();
  assert.equal(t.ecs.tasks.size, 1);
  assert.equal(t.ecs.requests.length, 2);
  assert.deepEqual(t.ecs.requests[0], t.ecs.requests[1]);
  assert.equal(t.catalog.items.get(attempt).task, [...t.ecs.tasks.keys()][0]);
  assert.equal(readers(t), undefined);
});

test('a stopped task from another capacity attempt does not release or replace the current reader', async () => {
  const t = await reader();
  const { describeTasks } = t.ecs;
  let called = false;
  t.ecs.describeTasks = async (i) => {
    if (called) return describeTasks(i);
    called = true;
    return { tasks: [{ taskArn: 'another', lastStatus: 'STOPPED', stopCode: 'SpotInterruption' }] };
  };
  await t.launch();
  assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'taken over');
  assert.equal(t.ecs.tasks.size, 1);
  assert.equal(readers(t), undefined);
});

test('losing the refresh reply still releases a restored reader without rolling a newer expiry back', async () => {
  const t = await reader();
  const { update } = t.catalog;
  let expiry;
  t.catalog.update = async (input) => {
    if (!expiry && input.Key.pk === t.head.pk) {
      await update(input);
      const current = t.catalog.items.get(t.head.pk);
      expiry = current.expiresAt + 5000;
      current.expiresAt = expiry;
      throw new Error('lost private refresh reply');
    }
    return update(input);
  };
  await t.launch();
  assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'taken over');
  assert.equal(t.catalog.items.get(t.head.pk).expiresAt, expiry);
  assert.equal(readers(t), undefined);
  assert.doesNotMatch(JSON.stringify(t.logs), /private refresh/);
});

test('a marker-only restore timeout identifies the workspace and runner', async () => {
  const t = await reader();
  t.ecs.describeTasks = async ({ tasks }) => ({ tasks: [{
    taskArn: tasks[0], lastStatus: 'PENDING', attachments: [{ type: 'ElasticNetworkInterface', status: 'ATTACHED' }],
  }] });
  await t.launch();
  const outcome = t.logs.find((l) => l.handoff);
  assert.equal(outcome.handoff, 'failed');
  assert.match(outcome.why, /runner.*restored workspace.*360 s/i);
  assert.doesNotMatch(outcome.why, /services/);
});

test('runner housekeeping cannot clear a marked checkout before its first step', async () => {
  // JobRunner initializes _temp and ActionManager clears _actions after
  // start.py checks the mount. A checkout below either would lose its files.
  for (const name of ['_temp', '_actions', '_update', '_PipelineMapping']) {
    const repo = 'zeroae/' + name;
    const t = await reader({ repo });
    t.catalog.reads.length = 0;
    await t.launch();
    assert.deepEqual(t.catalog.reads, [], name);
    assert.equal(t.templates.length, 0);
    assert.match(t.logs.find((l) => l.handoff)?.why, /reserved.*runner.*remove the volume marker/i);
  }
  const legacy = volumeJob({ repo: 'zeroae/_temp', s3: runnerBucket() });
  delete legacy.plan.report.assignment;
  delete legacy.marker.workspaceVersion;
  await legacy.launch();
  assert.equal(legacy.templates.length, 0);
  const ordinary = volumeJob({ repo: 'zeroae/_temp' });
  ordinary.plan.report = { services: [{ id: 'cache', image: 'redis', ports: [], settings: [] }] };
  await ordinary.launch();
  assert.equal(ordinary.logs.find((l) => l.handoff)?.handoff, 'taken over');
});

test('matrix contention retries selection, expiry refresh and reader release without losing the publication', async () => {
  const t = await reader();
  const { transactWrite, update } = t.catalog;
  let selections = 0;
  t.catalog.transactWrite = async (i) => {
    if (++selections <= 2) throw Object.assign(new Error('busy'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'None' }, { Code: 'None' }, { Code: 'TransactionConflict' }],
    });
    return transactWrite(i);
  };
  const busy = new Set([t.head.pk, guard]);
  t.catalog.update = async (i) => {
    if (busy.delete(i.Key.pk)) throw Object.assign(new Error('busy'), { name: 'TransactionConflictException' });
    return update(i);
  };
  await t.launch();
  assert.equal(disk(t.ecs.requests[0]).snapshotId, snapshot);
  assert.equal(t.catalog.items.get(t.head.pk).expiresAt, Date.parse(t.github.job.steps[0].started_at) + 7 * 86400e3);
  assert.equal(readers(t), undefined);
  assert.equal(t.logs.find((l) => l.handoff)?.volumeCleanupPending, undefined);
});

test('a writer retries a busy restore replay twice before starting cold without save authority', async () => {
  for (const conflicts of [1, 2, 3]) {
    const t = await reader({ writer: true });
    t.head.expiresAt = t.now();
    t.catalog.items.set(guard, {
      pk: guard, readers: new Set(['ci-runner-20261231115900-555']),
      destination: t.head.pk, generation: t.head.generation, expiresAt: t.now() + 6 * 86400e3,
    });
    const { update } = t.catalog;
    let remaining = conflicts;
    t.catalog.update = async (input) => {
      if (input.Key.pk === t.head.pk && remaining-- > 0) {
        throw Object.assign(new Error('busy'), { name: 'TransactionConflictException' });
      }
      return update(input);
    };
    await t.launch();
    const warm = conflicts < 3;
    assert.equal(disk(t.ecs.requests[0]).snapshotId, warm ? snapshot : undefined);
    assert.equal(bootstrap(t).workspace.save?.attempt, warm ? attempt : undefined);
    assert.equal(t.logs.find((l) => l.handoff)?.volumeSaveSkipped, warm ? undefined : 'history_unavailable');
  }
});

test('a refused restore explains how to leave unsafe history behind and never hands off a second task', async () => {
  const t = await reader();
  const { describeTasks } = t.ecs;
  t.ecs.describeTasks = async (input) => {
    const reply = await describeTasks(input);
    Object.assign(reply.tasks[0], { lastStatus: 'STOPPED', stopCode: 'EssentialContainerExited',
      containers: [{ name: 'runner', exitCode: 78, lastStatus: 'STOPPED' }] });
    return reply;
  };
  await t.launch();
  assert.equal(t.ecs.requests.length, 1);
  const outcome = t.logs.find((l) => l.handoff);
  assert.equal(outcome.handoff, 'failed');
  assert.match(outcome.why, /unsafe.*marker.*fresh history/i);
  assert.equal(readers(t), undefined);
});
