'use strict';
// prove.js against a fake GitHub, which answers as GitHub's API description says
// and runs the proof workflow's own check of the version (patched-runner-proof.yml).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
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
const stepOf = (name) => workflow.match(new RegExp(`- name: ${name}\\n {8}run: \\|\\n((?: {10}.*\\n)+)`))[1];
const checkOfVersion = stepOf('The job runs on the version under test');
const runName = (given) => workflow.match(/^run-name: (.*)$/m)[1].replace(/\$\{\{ inputs\.(\w+) \}\}/g, (_, i) => given[i] || '').trim();
// The labels of each of the workflow's jobs, one for each architecture of its matrix, in
// the run 9001's first attempt.
const arches = (workflow.match(/^ +arch: \[(.*)\]$/m) || [, 'x64'])[1].split(', ');
const labelsOf = (arch, index) => workflow.match(/^ {4}runs-on: \[(.*)\]$/m)[1].replaceAll('"', '').split(', ')
  .map((l) => l.replace(/\$\{\{ (.*?) \}\}/g, (_, of) => ({ 'matrix.arch': arch, 'github.run_id': 9001, 'github.run_attempt': 1, 'strategy.job-index': index })[of]));
const inputs = [...workflow.match(/\n {4}inputs:\n((?: {6}.*\n)+)/)[1].matchAll(/^ {6}(\w+):$/gm)].map((m) => m[1]);

function isApp(authorization) {
  const [head, body, signature] = authorization.replace('Bearer ', '').split('.');
  return JSON.parse(Buffer.from(body, 'base64url')).iss === '42'
    && crypto.verify('sha256', Buffer.from(`${head}.${body}`), keys.publicKey, Buffer.from(signature, 'base64url'));
}

// `candidate` is the version the canary repo's jobs run on. Each job ends `takes`
// ms after its start as `conclusion`, or as its check of the version says, and the run
// with its last job. `jobs` has other values of these for one architecture's job, and
// `copy` names the architectures that the canary repo's copy of the workflow knows. The run
// ends as `ended`, if given, whatever its jobs do. An
// ordinary cancellation does nothing if `stuck`. `answer` may stand in for GitHub's,
// and `lost` starts the run without an answer. GitHub takes `slow` ms per answer, and
// lists a run `listed` ms after its start. A job never gets a runner if `waits`. The proof is killed `kill` ms after its
// start, as GitHub kills a step: `dead` then resolves.
function setup({ copy = arches, jobs = {}, ended, candidate = VERSION, takes = 90e3, conclusion, stuck, waits, lost, slow = 0, listed = 0, kill = Infinity, answer = () => undefined, env = ENV } = {}) {
  let clock = T0;
  let run;
  let die;
  const dead = new Promise((resolve) => { die = resolve; });
  const calls = [];
  const out = [];
  const err = [];
  const fetch = async (url, init) => {
    const call = `${init.method} ${url.replace('https://api.github.com', '')}`;
    const body = init.body && JSON.parse(init.body);
    calls.push([call, body]);
    clock += slow;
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
      const jobOf = (arch, i) => {
        const own = { takes, waits, conclusion: conclusion || (checked.status === 0 ? 'success' : 'failure'), ...jobs[arch] };
        return { ...own, labels: labelsOf(arch, i), ends: clock + own.takes };
      };
      run = {
        name: runName(body.inputs), listed: clock + listed, jobs: copy.map(jobOf),
        get ends() { return Math.max(...this.jobs.map((j) => j.ends)); },
        get conclusion() { return ended || this.jobs.map((j) => j.conclusion).find((c) => c !== 'success') || 'success'; },
      };
      if (lost) throw new TypeError('fetch failed');
      return body.return_run_details ? res(200, { workflow_run_id: 9001, html_url: LINK }) : res(204);
    }
    if (call === `GET ${REPO}/actions/runs/9001`) return clock >= run.ends ? res(200, { status: 'completed', conclusion: run.conclusion, html_url: LINK }) : res(200, { status: 'queued', conclusion: null });
    if (call === `GET ${REPO}/actions/runs/9001/jobs`) {
      return res(200, { jobs: run.jobs.map((j) => ({ labels: j.labels, html_url: LINK, ...(clock >= j.ends ? { status: 'completed', conclusion: j.conclusion } : { status: j.waits ? 'queued' : 'in_progress', conclusion: null }) })) });
    }
    if (call.startsWith(`GET ${REPO}/actions/workflows/patched-runner-proof.yml/runs?`)) {
      const theirs = { id: 8999, display_title: runName({ started_by: '76-1' }), status: 'in_progress' };
      return res(200, { workflow_runs: [...(run && clock >= run.listed ? [{ id: 9001, display_title: run.name, html_url: LINK }] : []), theirs] });
    }
    const cancel = call.match(/^POST .*\/actions\/runs\/9001\/(cancel|force-cancel)$/);
    if (cancel) {
      if (!stuck || cancel[1] === 'force-cancel') for (const j of run.jobs) if (j.ends > clock) Object.assign(j, { ends: clock + 5e3, conclusion: 'cancelled' });
      return res(202, {});
    }
    return res(404, { message: 'Not Found' });
  };
  const sleep = async (ms) => {
    if (die && clock + ms >= T0 + kill) { clock = T0 + kill; die(); die = undefined; await new Promise(() => {}); }
    clock += ms;
  };
  const { prove, cancel } = createProof({
    fetch, env, now: () => clock, sleep,
    print: (l) => out.push(l), explain: (l) => err.push(l),
  });
  return { env, prove, cancel, dead, spare: () => { die = undefined; }, run: () => run, out, err, calls, of: (re) => calls.filter(([c]) => re.test(c)), minutes: () => (clock - T0) / 60e3 };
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

