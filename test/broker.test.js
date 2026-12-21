'use strict';
// The artifact broker, through createHandler: real RS256 tokens signed by a
// key pair made here, GitHub's JWKS and S3 faked, the clock fixed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createHandler } = require('../functions/broker.js');

const NOW = Date.parse('2026-12-20T12:00:00Z');
const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = `${ISSUER}/.well-known/jwks`;
const env = { STACK_NAME: 'ci-runner', GITHUB_ORG_ID: '11018406', BUCKET: 'ci-runner-artifacts-123456789012' };
const GIB = 1024 ** 3;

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

// S3: the bucket's keys, and a presigner that shows what it was asked to sign.
function fakeS3(existing = []) {
  const s3 = {
    presigned: [],
    exists: async (key) => existing.includes(key),
    keys: async (prefix) => existing.filter((k) => k.startsWith(prefix)),
    presignGet: async ({ key, expiresIn }) => {
      s3.presigned.push({ key, expiresIn, get: true });
      return `https://${env.BUCKET}.s3.us-east-1.amazonaws.com/${key}?X-Amz-Expires=${expiresIn}&X-Amz-SignedHeaders=host`;
    },
    presignPut: async ({ key, headers, expiresIn }) => {
      s3.presigned.push({ key, headers, expiresIn });
      return `https://${env.BUCKET}.s3.us-east-1.amazonaws.com/${key}?X-Amz-Expires=${expiresIn}`
        + `&X-Amz-SignedHeaders=${Object.keys(headers).map((h) => h.toLowerCase()).sort().concat('host').sort().join(';')}`;
    },
  };
  return s3;
}

function broker({ fetch = fakeFetch(), s3 = fakeS3(), now = NOW } = {}) {
  const logs = [];
  const handler = createHandler({ fetch, s3, now: () => now, env, log: (l) => logs.push(JSON.parse(l)) });
  return { handler, logs, fetch, s3 };
}

const upload = (over = {}) => ({ op: 'upload', token: sign(claims()), name: 'dist.zip', size: 1234, ...over });

test('an upload from a private repo of the org gets a presigned PUT for its run attempt\'s key', async () => {
  const { handler, s3, logs } = broker();
  const out = await handler(upload());
  assert.equal(out.key, '777/42/2/dist.zip');
  assert.match(out.url, /^https:\/\/ci-runner-artifacts-123456789012\.s3\.us-east-1\.amazonaws\.com\/777\/42\/2\/dist\.zip\?/);
  assert.deepEqual(out.headers, { 'Content-Length': '1234', 'If-None-Match': '*' });
  assert.equal(out.expires_at, '2026-12-20T12:15:00.000Z');
  assert.equal(out.error, undefined);
  // The URL lasts 15 minutes and is signed over the fixed length and the no-overwrite condition.
  assert.deepEqual(s3.presigned, [{ key: '777/42/2/dist.zip', headers: { 'Content-Length': '1234', 'If-None-Match': '*' }, expiresIn: 900 }]);
  assert.match(out.url, /X-Amz-SignedHeaders=content-length;host;if-none-match/);
  assert.deepEqual(logs, [{ grant: 'upload', repository_id: '777', repository: 'zeroae/app', run_id: '42', run_attempt: '2', name: 'dist.zip', size: 1234 }]);
});

// A refusal carries a code and a message, and never a URL.
async function refused(handler, req, code, message) {
  const out = await handler(req);
  assert.equal(out.error, code, JSON.stringify(out));
  assert.match(out.message, message);
  assert.deepEqual(Object.keys(out).sort(), ['error', 'message']);
}

test('GitHub\'s keys are fetched once and kept', async () => {
  const { handler, fetch } = broker();
  await handler(upload());
  await handler(upload({ name: 'second.zip' }));
  assert.deepEqual(fetch.calls, [JWKS_URL]);
});

test('a token signed by another key is refused as a bad token, and logged', async () => {
  const { handler, logs, s3 } = broker();
  await refused(handler, upload({ token: sign(claims(), { key: stranger }) }), 'bad_token', /signature/);
  assert.deepEqual(s3.presigned, []);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].refused, 'bad_token');
});

test('a token whose key GitHub doesn\'t publish fetches the keys once more, then is refused', async () => {
  const { handler, fetch } = broker();
  await handler(upload());
  await refused(handler, upload({ token: sign(claims(), { key: keyPair('unknown') }) }), 'bad_token', /key/);
  assert.deepEqual(fetch.calls, [JWKS_URL, JWKS_URL]);
});

test('a key GitHub rotated in since the keys were fetched is found on the refetch', async () => {
  const { handler, fetch } = broker();
  await handler(upload());
  const rotated = keyPair('github-2');
  fetch.keys = [github, rotated];
  const out = await handler(upload({ token: sign(claims(), { key: rotated }) }));
  assert.equal(out.key, '777/42/2/dist.zip');
  assert.equal(fetch.calls.length, 2);
});

