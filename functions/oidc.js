'use strict';
// Only the broker chooses the audience. Each broker logs its own safe fields.
const crypto = require('node:crypto');
const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = `${ISSUER}/.well-known/jwks`;
const SKEW_SECONDS = 60;
const numericId = (id) => (typeof id === 'string' || Number.isSafeInteger(id)) && /^\d+$/.test(id);

function createVerifier({ fetch, now, env, audience }) {
  // GitHub's signing keys by kid, fetched once. A kid not among them fetches
  // them again, once for that token, since GitHub rotates its keys.
  let keys;
  async function fetchKeys() {
    const res = await fetch(JWKS_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`GitHub's keys: HTTP ${res.status}`);
    keys = new Map((await res.json()).keys.map((k) => [k.kid, k]));
  }
  async function keyFor(kid) {
    if (!keys || !keys.has(kid)) await fetchKeys();
    return keys.get(kid);
  }

  return async function verify(token) {
    const parts = typeof token === 'string' ? token.split('.') : [];
    let head, claims;
    // Not JSON: head or claims stays undefined, and is refused below.
    try {
      head = JSON.parse(Buffer.from(parts[0], 'base64url'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
    } catch {}
    const refused = (job, error, message) => ({ job, refusal: { error, message } });
    if (parts.length !== 3 || !head || !claims) return refused({}, 'bad_token', 'the token is not a JWT');
    if (head.alg !== 'RS256') return refused({}, 'bad_token', 'the token is not signed with RS256');
    const jwk = await keyFor(head.kid);
    if (!jwk) return refused({}, 'bad_token', 'the token\'s key is not one of GitHub\'s');
    const signed = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`),
      crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
    if (!signed) return refused({}, 'bad_token', 'the token\'s signature does not verify');
    const seconds = now() / 1000;
    if (claims.iss !== ISSUER) return refused({}, 'bad_token', `the token's issuer is not ${ISSUER}`);
    // Not sts.amazonaws.com: the token the job gave STS can't be replayed here.
    if (claims.aud !== audience) return refused({}, 'bad_token', `the token's audience is not ${audience}`);
    if (!Number.isFinite(claims.exp) || claims.exp + SKEW_SECONDS <= seconds) return refused({}, 'bad_token', 'the token has expired');
    if ([claims.nbf, claims.iat].some((t) => t !== undefined && (!Number.isFinite(t) || t > seconds + SKEW_SECONDS))) {
      return refused({}, 'bad_token', 'the token is not valid yet');
    }
    const job = { repository_id: claims.repository_id, repository: claims.repository, run_id: claims.run_id, run_attempt: claims.run_attempt };
    if (!numericId(claims.repository_owner_id) || String(claims.repository_owner_id) !== env.GITHUB_ORG_ID) {
      return refused(job, 'wrong_org', 'the token is not from a repo of this org');
    }
    if (claims.repository_visibility !== 'private') {
      return refused(job, 'public_repo', 'only private repos may use this broker');
    }
    // The key is built from these, so each must be a plain number.
    if (![claims.repository_id, claims.run_id, claims.run_attempt].every(numericId)) {
      return refused(job, 'bad_token', 'the token lacks the repo, run and attempt ids');
    }
    return { job, claims };
  };
}

module.exports = { createVerifier };