test('the proof job says so when the canary repo has no password for its database, and never prints one', () => {
  const check = (PASSWORD) => spawnSync('bash', ['-ec', stepOf('The canary repo has the secret POSTGRES_PASSWORD')], { env: { PATH: process.env.PATH, PASSWORD }, encoding: 'utf8' });
  const none = check('');
  assert.equal(none.status, 1);
  assert.match(none.stdout, /no secret POSTGRES_PASSWORD/);
  assert.deepEqual([check('s3cret').status, check('s3cret').stdout, check('s3cret').stderr], [0, '', '']);
});

test('a job that hasn\'t finished after 20 minutes is cancelled, and fails the proof', async () => {
  const t = setup({ takes: Infinity });
  assert.equal(await t.prove(VERSION), 1);
  assert.deepEqual([t.out, t.err], [['proof failed'], ['the proof job had not finished after 20 minutes, and was cancelled']]);
  assert.deepEqual(t.of(/cancel/).map(([c]) => c), [`POST ${REPO}/actions/runs/9001/cancel`]);
  assert.ok(t.minutes() >= 20 && t.minutes() < 21, `${t.minutes()} minutes`);
});

test('a job that never got a runner is said to have had none, in the log and to the update', async () => {
  const output = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'output-')), 'out');
  const t = setup({ takes: Infinity, waits: true, env: { ...ENV, GITHUB_OUTPUT: output() } });
  assert.equal(await t.prove(VERSION), 1);
  assert.deepEqual([t.out, t.err], [['proof failed'], ['the proof job never got a runner in 20 minutes, and was cancelled']]);
  assert.equal(fs.readFileSync(t.env.GITHUB_OUTPUT, 'utf8'), 'runner=none\n');
  // One that started, or that GitHub says nothing of, is not said to have waited.
  for (const answer of [() => undefined, (call) => (/\/jobs$/.test(call) ? [502, {}] : undefined), (call) => (/\/jobs$/.test(call) ? [200, { jobs: [] }] : undefined)]) {
    const s = setup({ takes: Infinity, answer, env: { ...ENV, GITHUB_OUTPUT: output() } });
    assert.equal(await s.prove(VERSION), 1);
    assert.match(s.err[0], /^the proof job had not finished after 20 minutes/);
    assert.ok(!fs.existsSync(s.env.GITHUB_OUTPUT));
  }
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

// In a workflow: the run that starts the proof, and its folder for a job's files.
const inRun = (more) => ({ ...ENV, GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '2', RUNNER_TEMP: fs.mkdtempSync(path.join(os.tmpdir(), 'runner-')), ...more });

