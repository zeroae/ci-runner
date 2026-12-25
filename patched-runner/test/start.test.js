'use strict';
// The start script as the task runs it, with a stand-in for the runner.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');

const b64 = (s) => Buffer.from(s).toString('base64');
const secret = (o) => gzipSync(JSON.stringify(o)).toString('base64');
const files = { '.runner': '{"agentId":7}', '.credentials': '{"scheme":"OAuth"}', '.credentials_rsaparams': '{"d":"x"}' };
const whole = { job: '{"jobId":"é"}', ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k, b64(v)])) };

// A published version's layout, whose runner reports what it was started with.
function start(bootstrap) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.mkdirSync(path.join(root, 'handoff'));
  fs.copyFileSync(path.join(__dirname, '..', 'start.py'), path.join(root, 'handoff', 'start.py'));
  fs.writeFileSync(path.join(root, 'bin', 'Runner.Listener'),
    `#!${process.execPath}\nconsole.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: process.env }));\nprocess.exit(3);\n`, { mode: 0o755 });
  const r = spawnSync('python3', [path.join(root, 'handoff', 'start.py')], {
    cwd: os.tmpdir(), encoding: 'utf8', env: { PATH: process.env.PATH, KEPT: 'yes', ...(bootstrap && { WORKER_BOOTSTRAP: bootstrap }) },
  });
  const read = (f) => fs.existsSync(path.join(root, f)) && { text: fs.readFileSync(path.join(root, f), 'utf8'), mode: fs.statSync(path.join(root, f)).mode & 0o777 };
  const left = Object.fromEntries([...Object.keys(files), '.assigned-job'].map((f) => [f, read(f)]));
  const realRoot = fs.realpathSync(root);
  fs.rmSync(root, { recursive: true });
  return { ...r, left, root: realRoot, runner: r.stdout && JSON.parse(r.stdout) };
}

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
    assert.equal(r.runner, '');
    assert.ok(Object.values(r.left).every((f) => !f), 'no file is left behind');
  }
});

test('GitHub\'s worker takes command: and entrypoint:, whether or not GitHub has switched them on', () => {
  assert.equal(start(secret(whole)).runner.env.ACTIONS_SERVICE_CONTAINER_COMMAND, 'true');
});
