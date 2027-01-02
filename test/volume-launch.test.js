'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { volumeJob } = require('./volume-job.js');

const attempt = 'attempt/123/444/2/987';
const task = 'arn:aws:ecs:us-east-1:1:task/ci-runner/new1';

test('a signed default branch push binds its empty history to the assigned runner and task before takeover', async () => {
  const t = volumeJob();
  const { put } = t.catalog;
  let boundAt;
  t.catalog.put = (i) => {
    if (i.Item.pk === attempt && i.Item.state === 'launching') boundAt ??= t.now();
    return put(i);
  };
  await t.launch();
  assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'taken over', JSON.stringify(t.logs));
  const row = t.catalog.items.get(attempt);
  assert.ok(row);
  assert.match(row.destination, /^history\/123\/[a-f0-9]{64}$/);
  assert.deepEqual(row, {
    pk: attempt, repository_id: '123', repo: 'zeroae/app', installation_id: 181, run_id: '444', run_attempt: '2',
    job_id: 555, check_run_id: '987', head_sha: 'a'.repeat(40), event_name: 'push', ref: 'refs/heads/main',
    default_branch: 'main', arch: 'x64', eligible: true, save: false, destination: row.destination,
    generation: null, source: null, runner_id: 77, runner_name: 'ci-runner-20270101120000-555',
    family: 'ci-runner-job-20270101120000-555', cluster: 'ci-runner', task, state: 'active',
    created: boundAt, revision: 1,
  });
  assert.deepEqual(t.catalog.reads, [row.destination]);
});

test('unverified triggers start cold, even with the same commit, label and apparent branch as a writer', async () => {
  for (const change of [
    ...['pull_request', 'pull_request_target', 'workflow_dispatch', 'schedule'].map((event) =>
      (t) => { t.assignment.event_name = t.github.run.event = event; }),
    (t) => { t.assignment.event_name = 'pull_request_target'; },
    (t) => { t.github.run.event = 'workflow_dispatch'; },
    (t) => { t.assignment.ref = t.assignment.event_ref = 'refs/tags/main'; },
    (t) => { t.assignment.event_ref = 'refs/tags/main'; },
    (t) => { t.assignment.after = '0'.repeat(40); },
    (t) => {
      t.assignment.ref = t.assignment.event_ref = 'refs/heads/topic';
      t.github.run.head_branch = t.github.job.head_branch = t.delivery.workflow_job.head_branch = 'topic';
      t.assignment.workflow_ref = 'zeroae/app/.github/workflows/build.yml@refs/heads/topic';
    },
    (t) => { t.github.repository.default_branch = 'new-main'; },
    (t) => { t.github.job.head_branch = 'topic'; },
    (t) => { t.github.run.head_branch = 'topic'; },
    (t) => { t.github.run.head_sha = 'b'.repeat(40); },
    (t) => { t.github.run.run_attempt = 1; },
    (t) => { t.github.run.id++; },
    (t) => { t.github.run.repository.id++; },
    (t) => { t.github.repository.private = false; },
    (t) => { t.github.repository.visibility = 'internal'; },
    (t) => { t.github.run.path = '.github/workflows/different.yml'; },
    (t) => { delete t.assignment.default_branch; },
    (t) => { delete t.assignment.event_ref; },
    (t) => { delete t.github.run.event; },
    (t) => { delete t.assignment.job; },
    (t) => { delete t.assignment.workflow_ref; },
    (t) => { delete t.delivery.repository.default_branch; },
  ]) {
    const t = volumeJob();
    change(t);
    await t.launch();
    assert.equal(t.ecs.tasks.size, 1, String(change));
    const row = t.catalog.items.get(attempt);
    assert.equal(row?.eligible, false, String(change));
    assert.equal(row.save, false);
    assert.equal(row.destination, null);
    assert.equal(row.source, null);
    assert.deepEqual(t.catalog.reads, []);
  }
});

