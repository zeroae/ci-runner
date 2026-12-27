'use strict';
// The one issue that says the patched runner is not updated: what it says, and
// whether it opens, changes or closes. update.js calls it once the update is over, if
// the run may speak for the present.
//
// The issue is public, and GitHub hides a secret in a log but not in an issue. So
// it is made only from the words here and from versions and dates that match a
// pattern, never from what a job or GitHub answered.
const { VERSION, releaseOf, isNewer, createGitHub } = require('./github.js');

// The update finds its issue by this mark and by its author, since anyone can open
// an issue here, or copy the mark.
const MARK = '<!-- the patched runner\'s update -->';
const AUTHOR = 'github-actions[bot]';

const DAY_MS = 864e5;
// How long GitHub gives jobs to a runner once a newer one is out.
const LIMIT_DAYS = 63;

// The update's jobs, in order, as the runbook names them.
const STEPS = {
  find: 'finding the release',
  decide: 'reading the published versions',
  patch: 'applying the patch',
  test: 'testing',
  build: 'building',
  publish: 'publishing',
  prove: 'proving',
  live: 'going live',
};
// What a version that an earlier run published doesn't go through again.
const MAKING = ['patch', 'test', 'build'];

const RELEASE = /^\d+\.\d+\.\d+$/;
const like = (pattern, text) => (pattern.test(text || '') ? text : undefined);
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

// How the update ended: `live`, `nothing` new, `refused`, `outdated`, or `failed`
// with the step or steps to name. A clean-up that fails after a version went live is no
// failed update: the run is red, and the next update cleans up again.
function outcome(needs) {
  const result = (job) => (needs[job] || {}).result;
  const { next } = (needs.decide || {}).outputs || {};
  const { went } = (needs.live || {}).outputs || {};
  if (went === 'live' || went === 'outdated') return { end: went };
  if (next === 'nothing' || next === 'refused' || next === 'outdated') return { end: next };
  const failed = Object.keys(STEPS).filter((job) => result(job) === 'failure');
  if (failed.length) return { end: 'failed', where: `failed at **${failed.map((job) => STEPS[job]).join('** and **')}**` };
  // Nothing says it failed, so it was cancelled or ran out of time: the first
  // step that isn't done is where it stopped.
  const stopped = Object.keys(STEPS).find((job) => result(job) !== 'success' && !(next === 'prove' && MAKING.includes(job)));
  return { end: 'failed', where: `stopped at **${STEPS[stopped]}**, cancelled or out of time` };
}

// The sentences on when the live version stops getting jobs. `date` is GitHub's
// own, if it gave one, and `releases` are its full releases, if they could be read.
function deadline(live, date, releases, now) {
  if (!live) return 'Which version is live could not be read, so the date it stops getting jobs is not known here. The runbook says how to find both.';
  const versionLine = `The live version is \`${live}\`, which service jobs use.`;
  let why = 'GitHub gave this date.';
  if (!date) {
    if (!releases.length) return `${versionLine} GitHub didn't say when it stops getting jobs, and its releases could not be read to estimate the date. The runbook says how to find it.`;
    const [next] = releases.filter((r) => isNewer(r.release, releaseOf(live))).sort((a, b) => a.at - b.at);
    if (!next) return `${versionLine} It is GitHub's newest release, so **there is no date yet** on which it stops getting jobs. That comes ${LIMIT_DAYS} days after a newer release. A critical security fix can bring the date forward.`;
    date = day(next.at + LIMIT_DAYS * DAY_MS);
    why = `This is an estimate, since GitHub gave no date: ${LIMIT_DAYS} days from ${next.release}, the release that followed it, of ${day(next.at)}.`;
  }
  const left = Math.round((Date.parse(date) - Date.parse(day(now))) / DAY_MS);
  const when = left < 0
    ? `GitHub stopped giving it jobs on **${date}**, so service jobs may no longer start.`
    : `GitHub stops giving it jobs on **${date}**, ${left} day${left === 1 ? '' : 's'} after this run.`;
  return `${versionLine} ${when} ${why} A critical security fix can bring the date forward.`;
}