// A proof whose step ends early, and then the command that ends the job it left.
async function left(options) {
  const t = setup({ takes: Infinity, kill: 60e3, env: inRun(), ...options });
  await Promise.race([t.prove(VERSION), t.dead]);
  t.spare();
  for (const list of [t.out, t.err, t.calls]) list.length = 0;
  const from = t.minutes();
  const status = await t.cancel();
  return { ...t, status, took: t.minutes() - from, cancels: t.of(/^POST .*cancel$/).map(([c]) => c.split('/runs/')[1]) };
}

test('a proof that is killed leaves the id of its run, and cancel ends that run', async () => {
  const t = await left();
  assert.deepEqual([t.status, t.out, t.err, t.cancels], [0, [], ['the proof job was cancelled'], ['9001/cancel']]);
  assert.equal(t.run().conclusion, 'cancelled');
  assert.equal(t.of(/workflows/).length, 0);
});

test('a run whose id never came is found by its name, also when GitHub lists it a little later', async () => {
  for (const listed of [0, 8e3]) {
    const t = await left({ lost: true, listed });
    assert.deepEqual([t.status, t.cancels], [0, ['9001/cancel']]);
    assert.equal(t.run().conclusion, 'cancelled');
  }
});

test('when no run was started, cancel does nothing, and leaves another update\'s alone', async () => {
  const t = setup({ env: inRun() });
  assert.equal(await t.cancel(), 0);
  assert.deepEqual([t.out, t.err, t.of(/cancel/)], [[], ['no proof job was started'], []]);
  assert.ok(t.minutes() < 0.5);
});

test('a run that has finished is not cancelled', async () => {
  // Just before the proof would have seen it, or after the proof saw it fail.
  for (const options of [{ takes: 60e3 }, { takes: 30e3, conclusion: 'failure' }]) {
    const t = await left(options);
    assert.deepEqual([t.status, t.err, t.cancels], [0, ['the proof job has finished'], []]);
  }
});

test('a run that ignores its cancellation is cancelled by force, inside the 5 minutes GitHub gives, however slow it answers', async () => {
  const t = await left({ stuck: true, slow: 10e3, lost: true, listed: 8e3 });
  assert.deepEqual([t.status, t.err, t.cancels], [0, ['the proof job was cancelled'], ['9001/cancel', '9001/force-cancel']]);
  assert.ok(t.took < 4, `${t.took} minutes`);
});

test('when GitHub fails, cancel fails, says so in our own words, and ends in time', async () => {
  const words = `${LINK} of zeroae/${CANARY} failed`;
  for (const lost of [false, true]) {
    for (const [step, why] of [
      [/installation$/, /^finding the App's installation: GitHub (answered 500|didn't answer)$/],
      [/access_tokens$/, /^getting the App's token: GitHub (answered 500|didn't answer)$/],
      ...(lost ? [[/workflows.*\/runs/, /^looking for the proof job: GitHub (answered 500|didn't answer)$/]] : []),
      [/^POST .*cancel$/, /^the proof job could not be cancelled$/],
    ]) {
      for (const answer of [[500, { message: words }], Object.assign(new TypeError(words), { cause: new Error(words) })]) {
        let failing = false;
        const t = setup({ takes: Infinity, kill: 60e3, slow: 10e3, lost, env: inRun(), answer: (call) => (failing && step.test(call) ? answer : undefined) });
        await Promise.race([t.prove(VERSION), t.dead]);
        t.spare();
        failing = true;
        const from = t.minutes();
        t.err.length = 0;
        assert.equal(await t.cancel(), 1, String(step));
        assert.equal(t.err.length, 1);
        assert.match(t.err[0], why);
        assert.ok(t.minutes() - from < 4, `${t.minutes() - from} minutes`);
      }
    }
  }
});

test('a failure that passes doesn\'t keep cancel from finding the run', async () => {
  let n = 0;
  const t = await left({ lost: true, answer: (call) => (/workflows.*\/runs/.test(call) && (n += 1) < 3 ? [502, {}] : undefined) });
  assert.deepEqual([t.status, t.cancels], [0, ['9001/cancel']]);
});

test('the run\'s id is printed nowhere, and a proof goes on when it can\'t be saved', async () => {
  const env = inRun();
  const t = setup({ env });
  assert.equal(await t.prove(VERSION), 0);
  assert.equal(await t.cancel(), 0);
  assert.doesNotMatch([...t.out, ...t.err].join('\n'), /9001/);
  const unsaved = setup({ env: { ...env, RUNNER_TEMP: '/nowhere' } });
  assert.equal(await unsaved.prove(VERSION), 0);
  assert.deepEqual([unsaved.out, unsaved.err], [['proof passed'], []]);
});

test('cancel needs a run to look for: outside a workflow it starts nothing and cancels nothing', async () => {
  const t = setup();
  assert.equal(await t.cancel(), 1);
  assert.deepEqual([t.err, t.calls], [['GITHUB_RUN_ID is not set'], []]);
});

test('as a command it answers by its exit status, and by one line on its output', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'prove.js'), VERSION], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [1, 'proof failed\n', 'PROOF_APP_ID is not set\n']);
  const c = spawnSync(process.execPath, [path.join(__dirname, '..', 'prove.js'), 'cancel'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.deepEqual([c.status, c.stdout, c.stderr], [1, '', 'PROOF_APP_ID is not set\n']);
});

