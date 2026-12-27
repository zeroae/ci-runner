'use strict';
// The update of the patched runner, run job by job as its workflow does, with
// GitHub, the build and the bucket replaced by fakes. Each test checks which
// version is live afterwards. The last ones run the real publish.sh, on
// aws-emulator's S3, so that the fake bucket can't drift from it.
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createUpdate } = require('../update.js');
const { createProof } = require('../prove.js');
const { skip, startEmulator } = require('../../test/aws-emulator.js');
const { runnerBucket } = require('./runner-bucket.js');
const { OURS, LIVE, NEW, done, failed, setup, run } = require('./update-run.js');

test('a new release is built, tested, published, proved and put live, as the update\'s doing', async () => {
  const w = setup({ proof: (v, b) => (b.candidate === v && b.live === LIVE ? done() : failed('not the candidate')) });
  const r = await run(w);
  assert.deepEqual(r.failed, []);
  assert.equal(w.bucket.live, NEW);
  assert.equal(w.bucket.candidate, undefined);
  assert.deepEqual(w.bucket.record, [{ version: NEW, replaced: LIVE, by: 'update' }]);
  assert.equal(w.bucket.cleaned, 1);
});

test('with nothing new, nothing is built, proved or published, and another candidate that someone set stays', async () => {
  const w = setup({ newest: '2.339.1', published: [LIVE, '2.338.2-bbbbbbbbbbbb'] });
  w.bucket.candidate = '2.338.2-bbbbbbbbbbbb';
  const before = structuredClone(w.bucket);
  const r = await run(w);
  assert.deepEqual([r.next, r.failed], ['nothing', []]);
  assert.deepEqual(w.ran, ['release', 'version', 'list']);
  assert.deepEqual(w.bucket, before);
});

test('a refused version is skipped, also once its files are gone, until our patch or GitHub\'s release changes', async () => {
  for (const published of [[LIVE, NEW], [LIVE]]) {
    const w = setup({ published, refused: [NEW] });
    const r = await run(w);
    assert.deepEqual([r.next, r.failed], ['refused', []]);
    assert.match(r.say, /refused: someone rolled back from it/);
    assert.equal(w.bucket.live, LIVE);
    assert.deepEqual([...new Set(w.ran)], ['release', 'version', 'list']);
  }
  for (const change of [{ newest: '2.341.0' }, { ours: 'bbbbbbbbbbbb' }]) {
    const w = setup({ refused: [NEW], ...change });
    assert.deepEqual((await run(w)).failed, []);
    assert.equal(w.bucket.live, `${w.newest}-${w.ours}`);
  }
});

test('a candidate that an earlier update left is cleared once its version is live or refused', async () => {
  for (const [next, bucket] of [['nothing', { live: NEW }], ['refused', { refused: [NEW] }]]) {
    const w = setup({ published: [LIVE, NEW], ...bucket });
    w.bucket.candidate = NEW;
    const r = await run(w);
    assert.deepEqual([r.next, r.failed, w.bucket.candidate], [next, [], undefined]);

    // The run is red if it can't be, and the decision stands.
    const other = setup({ published: [LIVE, NEW], broken: 'clear-candidate', ...bucket });
    other.bucket.candidate = NEW;
    const s = await run(other);
    assert.deepEqual([s.next, s.failed], [next, ['decide']]);
    assert.match(s.say, /candidate was not cleared: make runner-candidate-clear/);
  }
});

test('a run whose files of ours are no longer main\'s stops quietly, at its start or before it goes live', async () => {
  const early = setup({ outdated: true });
  const before = structuredClone(early.bucket);
  const r = await run(early);
  assert.deepEqual([r.next, r.failed, early.bucket], ['outdated', [], before]);
  assert.deepEqual(early.ran, ['release', 'version']);

  // Main moved while it was proved.
  const late = setup();
  late.proof = () => { late.outdated = true; return done(); };
  const s = await run(late);
  assert.deepEqual([s.next, s.failed], ['build', []]);
  assert.match(s.say, /main has newer files/);
  assert.deepEqual([late.bucket.live, late.bucket.candidate, late.bucket.cleaned], [LIVE, undefined, 0]);
});

