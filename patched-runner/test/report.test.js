'use strict';
// The issue that says the patched runner is not updated: the update's jobs, run
// as its workflow does, on a fake GitHub. Each test reads the issues afterwards.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OURS, LIVE, NEW, RUN, BOT, RELEASES, done, failed, setup, run } = require('./update-run.js');

const releases = (...names) => RELEASES.filter((r) => names.includes(r.tag_name.slice(1)));

// Runs an update that fails or finds a refused version, and answers the one open issue.
async function theIssue(options, input) {
  const w = setup(options);
  const r = await run(w, input);
  assert.equal(r.results.report, 'success', r.say);
  assert.equal(w.github.open().length, 1, r.say);
  return w.github.open()[0];
}

test('a failed update opens an issue with the version, the step, the date and the run', async () => {
  const issue = await theIssue({ broken: 'source' });
  assert.deepEqual(issue.labels, [{ name: 'needs-triage' }]);
  assert.match(issue.title, /2\.340\.0/);
  assert.match(issue.body, /2\.340\.0 failed at \*\*applying the patch\*\*/);
  assert.ok(issue.body.includes(`\`${LIVE}\``));
  assert.ok(issue.body.includes(RUN));
  assert.match(issue.body, /critical security fix can bring the date forward/);
});

for (const [step, broken, words] of [
  ['find', 'release', 'finding the release'],
  ['decide', 'list', 'reading the published versions'],
  ['patch', 'source', 'applying the patch'],
  ['test', 'test', 'testing'],
  ['build', 'build', 'building'],
  ['publish', 'publish', 'publishing'],
  ['prove', undefined, 'proving'],
  ['live', 'live', 'going live'],
]) {
  test(`${words}: the issue names the step when it fails, crashes, is cancelled or runs out of time`, async () => {
    const fails = await theIssue({ broken, proof: () => (step === 'prove' ? failed('no') : { status: 0, stdout: '' }) });
    const crashes = await theIssue({}, { crashed: step });
    const cancelled = await theIssue({}, { cancelled: step });
    for (const { body } of [fails, crashes]) assert.ok(body.includes(`2.340.0 failed at **${words}**.`), body);
    assert.ok(cancelled.body.includes(`2.340.0 stopped at **${words}**, cancelled or out of time.`), cancelled.body);
  });
}

test('a second proof that is cancelled is named, not the steps it skipped', async () => {
  const issue = await theIssue({ published: [LIVE, NEW] }, { cancelled: 'prove' });
  assert.match(issue.body, /stopped at \*\*proving\*\*/);
});

test('a later failure updates the issue, and leaves the labels as the owner set them', async () => {
  const w = setup({ broken: 'source' });
  await run(w);
  const [first] = w.github.open();
  first.labels = [{ name: 'ready-for-agent' }];
  w.broken = 'test';
  w.newest = '2.341.0';
  await run(w);
  assert.equal(w.github.issues.length, 1);
  const [issue] = w.github.open();
  assert.match(issue.title, /2\.341\.0/);
  assert.match(issue.body, /2\.341\.0 failed at \*\*testing\*\*/);
  assert.doesNotMatch(issue.body, /applying the patch/);
  assert.deepEqual(issue.labels, [{ name: 'ready-for-agent' }]);
});

test('an update that goes live closes the issue, and says so, also if the clean-up after it fails', async () => {
  for (const broken of [undefined, 'clean', 'clear-candidate']) {
    const w = setup({ broken: 'source' });
    await run(w);
    w.broken = broken;
    const r = await run(w);
    assert.equal(w.bucket.live, NEW);
    assert.deepEqual(r.failed, broken ? ['tidy'] : []);
    assert.deepEqual([w.github.open(), w.github.issues.length, w.github.issues[0].state_reason], [[], 1, 'completed']);
    const [[number, words]] = w.github.comments;
    assert.equal(number, 1);
    assert.ok(words.includes(NEW) && words.includes(RUN), words);
  }
});

test('a run that finds the newest version live closes the issue', async () => {
  const w = setup({ broken: 'source' });
  await run(w);
  // Say, put live by hand meanwhile.
  Object.assign(w.bucket, { live: NEW, published: [LIVE, NEW] });
  assert.equal((await run(w)).next, 'nothing');
  assert.deepEqual(w.github.open(), []);
  assert.equal(w.github.comments.length, 1);
});

