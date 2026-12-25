'use strict';
// The update of the patched runner, run job by job as its workflow does, with
// GitHub, the build and the bucket replaced by fakes. Each test checks which
// version is live afterwards. The last ones run the real publish.sh, on
// aws-emulator's S3, so that the fake bucket can't drift from it.
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUpdate } = require('../update.js');
const { createProof } = require('../prove.js');
const { skip, startEmulator } = require('../../test/aws-emulator.js');
const { runnerBucket } = require('./runner-bucket.js');

const OURS = 'aaaaaaaaaaaa';
const LIVE = `2.339.1-${OURS}`;
const NEW = `2.340.0-${OURS}`;
const done = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const failed = (stderr, status = 1) => ({ status, stdout: '', stderr });

// build.sh, for a GitHub whose newest release is `newest`. `broken` names the
// step that fails: release, source, test or build.
function fakeBuild(w) {
  return (command, release) => {
    if (w.broken === command) return failed(`${command} failed`);
    w.ran.push(command);
    const about = release && release.startsWith('{') ? JSON.parse(release) : { release: release || w.newest, commit: 'c'.repeat(40), sha256: 'd'.repeat(64) };
    const version = `${about.release}-${w.ours}`;
    if (command === 'release') return done(`${JSON.stringify(about)}\n`);
    if (command === 'version') return done(`${version}\n`);
    if (command !== 'build') return done();
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'built-')), version);
    fs.mkdirSync(dir);
    for (const f of ['release.json', 'task.tar.gz', 'launcher.tar.gz']) fs.writeFileSync(path.join(dir, f), JSON.stringify(about));
    return done(`${dir}\n`);
  };
}

// publish.sh, with the bucket in memory. Its exit statuses are the real one's.
function fakePublish(w) {
  const b = w.bucket;
  const commands = {
    list: () => done([
      ...b.published.map((v) => `${v} 2026-12-24T10:00:00+00:00${v === b.live ? ' live' : ''}${v === b.candidate ? ' candidate' : ''}${b.refused.includes(v) ? ' refused' : ''}\n`),
      ...b.refused.filter((v) => !b.published.includes(v)).map((v) => `${v} removed refused\n`),
    ].join('')),
    publish: (update, dir) => { assert.equal(update, '--update'); b.published.push(path.basename(dir)); return done(); },
    candidate: (v) => { if (!b.published.includes(v)) return failed('not published'); b.candidate = v; return done(); },
    'clear-candidate': () => { b.candidate = undefined; return done(); },
    live: (update, v) => {
      assert.equal(update, '--update');
      if (b.refused.includes(v)) return failed('refused', 3);
      b.record.push({ version: v, replaced: b.live, by: 'update' });
      b.live = v;
      return done();
    },
    clean: () => { b.cleaned += 1; return done(); },
  };
  return (command, ...args) => {
    if (w.broken === command) return failed(`${command} failed`);
    w.ran.push(command);
    return commands[command](...args);
  };
}

function setup({ newest = '2.340.0', ours = OURS, live = LIVE, published = [live], refused = [], broken, proof = () => done() } = {}) {
  const w = { newest, ours, broken, ran: [], proof, bucket: { live, published: [...published], refused: [...refused], candidate: undefined, record: [], cleaned: 0 } };
  w.scripts = { 'build.sh': fakeBuild(w), 'publish.sh': fakePublish(w), 'prove.js': (v) => { w.ran.push('prove'); return w.proof(v, w.bucket); } };
  return w;
}

// The workflow's jobs, in its order. `cancelled` names the job the run is
// cancelled in. Answers each job's result, and what `find` and `decide` put out.
async function run(w, { release = '', cancelled } = {}) {
  const say = [];
  const results = {};
  const outputs = {};
  let over = false;
  const script = async (name, ...args) => w.scripts[name](...args);
  const update = createUpdate({ run: script, print: (l) => { const [, k, v] = l.match(/^(\w+)=(.*)$/); outputs[k] = v; }, explain: (l) => say.push(l) });
  async function job(name, needed, work, always) {
    if ((over && !always) || !needed) { results[name] = 'skipped'; return; }
    if (name === cancelled) { over = true; results[name] = 'cancelled'; return; }
    results[name] = await work() === 0 ? 'success' : 'failure';
  }
  const direct = (...args) => async () => (await script(...args)).status;
  await job('find', true, () => update.find(release));
  await job('decide', results.find === 'success', () => update.decide(outputs.version));
  const { version, next } = outputs;
  await job('patch', next === 'build', direct('build.sh', 'source', outputs.release));
  await job('test', results.patch === 'success', direct('build.sh', 'test', outputs.release));
  let folder;
  await job('build', results.patch === 'success', async () => { const r = await script('build.sh', 'build', outputs.release); folder = r.stdout.trim(); return r.status; });
  await job('publish', next === 'prove' || (results.test === 'success' && results.build === 'success'), () => update.publish(version, next === 'build' ? folder : undefined));
  await job('prove', results.publish === 'success', direct('prove.js', version));
  await job('live', results.prove === 'success', () => update.live(version, results.prove));
  await job('tidy', ['build', 'prove'].includes(next), () => update.tidy(results.live), true);
  return { results, version, next, say: say.join('\n'), failed: Object.keys(results).filter((j) => ['failure', 'cancelled'].includes(results[j])) };
}

test('a new release is built, tested, published, proved and put live, as the update\'s doing', async () => {
  const w = setup({ proof: (v, b) => (b.candidate === v && b.live === LIVE ? done() : failed('not the candidate')) });
  const r = await run(w);
  assert.deepEqual(r.failed, []);
  assert.equal(w.bucket.live, NEW);
  assert.equal(w.bucket.candidate, undefined);
  assert.deepEqual(w.bucket.record, [{ version: NEW, replaced: LIVE, by: 'update' }]);
  assert.equal(w.bucket.cleaned, 1);
});

test('with nothing new, nothing is built, proved or published, and a candidate someone set stays', async () => {
  const w = setup({ newest: '2.339.1' });
  w.bucket.candidate = LIVE;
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
    assert.deepEqual(w.ran, ['release', 'version', 'list']);
  }
  for (const change of [{ newest: '2.341.0' }, { ours: 'bbbbbbbbbbbb' }]) {
    const w = setup({ refused: [NEW], ...change });
    assert.deepEqual((await run(w)).failed, []);
    assert.equal(w.bucket.live, `${w.newest}-${w.ours}`);
  }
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
  const prove = createProof({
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

  test('the first update takes over from a version made by hand, which has no record of its release and is in no entry', async () => {
    const byHand = '2.340.0-f907751448b2';
    const { b, w } = await real({ proof: async () => ({ status: await pointer(b, 'candidate') === NEW ? 0 : 1, stdout: '' }) });
    await b.published(byHand);
    await b.put('live', `${byHand}\n`);
    const r = await run(w);
    assert.deepEqual([r.next, r.failed], ['build', []], r.say);
    assert.deepEqual([await pointer(b, 'live'), await pointer(b, 'candidate')], [NEW, undefined]);
    assert.deepEqual(JSON.parse(await b.read(`versions/${NEW}/release.json`)), { release: '2.340.0', commit: 'c'.repeat(40), sha256: 'd'.repeat(64) });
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
