'use strict';
// The start script as the task runs it, with a stand-in for the runner.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { temp } = require('../../test/temp.js');

const b64 = (s) => Buffer.from(s).toString('base64');
const secret = (o) => gzipSync(JSON.stringify(o)).toString('base64');
const files = { '.runner': '{"agentId":7}', '.credentials': '{"scheme":"OAuth"}', '.credentials_rsaparams': '{"d":"x"}' };
const whole = { job: '{"jobId":"é"}', ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k, b64(v)])) };

// A published version's layout, whose runner reports what it was started with.
function start(bootstrap, layout = []) {
  const root = temp('start-');
  fs.mkdirSync(path.join(root, 'bin'));
  fs.mkdirSync(path.join(root, 'handoff'));
  for (const file of ['start.py', 'hook.js']) fs.copyFileSync(path.join(__dirname, '..', file), path.join(root, 'handoff', file));
  const workspace = path.join(fs.realpathSync(root), '_work', 'app', 'app');
  if (typeof bootstrap === 'function') bootstrap = bootstrap(workspace, root);
  fs.writeFileSync(path.join(root, 'bin', 'Runner.Listener'),
    `#!${process.execPath}\nconsole.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: process.env }));\nprocess.exit(3);\n`, { mode: 0o755 });
  const r = spawnSync('python3', [path.join(root, 'handoff', 'start.py')], {
    cwd: os.tmpdir(), encoding: 'utf8', env: {
      PATH: path.join(root, 'bin') + ':' + process.env.PATH, KEPT: 'yes', SERVICE_LAYOUT: JSON.stringify(layout),
      ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT: '1',
      ...(bootstrap && { WORKER_BOOTSTRAP: bootstrap }),
    },
  });
  const read = (f) => fs.existsSync(path.join(root, f)) && { text: fs.readFileSync(path.join(root, f), 'utf8'), mode: fs.statSync(path.join(root, f)).mode & 0o777 };
  const left = Object.fromEntries([...Object.keys(files), '.assigned-job'].map((f) => [f, read(f)]));
  const realRoot = fs.realpathSync(root);
  return { ...r, left, root: realRoot, workspace, runner: r.stdout && JSON.parse(r.stdout) };
}

const marker = { id: 'disk', image: 'zeroae/volume:v1', ports: [], env: ['SAVE', 'SIZE'] };
const workspaceSecret = (dir) => secret({ ...whole, workspace: { path: dir, env: { SAVE: 'false', SIZE: '117' } } });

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
  assert.equal(startWithDisk().runner.env.ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT, undefined);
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

function prepare({ runner, root, workspace }, services, dir = workspace) {
  const responseFile = path.join(root, 'response');
  fs.writeFileSync(responseFile, '');
  const input = JSON.stringify({ command: 'prepare_job', responseFile, args: { services } });
  const { status, stderr } = spawnSync(process.execPath, [runner.env.ACTIONS_RUNNER_CONTAINER_HOOKS], {
    input, encoding: 'utf8', env: { ...runner.env, GITHUB_WORKSPACE: dir },
  });
  const text = fs.readFileSync(responseFile, 'utf8');
  return { status, stderr, response: text && JSON.parse(text) };
}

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