test('an incomplete message or mismatched assignment never selects or binds a history', async () => {
  for (const change of [
    (t, message) => { delete message.volume; },
    (t, message) => { delete message.arch; },
    (t, message) => { delete message.volume.repository_id; },
    (t, message) => { delete message.volume.run_attempt; },
    (t, message) => { delete message.volume.check_run_id; },
    (t) => { delete t.plan.report.assignment; },
    (t) => { t.assignment.repository = 'zeroae/other'; },
    (t) => { t.assignment.repository_id = '124'; },
    (t) => { t.assignment.run_id = '445'; },
    (t) => { t.assignment.run_attempt = '1'; },
    (t) => { t.assignment.check_run_id = '555'; },
    (t) => { t.assignment.sha = 'b'.repeat(40); },
    (t) => { t.github.job.id++; },
    (t) => { t.github.job.run_id++; },
    (t) => { t.github.job.run_attempt++; },
    (t) => { t.github.job.head_sha = 'b'.repeat(40); },
    (t) => { t.github.job.check_run_url = 'https://api.github.com/repos/zeroae/other/check-runs/987'; },
    (t) => { t.github.job.runner_name = 'someone-else'; },
  ]) {
    const t = volumeJob();
    const message = await t.enqueue();
    change(t, message);
    await t.launch(message);
    assert.equal(t.ecs.tasks.size, 1, String(change));
    assert.equal(t.catalog.items.size, 0, String(change));
    assert.deepEqual(t.catalog.reads, []);
  }
});

test('a ready listener may precede the App showing the assignment by a few seconds', async () => {
  const t = volumeJob();
  const start = t.now();
  const { fetch } = t.github;
  t.github.fetch = (url, init) => {
    if (!t.github.queued && url.endsWith('/jobs/555') && t.now() - start < 9000) {
      const lagging = t.now() - start < 6000 ? t.delivery.workflow_job : { ...t.github.job, status: 'queued' };
      return fetch(url, init).then((res) => ({ ...res, json: async () => lagging }));
    }
    return fetch(url, init);
  };
  await t.launch();
  assert.equal(t.catalog.items.get(attempt)?.task, task, JSON.stringify(t.logs));
  assert.ok(t.now() - start < 30000);
});

test('losing the assignment to another runner still unregisters this one and requeues the job', async () => {
  const t = volumeJob();
  t.github.job.runner_id = 88;
  await t.launch();
  assert.equal(t.sent[0]?.line_from, t.now());
  assert.equal(t.catalog.items.size, 0);
  assert.deepEqual(t.catalog.reads, []);
  assert.equal(t.ecs.tasks.size, 0);
});

test('the caller file, executing YAML job and marker select a history per repository, default branch and architecture', async () => {
  const t = volumeJob({ workflow: 'caller.yml' });
  await t.launch();
  const destination = t.catalog.items.get(attempt).destination;
  for (const variant of [
    { repo: 'zeroae/renamed' },
    { cpu: 8, capacity: 'ci-fargate-spot' },
    { job: 559, check: 988, runId: 555, attempt: 1 },
  ]) {
    const sibling = volumeJob({ ...variant, workflow: 'caller.yml' });
    sibling.delivery.workflow_job.name = 'call / matrix v2';
    sibling.delivery.workflow_job.labels[5] = sibling.delivery.workflow_job.labels[5].replace('any-label-0', 'another-job-3');
    sibling.marker.env.SIZE = '157';
    await sibling.launch();
    assert.equal(sibling.catalog.reads[0], destination);
  }
  for (const variant of [
    { workflow: 'another.yml' }, { jobId: 'another' }, { markerId: 'other' }, { id: 124 },
    { arch: 'arm64' }, { branch: 'trunk' },
  ]) {
    const other = volumeJob({ workflow: 'caller.yml', ...variant });
    await other.launch();
    assert.ok(other.catalog.reads[0]);
    assert.notEqual(other.catalog.reads[0], destination);
  }
});

test('an eligible launch remembers the observed generation and selected source separately from its current task', async () => {
  const first = volumeJob();
  await first.launch();
  const { catalog } = first;
  const { destination } = catalog.items.get(attempt);
  catalog.items.set(destination, { pk: destination, generation: 42, snapshot: 'snap-42', sizeInGiB: 60, expiresAt: first.now() + 60e3 });
  const t = volumeJob({ catalog, job: 556, check: 988 });
  t.ec2.snapshots.set('snap-42', { SnapshotId: 'snap-42', State: 'completed', Encrypted: true, VolumeSize: 60 });
  await t.launch();
  const row = catalog.items.get('attempt/123/444/2/988');
  assert.equal(row.generation, 42);
  assert.deepEqual(row.source, { destination, generation: 42, snapshot: 'snap-42', sizeInGiB: 60 });
  assert.equal(catalog.items.get(destination).generation, 42);
});