// Its `live` failed, and a later run put a newer release live: "Re-run failed jobs"
// then runs only `live` again, with the old proof.
async function overtaken(input) {
  const w = setup({ broken: 'live' });
  const first = await run(w, input);
  assert.deepEqual([first.version, first.failed], [NEW, ['live']]);
  Object.assign(w, { broken: undefined, newest: '2.341.0' });
  assert.deepEqual((await run(w)).failed, []);
  assert.equal(w.bucket.live, `2.341.0-${OURS}`);
  w.bucket.candidate = NEW;
  w.ran = [];
  return { w, again: await run(w, { ...input, again: first }) };
}

test('an old run whose failed jobs are run again puts no older release live, and stops quietly', async () => {
  const { w, again } = await overtaken();
  assert.ok(!w.ran.includes('prove'));
  assert.deepEqual([again.failed, w.bucket.live, w.bucket.candidate, w.bucket.cleaned], [[], `2.341.0-${OURS}`, undefined, 1]);
  assert.match(again.say, /2\.341\.0-\w+ is live, of a newer release/);
});

test('an old run whose failed jobs are run again puts no older patch live, also of a named release', async () => {
  for (const input of [{}, { release: '2.340.0' }]) {
    const w = setup({ broken: 'live' });
    const first = await run(w, input);
    Object.assign(w, { broken: undefined, ours: 'bbbbbbbbbbbb' });
    assert.deepEqual((await run(w)).failed, []);
    w.outdated = true;
    const again = await run(w, { ...input, again: first });
    assert.deepEqual([again.failed, w.bucket.live], [[], '2.340.0-bbbbbbbbbbbb']);
    assert.match(again.say, /main has newer files/);
  }
});

test('an old run of a release that a person named puts it live when its failed jobs are run again', async () => {
  const { w, again } = await overtaken({ release: '2.340.0' });
  assert.deepEqual([again.failed, w.bucket.live], [[], NEW]);
});

test('nothing goes live while it can\'t be told which version is live', async () => {
  const w = setup();
  w.proof = () => { w.broken = 'list'; return done(); };
  assert.deepEqual((await run(w)).failed, ['live']);
  assert.equal(w.bucket.live, LIVE);
});

test('nothing goes live while it can\'t be told whether main has newer files', async () => {
  const early = setup({ broken: 'outdated' });
  assert.deepEqual((await run(early)).failed, ['decide']);
  const late = setup();
  late.proof = () => { late.broken = 'outdated'; return done(); };
  assert.deepEqual((await run(late)).failed, ['live']);
  assert.deepEqual([early.bucket.live, late.bucket.live], [LIVE, LIVE]);
});

test('a change of our patch alone goes through the same tests and proof', async () => {
  const w = setup({ newest: '2.339.1', ours: 'bbbbbbbbbbbb' });
  assert.deepEqual((await run(w)).failed, []);
  assert.equal(w.bucket.live, '2.339.1-bbbbbbbbbbbb');
  for (const step of ['source', 'test', 'build', 'publish', 'candidate', 'prove']) assert.ok(w.ran.includes(step), step);
});

test('a release named by the owner is the one that goes live, and an older one too', async () => {
  const w = setup();
  assert.deepEqual((await run(w, { release: '2.338.2' })).failed, []);
  assert.equal(w.bucket.live, `2.338.2-${OURS}`);
});

// Before a version is published, a failure leaves the bucket as it was.
for (const [what, broken, step] of [
  ['a release that can\'t be found', 'release', 'find'],
  ['a bucket that can\'t be read', 'list', 'decide'],
  ['a patch that doesn\'t apply', 'source', 'patch'],
  ['a failed test', 'test', 'test'],
  ['a test that fails on x64 alone', 'test on x64', 'test'],
  ['a test that fails on arm64 alone', 'test on arm64', 'test'],
  ['a failed build', 'build', 'build'],
  ['a failed upload', 'publish', 'publish'],
]) {
  test(`${what} publishes nothing and leaves the live version alone`, async () => {
    const w = setup({ broken });
    const r = await run(w);
    assert.deepEqual(r.failed, [step]);
    assert.deepEqual(w.bucket, setup().bucket);
    assert.ok(!w.ran.includes('live') && !w.ran.includes('clean'));
  });
}

