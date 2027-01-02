'use strict';
// The broker and publisher each need a fresh GitHub view of this attempt.
const crypto = require('node:crypto');
const { matchesJob } = require('./volumes.js');
const API = 'https://api.github.com';
const b64u = (s) => Buffer.from(s).toString('base64url');

function appJwt(appId, pem, nowMs) {
  // GitHub allows for clock drift this way
  const iat = Math.floor(nowMs / 1000) - 60;
  const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ iat, exp: iat + 540, iss: String(appId) }))}`;
  return `${data}.${crypto.sign('sha256', Buffer.from(data), pem).toString('base64url')}`;
}

function createJobReader({ secret, fetch, now }) {
  async function gh(method, path, token, body) {
    const res = await fetch(API + path, {
      method, body: body && JSON.stringify(body),
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'ci-runner', authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${(json && json.message) || ''}`), { status: res.status });
    return json;
  }

  return async (row) => {
    const { app_id, private_key } = await secret.get();
    const { token } = await gh('POST', `/app/installations/${row.installation_id}/access_tokens`, appJwt(app_id, private_key, now()), {
      repository_ids: [Number(row.repository_id)], permissions: { actions: 'read' },
    });
    const read = (path) => gh('GET', `/repos/${row.repo}${path}`, token);
    const [repo, run, job] = await Promise.all([
      read(''), read(`/actions/runs/${row.run_id}/attempts/${row.run_attempt}`), read(`/actions/jobs/${row.job_id}`),
    ]);
    if (repo.id !== Number(row.repository_id) || repo.full_name !== row.repo || repo.private !== true
      || repo.visibility !== 'private' || repo.default_branch !== row.default_branch) return;
    if (run.id !== Number(row.run_id) || run.run_attempt !== Number(row.run_attempt) || run.head_sha !== row.head_sha
      || run.event !== 'push' || run.head_branch !== row.default_branch || run.repository?.id !== repo.id
      || run.repository.full_name !== row.repo || run.repository.private !== true) return;
    if (matchesJob(row, job) && job.head_branch === row.default_branch) return job;
  };
}

module.exports = { createJobReader };