// From here on: the proof's two jobs, one for each architecture.
test('an old copy of the workflow, which knows only x64, fails the proof, and the log says what to copy', async () => {
  const t = setup({ copy: ['x64'] });
  assert.equal(await t.prove(VERSION), 1);
  assert.deepEqual([t.out, t.err], [['proof failed'], ['no job ran on arm64, so the canary repo\'s copy of the proof workflow is an old one: copy patched-runner/patched-runner-proof.yml there again']]);
});

test('a version passes only with a job on each architecture, each with a job label of its own', async () => {
  const t = setup();
  assert.equal(await t.prove(VERSION), 0);
  const labels = t.run().jobs.map((j) => j.labels);
  assert.deepEqual(labels.map((l) => l.filter((x) => ['x64', 'arm64'].includes(x))), [['x64'], ['arm64']]);
  assert.deepEqual(labels.map((l) => l.filter((x) => x.startsWith('ci-job-'))), [['ci-job-9001-1-proof-0'], ['ci-job-9001-1-proof-1']]);
});

test('a job that fails on one architecture alone fails the proof', async () => {
  for (const arch of ['x64', 'arm64']) {
    const t = setup({ jobs: { [arch]: { conclusion: 'failure' } } });
    assert.equal(await t.prove(VERSION), 1);
    assert.deepEqual([t.out, t.err], [['proof failed'], ['the proof job ended as failure']]);
  }
});

test('a run that passed though the job of one architecture did not succeed fails the proof, and the log says how that job ended', async () => {
  for (const arch of ['x64', 'arm64']) {
    // As with `continue-on-error`, or an `if:` that leaves the job out.
    for (const conclusion of ['failure', 'skipped']) {
      const t = setup({ ended: 'success', jobs: { [arch]: { conclusion } } });
      assert.equal(await t.prove(VERSION), 1);
      assert.deepEqual([t.out, t.err], [['proof failed'], [`the run passed, but its proof job on ${arch} ended as ${conclusion}`]]);
    }
  }
});

test('a job that GitHub still lists as unfinished, though the run has passed, is asked for again', async () => {
  const labels = (arch) => ({ labels: [arch] });
  const jobs = [{ ...labels('x64'), status: 'completed', conclusion: 'success' }, { ...labels('arm64'), status: 'in_progress', conclusion: null }];
  const t = setup({ answer: (call, n) => (/\/jobs$/.test(call) && n < 3 ? [200, { jobs }] : undefined) });
  assert.equal(await t.prove(VERSION), 0);
  assert.deepEqual([t.out, t.err], [['proof passed'], []]);
});