test('the workflow tests on a native machine of each architecture, on a pull request and in the update, and publishes only if both pass', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/patched-runner.yml'), 'utf8');
  const job = (name) => workflow.split(/^ {2}(?=[a-z-]+:$)/m).find((j) => j.startsWith(`${name}:\n`));
  for (const [name, suite] of [['pull-request', 'build.sh test'], ['test', 'make runner-test']]) {
    const text = job(name);
    assert.ok(text.includes(suite), name);
    const machines = [...text.matchAll(/- arch: (\S+)\n +runner: (\S+)\n/g)].map(([, arch, runner]) => [arch, runner]);
    assert.deepEqual(machines, [['x64', 'ubuntu-latest'], ['arm64', 'ubuntu-24.04-arm']], name);
    assert.match(text, /\n {4}runs-on: \$\{\{ matrix\.runner \}\}\n/, name);
    assert.doesNotMatch(text, /continue-on-error/, name);
  }
  // GitHub calls a job with a matrix a success only if each of its machines is one.
  assert.match(job('publish'), /needs\.test\.result == 'success'/);
});

test('a failed proof leaves the live version alone and clears the candidate, and the next run proves the same version again without building it', async () => {
  const w = setup({ proof: () => failed('proof failed') });
  assert.deepEqual((await run(w)).failed, ['prove']);
  assert.deepEqual([w.bucket.live, w.bucket.candidate, w.bucket.cleaned], [LIVE, undefined, 0]);
  assert.deepEqual(w.bucket.published, [LIVE, NEW]);

  w.ran = [];
  w.proof = (v, b) => (b.candidate === v ? done() : failed('not the candidate'));
  const second = await run(w);
  assert.deepEqual([second.next, second.failed], ['prove', []]);
  assert.deepEqual([w.bucket.live, w.bucket.candidate], [NEW, undefined]);
  for (const step of ['source', 'test', 'build', 'publish']) assert.ok(!w.ran.includes(step), step);
  assert.deepEqual(w.bucket.published, [LIVE, NEW]);
});

test('a proof that never finishes counts as failed', async () => {
  let clock = Date.parse('2026-12-24T12:00:00Z');
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const answers = [[/\/installation$/, { id: 1 }], [/access_tokens$/, { token: 't' }], [/dispatches$/, { workflow_run_id: 9 }], [/\/runs\/9$/, { status: 'queued', conclusion: null }], [/cancel$/, {}]];
  const { prove } = createProof({
    fetch: async (url) => ({ ok: true, status: 200, json: async () => answers.find(([re]) => re.test(url))[1] }),
    env: { PROOF_APP_ID: '1', PROOF_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }), PROOF_CANARY_REPO: 'canary' },
    now: () => clock, sleep: async (ms) => { clock += ms; }, print: () => {}, explain: () => {},
  });
  const w = setup({ proof: async (v) => ({ status: await prove(v), stdout: '' }) });
  assert.deepEqual((await run(w)).failed, ['prove']);
  assert.deepEqual([w.bucket.live, w.bucket.candidate], [LIVE, undefined]);
});

test('a run that is cancelled at any step leaves the live version alone and no candidate', async () => {
  for (const cancelled of ['find', 'decide', 'patch', 'test', 'build', 'publish', 'prove', 'live']) {
    const w = setup();
    const r = await run(w, { cancelled });
    assert.deepEqual(r.failed, [cancelled]);
    assert.deepEqual([w.bucket.live, w.bucket.candidate, w.bucket.cleaned], [LIVE, undefined, 0], cancelled);
  }
});

test('only a passed proof puts a version live, whatever else calls for it', async () => {
  for (const proof of ['failure', 'cancelled', 'skipped', '', undefined]) {
    const w = setup({ published: [LIVE, NEW] });
    const update = createUpdate({ run: async (name, ...args) => w.scripts[name](...args), print: () => {}, explain: () => {} });
    assert.notEqual(await update.live(NEW, proof), 0);
    assert.equal(w.bucket.live, LIVE);
  }
});

test('a version refused while it is proved does not go live', async () => {
  const w = setup({ proof: (v, b) => { b.refused.push(v); return done(); } });
  const r = await run(w);
  assert.deepEqual(r.failed, ['live']);
  assert.match(r.say, /refused during the update/);
  assert.equal(w.bucket.live, LIVE);
});