test('a lost RunTask reply uses the same token and a capacity replacement retires the first binding before retry', async () => {
  const t = volumeJob();
  const { runTask, describeTasks } = t.ecs;
  const before = [];
  t.ecs.runTask = async (i) => {
    before.push(t.catalog.items.get(attempt));
    const reply = await runTask(i);
    if (before.length === 1) throw new Error('connection reset');
    return reply;
  };
  t.ecs.describeTasks = async (i) => {
    const reply = await describeTasks(i);
    if (i.tasks[0] === task) {
      const row = t.catalog.items.get(attempt);
      t.catalog.items.set(row.destination, { pk: row.destination, generation: 43, snapshot: 'snap-43', sizeInGiB: 50 });
      Object.assign(reply.tasks[0], { lastStatus: 'STOPPED', desiredStatus: 'STOPPED', stopCode: 'SpotInterruption' });
    }
    return reply;
  };
  await t.launch();
  assert.equal(t.ecs.tasks.size, 2);
  assert.deepEqual(before.map((row) => [row.state, row.task]), [['launching', null], ['launching', null], ['launching', null]]);
  const row = t.catalog.items.get(attempt);
  assert.equal(row.task, 'arn:aws:ecs:us-east-1:1:task/ci-runner/new2');
  assert.equal(row.generation, null);
  assert.equal(row.source, null);
  assert.equal(row.state, 'active');
  assert.deepEqual(t.catalog.reads, [row.destination]);
});

test('cancellation revokes an active task before cleanup and prevents another attempt', async () => {
  const t = volumeJob();
  const { describeTasks } = t.ecs;
  t.ecs.describeTasks = async (i) => {
    Object.assign(t.github.job, { status: 'completed', conclusion: 'cancelled' });
    return describeTasks(i);
  };
  await t.launch();
  assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'cancelled', JSON.stringify(t.logs));
  assert.equal(t.ecs.tasks.get(task).desiredStatus, 'STOPPED');
  const row = t.catalog.items.get(attempt);
  assert.equal(row.state, 'ended');
  assert.equal(row.task, null);
  assert.equal(t.ecs.requests.length, 1);
});

test('after a lost catalog reply, the launcher recovers only its own durable write by attempt', async () => {
  for (const state of ['launching', 'active']) {
    const t = volumeJob();
    const { put } = t.catalog;
    t.catalog.put = async (i) => {
      await put(i);
      if (i.Item.state === state) throw new Error('lost reply with sensitive SDK details');
    };
    await t.launch();
    const row = t.catalog.items.get(attempt);
    assert.equal(row.state, 'active');
    assert.equal(row.task, task);
    assert.equal(t.ecs.tasks.size, 1);
    assert.deepEqual(t.catalog.reads, [row.destination, attempt]);
    assert.doesNotMatch(JSON.stringify(t.logs), /sensitive/);
  }
});

test('a repeated message or a stale concurrent delivery cannot overwrite an active attempt', async () => {
  const t = volumeJob();
  const message = await t.enqueue();
  await t.launch(message);
  await t.launch(message);
  assert.equal(t.ecs.requests.length, 1);
  const { catalog } = t;
  const winner = structuredClone(catalog.items.get(attempt));
  const other = volumeJob({ catalog, runner: 78 });
  await other.launch(message);
  assert.equal(other.ecs.requests.length, 0);
  assert.deepEqual(catalog.items.get(attempt), winner);
  assert.doesNotMatch(JSON.stringify(other.logs), /condition failed/);
});

test('a changed check run on the same runner cannot use the previous selection on retry', async () => {
  const t = volumeJob();
  const { runTask } = t.ecs;
  t.ecs.runTask = async (i) => {
    if (t.ecs.requests.length) return runTask(i);
    t.ecs.requests.push(i);
    t.github.job.check_run_url = 'https://api.github.com/repos/zeroae/app/check-runs/666';
    return { tasks: [], failures: [{ reason: 'Capacity is unavailable at this time' }] };
  };
  await t.launch();
  assert.equal(t.ecs.requests.length, 1);
  assert.equal(t.catalog.items.get(attempt).state, 'ended');
  assert.equal(t.ecs.tasks.size, 0);
});

