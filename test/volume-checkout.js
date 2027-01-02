'use strict';
// With actions/checkout v6.1.0 in build/checkout (as in test.yml), run
// node --test test/volume-checkout.js. Git only sees a local remote.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { resume, completion, permission } = require('./volume-worker.js');
const { volumeBroker } = require('./volume-save.js');
const { volumeSweep } = require('./volume-sweep.js');
const { createHandler } = require('../functions/volume-publisher.js');
const { temp } = require('./temp.js');
const { volumeJob } = require('./volume-job.js');

const checkout = path.resolve(__dirname, '../build/checkout/dist/index.js');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function checkOut({ workspace, runner, root }, remote, repo, sha) {
  const checked = spawnSync(process.execPath, [checkout], {
    cwd: workspace, encoding: 'utf8', timeout: 20000, env: {
      ...runner.env, HOME: root, RUNNER_TEMP: root, GITHUB_WORKSPACE: workspace,
      GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push',
      INPUT_TOKEN: 'local-placeholder', INPUT_CLEAN: 'false', 'INPUT_PERSIST-CREDENTIALS': 'false',
      GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.file://' + remote + '.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://github.com/' + repo,
    },
  });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(git(workspace, 'rev-parse', 'HEAD'), sha);
}

test('checkout v6 fetches the new commit after a rename, keeping ignored products in independent writable copies', async () => {
  const remote = temp('origin-');
  git(remote, 'init', '-q', '-b', 'main');
  const commit = (message) => {
    fs.writeFileSync(path.join(remote, 'tracked'), message);
    git(remote, 'add', '.');
    git(remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', message);
    return git(remote, 'rev-parse', 'HEAD');
  };
  fs.writeFileSync(path.join(remote, '.gitignore'), 'product\n');
  const old = commit('base');
  const writer = volumeJob({ writer: true, sha: old });
  await writer.launch();
  const { catalog } = writer;
  const broker = volumeBroker(writer);
  const task = resume(writer);
  const setup = task.prepare(permission);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(writer.ecs.requests[0].volumeConfigurations[0].managedEBSVolume.snapshotId, undefined);
  checkOut(task, remote, 'zeroae/app', old);
  fs.writeFileSync(path.join(task.workspace, 'product'), 'ignored bytes');
  fs.writeFileSync(path.join(path.dirname(task.workspace), 'sibling'), 'unrelated');
  task.cleanup(setup.response);

  // Copy the mount at the fake EC2 boundary, while the broker still sees
  // the running writer. The published bytes can only come from this call.
  const copies = new Map();
  const { createSnapshot } = broker.ec2;
  broker.ec2.createSnapshot = async (input) => {
    const result = await createSnapshot(input);
    const copy = temp('published-');
    fs.cpSync(task.workspace, copy, { recursive: true });
    copies.set(result.SnapshotId, copy);
    return result;
  };
  const save = completion(task, broker);
  const output = await save.run();
  assert.match(output, /pending receipt/);
  const { destination, snapshot } = catalog.items.get(broker.attempt);
  assert.equal(catalog.items.has(destination), false);
  assert.equal(writer.github.job.status, 'in_progress');
  const publish = createHandler(broker.deps);
  writer.ecs.tasks.clear();
  Object.assign(writer.github.job, { status: 'completed', conclusion: 'success' });
  await publish();
  assert.equal(catalog.items.has(destination), false);
  broker.snapshots[0].State = 'completed';
  await publish();
  const head = structuredClone(catalog.items.get(destination));
  assert.equal(head.generation, 1);
  assert.equal(head.snapshot, snapshot);
  assert.deepEqual(broker.logs.map(({ attempt, state }) => [attempt, state]), [
    [broker.attempt, 'pending'], [broker.attempt, 'retry'], [broker.attempt, 'published'],
  ]);
  const diagnostics = [writer.templates, writer.logs, broker.logs, output, save.args];
  const sha = commit('next');
  const repo = 'zeroae/renamed';
  for (const job of [556, 557]) {
    const t = volumeJob({ catalog, repo, sha, job, check: job, runner: job, start: writer.now() + 86400e3 });
    t.ec2.snapshots.set(snapshot, broker.snapshots[0]);
    if (job === 556) t.marker.env.SIZE = '51';
    await t.launch();
    const disk = t.ecs.requests[0].volumeConfigurations[0].managedEBSVolume;
    assert.equal(disk.snapshotId, snapshot);
    assert.equal(disk.sizeInGiB, job === 556 ? 51 : 50);
    if (job === 556) {
      const undersized = resume(t, undefined, 50);
      assert.equal(undersized.status, 78);
      assert.match(undersized.stderr, /filesystem is smaller/);
    }
    const reader = resume(t, ({ path }) => fs.cpSync(copies.get(disk.snapshotId), path, { recursive: true }));
    assert.equal(reader.status, 3, reader.stderr);
    const hook = reader.prepare();
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(reader.runner.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined);
    assert.equal(reader.runner.env.ACTIONS_RUNNER_HOOK_JOB_COMPLETED, undefined);
    const { workspace } = reader;
    const read = (file) => fs.readFileSync(path.join(workspace, file), 'utf8');
    assert.equal(fs.realpathSync(workspace), workspace);
    assert.equal(read('product'), 'ignored bytes');
    assert.equal(read('tracked'), 'base');
    assert.equal(git(workspace, 'rev-parse', 'HEAD'), old);
    assert.deepEqual(fs.readdirSync(workspace).sort(), ['.git', '.gitignore', 'product', 'tracked']);
    assert.doesNotMatch(read('.git/config'), /extraheader|local-placeholder|ghs_|request-secret|temporary-secret|raw-assignment|eyJ/i);
    checkOut(reader, remote, repo, sha);
    assert.equal(read('tracked'), 'next');
    assert.equal(read('product'), 'ignored bytes');
    assert.doesNotMatch(read('.git/config'), /extraheader|local-placeholder|ghs_|\.credentials/i);
    fs.writeFileSync(path.join(workspace, 'product'), 'private change');
    reader.cleanup(hook.response);
    t.ecs.tasks.clear();
    diagnostics.push(t.logs, t.templates, hook.stderr, read('.git/config'));
    head.expiresAt = Math.max(head.expiresAt, Date.parse(t.github.job.steps[0].started_at) + 7 * 86400e3);
    assert.deepEqual(catalog.items.get(destination), head);
  }
  assert.equal(broker.snapshots.length, 1);
  const { sweep, logs } = volumeSweep(broker, () => writer.now() + 2 * 86400e3);
  await sweep();
  assert.deepEqual([...catalog.items.keys()].sort(), [broker.attempt, destination, 'quota/123']);
  assert.deepEqual(catalog.items.get(destination), head);
  assert.deepEqual([...copies.keys()], [snapshot]);
  assert.doesNotMatch(JSON.stringify([diagnostics, logs]), /raw-assignment|ghs_|request-secret|temporary-secret|eyJ|signed\.example/);
});