test('a clean-up that fails is reported and doesn\'t undo the update, and is tried even if the candidate couldn\'t be cleared', async () => {
  const w = setup({ broken: 'clean' });
  const r = await run(w);
  assert.deepEqual(r.failed, ['tidy']);
  assert.match(r.say, /old versions were not removed/);
  assert.deepEqual([w.bucket.live, w.bucket.candidate], [NEW, undefined]);

  const other = setup({ broken: 'clear-candidate' });
  const s = await run(other);
  assert.deepEqual(s.failed, ['tidy']);
  assert.match(s.say, /candidate was not cleared/);
  assert.deepEqual([other.bucket.live, other.bucket.cleaned], [NEW, 1]);
});

// The same jobs on the real publish.sh.
describe('on the real bucket', { skip, concurrency: 2 }, () => {
  let aws;
  before(async () => { aws = await startEmulator(); });
  after(() => aws.stop());
  const real = async (options) => {
    const b = await runnerBucket(aws);
    const w = setup(options);
    w.scripts['publish.sh'] = (...args) => { w.ran.push(args[0]); return b.publish(...args); };
    return { b, w };
  };
  const pointer = async (b, key) => ((await b.keys()).includes(key) ? (await b.read(key)).trim() : undefined);

  test('the first update takes over from a version made by hand, which has no record of its release and no arm64 archive, and is in no entry', async () => {
    const byHand = '2.340.0-f907751448b2';
    const { b, w } = await real({ proof: async () => ({ status: await pointer(b, 'candidate') === NEW ? 0 : 1, stdout: '' }) });
    await b.publishedForX64(byHand);
    await b.put('live', `${byHand}\n`);
    const r = await run(w);
    assert.deepEqual([r.next, r.failed], ['build', []], r.say);
    assert.deepEqual([await pointer(b, 'live'), await pointer(b, 'candidate')], [NEW, undefined]);
    assert.deepEqual(JSON.parse(await b.read(`versions/${NEW}/release.json`)), { release: '2.340.0', commit: 'c'.repeat(40), sha256: { x64: 'd'.repeat(64), arm64: 'e'.repeat(64) } });
    // Our files changed, so it needed help; the version to go back to is kept.
    assert.match((await b.publish('record')).stdout, new RegExp(`^\\S+ ${NEW} replaced=${byHand} by=update helped=yes\n$`));
    assert.ok((await b.keys()).includes(`versions/${byHand}/launcher.tar.gz`));

    // A week with nothing new, then one with a GitHub release and no change of ours.
    const keys = await b.keys();
    assert.equal((await run(w)).next, 'nothing');
    assert.deepEqual(await b.keys(), keys);
    w.newest = '2.341.0';
    w.proof = () => done();
    assert.deepEqual((await run(w)).failed, []);
    assert.match((await b.publish('record')).stdout, new RegExp(`2\\.341\\.0-${OURS} replaced=${NEW} by=update helped=no\n$`));
  });

  test('a failed proof is tried again, and a version that was rolled back from is skipped', async () => {
    const { b, w } = await real({ proof: () => failed('proof failed') });
    await b.published(LIVE);
    assert.equal((await b.publish('live', LIVE)).status, 0);
    assert.deepEqual((await run(w)).failed, ['prove']);
    assert.deepEqual([await pointer(b, 'live'), await pointer(b, 'candidate')], [LIVE, undefined]);

    w.proof = () => done();
    const second = await run(w);
    assert.deepEqual([second.next, second.failed], ['prove', []]);
    assert.equal(await pointer(b, 'live'), NEW);

    assert.equal((await b.publish('live', LIVE)).status, 0);
    assert.equal((await run(w)).next, 'refused');
    assert.equal(await pointer(b, 'live'), LIVE);
  });

  test('an upload that stopped halfway doesn\'t stop the next update', async () => {
    const { b, w } = await real();
    await b.published(LIVE);
    assert.equal((await b.publish('live', LIVE)).status, 0);
    await b.put(`versions/${NEW}/task.tar.gz`, 'half');
    const r = await run(w);
    assert.deepEqual([r.next, r.failed], ['build', []], r.say);
    assert.equal(await pointer(b, 'live'), NEW);
    assert.notEqual(await b.read(`versions/${NEW}/task.tar.gz`), 'half');
  });
});
