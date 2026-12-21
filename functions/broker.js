'use strict';
// broker: the artifact broker. A job of a private org repo invokes it (through
// the artifact role) with its own GitHub OIDC token, and gets back a presigned
// S3 URL: a PUT for its run attempt's artifact, or a GET for one its run
// saved. Inlined into the template by scripts/build-template.js; keep it one
// dependency-free CommonJS file.
const crypto = require('node:crypto');

const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = `${ISSUER}/.well-known/jwks`;
const URL_SECONDS = 15 * 60;
const SKEW_SECONDS = 60;
const MAX_SIZE = 5 * 1024 ** 3;
const NAME = /^(?!\.)[A-Za-z0-9._-]{1,128}$/;

function createHandler({ fetch, s3, now, env, log }) {
  const audience = `${env.STACK_NAME}-artifacts`;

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

  // The token's claims, or a refusal.
  async function verify(token) {
    const parts = typeof token === 'string' ? token.split('.') : [];
    let head, claims;
    // Not JSON: head or claims stays undefined, and is refused below.
    try {
      head = JSON.parse(Buffer.from(parts[0], 'base64url'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
    } catch {}
    if (parts.length !== 3 || !head || !claims) return refusal('bad_token', 'the token is not a JWT');
    if (head.alg !== 'RS256') return refusal('bad_token', 'the token is not signed with RS256');
    const jwk = await keyFor(head.kid);
    if (!jwk) return refusal('bad_token', 'the token\'s key is not one of GitHub\'s');
    const signed = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`),
      crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
    if (!signed) return refusal('bad_token', 'the token\'s signature does not verify');
    const t = now() / 1000;
    if (claims.iss !== ISSUER) return refusal('bad_token', `the token's issuer is not ${ISSUER}`);
    // Not sts.amazonaws.com: the token the job gave STS can't be replayed here.
    if (claims.aud !== audience) return refusal('bad_token', `the token's audience is not ${audience}`);
    if (!(claims.exp + SKEW_SECONDS > t)) return refusal('bad_token', 'the token has expired');
    if (claims.nbf > t + SKEW_SECONDS) return refusal('bad_token', 'the token is not valid yet');
    const job = { repository_id: claims.repository_id, repository: claims.repository, run_id: claims.run_id, run_attempt: claims.run_attempt };
    if (String(claims.repository_owner_id) !== env.GITHUB_ORG_ID) return refusal('wrong_org', 'the token is not from a repo of this org', job);
    if (claims.repository_visibility !== 'private') return refusal('public_repo', 'only private repos may use the artifact store', job);
    // The key is built from these, so each must be a plain number.
    if (![claims.repository_id, claims.run_id, claims.run_attempt].every((x) => /^\d+$/.test(x))) {
      return refusal('bad_token', 'the token lacks the repo, run and attempt ids', job);
    }
    return { claims, job };
  }

  function refusal(error, message, job = {}) {
    return { refusal: { error, message }, job };
  }

  function refuse({ refusal: r, job }, extra = {}) {
    log(JSON.stringify({ refused: r.error, ...job, ...extra, why: r.message }));
    return r;
  }

  async function upload(req, job) {
    const { name, size } = req;
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SIZE) {
      return refuse(refusal('too_large', 'size must be the file\'s length in bytes, at most 5 GiB (one PUT; there is no multipart)', job), { name, size });
    }
    const key = `${job.repository_id}/${job.run_id}/${job.run_attempt}/${name}`;
    // S3's conditional write (If-None-Match) is the backstop; this answers early.
    if (await s3.exists(key)) {
      return refuse(refusal('exists', `this run attempt already holds an artifact named ${name}; artifacts are never overwritten`, job), { name, size });
    }
    const headers = { 'Content-Length': String(size), 'If-None-Match': '*' };
    const url = await s3.presignPut({ key, headers, expiresIn: URL_SECONDS });
    log(JSON.stringify({ grant: 'upload', ...job, name, size }));
    return { url, headers, key, expires_at: new Date(now() + URL_SECONDS * 1000).toISOString() };
  }

  // The newest attempt, up to the caller's own, that holds the name: a re-run
  // finds what an earlier attempt's jobs saved, and never a later attempt's.
  // One listing of the run, however many attempts it has had.
  async function download(req, job) {
    const { name } = req;
    const run = `${job.repository_id}/${job.run_id}/`;
    let found;
    for (const key of await s3.keys(run)) {
      const [a, n] = key.slice(run.length).split('/');
      const attempt = Number(a);
      if (n !== name || !/^\d+$/.test(a) || attempt > Number(job.run_attempt)) continue;
      if (!found || attempt > found.attempt) found = { key, attempt };
    }
    if (found) {
      const { key, attempt } = found;
      const url = await s3.presignGet({ key, expiresIn: URL_SECONDS });
      log(JSON.stringify({ grant: 'download', ...job, name, attempt }));
      return { url, key, attempt, expires_at: new Date(now() + URL_SECONDS * 1000).toISOString() };
    }
    return refuse(refusal('not_found', `no artifact named ${name} in attempts 1 to ${job.run_attempt} of this run`, job), { name });
  }

  const ops = { upload, download };

  return async (req) => {
    if (!req || !Object.hasOwn(ops, req.op)) return refuse(refusal('bad_request', 'op must be "upload" or "download"'), { op: req && req.op });
    const v = await verify(req.token);
    if (v.refusal) return refuse(v);
    if (typeof req.name !== 'string' || !NAME.test(req.name)) {
      return refuse(refusal('bad_name', 'a name is 1 to 128 characters of [A-Za-z0-9._-], not starting with "."', v.job), { name: req.name });
    }
    return ops[req.op](req, v.job);
  };
}

module.exports = { createHandler };

let live;
module.exports.handler = async (event) => {
  if (!live) {
    const S3 = require('@aws-sdk/client-s3');
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
    // The SDK would otherwise sign a CRC32 of the empty body into the URL.
    const client = new S3.S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED' });
    const Bucket = process.env.BUCKET;
    live = createHandler({
      s3: {
        // A list, not a head: HeadObject is s3:GetObject, which the bucket
        // policy refuses outside the stack's VPC, and the broker is outside it.
        exists: async (Key) => {
          const out = await client.send(new S3.ListObjectsV2Command({ Bucket, Prefix: Key, MaxKeys: 1 }));
          return (out.Contents || []).some((o) => o.Key === Key);
        },
        presignPut: ({ key, headers, expiresIn }) => getSignedUrl(client,
          new S3.PutObjectCommand({ Bucket, Key: key, ContentLength: Number(headers['Content-Length']), IfNoneMatch: headers['If-None-Match'] }),
          { expiresIn, signableHeaders: new Set(Object.keys(headers).map((h) => h.toLowerCase())) }),
        // Every key under the prefix, a page of 1000 at a time.
        keys: async (Prefix) => {
          const keys = [];
          let ContinuationToken;
          do {
            const out = await client.send(new S3.ListObjectsV2Command({ Bucket, Prefix, ContinuationToken }));
            for (const o of out.Contents || []) keys.push(o.Key);
            ContinuationToken = out.NextContinuationToken;
          } while (ContinuationToken);
          return keys;
        },
        presignGet: ({ key, expiresIn }) => getSignedUrl(client, new S3.GetObjectCommand({ Bucket, Key: key }), { expiresIn }),
      },
      fetch: globalThis.fetch,
      now: Date.now,
      env: process.env,
      log: console.log,
    });
  }
  return live(event);
};