test('a token that is not a signed RS256 JWT is a bad token', async () => {
  const { handler } = broker();
  for (const token of [undefined, '', 'abc', 'a.b.c', sign(claims(), { header: { alg: 'none' } }), sign(claims(), { header: { alg: 'HS256' } })]) {
    await refused(handler, upload({ token }), 'bad_token', /token/);
  }
});

test('a token from another issuer is a bad token', async () => {
  const { handler } = broker();
  for (const iss of ['https://token.actions.githubusercontent.com/', 'https://evil.example', undefined]) {
    await refused(handler, upload({ token: sign(claims({ iss })) }), 'bad_token', /issuer/);
  }
});

test('a token for any audience but the broker\'s own is a bad token, the one STS takes included', async () => {
  const { handler } = broker();
  for (const aud of ['sts.amazonaws.com', 'other-stack-artifacts', ['sts.amazonaws.com'], undefined]) {
    await refused(handler, upload({ token: sign(claims({ aud })) }), 'bad_token', /audience/);
  }
});

test('an expired token is a bad token, past a minute\'s skew', async () => {
  const { handler } = broker();
  await refused(handler, upload({ token: sign(claims({ exp: NOW / 1000 - 61 })) }), 'bad_token', /expired/);
  assert.equal((await handler(upload({ token: sign(claims({ exp: NOW / 1000 - 30 })) }))).key, '777/42/2/dist.zip');
  await refused(handler, upload({ token: sign(claims({ exp: undefined })) }), 'bad_token', /expired/);
});

test('a token not valid yet is a bad token, past a minute\'s skew', async () => {
  const { handler } = broker();
  await refused(handler, upload({ token: sign(claims({ nbf: NOW / 1000 + 61 })) }), 'bad_token', /not valid yet/);
  assert.equal((await handler(upload({ token: sign(claims({ nbf: NOW / 1000 + 30 })) }))).key, '777/42/2/dist.zip');
});

test('a token of another org is refused as the wrong org, whatever its owner\'s name', async () => {
  const { handler } = broker();
  await refused(handler, upload({ token: sign(claims({ repository_owner_id: '999' })) }), 'wrong_org', /org/);
  await refused(handler, upload({ token: sign(claims({ repository_owner_id: undefined })) }), 'wrong_org', /org/);
});

test('a token of a public repo, or one that doesn\'t say, is refused as a public repo', async () => {
  const { handler, logs } = broker();
  await refused(handler, upload({ token: sign(claims({ repository_visibility: 'public' })) }), 'public_repo', /private/);
  await refused(handler, upload({ token: sign(claims({ repository_visibility: 'internal' })) }), 'public_repo', /private/);
  await refused(handler, upload({ token: sign(claims({ repository_visibility: undefined })) }), 'public_repo', /private/);
  assert.deepEqual(logs[0], { refused: 'public_repo', repository_id: '777', repository: 'zeroae/app', run_id: '42', run_attempt: '2', why: logs[0].why });
});

test('a token without the repo, run and attempt ids is a bad token', async () => {
  const { handler } = broker();
  for (const over of [{ repository_id: undefined }, { run_id: '' }, { run_attempt: '1/../2' }, { repository_id: '../777' }]) {
    await refused(handler, upload({ token: sign(claims(over)) }), 'bad_token', /repo, run and attempt/);
  }
});

test('a name outside [A-Za-z0-9._-], starting with a dot, empty or over 128 characters is a bad name', async () => {
  const { handler, s3 } = broker();
  for (const name of ['a/b', '../x', 'a b', 'ü.zip', '.hidden', '..', '', undefined, 7, 'x'.repeat(129)]) {
    await refused(handler, upload({ name }), 'bad_name', /128 characters of \[A-Za-z0-9._-\], not starting with "\."/);
  }
  assert.deepEqual(s3.presigned, []);
  assert.equal((await handler(upload({ name: 'x'.repeat(128) }))).key, `777/42/2/${'x'.repeat(128)}`);
  assert.equal((await handler(upload({ name: 'A-z_0.9' }))).key, '777/42/2/A-z_0.9');
});

test('an upload over 5 GiB, or with no size, is too large, and the message gives the limit', async () => {
  const { handler, s3 } = broker();
  for (const size of [5 * GIB + 1, undefined, '12', -1, 1.5, null]) {
    await refused(handler, upload({ size }), 'too_large', /5 GiB/);
  }
  assert.deepEqual(s3.presigned, []);
  assert.deepEqual((await handler(upload({ size: 5 * GIB }))).headers, { 'Content-Length': String(5 * GIB), 'If-None-Match': '*' });
  assert.deepEqual((await handler(upload({ size: 0 }))).headers, { 'Content-Length': '0', 'If-None-Match': '*' });
});

test('an upload of a name the run attempt already holds is refused before signing', async () => {
  const { handler, s3, logs } = broker({ s3: fakeS3(['777/42/2/dist.zip']) });
  await refused(handler, upload(), 'exists', /already holds an artifact named dist\.zip/);
  assert.deepEqual(s3.presigned, []);
  assert.deepEqual(logs, [{ refused: 'exists', repository_id: '777', repository: 'zeroae/app', run_id: '42', run_attempt: '2', name: 'dist.zip', size: 1234, why: logs[0].why }]);
  // Another attempt, run or repo with that name is not in the way.
  assert.equal((await handler(upload({ token: sign(claims({ run_attempt: '3' })) }))).key, '777/42/3/dist.zip');
});

