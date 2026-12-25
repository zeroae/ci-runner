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
const crypto = require('node:crypto');

const API = 'https://api.github.com';
const ORG = 'zeroae';
const WORKFLOW = 'patched-runner-proof.yml';
const POLL_MS = 10e3;
// The wait for a runner included: a candidate that can't take a job leaves it queued.
const LIMIT_MS = 20 * 60e3;
const CANCEL_MS = 60e3;

const b64u = (s) => Buffer.from(s).toString('base64url');

function appJwt(appId, pem, nowMs) {
  const iat = Math.floor(nowMs / 1000) - 60; // GitHub allows for clock drift this way
  const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ iat, exp: iat + 540, iss: String(appId) }))}`;
  return `${data}.${crypto.sign('sha256', Buffer.from(data), pem).toString('base64url')}`;
}

// A reason of our own words, which may be printed. Any other error may quote GitHub.
class Failure extends Error {}

function createProof({ fetch, env, now, sleep, print, explain }) {
  async function gh(doing, method, path, token, body) {
    let res;
    try {
      res = await fetch(API + path, {
        method, body: body && JSON.stringify(body),
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'ci-runner', authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
      });
    } catch {
      throw new Failure(`${doing}: GitHub didn't answer`);
    }
    if (!res.ok) throw new Failure(`${doing}: GitHub answered ${res.status}`);
    return (await res.json().catch(() => null)) || {};
  }

  // The App's token for the canary repo. It lasts an hour, longer than a proof.
  async function appToken(repo) {
    let jwt;
    try { jwt = appJwt(env.PROOF_APP_ID, env.PROOF_APP_PRIVATE_KEY, now()); } catch { throw new Failure('PROOF_APP_PRIVATE_KEY can\'t sign'); }
    const { id } = await gh('finding the App\'s installation', 'GET', `${repo}/installation`, jwt);
    const { token } = await gh('getting the App\'s token', 'POST', `/app/installations/${id}/access_tokens`, jwt, { repositories: [env.PROOF_CANARY_REPO], permissions: { actions: 'write' } });
    return token;
  }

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
    for (const name of ['PROOF_APP_ID', 'PROOF_APP_PRIVATE_KEY', 'PROOF_CANARY_REPO']) if (!env[name]) throw new Failure(`${name} is not set`);
    const repo = `/repos/${ORG}/${env.PROOF_CANARY_REPO}`;
    const token = await appToken(repo);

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
      explain(e instanceof Failure ? e.message : `an unexpected ${e.name}`);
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
    fetch: (url, init) => globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(30e3) }),
    env: process.env,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    print: console.log,
    explain: console.error,
  })(process.argv[2]).then((status) => { process.exitCode = status; });
}
