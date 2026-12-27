#!/usr/bin/env node
'use strict';
// Proves a version of the patched runner with a real service job: starts the
// canary repo's proof job (patched-runner-proof.yml) on each architecture, waits for
// that run, and answers whether both passed.
//
//   prove.js <version>    make it the candidate first: publish.sh candidate <version>
//   prove.js cancel       in the same job of a workflow, once a proof ended early:
//                         cancel the jobs it started, if one still runs
//
// A proof ends with status 0 and the line `proof passed`, or with status 1 and the
// line `proof failed`; why it failed goes to the error output. This repo's logs
// are public, so nothing it prints names the canary repo or links to its run.
// That is why it never prints what GitHub answers, only the status.
//
// A step that is cancelled has 10 seconds at most, too few to end a job elsewhere,
// and a proof whose start got no answer doesn't know its run. So `cancel` is a step
// of its own. It ends with status 0 if no job is left running, and otherwise 1.
//
// Environment: PROOF_APP_ID and PROOF_APP_PRIVATE_KEY, the GitHub App that may
// start the job, and PROOF_CANARY_REPO, the canary repo's name without the org.
// Of what GitHub gives every job, and a proof can do without: RUNNER_TEMP, where
// it saves the started run's id for `cancel`, GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT,
// which name that run in case the id never came, and GITHUB_OUTPUT, where a proof with
// a job that never got a runner puts `runner=none`, unless the other job failed.
const fs = require('node:fs');
const path = require('node:path');
const { ORG, VERSION, Failure, reason, createGitHub, fetchInTime, fetchWithin } = require('./github.js');

