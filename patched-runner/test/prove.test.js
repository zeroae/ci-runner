'use strict';
// prove.js against a fake GitHub, which answers as GitHub's API description says
// and runs the proof workflow's own check of the version (patched-runner-proof.yml).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createProof } = require('../prove.js');

const T0 = Date.parse('2026-12-24T12:00:00Z');
const VERSION = '2.340.0-ba9876543210';
const CANARY = 'canary';
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ENV = { PROOF_APP_ID: '42', PROOF_APP_PRIVATE_KEY: keys.privateKey.export({ type: 'pkcs1', format: 'pem' }), PROOF_CANARY_REPO: CANARY };
const REPO = `/repos/zeroae/${CANARY}`;
const LINK = `https://github.com/zeroae/${CANARY}/actions/runs/9001`;

const workflow = fs.readFileSync(path.join(__dirname, '..', 'patched-runner-proof.yml'), 'utf8');
const checkOfVersion = workflow.match(/- name: The job runs on the version under test\n {8}run: \|\n((?: {10}.*\n)+)/)[1];
const inputs = [...workflow.match(/\n {4}inputs:\n((?: {6}.*\n)+)/)[1].matchAll(/^ {6}(\w+):$/gm)].map((m) => m[1]);

function isApp(authorization) {
  const [head, body, signature] = authorization.replace('Bearer ', '').split('.');
  return JSON.parse(Buffer.from(body, 'base64url')).iss === '42'
    && crypto.verify('sha256', Buffer.from(`${head}.${body}`), keys.publicKey, Buffer.from(signature, 'base64url'));
}

// `candidate` is the version the canary repo's jobs run on. The run ends `takes`
// ms after its start as `conclusion`, or as its check of the version says; an
// ordinary cancellation does nothing if `stuck`. `answer` may stand in for GitHub's.
function setup({ candidate = VERSION, takes = 90e3, conclusion, stuck, answer = () => undefined, env = ENV } = {}) {
  let clock = T0;
  let run;
  const calls = [];
  const out = [];
  const err = [];
  const fetch = async (url, init) => {
    const call = `${init.method} ${url.replace('https://api.github.com', '')}`;
    const body = init.body && JSON.parse(init.body);
    calls.push([call, body]);
    const res = (status, json) => ({ ok: status < 300, status, json: async () => { if (json === undefined) throw new SyntaxError('no body'); return json; } });
    const other = answer(call, calls.filter(([c]) => c === call).length);
    if (other instanceof Error) throw other;
    if (other) return res(...other);
    const app = init.headers.authorization !== 'Bearer t' && isApp(init.headers.authorization);
    if (call === `GET ${REPO}/installation` && app) return res(200, { id: 181 });
    if (call === 'POST /app/installations/181/access_tokens' && app) return res(201, { token: 't' });
    if (app) return res(401, { message: 'Bad credentials' });
    if (call === `POST ${REPO}/actions/workflows/patched-runner-proof.yml/dispatches`) {
      if (body.ref !== 'main' || Object.keys(body.inputs).some((i) => !inputs.includes(i))) return res(422, { message: 'Unexpected inputs provided' });
      const checked = spawnSync('bash', ['-e', '-c', checkOfVersion], { env: { PATH: process.env.PATH, VERSION: body.inputs.version, CI_RUNNER_VERSION: candidate } });
      run = { ends: clock + takes, conclusion: conclusion || (checked.status === 0 ? 'success' : 'failure') };
      return body.return_run_details ? res(200, { workflow_run_id: 9001, html_url: LINK }) : res(204);
    }
    if (call === `GET ${REPO}/actions/runs/9001`) return clock >= run.ends ? res(200, { status: 'completed', conclusion: run.conclusion, html_url: LINK }) : res(200, { status: 'queued', conclusion: null });
    const cancel = call.match(/^POST .*\/actions\/runs\/9001\/(cancel|force-cancel)$/);
    if (cancel) {
      if (!stuck || cancel[1] === 'force-cancel') run = { ends: clock + 5e3, conclusion: 'cancelled' };
      return res(202, {});
    }
    return res(404, { message: 'Not Found' });
  };
  const prove = createProof({
    fetch, env, now: () => clock, sleep: async (ms) => { clock += ms; },
    print: (l) => out.push(l), explain: (l) => err.push(l),
  });
  return { prove, out, err, calls, of: (re) => calls.filter(([c]) => re.test(c)), minutes: () => (clock - T0) / 60e3 };
}

test('a version whose proof job succeeds has passed', async () => {
  const t = setup();
  assert.equal(await t.prove(VERSION), 0);
  assert.deepEqual([t.out, t.err], [['proof passed'], []]);
  assert.equal(t.of(/cancel/).length, 0);
  assert.deepEqual(t.of(/dispatches/).map(([, b]) => b.inputs), [{ version: VERSION }]);
  // The token can do no more than the proof needs.
  assert.deepEqual(t.of(/access_tokens/)[0][1], { repositories: [CANARY], permissions: { actions: 'write' } });
});