test('which jobs ran is asked again while GitHub fails, and a proof that never hears it fails without quoting GitHub', async () => {
  const words = `${LINK} of zeroae/${CANARY} failed`;
  for (const other of [[502, { message: words }], [200, { jobs: words }], [200, { jobs: [] }], new TypeError(words)]) {
    const answer = (until) => (call, n) => (/\/jobs$/.test(call) && n < until ? other : undefined);
    assert.equal(await setup({ answer: answer(4) }).prove(VERSION), 0);
    const t = setup({ answer: answer(Infinity) });
    assert.equal(await t.prove(VERSION), 1);
    assert.deepEqual([t.out, t.err], [['proof failed'], ['the run passed, but GitHub didn\'t say in time how its job on each architecture ended']]);
    assert.ok(t.minutes() < 21, `${t.minutes()} minutes`);
  }
});

test('each job checks its own architecture, by the runner and by the machine', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'uname-'));
  const check = (ARCH, RUNNER_SAYS, machine) => {
    fs.writeFileSync(path.join(bin, 'uname'), `#!/bin/sh\necho ${machine}\n`, { mode: 0o755 });
    return spawnSync('bash', ['-ec', stepOf('The job runs on its own architecture')], { env: { PATH: `${bin}:${process.env.PATH}`, ARCH, RUNNER_SAYS } }).status;
  };
  assert.deepEqual([check('x64', 'X64', 'x86_64'), check('arm64', 'ARM64', 'aarch64')], [0, 0]);
  for (const wrong of [['x64', 'ARM64', 'aarch64'], ['arm64', 'X64', 'x86_64'], ['arm64', 'X64', 'aarch64'], ['arm64', 'ARM64', 'x86_64'], ['', 'X64', 'x86_64']]) {
    assert.equal(check(...wrong), 1, wrong.join(' '));
  }
});

test('when only one job never got a runner, the log names it, and the update hears of it unless the other job failed', async () => {
  const output = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'output-')), 'out');
  const waiting = { takes: Infinity, waits: true };
  for (const [x64, said, heard] of [
    [{}, 'the proof job on arm64 never got a runner in 20 minutes', true],
    [{ takes: Infinity }, 'the proof job on arm64 never got a runner in 20 minutes', true],
    // Then the version may well be at fault.
    [{ conclusion: 'failure' }, 'the proof job on x64 failed, the proof job on arm64 never got a runner in 20 minutes', false],
  ]) {
    const t = setup({ jobs: { x64, arm64: waiting }, env: { ...ENV, GITHUB_OUTPUT: output() } });
    assert.equal(await t.prove(VERSION), 1);
    assert.deepEqual([t.out, t.err], [['proof failed'], [`${said}, and was cancelled`]]);
    assert.equal(fs.existsSync(t.env.GITHUB_OUTPUT) && fs.readFileSync(t.env.GITHUB_OUTPUT, 'utf8'), heard && 'runner=none\n');
  }
});

test('when only one job hasn\'t finished, the log names it', async () => {
  const t = setup({ jobs: { x64: { takes: Infinity } } });
  assert.equal(await t.prove(VERSION), 1);
  assert.deepEqual(t.err, ['the proof job on x64 had not finished after 20 minutes, and was cancelled']);
});

test('a job that GitHub lists without its labels is told of without an architecture', async () => {
  const jobs = [{ status: 'completed', conclusion: 'success', labels: [] }, { status: 'queued', conclusion: null }];
  const t = setup({ takes: Infinity, answer: (call) => (/\/jobs$/.test(call) ? [200, { jobs }] : undefined) });
  assert.equal(await t.prove(VERSION), 1);
  assert.deepEqual(t.err, ['the proof job never got a runner in 20 minutes, and was cancelled']);
});

test('a proof that ends early leaves neither job running, whether each has a runner or waits for one', async () => {
  for (const jobs of [{}, { arm64: { waits: true } }, { x64: { takes: 30e3 }, arm64: { waits: true } }]) {
    for (const stuck of [false, true]) {
      const t = await left({ jobs, stuck });
      assert.deepEqual([t.status, t.err], [0, ['the proof job was cancelled']]);
      assert.ok(t.run().jobs.every((j) => Number.isFinite(j.ends)));
      const late = setup({ takes: Infinity, jobs, stuck });
      assert.equal(await late.prove(VERSION), 1);
      assert.ok(late.run().jobs.every((j) => Number.isFinite(j.ends)));
    }
  }
});
