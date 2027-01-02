'use strict';
// A job of a private org repo invokes the artifact broker through the
// artifact role or the broker invoker role. It presents a second GitHub OIDC
// token and gets a presigned S3 URL for a PUT in this attempt or a GET of
// an artifact saved by this run.
const { createVerifier } = require('./oidc.js');

const URL_SECONDS = 15 * 60;
const MAX_SIZE = 5 * 1024 ** 3;
const NAME = /^(?!\.)[A-Za-z0-9._-]{1,128}$/;

function createHandler({ fetch, s3, now, env, log }) {
  const verify = createVerifier({ fetch, now, env, audience: `${env.STACK_NAME}-artifacts` });

  // Logged so the owner can see which job was turned away; the caller gets only the code and why.
  function refuse(job, error, message, extra = {}) {
    log(JSON.stringify({ refused: error, ...job, ...extra, why: message }));
    return { error, message };
  }

  // The bucket's layout: <repo id>/<run id>/<attempt>/<name>.
  const runPrefix = (job) => `${job.repository_id}/${job.run_id}/`;
  const artifactKey = (job, attempt, name) => `${runPrefix(job)}${attempt}/${name}`;
  const expiresAt = () => new Date(now() + URL_SECONDS * 1000).toISOString();

  async function upload(req, job) {
    const { name, size } = req;
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SIZE) {
      return refuse(job, 'too_large', 'size must be the file\'s length in bytes, at most 5 GiB (one PUT; there is no multipart)', { name, size });
    }
    const key = artifactKey(job, job.run_attempt, name);
    // S3's conditional write (If-None-Match) is the backstop; this answers early.
    if (await s3.exists(key)) {
      return refuse(job, 'exists', `this run attempt already holds an artifact named ${name}; artifacts are never overwritten`, { name, size });
    }
    const headers = { 'Content-Length': String(size), 'If-None-Match': '*' };
    const url = await s3.presignPut({ key, headers, expiresIn: URL_SECONDS });
    log(JSON.stringify({ grant: 'upload', ...job, name, size }));
    return { url, headers, key, expires_at: expiresAt() };
  }

  // The newest attempt, up to the caller's own, that holds the name: a re-run
  // finds what an earlier attempt's jobs saved, and never a later attempt's.
  // One listing of the run, however many attempts it has had.
  async function download(req, job) {
    const { name } = req;
    const prefix = runPrefix(job);
    let newest;
    for (const key of await s3.list(prefix)) {
      const [attemptPart, keyName, extra] = key.slice(prefix.length).split('/');
      const attempt = Number(attemptPart);
      if (extra !== undefined || keyName !== name || !/^[1-9]\d*$/.test(attemptPart) || attempt > Number(job.run_attempt)) continue;
      if (!newest || attempt > newest.attempt) newest = { key, attempt };
    }
    if (!newest) {
      return refuse(job, 'not_found', `no artifact named ${name} in attempts 1 to ${job.run_attempt} of this run`, { name });
    }
    const { key, attempt } = newest;
    const url = await s3.presignGet({ key, expiresIn: URL_SECONDS });
    log(JSON.stringify({ grant: 'download', ...job, name, attempt }));
    return { url, key, attempt, expires_at: expiresAt() };
  }

  const ops = { upload, download };

  return async (req) => {
    if (!req || typeof req.op !== 'string' || !Object.hasOwn(ops, req.op)) return refuse({}, 'bad_request', 'op must be "upload" or "download"', { op: req && req.op });
    const { job, refusal } = await verify(req.token);
    if (refusal) return refuse(job, refusal.error, refusal.message);
    if (typeof req.name !== 'string' || !NAME.test(req.name)) {
      return refuse(job, 'bad_name', 'a name is 1 to 128 characters of [A-Za-z0-9._-], not starting with "."', { name: req.name });
    }
    return ops[req.op](req, job);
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
        // Every page: a run's keys can pass S3's 1000 a listing.
        list: async (Prefix) => {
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