test('a job that fails, or that someone cancels, fails the proof with how it ended', async () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped']) {
    const t = setup({ conclusion });
    assert.equal(await t.prove(VERSION), 1);
    assert.deepEqual([t.out, t.err], [['proof failed'], [`the proof job ended as ${conclusion}`]]);
  }
});

test('a job that ran on another version, or on no patched runner, fails the proof', async () => {
  for (const candidate of ['2.339.1-0123456789ab', '']) {
    const t = setup({ candidate });
    assert.equal(await t.prove(VERSION), 1);
    assert.deepEqual(t.out, ['proof failed']);
  }
});

test('a job that hasn\'t finished after 20 minutes is cancelled, and fails the proof', async () => {
  const t = setup({ takes: Infinity });
  assert.equal(await t.prove(VERSION), 1);
  assert.deepEqual([t.out, t.err], [['proof failed'], ['the proof job had not finished after 20 minutes, and was cancelled']]);
  assert.deepEqual(t.of(/cancel/).map(([c]) => c), [`POST ${REPO}/actions/runs/9001/cancel`]);
  assert.ok(t.minutes() >= 20 && t.minutes() < 21, `${t.minutes()} minutes`);
});

test('a job that ignores its cancellation is cancelled by force; one that can\'t be is said to be left', async () => {
  const forced = setup({ takes: Infinity, stuck: true });
  assert.equal(await forced.prove(VERSION), 1);
  assert.match(forced.err[0], /, and was cancelled$/);
  const left = setup({ takes: Infinity, answer: (call) => (/cancel/.test(call) ? [500, {}] : undefined) });
  assert.equal(await left.prove(VERSION), 1);
  assert.deepEqual([left.out, left.err], [['proof failed'], ['the proof job had not finished after 20 minutes, and could not be cancelled']]);
  assert.ok(left.minutes() < 25);
});

test('a run that can\'t be started fails the proof at once', async () => {
  for (const [answer, why] of [
    [[404, { message: 'Not Found' }], 'starting the proof job: GitHub answered 404'],
    [new TypeError('fetch failed'), 'starting the proof job: GitHub didn\'t answer'],
    // Without the run's id, any run waited for could be another one's.
    [[204], 'GitHub didn\'t say which run it started'],
  ]) {
    const t = setup({ answer: (call) => (/dispatches/.test(call) ? answer : undefined) });
    assert.equal(await t.prove(VERSION), 1);
    assert.deepEqual([t.out, t.err, t.minutes()], [['proof failed'], [why], 0]);
  }
});

test('reads that fail for a while don\'t fail the proof', async () => {
  const t = setup({ answer: (call, n) => (/GET .*\/runs\//.test(call) && n < 5 ? [new TypeError('fetch failed'), [502, {}], [200]][n % 3] : undefined) });
  assert.equal(await t.prove(VERSION), 0);
});

test('nothing printed names the canary repo or links to its run, whichever call to GitHub fails', async () => {
  const words = `${LINK} of zeroae/${CANARY} failed`;
  const steps = [/\/installation$/, /access_tokens/, /dispatches/, /GET .*\/runs\//, /cancel/];
  for (const step of steps) {
    for (const answer of [[404, { message: words }], Object.assign(new TypeError(words), { cause: new Error(words) }), [200, { conclusion: words, message: words }]]) {
      const t = setup({ takes: Infinity, answer: (call) => (step.test(call) ? answer : undefined) });
      assert.equal(await t.prove(VERSION), 1);
      assert.deepEqual(t.out, ['proof failed']);
      assert.equal(t.err.length, 1);
      assert.doesNotMatch(t.err[0], /canary|https?:|github\.com/, String(step));
    }
  }
});

test('without a version, or a setting it needs, nothing is started', async () => {
  for (const version of [undefined, '', 'live', `${VERSION}\n::warning::x`]) {
    const t = setup();
    assert.equal(await t.prove(version), 1);
    assert.deepEqual([t.out, t.err, t.calls], [['proof failed'], ['give the name of a version, such as 2.339.1-0123456789ab'], []]);
  }
  for (const name of Object.keys(ENV)) {
    const t = setup({ env: { ...ENV, [name]: '' } });
    assert.equal(await t.prove(VERSION), 1);
    assert.deepEqual([t.out, t.err, t.calls], [['proof failed'], [`${name} is not set`], []]);
  }
  const bad = setup({ env: { ...ENV, PROOF_APP_PRIVATE_KEY: 'not a key' } });
  assert.equal(await bad.prove(VERSION), 1);
  assert.deepEqual([bad.out, bad.err, bad.calls], [['proof failed'], ['PROOF_APP_PRIVATE_KEY can\'t sign'], []]);
});

test('as a command it answers by its exit status, and by one line on its output', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'prove.js'), VERSION], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'proof failed\n', 'PROOF_APP_ID is not set\n']);
});