test('a concurrent claim stops a replacement, even after ECS reports the first task stopped', async () => {
  const t = volumeJob();
  const { describeTasks } = t.ecs;
  t.ecs.describeTasks = async (i) => {
    const reply = await describeTasks(i);
    const current = t.catalog.items.get(attempt);
    t.catalog.items.set(attempt, { ...current, state: 'claiming' });
    Object.assign(reply.tasks[0], { lastStatus: 'STOPPED', stopCode: 'SpotInterruption' });
    return reply;
  };
  await t.launch();
  assert.equal(t.ecs.requests.length, 1);
  assert.equal(t.catalog.items.get(attempt).state, 'claiming');
  assert.equal(t.catalog.items.get(attempt).task, task);
});

test('a failed bind stops the task, and neither secrets nor assignment data reach logs, catalog or templates', async () => {
  const t = volumeJob({ workflow: 'sensitive-caller.yml', jobId: 'private-job' });
  t.marker.env.SIZE = '157';
  const { put } = t.catalog;
  t.catalog.put = async (i) => {
    if (i.Item.state === 'active') throw new Error('sensitive-sdk-error');
    return put(i);
  };
  await t.launch();
  assert.equal(t.ecs.tasks.get(task).desiredStatus, 'STOPPED');
  assert.equal(t.catalog.items.get(attempt).state, 'ended');
  assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'failed');
  const publicData = JSON.stringify([t.templates, t.logs, [...t.catalog.items.values()]]);
  assert.doesNotMatch(publicData, /sensitive|private-job|ghs_|raw-assignment|signed\.example|157/);
});

test('a task cannot become active if the App no longer confirms the assignment when ECS answers', async () => {
  const t = volumeJob();
  const { runTask } = t.ecs;
  t.ecs.runTask = async (i) => {
    t.github.job.run_attempt++;
    return runTask(i);
  };
  const states = [];
  const { put } = t.catalog;
  t.catalog.put = async (i) => { await put(i); states.push(i.Item.state); };
  await t.launch();
  assert.deepEqual(states, ['launching', 'ended']);
  assert.equal(t.ecs.tasks.get(task).desiredStatus, 'STOPPED');
});

test('a corrupt private assignment cannot put a JSON excerpt in the launch failure', async () => {
  const t = volumeJob();
  t.plan.job = '{"token":ghs_private}';
  await t.launch();
  assert.equal(t.ecs.tasks.size, 0);
  assert.equal(t.catalog.items.size, 0);
  assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'failed');
  assert.doesNotMatch(JSON.stringify(t.logs), /private|invalid|ghs_/);
});

test('a pull request can run cold through a catalog outage but still has to own the assignment', async () => {
  for (const outage of ['initial', 'binding', 'superseded', 'duplicate']) {
    const t = volumeJob({ writer: true });
    t.assignment.event_name = t.github.run.event = 'pull_request';
    t.marker.oidc = false;
    const offline = async () => { throw new Error('private outage'); };
    const { put } = t.catalog;
    if (outage === 'duplicate') {
      t.catalog.items.set(attempt, { pk: attempt, runner_id: 22 });
    } else {
      t.catalog.put = (i) => outage === 'binding' && i.Item.state === 'launching' ? put(i) : offline();
    }
    t.catalog.get = offline;
    if (outage === 'superseded') {
      const { runTask } = t.ecs;
      t.ecs.runTask = (i) => {
        t.github.job.run_attempt++;
        return runTask(i);
      };
    }
    await t.launch();
    const expected = ['duplicate', 'superseded'].includes(outage) ? 'failed' : 'taken over';
    assert.equal(t.logs.find((l) => l.handoff)?.handoff, expected, outage);
    if (outage === 'duplicate') assert.equal(t.ecs.requests.length, 0);
    else {
      const { workspace } = require('./volume-worker.js').bootstrap(t);
      assert.equal(workspace.restore, false);
      assert.equal(workspace.save, false);
      assert.ok(!t.catalog.items.get(attempt)?.save);
    }
    assert.doesNotMatch(JSON.stringify(t.logs), /private outage/);
  }
});
