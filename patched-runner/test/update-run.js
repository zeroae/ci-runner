'use strict';
// The update's jobs, run in the order and on the conditions of its workflow
// (.github/workflows/patched-runner.yml), with GitHub, the build and the bucket
// replaced by fakes. Not a test file itself.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUpdate } = require('../update.js');

const OURS = 'aaaaaaaaaaaa';
const LIVE = `2.339.1-${OURS}`;
const NEW = `2.340.0-${OURS}`;
const done = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const failed = (stderr, status = 1) => ({ status, stdout: '', stderr });

// build.sh, for a GitHub whose newest release is `newest`. `broken` names the
// step that fails: release, source, test or build, or `test on arm64` for the tests on
// that machine alone. `outdated` says whether main has
// newer files of ours by now.
function fakeBuild(w) {
  return (command, release) => {
    if (w.broken === command) return failed(`${command} failed`);
    if (command === 'outdated') return w.outdated ? done() : failed('', 3);
    w.ran.push(command);
    const about = release && release.startsWith('{') ? JSON.parse(release) : { release: release || w.newest, commit: 'c'.repeat(40), sha256: { x64: 'd'.repeat(64), arm64: 'e'.repeat(64) } };
    const version = `${about.release}-${w.ours}`;
    if (command === 'release') return done(`${JSON.stringify(about)}\n`);
    if (command === 'version') return done(`${version}\n`);
    if (command !== 'build') return done();
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'built-')), version);
    fs.mkdirSync(dir);
    for (const f of ['release.json', 'task.tar.gz', 'task-arm64.tar.gz', 'launcher.tar.gz']) fs.writeFileSync(path.join(dir, f), JSON.stringify(about));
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

const RUN = 'https://github.com/zeroae/ci-runner/actions/runs/77';
const BOT = 'github-actions[bot]';
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const APP = { PROOF_APP_ID: '42', PROOF_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }) };

// GitHub's own releases around the versions of these tests, newest first, as its
// API gave them on 2026-12-24, but for 2.340.0, which is made up.
const RELEASES = [
  ['2.340.0', '2026-12-23T10:00:00Z'], ['2.339.1', '2026-12-16T14:41:58Z'], ['2.339.0', '2026-12-10T10:41:57Z'],
  ['2.338.2', '2026-10-26T14:45:12Z'], ['2.338.1', '2026-10-22T14:14:46Z', true], ['2.338.0', '2026-10-06T13:55:11Z'],
].map(([v, at, prerelease = false]) => ({ tag_name: `v${v}`, published_at: at, prerelease, draft: false }));

// GitHub, for the reporting jobs: the issues of this repo, the runner's releases,
// and `dates`, when a runner version stops getting jobs. `mayRead` says whether
// the App was given the right to those dates. `answer` may stand in for GitHub's.
function fakeGitHub({ issues = [], releases = RELEASES, dates = {}, mayRead = true, answer = () => undefined } = {}) {
  const g = { issues, releases, dates, calls: [], comments: [] };
  g.open = () => g.issues.filter((i) => i.state === 'open');
  g.fetch = async (url, { method, headers, body }) => {
    const { pathname, searchParams } = new URL(url);
    const call = `${method} ${pathname}`;
    const sent = body && JSON.parse(body);
    const who = headers.authorization.replace('Bearer ', '');
    g.calls.push(call);
    const res = (status, json) => ({ ok: status < 300, status, json: async () => json });
    const other = answer(call);
    if (other instanceof Error) throw other;
    if (other) return res(...other);

    if (call === 'GET /repos/actions/runner/releases') return res(200, g.releases);
    if (who === 'workflow') {
      if (call === 'GET /repos/zeroae/ci-runner/issues') {
        // Newest first, and pull requests among them.
        return res(200, g.issues.filter((i) => i.state === searchParams.get('state') && i.user.login === (searchParams.get('creator') || i.user.login)).reverse());
      }
      if (call === 'POST /repos/zeroae/ci-runner/issues') {
        const issue = { number: g.issues.length + 1, state: 'open', user: { login: BOT }, ...sent, labels: (sent.labels || []).map((name) => ({ name })) };
        g.issues.push(issue);
        return res(201, issue);
      }
      const [, number, comments] = call.match(/^\w+ \/repos\/zeroae\/ci-runner\/issues\/(\d+)(\/comments)?$/) || [];
      const issue = g.issues.find((i) => i.number === Number(number));
      if (issue && method === 'PATCH') return res(200, Object.assign(issue, sent));
      if (issue && method === 'POST' && comments) { g.comments.push([issue.number, sent.body]); return res(201, {}); }
    }
    if (call === 'GET /orgs/zeroae/installation' && who.split('.').length === 3) return res(200, { id: 181 });
    if (call === 'POST /app/installations/181/access_tokens') {
      assert.deepEqual(sent, { permissions: { organization_self_hosted_runners: 'read' } });
      return mayRead ? res(201, { token: 'app' }) : res(422, { message: 'The permissions requested are not granted to this installation.' });
    }
    const [, version] = call.match(/^GET \/orgs\/zeroae\/actions\/runners\/deprecations\/(.*)$/) || [];
    if (version && who === 'app') return res(200, { runner_version: version, registration_deprecates_at: null, runtime_deprecates_at: g.dates[version] || null });
    return res(404, { message: 'Not Found' });
  };
  return g;
}

