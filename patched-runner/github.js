'use strict';
// Questions to GitHub for prove.js, update.js and proof-app.js, whose logs and issue are
// public: an error here says what was asked and the status, and never quotes what
// GitHub answered, which could name the canary repo or link to its run.
const crypto = require('node:crypto');

const API = 'https://api.github.com';
const ORG = 'zeroae';

const b64u = (s) => Buffer.from(s).toString('base64url');

function appJwt(appId, pem, nowMs) {
  // GitHub allows for clock drift this way
  const iat = Math.floor(nowMs / 1000) - 60;
  const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ iat, exp: iat + 540, iss: String(appId) }))}`;
  return `${data}.${crypto.sign('sha256', Buffer.from(data), pem).toString('base64url')}`;
}

// A reason of our own words, which may be printed. Any other error may quote GitHub.
class Failure extends Error {}
const reason = (e) => (e instanceof Failure ? e.message : `an unexpected ${e.name}`);

function createGitHub({ fetch, env, now }) {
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

  // Fails unless each of these settings is there.
  function need(...names) {
    for (const name of names) if (!env[name]) throw new Failure(`${name} is not set`);
  }

  // What the proof's App signs in with as itself, which can only look at the App.
  function asApp() {
    try { return appJwt(env.PROOF_APP_ID, env.PROOF_APP_PRIVATE_KEY, now()); } catch { throw new Failure('PROOF_APP_PRIVATE_KEY can\'t sign'); }
  }

  // The proof's App's token, for an hour, with no more than `rights`. `owner` is
  // the org or the repo whose installation of the App is meant.
  async function appToken(owner, rights) {
    const jwt = asApp();
    const { id } = await gh('finding the App\'s installation', 'GET', `${owner}/installation`, jwt);
    const { token } = await gh('getting the App\'s token', 'POST', `/app/installations/${id}/access_tokens`, jwt, rights);
    return token;
  }

  return { gh, need, asApp, appToken };
}

// GitHub's own, which can leave a question open for good.
const fetchWithin = (ms) => (url, init) => globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
const fetchInTime = fetchWithin(30e3);

// The name of a version: <release>-<hash>, as build.sh makes it.
const VERSION = /^\d+\.\d+\.\d+-[0-9a-f]{12}$/;
const releaseOf = (version) => version && version.split('-')[0];
// Of two GitHub releases, by their numbers: 2.100.0 is newer than 2.99.0.
const isNewer = (a, b) => a.localeCompare(b, 'en', { numeric: true }) > 0;

module.exports = { ORG, VERSION, releaseOf, isNewer, Failure, reason, createGitHub, fetchInTime, fetchWithin };
