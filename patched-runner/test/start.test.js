'use strict';
// The start script as the task runs it, with a stand-in for the runner.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { start, prepare } = require('./task.js');

const b64 = (s) => Buffer.from(s).toString('base64');
const secret = (o) => gzipSync(JSON.stringify(o)).toString('base64');
const files = { '.runner': '{"agentId":7}', '.credentials': '{"scheme":"OAuth"}', '.credentials_rsaparams': '{"d":"x"}' };
const whole = { job: '{"jobId":"é"}', ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k, b64(v)])) };

const marker = { id: 'disk', image: 'zeroae/volume:v1', ports: [], env: ['SAVE', 'SIZE'] };
const workspaceSecret = (dir) => secret({ ...whole, workspace: { version: 2, path: dir, env: { SAVE: 'false', SIZE: '117' }, restore: false } });

function startWithDisk(layout = [marker]) {
  return start((dir, root) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    fs.chmodSync(dir, 0o555);
    // Simulate the OS mount table. Only the checkout is a mount.
    fs.writeFileSync(path.join(root, 'bin/mountpoint'), `#!/bin/sh\ntest "$3" = "${dir}"\n`, { mode: 0o755 });
    return workspaceSecret(dir);
  }, layout);
}

test('only a job with a volume marker disables the image flag that prints the assignment to the task log', () => {
  const { env } = startWithDisk().runner;
  assert.equal(env.CI_WORKSPACE_VERSION, '2');
  assert.equal(env.ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT, undefined);
  assert.equal(start(secret(whole), [cache]).runner.env.CI_WORKSPACE_VERSION, undefined);
  assert.equal(startWithDisk([cache, marker]).runner.env.ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT, undefined);
  assert.equal(start(secret(whole), [cache]).runner.env.ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT, '1');
});

test('the runner gets an empty writable checkout directory with its own files outside the checkout', () => {
  const r = startWithDisk();
  assert.equal(r.status, 3, r.stderr);
  assert.equal(fs.realpathSync(r.workspace), r.workspace);
  assert.equal(fs.statSync(r.workspace).uid, process.getuid());
  assert.equal(fs.statSync(r.workspace).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(r.workspace), []);
  fs.writeFileSync(path.join(r.workspace, 'checkout'), 'ok');
  for (const [f, text] of Object.entries({ ...files, '.assigned-job': whole.job })) assert.equal(r.left[f].text, text);
  assert.equal(r.runner.env.WORKER_BOOTSTRAP, undefined);
});

const workerMarker = { image: marker.image, portMappings: [], environmentVariables: { SIZE: '117', SAVE: 'false' } };

test('the worker checks the volume marker and GitHub workspace against startup before the first step', () => {
  const task = startWithDisk();
  const good = prepare(task, [workerMarker]);
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(good.response.context.services, [{ id: 'disk', network: 'task', ports: {} }]);
  for (const [change, dir] of [
    [{}, task.root], [{ image: 'hidden' }], [{ createOptions: 'hidden' }], [{ portMappings: ['hidden'] }],
    [{ environmentVariables: { SAVE: 'hidden', SIZE: '117' } }], [{ environmentVariables: { SAVE: 'false', SIZE: 'hidden' } }],
    [{ environmentVariables: { SAVE: 'false', hidden: '117' } }], [{ userMountVolumes: [{ userProvidedValue: 'hidden' }] }],
  ]) {
    const r = prepare(task, [{ ...workerMarker, ...change }], dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /workspace|volume marker/i);
    assert.doesNotMatch(r.stderr, /hidden|117|_work/);
    assert.equal(r.response, '');
  }
});

const cache = { id: 'cache', image: 'redis', ports: ['6379:6379'], env: [], volumes: ['workspace:/data'] };
const web = { id: 'web', image: 'nginx', ports: ['80/tcp'], env: [] };
const workerCache = { image: 'redis', portMappings: ['6379:6379'], userMountVolumes: [{ userProvidedValue: 'workspace:/data' }] };
const workerWeb = { image: 'nginx', portMappings: ['80/tcp'] };