function setup({ newest = '2.340.0', ours = OURS, live = LIVE, published = [live], refused = [], broken, outdated = false, proof = () => done(), app = APP, now = '2026-12-24T12:00:00Z', ...github } = {}) {
  const w = { app, now, github: fakeGitHub(github), newest, ours, outdated, broken, ran: [], proof, bucket: { live, published: [...published], refused: [...refused], candidate: undefined, record: [], cleaned: 0 } };
  w.scripts = { 'build.sh': fakeBuild(w), 'publish.sh': fakePublish(w), 'prove.js': (v) => { w.ran.push('prove'); return w.proof(v, w.bucket); } };
  return w;
}

// The workflow's jobs, in its order. `release` and `version` are the inputs of a
// start by hand. `cancelled` names the job the run is cancelled in, and `crashed`
// one whose machine is lost. `again` is what an earlier run answered, for GitHub's
// "Re-run failed jobs": the jobs before the first that failed are not run again, and
// keep their results. Answers each job's result, and what the jobs put out.
async function run(w, { release = '', version: proved = '', cancelled, crashed, again } = {}) {
  const say = [];
  const results = {};
  const outputs = {};
  let over = false;
  let kept = Boolean(again);
  const script = async (name, ...args) => w.scripts[name](...args);
  const updateFor = (job, env = {}) => createUpdate({
    run: script, env, fetch: w.github.fetch, now: () => Date.parse(w.now), explain: (l) => say.push(l),
    print: (l) => { const [, k, v] = l.match(/^(\w+)=(.*)$/); (outputs[job] ||= {})[k] = v; },
  });
  async function job(name, needed, work, always) {
    kept &&= !['failure', 'cancelled'].includes(again.results[name]);
    if (kept) { results[name] = again.results[name]; outputs[name] = again.outputs[name]; return; }
    if ((over && !always) || !needed) { results[name] = 'skipped'; return; }
    if (name === cancelled) { over = true; results[name] = 'cancelled'; return; }
    if (name === crashed) { results[name] = 'failure'; return; }
    results[name] = await work() === 0 ? 'success' : 'failure';
  }
  const direct = (...args) => async () => (await script(...args)).status;
  await job('find', !proved, () => updateFor('find').find(release));
  const { version, release: found } = outputs.find || {};
  await job('decide', results.find === 'success', () => updateFor('decide').decide(version));
  const { next } = outputs.decide || {};
  await job('patch', next === 'build', direct('build.sh', 'source', found));
  // A job with a matrix: each machine runs to its end, and one that fails fails the job.
  await job('test', results.patch === 'success', async () => {
    let status = 0;
    for (const arch of ['x64', 'arm64']) if ((await script('build.sh', 'test', found)).status !== 0 || w.broken === `test on ${arch}`) status = 1;
    return status;
  });
  let folder;
  await job('build', results.patch === 'success', async () => { const r = await script('build.sh', 'build', found); folder = r.stdout.trim(); return r.status; });
  await job('publish', next === 'prove' || (results.test === 'success' && results.build === 'success'), () => updateFor('publish').publish(version, next === 'build' ? folder : undefined));
  await job('prove', proved || results.publish === 'success', async () => {
    const r = await script('prove.js', proved || version);
    if (r.runner) outputs.prove = { runner: r.runner };
    return r.status;
  });
  await job('live', results.publish === 'success' && results.prove === 'success', () => updateFor('live').live(version, results.prove, release));
  await job('tidy', ['build', 'prove'].includes(next), () => updateFor('tidy').tidy((outputs.live || {}).went), true);
  const updated = Object.keys(results).filter((j) => ['failure', 'cancelled'].includes(results[j]));

  const { went } = outputs.live || {};
  await job('current', !proved && !['nothing', 'outdated'].includes(next) && went !== 'outdated' && (went !== 'live' || release), () => updateFor('current').current(), true);
  const { live } = outputs.current || {};
  await job('deadline', live, () => updateFor('deadline', w.app).deadline(live), true);
  const needs = Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result, outputs: outputs[name] || {} }]));
  await job('report', true, () => updateFor('report', {
    NEEDS: JSON.stringify(needs), NAMED: release, PROVED: proved,
    GITHUB_TOKEN: 'workflow', GITHUB_REPOSITORY: 'zeroae/ci-runner', GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: again ? '2' : '1',
  }).report(), true);
  return { results, outputs, version, next, say: say.join('\n'), failed: updated };
}

module.exports = { OURS, LIVE, NEW, RUN, BOT, RELEASES, done, failed, fakeGitHub, setup, run };
