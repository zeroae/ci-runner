'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const NOW = Date.parse('2026-12-20T12:00:00Z');
const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = `${ISSUER}/.well-known/jwks`;

const b64u = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');

function keyPair(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}
const github = keyPair('github-1');
const stranger = keyPair('github-1');

// The claims of a job of a private repo of the org, on run 42's attempt 2.
const claims = (over = {}) => ({
  iss: ISSUER,
  aud: 'ci-runner-artifacts',
  sub: 'repo:zeroae@11018406/app@777:ref:refs/heads/main',
  repository: 'zeroae/app',
  repository_id: '777',
  repository_owner: 'zeroae',
  repository_owner_id: '11018406',
  repository_visibility: 'private',
  run_id: '42',
  run_attempt: '2',
  iat: NOW / 1000 - 10,
  nbf: NOW / 1000 - 10,
  exp: NOW / 1000 + 290,
  ...over,
});

function sign(payload, { key = github, header = {} } = {}) {
  const head = b64u({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header });
  const body = b64u(payload);
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key.privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}

// GitHub's key endpoint, answering with whichever keys it holds at the time.
function fakeFetch(keys = [github]) {
  const f = async (url) => {
    f.calls.push(url);
    assert.equal(url, JWKS_URL);
    return { ok: true, status: 200, json: async () => ({ keys: f.keys.map((k) => k.jwk) }) };
  };
  f.calls = [];
  f.keys = keys;
  return f;
}

module.exports = { NOW, JWKS_URL, keyPair, github, stranger, claims, sign, fakeFetch };