test('while all is well there is no issue', async () => {
  for (const options of [{}, { newest: '2.339.1' }]) {
    const w = setup(options);
    assert.equal((await run(w)).results.report, 'success');
    assert.deepEqual([w.github.issues, w.github.comments], [[], []]);
  }
});

test('a newest version that is refused opens the issue, with the date', async () => {
  const issue = await theIssue({ published: [LIVE, NEW], refused: [NEW] });
  assert.match(issue.title, /2\.340\.0 is refused/);
  assert.match(issue.body, new RegExp(`\`${NEW}\`.* is \\*\\*refused\\*\\*: the owner rolled back from it`));
  assert.match(issue.body, /on \*\*2027-02-24\*\*, 62 days after this run/);
});

test('an update to a named release that isn\'t the newest, and finds it live or refused, says nothing of the newest', async () => {
  const w = setup({ broken: 'source' });
  await run(w);
  const before = structuredClone(w.github.issues);
  w.broken = undefined;
  assert.equal((await run(w, { release: '2.339.1' })).next, 'nothing');
  assert.deepEqual(w.github.issues, before);

  const other = setup({ refused: [LIVE.replace('2.339.1', '2.338.2')] });
  assert.equal((await run(other, { release: '2.338.2' })).next, 'refused');
  assert.deepEqual(other.github.issues, []);

  // Named, but the newest: the same as unnamed.
  Object.assign(w.bucket, { live: NEW, published: [LIVE, NEW] });
  assert.equal((await run(w, { release: '2.340.0' })).next, 'nothing');
  assert.deepEqual(w.github.open(), []);
});

test('an older release that was named and goes live keeps an open issue open, with the new version and its date', async () => {
  const older = `2.338.2-${LIVE.split('-')[1]}`;
  const w = setup({ broken: 'source', live: `2.338.0-${LIVE.split('-')[1]}` });
  await run(w);
  assert.match(w.github.open()[0].body, /\*\*2026-12-28\*\*/);
  w.broken = undefined;
  assert.deepEqual((await run(w, { release: '2.338.2' })).failed, []);
  assert.equal(w.bucket.live, older);
  assert.deepEqual([w.github.issues.length, w.github.comments], [1, []]);
  const [{ title, body }] = w.github.open();
  assert.match(title, /2\.338\.2 is live.*2\.340\.0/);
  assert.match(body, new RegExp(`\`${older}\` went live(.|\n)*live version is \`${older}\`(.|\n)*63 days from 2\\.339\\.0`));
  assert.doesNotMatch(body, /failed at/);

  // The next one, to the newest, closes it.
  await run(w);
  assert.deepEqual(w.github.open(), []);
});

test('an older release that was named opens no issue, and the newest one, named, closes it', async () => {
  const w = setup();
  await run(w, { release: '2.338.2' });
  assert.deepEqual(w.github.issues, []);
  w.broken = 'source';
  await run(w);
  w.broken = undefined;
  await run(w, { release: '2.340.0' });
  assert.deepEqual([w.github.issues.length, w.github.open()], [1, []]);
});

