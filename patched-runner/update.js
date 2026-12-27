#!/usr/bin/env node
'use strict';
// Decides what the update of the patched runner does next. Its workflow
// (.github/workflows/patched-runner.yml) calls one command per job, because the
// jobs hold different credentials, and the ones that run GitHub's source hold
// none. build.sh, publish.sh and prove.js do the work and decide nothing.
//
//   update.js find [<release>]              which GitHub release to update to, the newest
//                                           unless one is named: `release=`, for build.sh, and
//                                           `version=`, the version it makes with our files
//   update.js decide <version>              what that version needs, as `next=`:
//                                             outdated  main has newer files of ours, and
//                                                       their own run updates to them
//                                             nothing   it is live
//                                             refused   the owner rolled back from it
//                                             prove     it is published, so an earlier proof failed
//                                             build     it isn't published
//                                           For `nothing` and `refused`, a candidate that
//                                           still names the version is cleared
//   update.js publish <version> [<folder>]  publish the folder build.sh made, if there is one,
//                                           and have the canary repo's service jobs try the version
//   update.js live <version> <proof> [<release>]
//                                           put it live, if <proof> is `success`: how the
//                                           proof's job ended. <release> is the one a person
//                                           named, if one did. `went=` is `live`, or
//                                           `outdated` if main has newer files of ours by now,
//                                           or a newer release is live and nobody named this one
//   update.js tidy [<went>]                 end the test, and if <went> is `live`, remove the
//                                           old versions
//   update.js current                       which version is live now: `live=`
//   update.js deadline <version>            when GitHub says it stops getting jobs: `stops=`, a
//                                           date, or nothing if GitHub or the App can't say
//   update.js report                        open, change or close the issue (report.js), unless
//                                           the run is run again, or main has newer files of ours
//
// The lines `name=value` go to the output, for the workflow, and everything else
// to the error output. Exit status: 0 done; anything else failed.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { ORG, releaseOf, isNewer, reason, createGitHub, fetchInTime } = require('./github.js');
const { report } = require('./report.js');

// The scripts' exit status for "no".
const NO = 3;

const NOT_CLEARED = 'the candidate was not cleared: make runner-candidate-clear';