// Environment: NEEDS, the results and outputs of the update's jobs, as JSON; NAMED,
// the release a person named, if one did; PROVED, the version of a run that only
// proves one; and what GitHub gives every job: GITHUB_TOKEN, GITHUB_REPOSITORY,
// GITHUB_SERVER_URL and GITHUB_RUN_ID.
async function report({ fetch, env, now, explain }) {
  if (env.PROVED) { explain('only a proof, not an update: the issue stays as it is'); return; }
  const { gh } = createGitHub({ fetch, env, now });
  const ask = (doing, method, path, body) => gh(doing, method, path, env.GITHUB_TOKEN, body);
  const repo = `/repos/${env.GITHUB_REPOSITORY}`;
  const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const needs = JSON.parse(env.NEEDS);
  const output = (job, name) => ((needs[job] || {}).outputs || {})[name];

  const { end, where } = outcome(needs);
  if (end === 'outdated') { explain('main has newer files of ours, or a newer release is live: this run is outdated, and the issue stays as it is'); return; }
  const version = like(VERSION, output('find', 'version'));
  const live = like(VERSION, output('current', 'live'));
  // The live version can pass this run's: a person moved it meanwhile, GitHub withdrew its
  // newest release, or `live` lost its machine after it moved the pointer. Then no failure
  // or refusal here leaves service jobs behind.
  if (!env.NAMED && live && version && (live === version || isNewer(releaseOf(live), releaseOf(version)))) {
    explain(`${live} is live, which is no older than ${version}: the issue stays as it is`);
    return;
  }

  // The newest hundred go back years. The issue is made without them if need be.
  const releases = await ask('reading the runner\'s releases', 'GET', '/repos/actions/runner/releases?per_page=100')
    .then((all) => all.filter((r) => !r.prerelease && !r.draft).map((r) => ({ release: r.tag_name.replace(/^v/, ''), at: Date.parse(r.published_at) })).filter((r) => RELEASE.test(r.release) && r.at))
    .catch((e) => { explain(`${e.message}: no date can be estimated`); return []; });
  const newest = releases.map((r) => r.release).reduce((a, b) => (a && isNewer(a, b) ? a : b), undefined);

  // A release that a person named may not be the newest: the run found any other to be.
  // An issue that is closed on a guess would hide that something is wrong.
  const compared = env.NAMED && end !== 'failed';
  const unsure = compared && !newest;
  const older = compared && newest && isNewer(newest, releaseOf(version));
  if (unsure && end !== 'refused') {
    explain(`whether ${version} is of GitHub's newest release is not known: the issue stays as it is`);
    return;
  }
  if (older && end !== 'live') {
    explain(`${newest} is GitHub's newest release, and this run's version is ${version}: the issue stays as it is`);
    return;
  }

  const mine = (await ask('looking for the issue', 'GET', `${repo}/issues?state=open&creator=${encodeURIComponent(AUTHOR)}&per_page=100`))
    .filter((i) => !i.pull_request && i.user && i.user.login === AUTHOR && (i.body || '').includes(MARK));

  if (older && !mine.length) { explain('an older release that was named is live, and no issue is open'); return; }
  if (!older && (end === 'live' || end === 'nothing')) {
    const words = end === 'live' ? `The patched runner is updated: \`${version}\` went live in [this run](${runUrl}).` : `GitHub's newest release is live, as \`${version}\`: [this run](${runUrl}) found nothing to update.`;
    for (const { number } of mine) {
      await ask('closing the issue', 'PATCH', `${repo}/issues/${number}`, { state: 'closed', state_reason: 'completed' });
      await ask('saying why the issue is closed', 'POST', `${repo}/issues/${number}/comments`, { body: words });
      explain(`closed the issue #${number}`);
    }
    if (!mine.length) explain('all is well, and no issue is open');
    return;
  }

  const release = releaseOf(version) || (env.NAMED ? like(RELEASE, env.NAMED) : newest);
  const what = {
    live: () => `\`${version}\` went live, of a release that someone named. GitHub's newest is ${newest}, so the patched runner is still not up to date.`,
    refused: () => `${unsure ? `\`${version}\`, which our patch makes of GitHub's ${release},` : `GitHub's newest runner is ${release}, and \`${version}\`, which our patch makes of it,`} is **refused**: the owner rolled back from it. So the update skips it, and the live version grows old.`,
    failed: () => `The update of the patched runner to GitHub's ${release || 'release, whose number could not be read,'} ${where}.`,
  }[end]();
  const tidied = (needs.tidy || {}).result;
  const issue = {
    title: `The patched runner is not updated: ${{
      live: `${release} is live, and GitHub's newest is ${newest}`,
      refused: `${release} is refused`,
      failed: `${release ? `the update to ${release}` : 'its update'} failed`,
    }[end]}`,
    body: [
      MARK,
      `${what} [This run](${runUrl}) has the log.`,
      ...(end === 'failed' && output('prove', 'runner') === 'none' ? ['**A proof job never got a runner**, so none of its steps ran. The log says on which architecture, if it was one alone. The version need not be at fault: the job may have waited behind larger ones. Or the runner of this version could not take it. "A failed proof" in the runbook says how to tell.'] : []),
      ...(end !== 'live' && (tidied === 'failure' || tidied === 'cancelled') ? ['The candidate was not cleared either, so the canary repo\'s service jobs may still use it: `make runner-candidate-clear`.'] : []),
      deadline(live, like(/^\d{4}-\d{2}-\d{2}$/, output('deadline', 'stops')), releases, now()),
      `**What to do:** "When the update opens an issue" in [the runbook](${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/blob/main/docs/runbook.md#when-the-update-opens-an-issue) has the steps.`,
      'Each update that fails writes this text anew, so put notes in a comment. The issue closes by itself once the patched runner is up to date.',
    ].join('\n\n'),
  };
  if (mine.length) {
    // The oldest, should there ever be two. Its labels are left as the owner set them.
    const { number } = mine.at(-1);
    await ask('updating the issue', 'PATCH', `${repo}/issues/${number}`, issue);
    explain(`updated the issue #${number}`);
  } else {
    const { number } = await ask('opening the issue', 'POST', `${repo}/issues`, { ...issue, labels: ['needs-triage'] });
    explain(`opened the issue #${number}`);
  }
}

module.exports = { report };
