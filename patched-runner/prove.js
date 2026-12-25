#!/usr/bin/env node
'use strict';
// Proves a version of the patched runner with a real service job: starts the
// canary repo's proof job (patched-runner-proof.yml), waits for that run, and
// answers whether it passed.
//
//   prove.js <version>    make it the candidate first: publish.sh candidate <version>
//
// It ends with status 0 and the line `proof passed`, or with status 1 and the
// line `proof failed`; why it failed goes to the error output. This repo's logs
// are public, so nothing it prints names the canary repo or links to its run.
// That is why it never prints what GitHub answers, only the status.
//
// Environment: PROOF_APP_ID and PROOF_APP_PRIVATE_KEY, the GitHub App that may
// start the job, and PROOF_CANARY_REPO, the canary repo's name without the org.
const { ORG, Failure, reason, createGitHub, fetchInTime } = require('./github.js');

const WORKFLOW = 'patched-runner-proof.yml';
const POLL_MS = 10e3;
// The wait for a runner included: a candidate that can't take a job leaves it queued.
const LIMIT_MS = 20 * 60e3;
const CANCEL_MS = 60e3;

function createProof({ fetch, env, now, sleep, print, explain }) {
  const { gh, need, appToken } = createGitHub({ fetch, env, now });

  // How the run has ended by then, or nothing. A read that fails is made again.
  async function conclusionBy(end, run, token) {
    for (;;) {
      const { status, conclusion } = await gh('reading the proof job', 'GET', run, token).catch(() => ({}));
      if (status === 'completed') return conclusion;
      if (now() >= end) return undefined;
      await sleep(POLL_MS);
    }
  }

  async function proof(version) {
    if (!/^\d+\.\d+\.\d+-[0-9a-f]{12}$/.test(version)) throw new Failure('give the name of a version, such as 2.339.1-0123456789ab');
    need('PROOF_APP_ID', 'PROOF_APP_PRIVATE_KEY', 'PROOF_CANARY_REPO');
    const repo = `/repos/${ORG}/${env.PROOF_CANARY_REPO}`;
    const token = await appToken(repo, { repositories: [env.PROOF_CANARY_REPO], permissions: { actions: 'write' } }); // it outlasts a proof

    const end = now() + LIMIT_MS;
    const started = await gh('starting the proof job', 'POST', `${repo}/actions/workflows/${WORKFLOW}/dispatches`, token, { ref: 'main', inputs: { version }, return_run_details: true });
    if (!Number.isInteger(started.workflow_run_id)) throw new Failure('GitHub didn\'t say which run it started');
    const run = `${repo}/actions/runs/${started.workflow_run_id}`;
    const conclusion = await conclusionBy(end, run, token);
    if (conclusion === 'success') return;
    if (conclusion) throw new Failure(`the proof job ended as ${conclusion}`);

    // Left alone, it could still take a runner. One whose runner is gone ignores
    // the ordinary cancellation (docs/traps.md).
    for (const cancel of ['cancel', 'force-cancel']) {
      await gh('cancelling the proof job', 'POST', `${run}/${cancel}`, token).catch(() => {});
      if (await conclusionBy(now() + CANCEL_MS, run, token)) throw new Failure('the proof job had not finished after 20 minutes, and was cancelled');
    }
    throw new Failure('the proof job had not finished after 20 minutes, and could not be cancelled');
  }

  // Answers the exit status.
  return async function prove(version) {
    try {
      await proof(version);
    } catch (e) {
      explain(reason(e));
      print('proof failed');
      return 1;
    }
    print('proof passed');
    return 0;
  };
}

module.exports = { createProof };

if (require.main === module) {
  createProof({
    fetch: fetchInTime,
    env: process.env,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    print: console.log,
    explain: console.error,
  })(process.argv[2]).then((status) => { process.exitCode = status; });
}