const WORKFLOW_NAME = 'patched-runner-proof';
const WORKFLOW = `${WORKFLOW_NAME}.yml`;
const ARCHES = ['x64', 'arm64'];
const POLL_MS = 10e3;
// The wait for a runner included: a candidate that can't take a job leaves it queued.
const LIMIT_MS = 20 * 60e3;
const CANCEL_MS = 60e3;
// How long `cancel` looks for the run, which GitHub may list a little late.
const FIND_MS = 15e3;
const FIND_POLL_MS = 5e3;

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

  // Whether the run has ended. One whose runner is gone ignores the ordinary
  // cancellation (docs/traps.md).
  async function cancelRun(run, token) {
    for (const how of ['cancel', 'force-cancel']) {
      await gh('cancelling the proof job', 'POST', `${run}/${how}`, token).catch(() => {});
      if (await conclusionBy(now() + CANCEL_MS, run, token)) return true;
    }
    return false;
  }

  // The run's jobs, or none if GitHub doesn't say.
  async function jobsOf(run, token) {
    const { jobs } = await gh('reading the proof\'s jobs', 'GET', `${run}/jobs`, token).catch(() => ({}));
    return Array.isArray(jobs) ? jobs : [];
  }
  const isOn = (arch) => (job) => (job.labels || []).includes(arch);

  // A run passes if every job it has does. So each architecture must have had one, which
  // an old copy of the workflow has not. A run also passes with a job that was skipped, or
  // that failed under `continue-on-error`, so each must have succeeded itself. GitHub may
  // still list one as unfinished just after the run's end.
  async function needEachArch(end, run, token) {
    let jobs;
    while (!(jobs = await jobsOf(run, token)).length || jobs.some((j) => j.status !== 'completed')) {
      if (now() >= end) throw new Failure('the run passed, but GitHub didn\'t say in time how its job on each architecture ended');
      await sleep(POLL_MS);
    }
    const missing = ARCHES.filter((arch) => !jobs.some(isOn(arch)));
    if (missing.length) throw new Failure(`no job ran on ${missing.join(' or ')}, so the canary repo's copy of the proof workflow is an old one: copy patched-runner/${WORKFLOW} there again`);
    for (const arch of ARCHES) {
      const own = jobs.filter(isOn(arch));
      if (!own.some((j) => j.conclusion === 'success')) throw new Failure(`the run passed, but its proof job on ${arch} ended as ${own[0].conclusion}`);
    }
  }

  // How far the jobs of a run got that is out of time. A job that still waits for a
  // runner is `waited`, but not if the other one failed: that may be the version's fault.
  // If GitHub doesn't say, nothing is claimed.
  async function unfinished(run, token) {
    const jobs = await jobsOf(run, token);
    // The one architecture meant, unless it is all of them or GitHub didn't say.
    const on = (some) => {
      const arch = some.length < jobs.length && ARCHES.find((a) => some.some(isOn(a)));
      return arch ? ` on ${arch}` : '';
    };
    const failed = jobs.filter((j) => j.status === 'completed' && j.conclusion !== 'success');
    const queued = jobs.filter((j) => j.status === 'queued');
    const late = queued.length ? queued : jobs.filter((j) => j.status !== 'completed');
    return {
      waited: queued.length > 0 && !failed.length,
      why: `${failed.length ? `the proof job${on(failed)} failed, ` : ''}the proof job${on(late)} ${queued.length ? 'never got a runner in' : 'had not finished after'} 20 minutes`,
    };
  }

  const needApp = () => need('PROOF_APP_ID', 'PROOF_APP_PRIVATE_KEY', 'PROOF_CANARY_REPO');
  const repo = `/repos/${ORG}/${env.PROOF_CANARY_REPO}`;
  const canaryToken = () => appToken(repo, { repositories: [env.PROOF_CANARY_REPO], permissions: { actions: 'write' } }); // it outlasts a proof
  const startedBy = env.GITHUB_RUN_ID && env.GITHUB_RUN_ATTEMPT && `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  const idFile = env.RUNNER_TEMP && path.join(env.RUNNER_TEMP, 'proof-run-id');

  async function proof(version) {
    if (!VERSION.test(version)) throw new Failure('give the name of a version, such as 2.339.1-0123456789ab');
    needApp();
    const token = await canaryToken();

    const end = now() + LIMIT_MS;
    const inputs = { version, ...(startedBy && { started_by: startedBy }) };
    const { workflow_run_id: id } = await gh('starting the proof job', 'POST', `${repo}/actions/workflows/${WORKFLOW}/dispatches`, token, { ref: 'main', inputs, return_run_details: true });
    if (!Number.isInteger(id)) throw new Failure('GitHub didn\'t say which run it started');
    // Without the file, `cancel` finds the run by its name.
    if (idFile) try { fs.writeFileSync(idFile, String(id)); } catch { /* the proof goes on */ }
    const run = `${repo}/actions/runs/${id}`;
    const conclusion = await conclusionBy(end, run, token);
    if (conclusion === 'success') { await needEachArch(end, run, token); return; }
    if (conclusion) throw new Failure(`the proof job ended as ${conclusion}`);
    const { waited, why } = await unfinished(run, token);
    // For the update's issue: a job that waited behind others is not the version's fault.
    if (waited && env.GITHUB_OUTPUT) try { fs.appendFileSync(env.GITHUB_OUTPUT, 'runner=none\n'); } catch { /* the log still says it */ }
    // Left alone, it could still take a runner.
    throw new Failure(`${why}, and ${await cancelRun(run, token) ? 'was' : 'could not be'} cancelled`);
  }

  function savedId() {
    try { return fs.readFileSync(idFile, 'utf8').match(/^\d+$/)?.[0]; } catch { return undefined; }
  }

  // The run that this workflow run's proof started, if it did.
  async function findRun(token) {
    const { workflow_runs: runs } = await gh('looking for the proof job', 'GET', `${repo}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=100`, token);
    if (!Array.isArray(runs)) throw new Failure('looking for the proof job: GitHub gave no list');
    return runs.find((r) => r.display_title === `${WORKFLOW_NAME} ${startedBy}`)?.id;
  }

  async function cancelLeft() {
    needApp();
    let id = savedId();
    if (!id) need('GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT');
    let token;
    // GitHub may just have failed, so each question is asked again.
    for (const end = now() + FIND_MS; ;) {
      let failure;
      try {
        token ||= await canaryToken();
        id ||= await findRun(token);
        if (id) break;
      } catch (e) { failure = e; }
      if (now() >= end) {
        if (failure) throw failure;
        explain('no proof job was started');
        return;
      }
      await sleep(FIND_POLL_MS);
    }
    const run = `${repo}/actions/runs/${id}`;
    if (await conclusionBy(now(), run, token)) { explain('the proof job has finished'); return; }
    if (!await cancelRun(run, token)) throw new Failure('the proof job could not be cancelled');
    explain('the proof job was cancelled');
  }

  // Each answers the exit status.
  return {
    async prove(version) {
      try {
        await proof(version);
      } catch (e) {
        explain(reason(e));
        print('proof failed');
        return 1;
      }
      print('proof passed');
      return 0;
    },
    async cancel() {
      try {
        await cancelLeft();
        return 0;
      } catch (e) {
        explain(reason(e));
        return 1;
      }
    },
  };
}

module.exports = { createProof };

if (require.main === module) {
  const [what] = process.argv.slice(2);
  const cancels = what === 'cancel';
  const { prove, cancel } = createProof({
    // A cancelled job has 5 minutes in all, so `cancel` waits less for an answer.
    fetch: cancels ? fetchWithin(10e3) : fetchInTime,
    env: process.env,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    print: console.log,
    explain: console.error,
  });
  (cancels ? cancel() : prove(what)).then((status) => { process.exitCode = status; });
}