// `run` runs a script of this folder, and answers its exit status and output.
function createUpdate({ run, print, explain, fetch, env, now }) {
  // What a script printed, once it has done its work.
  async function ask(script, ...args) {
    const { status, stdout } = await run(script, ...args);
    if (status !== 0) throw new Error(`${script} ${args[0]} failed`);
    return stdout.trim();
  }

  // An older commit's run, started again or late, would put an older patch live.
  async function outdated() {
    const { status } = await run('build.sh', 'outdated');
    if (status !== 0 && status !== NO) throw new Error('this run\'s files could not be compared with main\'s');
    if (status === 0) explain('main has newer files of ours, and their own run updates to them: this one stops');
    return status === 0;
  }

  // Only then may a run touch the issue. One that is run again keeps the first results
  // of the jobs that passed, which may no longer hold, and its first attempt reported.
  // An older commit's run says nothing of main's patch, however it ended: the change
  // of those files started a run of its own, which reports.
  async function speaksForThePresent() {
    if (Number(env.GITHUB_RUN_ATTEMPT) > 1) {
      explain('this run was run again, so its results may be old: the issue stays as it is. To bring it up to date: make runner-update');
      return false;
    }
    const older = await outdated().catch((e) => { explain(`${e.message}: the update is reported all the same`); return false; });
    if (older) explain('the issue stays as it is');
    return !older;
  }

  // The published versions and their marks, as [version, when, ...marks].
  const listing = async () => (await ask('publish.sh', 'list')).split('\n').map((l) => l.split(' '));
  const liveVersion = async () => ((await listing()).find(([, , ...marks]) => marks.includes('live')) || [])[0];

  const commands = {
    async find(named = '') {
      const release = await ask('build.sh', 'release', named);
      print(`release=${release}`);
      print(`version=${await ask('build.sh', 'version', release)}`);
    },

    // From one listing, so that the answers belong together.
    async decide(version) {
      if (await outdated()) { print('next=outdated'); return; }
      const [, when, ...marks] = (await listing()).find(([v]) => v === version) || [];
      let next = 'build';
      if (marks.includes('live')) next = 'nothing';
      else if (marks.includes('refused')) next = 'refused';
      else if (when) next = 'prove';
      explain({
        nothing: `${version} is live already`,
        refused: `${version} is refused: someone rolled back from it. To accept it again: make runner-live VERSION=${version}`,
        prove: `${version} is published, but not live: it is proved again`,
        build: `${version} is new`,
      }[next]);
      print(`next=${next}`);
      // An earlier update that couldn't clear it: no proof will follow. Any other
      // candidate may be a person's.
      if ((next === 'nothing' || next === 'refused') && marks.includes('candidate')
        && (await run('publish.sh', 'clear-candidate')).status !== 0) throw new Error(NOT_CLEARED);
    },

    async publish(version, folder) {
      if (folder) await ask('publish.sh', 'publish', '--update', folder);
      await ask('publish.sh', 'candidate', version);
    },

    async live(version, proof, named) {
      if (proof !== 'success') throw new Error(`${version} has not passed its proof, so it does not go live`);
      if (await outdated()) { print('went=outdated'); return; }
      // "Re-run failed jobs" on an old run comes here with its old proof, maybe after
      // a later run. Only a person may go back to an older release.
      const live = named ? undefined : await liveVersion();
      if (live && isNewer(releaseOf(live), releaseOf(version))) {
        explain(`${live} is live, of a newer release than ${version}: this run stops`);
        print('went=outdated');
        return;
      }
      const { status } = await run('publish.sh', 'live', '--update', version);
      if (status === NO) throw new Error(`${version} was refused during the update`);
      if (status !== 0) throw new Error(`publish.sh live failed: make runner-versions says which version is live`);
      print('went=live');
    },

    // The clean-up needs a version that went live: until then, the versions it
    // would remove are the ones to go back to. It is tried whatever became of the
    // candidate, and neither failure undoes the update.
    async tidy(went) {
      const jobs = [['clear-candidate', NOT_CLEARED]];
      if (went === 'live') jobs.push(['clean', 'the old versions were not removed: make runner-clean']);
      const failures = [];
      for (const [command, why] of jobs) if ((await run('publish.sh', command)).status !== 0) failures.push(why);
      if (failures.length) throw new Error(failures.join('\n'));
    },

    // Asked after the update, which may have moved the pointer before it failed.
    async current() {
      const version = await liveVersion();
      if (!version) throw new Error('no published version is live');
      print(`live=${version}`);
    },

    // Without an answer the date is estimated, so this is no failure. The App may
    // not have the right, and GitHub gives a date only late.
    async deadline(version) {
      const { gh, need, appToken } = createGitHub({ fetch, env, now });
      let stops = '';
      try {
        need('PROOF_APP_ID', 'PROOF_APP_PRIVATE_KEY');
        const token = await appToken(`/orgs/${ORG}`, { permissions: { organization_self_hosted_runners: 'read' } });
        const { runtime_deprecates_at: at } = await gh('reading the date', 'GET', `/orgs/${ORG}/actions/runners/deprecations/${releaseOf(version)}`, token);
        if (at) stops = new Date(at).toISOString().slice(0, 10);
        else explain('GitHub gives no date yet');
      } catch (e) {
        explain(`no date from GitHub: ${reason(e)}`);
      }
      print(`stops=${stops}`);
    },

    async report() {
      if (await speaksForThePresent()) await report({ fetch, env, now, explain });
    },
  };

  // Each command answers the exit status.
  return Object.fromEntries(Object.entries(commands).map(([name, command]) => [name, async (...args) => {
    try {
      await command(...args);
      return 0;
    } catch (e) {
      explain(e.message);
      return 1;
    }
  }]));
}

module.exports = { createUpdate };

if (require.main === module) {
  // The scripts' own words go to the error output, so that only the lines the
  // workflow reads are on the other.
  const run = (script, ...args) => new Promise((resolve, reject) => {
    // Without it publish.sh would ask the stack, which the workflow's role may not.
    if (script === 'publish.sh' && !process.env.RUNNER_BUCKET) throw new Error('RUNNER_BUCKET is not set: docs/runbook.md, "Keep the patched runner up to date"');
    const child = spawn(path.join(__dirname, script), args, { stdio: ['ignore', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; process.stderr.write(d); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout }));
  });
  const update = createUpdate({ run, print: console.log, explain: console.error, fetch: fetchInTime, env: process.env, now: Date.now });
  const [name = '', ...args] = process.argv.slice(2);
  if (Object.hasOwn(update, name)) update[name](...args).then((status) => { process.exitCode = status; });
  else { console.error(`usage: update.js ${Object.keys(update).join(' | ')}, with what the head of this file says`); process.exitCode = 2; }
}
