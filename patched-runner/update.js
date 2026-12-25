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
//                                             nothing   it is live
//                                             refused   the owner rolled back from it
//                                             prove     it is published, so an earlier proof failed
//                                             build     it isn't published
//   update.js publish <version> [<folder>]  publish the folder build.sh made, if there is one,
//                                           and have the canary repo's service jobs try the version
//   update.js live <version> <proof>        put it live, if <proof> is `success`: how the
//                                           proof's job ended
//   update.js tidy [<live>]                 end the test, and if <live> is `success`, how that
//                                           job ended, remove the old versions
//
// The lines `name=value` go to the output, for the workflow, and everything else
// to the error output. Exit status: 0 done; anything else failed.
const { spawn } = require('node:child_process');
const path = require('node:path');

// publish.sh's exit status for "no".
const NO = 3;

// `run` runs a script of this folder, and answers its exit status and output.
function createUpdate({ run, print, explain }) {
  // What a script printed, once it has done its work.
  async function ask(script, ...args) {
    const { status, stdout } = await run(script, ...args);
    if (status !== 0) throw new Error(`${script} ${args[0]} failed`);
    return stdout.trim();
  }

  const commands = {
    async find(named = '') {
      const release = await ask('build.sh', 'release', named);
      print(`release=${release}`);
      print(`version=${await ask('build.sh', 'version', release)}`);
    },

    // From one listing, so that the answers belong together.
    async decide(version) {
      const lines = (await ask('publish.sh', 'list')).split('\n').map((l) => l.split(' '));
      const [, when, ...marks] = lines.find(([v]) => v === version) || [];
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
    },

    async publish(version, folder) {
      if (folder) await ask('publish.sh', 'publish', '--update', folder);
      await ask('publish.sh', 'candidate', version);
    },

    async live(version, proof) {
      if (proof !== 'success') throw new Error(`${version} has not passed its proof, so it does not go live`);
      const { status } = await run('publish.sh', 'live', '--update', version);
      if (status === NO) throw new Error(`${version} was refused during the update`);
      if (status !== 0) throw new Error(`publish.sh live failed: make runner-versions says which version is live`);
    },

    // The clean-up needs a version that went live: until then, the versions it
    // would remove are the ones to go back to. It is tried whatever became of the
    // candidate, and neither failure undoes the update.
    async tidy(live) {
      const jobs = [['clear-candidate', 'the candidate was not cleared: make runner-candidate-clear']];
      if (live === 'success') jobs.push(['clean', 'the old versions were not removed: make runner-clean']);
      const failures = [];
      for (const [command, why] of jobs) if ((await run('publish.sh', command)).status !== 0) failures.push(why);
      if (failures.length) throw new Error(failures.join('\n'));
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
    const child = spawn(path.join(__dirname, script), args, { stdio: ['ignore', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; process.stderr.write(d); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout }));
  });
  const update = createUpdate({ run, print: console.log, explain: console.error });
  const [name, ...args] = process.argv.slice(2);
  // Without it publish.sh would ask the stack, which the workflow's role may not.
  if (Object.hasOwn(update, name || '') && name !== 'find' && !process.env.RUNNER_BUCKET) { console.error('RUNNER_BUCKET is not set: docs/runbook.md, "Keep the patched runner up to date"'); process.exitCode = 1; }
  else if (Object.hasOwn(update, name || '')) update[name](...args).then((status) => { process.exitCode = status; });
  else { console.error('usage: update.js find [<release>] | decide <version> | publish <version> [<folder>] | live <version> <proof> | tidy [<live>]'); process.exitCode = 2; }
}