test('when GitHub\'s releases can\'t be read, a refused version is still reported, and nothing is closed on a guess', async () => {
  const unread = (call) => (/runner\/releases/.test(call) ? [502, {}] : undefined);
  const refused = await theIssue({ published: [LIVE, NEW], refused: [NEW], answer: unread }, { release: '2.340.0' });
  assert.match(refused.title, /2\.340\.0 is refused/);
  assert.doesNotMatch(refused.body, /newest runner is/);

  for (const bucket of [{ live: LIVE }, { live: NEW }]) {
    let down = false;
    const w = setup({ broken: 'source', answer: (call) => (down ? unread(call) : undefined) });
    await run(w);
    const before = structuredClone(w.github.issues);
    down = true;
    w.broken = undefined;
    Object.assign(w.bucket, bucket, { published: [LIVE, NEW] });
    const r = await run(w, { release: '2.340.0' });
    assert.equal(w.bucket.live, NEW);
    assert.deepEqual([w.github.issues, w.github.comments], [before, []]);
    assert.doesNotMatch(r.say, /is not GitHub's newest/);
    // The same when nobody named it: the run may be an old one, run again.
    Object.assign(w.bucket, bucket);
    const unnamed = await run(w);
    assert.equal(unnamed.results.report, 'success');
    assert.deepEqual([w.github.issues, w.github.comments], [before, []]);
    assert.match(unnamed.say, /is not known: the issue stays as it is/);
    // The next one that can read them closes it.
    down = false;
    await run(w);
    assert.deepEqual(w.github.open(), []);
  }
});

test('a run that stops as outdated neither opens nor closes the issue', async () => {
  const outdated = async (w) => {
    w.outdated = true;
    await run(w);
    w.outdated = false;
    w.proof = () => { w.outdated = true; return { status: 0, stdout: '' }; };
    assert.equal((await run(w)).results.report, 'success');
  };
  const none = setup();
  await outdated(none);
  assert.deepEqual(none.github.issues, []);
  const w = setup({ broken: 'source' });
  await run(w);
  const before = structuredClone(w.github.issues);
  w.broken = undefined;
  await outdated(w);
  assert.deepEqual([w.github.issues, w.github.comments], [before, []]);
});

test('an old run that would put an older release live neither opens nor closes the issue', async () => {
  const w = setup({ broken: 'live' });
  const first = await run(w);
  Object.assign(w, { broken: undefined, newest: '2.341.0' });
  await run(w);
  assert.deepEqual(w.github.open(), []);
  let before = structuredClone([w.github.issues, w.github.comments]);
  assert.equal((await run(w, { again: first })).results.report, 'success');
  assert.deepEqual([w.github.issues, w.github.comments], before);

  Object.assign(w, { broken: 'source', newest: '2.342.0' });
  await run(w);
  assert.equal(w.github.open().length, 1);
  before = structuredClone([w.github.issues, w.github.comments]);
  w.broken = undefined;
  assert.equal((await run(w, { again: first })).results.report, 'success');
  assert.deepEqual([w.github.issues, w.github.comments], before);
});

// GitHub's releases once `release` is out too.
const withNewer = (release) => [{ tag_name: `v${release}`, published_at: '2026-12-24T10:00:00Z', prerelease: false, draft: false }, ...RELEASES];

test('an old run that still puts its version live leaves a later run\'s issue alone', async () => {
  const w = setup({ broken: 'live' });
  const first = await run(w);
  Object.assign(w, { broken: 'source', newest: '2.341.0' });
  w.github.releases = withNewer('2.341.0');
  await run(w);
  const before = structuredClone([w.github.issues, w.github.comments]);
  assert.match(w.github.open()[0].title, /2\.341\.0/);
  w.broken = undefined;
  const again = await run(w, { again: first });
  assert.equal(w.bucket.live, NEW);
  assert.equal(again.results.report, 'success');
  assert.deepEqual([w.github.issues, w.github.comments], before);
  assert.match(again.say, /2\.341\.0 is GitHub's newest.*the issue stays as it is/);

  // The next one, to the newest, closes it.
  await run(w);
  assert.deepEqual(w.github.open(), []);
});

test('an old run that only had to tidy up leaves a later run\'s issue alone', async () => {
  const w = setup({ broken: 'clean' });
  const first = await run(w);
  assert.deepEqual([w.bucket.live, first.failed], [NEW, ['tidy']]);
  Object.assign(w, { broken: undefined, newest: '2.341.0' });
  w.github.releases = withNewer('2.341.0');
  await run(w);
  Object.assign(w, { broken: 'source', newest: '2.342.0' });
  w.github.releases = [...withNewer('2.342.0'), ...withNewer('2.341.0').slice(0, 1)];
  await run(w);
  const before = structuredClone([w.github.issues, w.github.comments]);
  assert.match(w.github.open()[0].title, /2\.342\.0/);
  w.broken = undefined;
  const again = await run(w, { again: first });
  assert.deepEqual([again.failed, again.results.report], [[], 'success']);
  assert.deepEqual([w.github.issues, w.github.comments], before);
});

test('an old run opens no issue for a version that has gone live since', async () => {
  const w = setup({ proof: () => failed('no') });
  const first = await run(w);
  w.proof = () => done();
  await run(w);
  assert.deepEqual([w.bucket.live, w.github.open()], [NEW, []]);
  const before = structuredClone([w.github.issues, w.github.comments]);
  w.proof = () => failed('not the candidate');
  const again = await run(w, { again: first });
  assert.deepEqual([again.failed, again.results.report], [['prove'], 'success']);
  assert.deepEqual([w.github.issues, w.github.comments], before);
});

// The patch changed on main, and `broken` says whether that change's own update fails.
// Then the failed jobs of the run before it are run again.
async function patchChanged(w, input, broken) {
  const first = await run(w, input);
  Object.assign(w, { ours: 'bbbbbbbbbbbb', broken, proof: () => done() });
  await run(w);
  const before = structuredClone([w.github.issues, w.github.comments]);
  Object.assign(w, { broken: undefined, outdated: true, proof: () => failed('not the candidate') });
  const again = await run(w, { ...input, again: first });
  assert.equal(again.results.report, 'success', again.say);
  assert.match(again.say, /main has newer files/);
  assert.deepEqual([w.github.issues, w.github.comments], before);
  return { first, again };
}

test('once our patch changed on main, an older run closes no issue, also of a named release', async () => {
  for (const input of [{}, { release: '2.340.0' }]) {
    const w = setup({ broken: 'clean' });
    const { first, again } = await patchChanged(w, input, 'test');
    assert.deepEqual([first.failed, again.failed, w.github.open().length], [['tidy'], [], 1]);
  }
});

test('once our patch changed on main, an older run that fails neither opens nor rewrites an issue, also of a named release', async () => {
  for (const input of [{}, { release: '2.340.0' }]) {
    // The first run's own issue is open, until the change goes live or fails.
    for (const [broken, open] of [[undefined, 0], ['test', 1]]) {
      const w = setup({ proof: () => failed('no') });
      const { again } = await patchChanged(w, input, broken);
      assert.deepEqual([again.failed, w.github.open().length], [['prove'], open]);
    }
  }
});

test('while it can\'t be told whether main has newer files, the update is reported as ever', async () => {
  const w = setup({ proof: () => { w.broken = 'outdated'; return failed('no'); } });
  const r = await run(w);
  assert.equal(r.results.report, 'success');
  assert.match(r.say, /could not be compared with main's/);
  assert.match(w.github.open()[0].body, /2\.340\.0 failed at \*\*proving\*\*/);

  Object.assign(w, { broken: undefined, proof: () => done() });
  const publish = w.scripts['publish.sh'];
  w.scripts['publish.sh'] = (command, ...args) => { if (command === 'clean') w.broken = 'outdated'; return publish(command, ...args); };
  const good = await run(w);
  assert.match(good.say, /could not be compared with main's/);
  assert.deepEqual([w.bucket.live, w.github.open()], [NEW, []]);
});

// An old run that failed at `prove` or `decide`, whose failed jobs are run again once
// a later run has put a newer release live. `then` changes the world in between.
async function runAgain(broken, input, then = () => {}) {
  const w = setup({ broken, proof: () => (broken ? done() : failed('no')) });
  const first = await run(w, input);
  assert.deepEqual(first.failed, [broken ? 'decide' : 'prove']);
  Object.assign(w, { broken: undefined, newest: '2.341.0', proof: () => done() });
  await run(w);
  assert.deepEqual([w.bucket.live, w.github.open()], [`2.341.0-${OURS}`, []]);
  const before = structuredClone([w.github.issues, w.github.comments]);
  w.proof = () => failed('not the candidate');
  then(w);
  const again = await run(w, { ...input, again: first });
  assert.equal(again.results.report, 'success', again.say);
  return { w, again, before };
}

test('an old run that fails again, or finds its version refused, leaves the issue alone once a newer release is live', async () => {
  const failing = await runAgain();
  assert.deepEqual(failing.again.failed, ['prove']);
  assert.deepEqual([failing.w.github.issues, failing.w.github.comments], failing.before);

  const refused = await runAgain('list', {}, (w) => w.bucket.refused.push(NEW));
  assert.equal(refused.again.next, 'refused');
  assert.deepEqual([refused.w.github.issues, refused.w.github.comments], refused.before);
});

test('an old run that fails again is reported if the live version can\'t be read, or if a person named its release', async () => {
  const unread = await runAgain(undefined, {}, (w) => { w.broken = 'list'; });
  assert.match(unread.w.github.open()[0].body, /2\.340\.0 failed at \*\*proving\*\*/);
  const named = await runAgain(undefined, { release: '2.340.0' });
  assert.match(named.w.github.open()[0].body, /2\.340\.0 failed at \*\*proving\*\*/);
});

test('an update to a named release that fails names that release, and a mistyped one is not repeated', async () => {
  assert.match((await theIssue({ broken: 'source' }, { release: '2.338.2' })).title, /2\.338\.2/);
  const { title, body } = await theIssue({ broken: 'release' }, { release: 'canary <b>' });
  assert.doesNotMatch(title + body, /canary <b>|2\.340\.0 (failed|stopped)/);
});

test('a proof by hand neither opens nor closes the issue', async () => {
  const w = setup({ proof: () => failed('no') });
  await run(w, { version: NEW });
  assert.deepEqual(w.github.issues, []);
  await run(w);
  const before = structuredClone(w.github.issues);
  assert.equal(before.length, 1);
  for (const proof of [() => failed('no'), () => ({ status: 0, stdout: '' })]) {
    w.proof = proof;
    await run(w, { version: NEW });
    assert.deepEqual([w.github.issues, w.github.comments], [before, []]);
  }
});

test('an issue of someone else, with the same title and mark, is neither changed nor closed', async () => {
  const { title, body } = await theIssue({ broken: 'source' });
  const theirs = [
    { number: 1, state: 'open', title, body, user: { login: 'someone' }, labels: [] },
    { number: 2, state: 'open', title, body: null, user: { login: BOT }, labels: [] },
    { number: 3, state: 'open', title, body, user: { login: BOT }, labels: [], pull_request: {} },
  ];
  const w = setup({ broken: 'source', issues: structuredClone(theirs) });
  await run(w);
  assert.deepEqual(w.github.issues.slice(0, 3), theirs);
  assert.equal(w.github.open().length, 4);
  w.broken = undefined;
  await run(w);
  assert.deepEqual(w.github.open(), theirs);
  assert.deepEqual(w.github.comments.map(([n]) => n), [4]);
});

test('the date is GitHub\'s own when it gives one', async () => {
  const { body } = await theIssue({ broken: 'source', dates: { '2.339.1': '2027-03-01T15:30:55Z' } });
  assert.match(body, /on \*\*2027-03-01\*\*, 67 days after this run\. GitHub gave this date\./);
  assert.doesNotMatch(body, /estimate/);
});

// GitHub gives a date only late, and the App may lack the right, or not exist.
test('without GitHub\'s date it is an estimate: 63 days from the release that followed the live one', async () => {
  const live = LIVE.replace('2.339.1', '2.338.0');
  // 2.338.1, a pre-release, doesn't count, and neither does what came after 2.338.2.
  for (const options of [{}, { app: {} }, { mayRead: false }, { app: { PROOF_APP_ID: '42', PROOF_APP_PRIVATE_KEY: 'no key' } }]) {
    const w = setup({ broken: 'source', live, ...options });
    // No answer is no failure: the run of a refused version would be red for it.
    assert.equal((await run(w)).results.deadline, 'success');
    const [{ body }] = w.github.open();
    assert.match(body, /on \*\*2026-12-28\*\*, 4 days after this run\. This is an estimate.*63 days from 2\.338\.2, the release that followed it, of 2026-10-26\./);
  }
});

test('a date that has passed is said to have', async () => {
  const { body } = await theIssue({ broken: 'source', dates: { '2.339.1': '2026-12-20T00:00:00Z' } });
  assert.match(body, /GitHub stopped giving it jobs on \*\*2026-12-20\*\*/);
});

test('while the live version is GitHub\'s newest release there is no date yet', async () => {
  // Our own patch changed, and fails.
  const { body } = await theIssue({ newest: '2.339.1', ours: 'bbbbbbbbbbbb', broken: 'test', releases: releases('2.339.1', '2.339.0') });
  assert.match(body, /there is no date yet/);
  assert.match(body, /critical security fix can bring the date forward/);
});

test('the issue is made even if nothing says which version is live, or when it ends', async () => {
  for (const [options, input] of [[{ broken: 'list' }], [{ broken: 'source' }, { crashed: 'current' }]]) {
    const { body } = await theIssue(options, input);
    assert.match(body, /Which version is live could not be read/);
  }
  const crashed = await theIssue({ broken: 'source' }, { crashed: 'deadline' });
  assert.match(crashed.body, /\*\*2027-02-24\*\*.*estimate/);
  const unread = await theIssue({ broken: 'source', answer: (call) => (/runner\/releases/.test(call) ? [502, {}] : undefined) });
  assert.match(unread.body, /2\.340\.0 failed at \*\*applying the patch\*\*/);
  assert.match(unread.body, /its releases could not be read/);
});

test('a candidate that is left after a failed update is in the issue', async () => {
  const { body } = await theIssue({ broken: 'clear-candidate' }, { cancelled: 'prove' });
  assert.match(body, /stopped at \*\*proving\*\*/);
  assert.match(body, /make runner-candidate-clear/);
});

test('if going live fails after the pointer moved, the version is live and no issue opens, unless a person named the release', async () => {
  const w = setup();
  const publish = w.scripts['publish.sh'];
  w.scripts['publish.sh'] = (command, ...args) => { const r = publish(command, ...args); return command === 'live' ? failed('no answer') : r; };
  assert.deepEqual((await run(w)).failed, ['live']);
  assert.deepEqual([w.bucket.live, w.github.issues], [NEW, []]);
  Object.assign(w.bucket, { live: LIVE });
  await run(w, { release: '2.340.0' });
  assert.match(w.github.open()[0].body, new RegExp(`failed at \\*\\*going live\\*\\*(.|\n)*live version is \`${NEW}\``));
});

test('neither the log nor the issue takes over an error\'s words, which may name the canary repo', async () => {
  const words = 'https://github.com/zeroae/canary/actions/runs/9 of zeroae/canary failed';
  const answers = [Object.assign(new TypeError(words), { cause: new Error(words) }), [500, { message: words }], [200, { message: words, id: words, token: words, runtime_deprecates_at: words }]];
  for (const at of [/installation$/, /access_tokens$/, /deprecations/, /runner\/releases/]) {
    for (const answer of answers) {
      const w = setup({ proof: () => failed(words), dates: { '2.339.1': '2027-03-01T00:00:00Z' }, answer: (call) => (at.test(call) ? answer : undefined) });
      const r = await run(w);
      assert.equal(w.github.open().length, 1, r.say);
      assert.doesNotMatch(JSON.stringify(w.github.issues) + r.say, /canary\b(?! repo)/, String(at));
    }
  }
  // What the jobs put out is checked too.
  const { report } = require('../report.js');
  for (const live of [`${LIVE} ${words}`, LIVE]) {
    const w = setup();
    const needs = { find: { result: 'success', outputs: { version: words } }, decide: { result: words }, current: { outputs: { live } }, deadline: { outputs: { stops: words } } };
    await report({ fetch: w.github.fetch, now: () => Date.parse(w.now), explain: () => {}, env: { NEEDS: JSON.stringify(needs), NAMED: words, GITHUB_TOKEN: 'workflow', GITHUB_REPOSITORY: 'zeroae/ci-runner', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '77' } });
    assert.equal(w.github.open().length, 1);
    assert.doesNotMatch(JSON.stringify(w.github.issues), /canary\b(?! repo)/);
  }
});

test('an issue that can\'t be written fails the report, with GitHub\'s status alone', async () => {
  const w = setup({ broken: 'source', answer: (call) => (/^POST .*\/issues$/.test(call) ? [403, { message: 'secret words' }] : undefined) });
  const r = await run(w);
  assert.equal(r.results.report, 'failure');
  assert.match(r.say, /opening the issue: GitHub answered 403/);
  assert.doesNotMatch(r.say, /secret words/);
});