test('each service keeps its ports in the job context wherever the marker appears', () => {
  // The worker assigns each response to the service at that index.
  const db = { id: 'cache', network: 'task', ports: { 6379: '6379' } };
  const disk = { id: 'disk', network: 'task', ports: {} };
  const http = { id: 'web', network: 'task', ports: { 80: '80' } };
  for (const [layout, services, expected] of [
    [[marker, cache, web], [workerMarker, workerCache, workerWeb], [disk, db, http]],
    [[cache, marker, web], [workerCache, workerMarker, workerWeb], [db, disk, http]],
    [[cache, web, marker], [workerCache, workerWeb, workerMarker], [db, http, disk]],
  ]) {
    const task = startWithDisk(layout);
    assert.equal(task.status, 3, task.stderr);
    const r = prepare(task, services);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.response.context.services, expected);
  }
});

test('a marker disagreement among services stops setup without reporting ports or marker values', () => {
  const task = startWithDisk([cache, marker, web]);
  for (const services of [
    [workerMarker, workerCache, workerWeb],
    [workerCache, workerWeb, workerMarker],
    [workerCache, { ...workerMarker, environmentVariables: { SAVE: 'false', SIZE: 'hidden' } }, workerWeb],
    [workerCache, { ...workerMarker, registry: { username: 'hidden', password: 'hidden' } }, workerWeb],
  ]) {
    const r = prepare(task, services);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /volume marker/i);
    assert.doesNotMatch(r.stderr, /hidden|117|_work/);
    assert.equal(r.response, '');
  }
  const changed = prepare(task, [workerCache, workerMarker, { ...workerWeb, portMappings: ['81'] }]);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /web.*ports/);
  assert.equal(changed.response, '');
});

test('setup refuses missing workspace support, an ordinary directory, a symlink or the wrong mount before starting the listener', () => {
  for (const problem of ['old launcher', 'no marker', 'ordinary', 'link', 'parent', 'occupied', 'mount check error']) {
    const r = start((dir, root) => {
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      if (problem === 'link') fs.symlinkSync(root, dir);
      else fs.mkdirSync(dir);
      if (problem === 'occupied') fs.writeFileSync(path.join(dir, 'leftover'), '');
      if (problem === 'mount check error') fs.writeFileSync(path.join(root, 'bin/mountpoint'), '', { mode: 0o755 });
      else if (problem !== 'ordinary') fs.writeFileSync(path.join(root, 'bin/mountpoint'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      return problem === 'old launcher' ? secret(whole) : workspaceSecret(problem === 'parent' ? path.dirname(dir) : dir);
    }, problem === 'no marker' ? [] : [marker]);
    assert.equal(r.runner, '', problem);
    assert.equal(r.status, 78, problem);
    assert.match(r.stderr, /workspace/i);
    assert.doesNotMatch(r.stderr, /117|_work|Traceback/);
    assert.ok(Object.values(r.left).every((f) => !f));
  }
});

test('the runner resumes the job from its secret, with the task\'s status its own', () => {
  const r = start(secret({ ...whole, archive: 'https://signed.example/ignored' }));
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual(r.runner.args, ['run']);
  assert.equal(r.runner.cwd, r.root);
  assert.equal(r.runner.env.CI_RESUME_JOB, '1');
  assert.equal(r.runner.env.ACTIONS_RUNNER_CONTAINER_HOOKS, path.join(r.root, 'handoff', 'hook.js'));
  for (const [f, text] of Object.entries({ ...files, '.assigned-job': whole.job })) assert.deepEqual(r.left[f], { text, mode: 0o600 }, f);
});

test('the secret is gone from the environment the job\'s steps inherit, and the rest is kept', () => {
  const value = secret(whole);
  const { env } = start(value).runner;
  assert.equal(env.KEPT, 'yes');
  assert.equal(env.WORKER_BOOTSTRAP, undefined);
  assert.ok(!Object.values(env).includes(value));
  assert.equal(env.LC_CTYPE, undefined, 'Python sets a locale of its own, which an ordinary job lacks');
});

test('without a whole secret the runner does not start', () => {
  for (const s of [undefined, 'not base64 gzip', secret({ job: '{}' })]) {
    const r = start(s);
    assert.notEqual(r.status, 0);
    assert.notEqual(r.status, 78);
    assert.equal(r.runner, '');
    assert.ok(Object.values(r.left).every((f) => !f), 'no file is left behind');
  }
});

test('GitHub\'s worker takes command: and entrypoint:, whether or not GitHub has switched them on', () => {
  assert.equal(start(secret(whole)).runner.env.ACTIONS_SERVICE_CONTAINER_COMMAND, 'true');
});

function restored(seed, change = {}) {
  return start((dir, root) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(root, 'bin/mountpoint'), `#!/bin/sh\ntest "$3" = "${dir}"\n`, { mode: 0o755 });
    seed(dir, root);
    return secret({ ...whole, workspace: {
      version: 2, restore: true, path: dir, env: { SAVE: 'false', SIZE: '1' }, sizeInGiB: 1, ...change,
    } });
  }, [marker]);
}

