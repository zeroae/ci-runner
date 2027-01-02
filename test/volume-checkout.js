'use strict';
// With actions/checkout v6.1.0 in build/checkout (as in test.yml), run
// node --test test/volume-checkout.js. Git only sees a local remote.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { gzipSync, gunzipSync } = require('node:zlib');
const { start, prepare } = require('../patched-runner/test/task.js');
const { temp } = require('./temp.js');
const { volumeJob } = require('./volume-job.js');

const checkout = path.resolve(__dirname, '../build/checkout/dist/index.js');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// The task sees a fresh copy at the checkout mount. Map the runner's home
// into a disposable folder and use the launcher's actual secret and layout.
function resume(t, published) {
  const runner = JSON.parse(t.templates[0]).Resources.TaskDefinition.Properties.ContainerDefinitions[0];
  const layout = JSON.parse(runner.Environment.find((e) => e.Name === 'SERVICE_LAYOUT').Value);
  const data = JSON.parse(gunzipSync(Buffer.from(JSON.parse(t.secrets[0]).runner, 'base64')));
  const task = start((dir, root) => {
    assert.equal(data.workspace.path, '/home/runner/_work/renamed/renamed');
    data.workspace.path = dir;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.cpSync(published, dir, { recursive: true });
    fs.writeFileSync(path.join(root, 'bin/mountpoint'), `#!/bin/sh\ntest "$3" = "${dir}"\n`, { mode: 0o755 });
    return gzipSync(JSON.stringify(data)).toString('base64');
  }, layout, 'renamed');
  assert.equal(task.status, 3, task.stderr);
  const hook = prepare(task, [{ image: t.marker.image, environmentVariables: { SAVE: 'false', SIZE: '2' } }]);
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(task.runner.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined);
  return task;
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
  const published = temp('published-');
  git(published, 'clone', '--quiet', '--no-local', remote, '.');
  git(published, 'remote', 'set-url', 'origin', 'https://github.com/zeroae/app');
  fs.writeFileSync(path.join(published, 'product'), 'ignored bytes');
  fs.writeFileSync(path.join(path.dirname(published), 'sibling'), 'unrelated');
  const sha = commit('next');

  const writer = volumeJob({ sha: old });
  await writer.launch();
  const { catalog } = writer;
  const { destination } = catalog.items.get('attempt/123/444/2/987');
  const snapshot = 'snap-12345678123456789';
  const head = { pk: destination, generation: 1, snapshot, repo: 'zeroae/app', sizeInGiB: 1, expiresAt: writer.now() + 86400e3 };
  catalog.items.set(destination, structuredClone(head));
  const repo = 'zeroae/renamed';
  for (const job of [556, 557]) {
    const t = volumeJob({ catalog, repo, sha, job, check: job, runner: job });
    t.ec2.snapshots.set(snapshot, { SnapshotId: snapshot, State: 'completed', Encrypted: true, VolumeSize: 1 });
    t.marker.env.SIZE = '2';
    await t.launch();
    const disk = t.ecs.requests[0].volumeConfigurations[0].managedEBSVolume;
    assert.equal(disk.snapshotId, snapshot);
    assert.equal(disk.sizeInGiB, 2);
    const { workspace, root, runner } = resume(t, published);
    const read = (file) => fs.readFileSync(path.join(workspace, file), 'utf8');
    assert.equal(fs.realpathSync(workspace), workspace);
    assert.equal(read('product'), 'ignored bytes');
    assert.equal(read('tracked'), 'base');
    assert.equal(git(workspace, 'rev-parse', 'HEAD'), old);
    assert.deepEqual(fs.readdirSync(workspace).sort(), ['.git', '.gitignore', 'product', 'tracked']);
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
    assert.equal(read('tracked'), 'next');
    assert.equal(read('product'), 'ignored bytes');
    assert.doesNotMatch(read('.git/config'), /extraheader|local-placeholder|ghs_|\.credentials/i);
    fs.writeFileSync(path.join(workspace, 'product'), 'private change');
    assert.deepEqual(catalog.items.get(destination), head);
  }
});