test('a request with no op, or one the broker lacks, is a bad request', async () => {
  const { handler } = broker();
  for (const op of [undefined, 'delete', 'list']) await refused(handler, upload({ op }), 'bad_request', /op/);
  await refused(handler, undefined, 'bad_request', /op/);
});

test('a first token whose key GitHub doesn\'t publish fetches the keys only once', async () => {
  const { handler, fetch } = broker();
  await refused(handler, upload({ token: sign(claims(), { key: keyPair('unknown') }) }), 'bad_token', /key/);
  assert.deepEqual(fetch.calls, [JWKS_URL]);
});

const download = (over = {}) => ({ op: 'download', token: sign(claims()), name: 'dist.zip', ...over });

test('a download of a name the caller\'s own attempt holds gets a presigned GET for that attempt', async () => {
  const { handler, s3, logs } = broker({ s3: fakeS3(['777/42/1/dist.zip', '777/42/2/dist.zip']) });
  const out = await handler(download());
  assert.deepEqual(out, {
    url: 'https://ci-runner-artifacts-123456789012.s3.us-east-1.amazonaws.com/777/42/2/dist.zip?X-Amz-Expires=900&X-Amz-SignedHeaders=host',
    key: '777/42/2/dist.zip',
    attempt: 2,
    expires_at: '2026-12-20T12:15:00.000Z',
  });
  assert.deepEqual(s3.presigned, [{ key: '777/42/2/dist.zip', expiresIn: 900, get: true }]);
  assert.deepEqual(logs, [{ grant: 'download', repository_id: '777', repository: 'zeroae/app', run_id: '42', run_attempt: '2', name: 'dist.zip', attempt: 2 }]);
});

test('a re-run whose own attempt lacks the name gets the newest earlier attempt that holds it', async () => {
  const { handler, logs } = broker({ s3: fakeS3(['777/42/1/dist.zip', '777/42/2/dist.zip']) });
  const out = await handler(download({ token: sign(claims({ run_attempt: '4' })) }));
  assert.equal(out.key, '777/42/2/dist.zip');
  assert.equal(out.attempt, 2);
  assert.match(out.url, /\/777\/42\/2\/dist\.zip\?/);
  assert.equal(logs[0].attempt, 2);
  assert.equal(logs[0].run_attempt, '4');
});

test('a download never gets a later attempt than the caller\'s own', async () => {
  const { handler } = broker({ s3: fakeS3(['777/42/1/dist.zip', '777/42/3/dist.zip', '777/42/12/dist.zip']) });
  assert.equal((await handler(download())).key, '777/42/1/dist.zip');
});

test('a name no attempt up to the caller\'s own holds is refused as not found, and logged', async () => {
  // Only a later attempt, another run, another repo or another name hold it.
  const { handler, s3, logs } = broker({ s3: fakeS3(['777/42/3/dist.zip', '777/43/1/dist.zip', '778/42/1/dist.zip', '777/42/1/other.zip', '777/42/1/dist.zip.sha256', '7777/42/1/dist.zip']) });
  await refused(handler, download(), 'not_found', /no artifact named dist\.zip in attempts 1 to 2 of this run/);
  assert.deepEqual(s3.presigned, []);
  assert.deepEqual(logs, [{ refused: 'not_found', repository_id: '777', repository: 'zeroae/app', run_id: '42', run_attempt: '2', name: 'dist.zip', why: logs[0].why }]);
});

test('a download goes through the same token, org, visibility and name gates as an upload', async () => {
  const { handler, s3 } = broker({ s3: fakeS3(['777/42/2/dist.zip', '777/42/2/.hidden']) });
  await refused(handler, download({ token: sign(claims(), { key: stranger }) }), 'bad_token', /signature/);
  await refused(handler, download({ token: sign(claims({ aud: 'sts.amazonaws.com' })) }), 'bad_token', /audience/);
  await refused(handler, download({ token: sign(claims({ exp: NOW / 1000 - 61 })) }), 'bad_token', /expired/);
  await refused(handler, download({ token: sign(claims({ run_attempt: '../2' })) }), 'bad_token', /repo, run and attempt/);
  await refused(handler, download({ token: sign(claims({ repository_owner_id: '999' })) }), 'wrong_org', /org/);
  await refused(handler, download({ token: sign(claims({ repository_visibility: 'public' })) }), 'public_repo', /private/);
  for (const name of ['../x', 'a/b', '.hidden', '', undefined]) await refused(handler, download({ name }), 'bad_name', /128 characters/);
  assert.deepEqual(s3.presigned, []);
});

test('any op but upload and download is a bad request, one the object\'s prototype has included', async () => {
  const { handler } = broker();
  for (const op of ['toString', 'constructor', '__proto__', 'Download']) {
    await refused(handler, download({ op }), 'bad_request', /"upload" or "download"/);
  }
});