test('only a compatible launcher can authorize a nonempty writable mount, and the worker checks the same directory', () => {
  const seed = (dir) => fs.writeFileSync(path.join(dir, 'product'), 'saved');
  const worker = { ...workerMarker, environmentVariables: { SAVE: 'false', SIZE: '1' } };
  const task = restored(seed);
  assert.equal(task.status, 3, task.stderr);
  assert.equal(prepare(task, [worker]).status, 0);
  assert.equal(fs.readFileSync(path.join(task.workspace, 'product'), 'utf8'), 'saved');
  assert.deepEqual(fs.readdirSync(task.workspace), ['product']);
  fs.writeFileSync(path.join(task.workspace, 'product'), 'changed');
  fs.renameSync(task.workspace, task.workspace + '-old');
  fs.mkdirSync(task.workspace);
  assert.equal(prepare(task, [worker]).status, 1);
  for (const change of [{ version: 1 }, { restore: false }, { restore: 'true' }, { restore: undefined }]) {
    const failed = restored(seed, change);
    assert.equal(failed.status, 78);
    assert.equal(failed.runner, '');
  }
});

test('startup rejects escaping links, special files and redirected Git metadata before resuming', () => {
  for (const seed of [
    (dir) => fs.symlinkSync('../../.credentials', path.join(dir, 'private-link')),
    (dir) => fs.symlinkSync('/mnt/services/workspace', path.join(dir, 'private-link')),
    (dir) => fs.symlinkSync('private-link', path.join(dir, 'private-link')),
    (dir) => {
      fs.mkdirSync(path.join(dir, 'build'));
      fs.symlinkSync('..', path.join(dir, 'build/up'));
      fs.symlinkSync('build/up/../sibling', path.join(dir, 'private-link'));
    },
    (dir) => fs.symlinkSync('other', path.join(dir, '.git')),
    (dir) => fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /tmp/private-link'),
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
      fs.symlinkSync('../../../.credentials', path.join(dir, '.git/config'));
    },
    (dir) => assert.equal(spawnSync('mkfifo', [path.join(dir, 'private-link')]).status, 0),
  ]) {
    const task = restored(seed);
    assert.equal(task.status, 78, String(seed));
    assert.equal(task.runner, '');
    assert.ok(Object.values(task.left).every((f) => !f));
    assert.doesNotMatch(task.stderr, /\.credentials|private-link|Traceback/);
  }
  const safe = restored((dir) => {
    fs.mkdirSync(path.join(dir, 'build'));
    fs.symlinkSync('../lib', path.join(dir, 'build/link'));
  });
  assert.equal(safe.status, 3, safe.stderr);
});

test('a larger disk request cannot silently resume on an undersized filesystem', () => {
  const disk = fs.statfsSync(os.tmpdir());
  const bigger = Math.ceil(disk.blocks * disk.bsize / 2 ** 30 * 2) + 1;
  const task = restored(() => {}, { sizeInGiB: bigger, env: { SAVE: 'false', SIZE: String(bigger) } });
  assert.equal(task.status, 78);
  assert.match(task.stderr, /workspace.*SIZE/);
  assert.doesNotMatch(task.stderr, new RegExp(String(bigger)));
});
