'use strict';
// The job-completed hook. GitHub runs it after action posts and cleanup_job,
// including on failure and cancellation. Only the publisher can decide whether
// a receipt qualifies, once GitHub and EBS have both finished.
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const ATTEMPT_KEY = /^attempt(\/[1-9]\d*){4}$/;

async function complete({ env, exec, fetch, timeout = 30000, controller = new AbortController() }) {
  // One budget for the entire request, including the CLI's STS exchange.
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), timeout);
  const run = (file, args, options) => exec(file, args, { ...options, signal, killSignal: 'SIGKILL' });
  let label = 'Workspace save';
  let problem = 'could not verify the workspace';
  try {
    const { path: dir, save, device, inode } = JSON.parse(fs.readFileSync(path.join(__dirname, 'workspace.json')));
    if (typeof save.attempt !== 'string' || !ATTEMPT_KEY.test(save.attempt)) throw new Error();
    label += ` (${save.attempt})`;
    const mounted = fs.lstatSync(dir, { bigint: true });
    if (!fs.existsSync(path.join(__dirname, 'cleaned')) || dir !== env.GITHUB_WORKSPACE || !mounted.isDirectory()
      || String(mounted.dev) !== device || String(mounted.ino) !== inode) {
      return `::warning::${label} skipped. Could not confirm cleanup on the original mount.`;
    }
    // Use the packaged startup check in isolation from the job's Python
    // environment and without passing the OIDC request credentials.
    try {
      await run('/usr/bin/python3', ['-I', path.join(__dirname, 'start.py'), '--check-workspace', dir], { env: {} });
    } catch (error) {
      if (signal.aborted || error.code !== 78) throw error;
      return `::warning::${label} skipped. Keep unsafe links, special files and unreadable directories outside the workspace.`;
    }
    problem = 'could not flush the disk';
    await run('/usr/bin/sync', ['-f', '--', dir], { env: {} });
    problem = 'could not obtain GitHub tokens';
    if (!env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) throw new Error();
    const [identity, token] = await Promise.all(['sts.amazonaws.com', save.stack + '-volumes']
      .map((audience) => issue(audience, { env, fetch, signal })));
    if (identity === token) throw new Error();
    problem = 'no pending receipt was confirmed';
    const reply = await invoke(save, identity, token, run);
    if (reply.error === 'quota') return `::warning::${label} skipped. This repository has reached its limit of 100 volume histories.`;
    if (reply.error) return `::warning::${label} was refused by the volume broker.`;
    if (reply.state !== 'pending' || typeof reply.receipt !== 'string' || !reply.receipt) throw new Error();
    return `${label} has a pending receipt. The generation is not yet published.`;
  } catch {
    // Neither CLI output nor exceptions from the network or files are safe.
    if (signal.aborted) return `::warning::${label} timed out or was interrupted. A receipt may still exist.`;
    return `::warning::${label} failed, ${problem}.`;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function issue(audience, { env, fetch, signal }) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', audience);
  const response = await fetch(url, {
    signal, redirect: 'error', headers: { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
  });
  if (!response.ok) throw new Error();
  const { value } = await response.json();
  if (typeof value !== 'string' || !value) throw new Error();
  return value;
}

async function invoke({ stack, role, region }, identity, token, exec) {
  // Keep the CLI's home (including any STS cache) in a private tmpfs
  // directory. Neither the workspace nor the job's AWS settings are used.
  const tmp = fs.mkdtempSync('/dev/shm/volume-');
  try {
    fs.writeFileSync(tmp + '/identity', identity, { mode: 0o600 });
    fs.writeFileSync(tmp + '/payload', JSON.stringify({ token }), { mode: 0o600 });
    const { stdout } = await exec('/usr/local/bin/aws', [
      'lambda', 'invoke', '--function-name', stack + '-volume-broker',
      '--payload', 'fileb://' + tmp + '/payload', tmp + '/reply',
    ], {
      cwd: tmp,
      env: {
        HOME: tmp, AWS_REGION: region, AWS_MAX_ATTEMPTS: '1',
        AWS_WEB_IDENTITY_TOKEN_FILE: tmp + '/identity', AWS_ROLE_ARN: role, AWS_ROLE_SESSION_NAME: 'workspace-save',
      },
    });
    const result = JSON.parse(stdout);
    if (result.FunctionError || result.StatusCode !== 200) throw new Error();
    return JSON.parse(fs.readFileSync(tmp + '/reply'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = complete;
if (require.main === module) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
  complete({ env: process.env, fetch, exec: promisify(execFile), controller }).then(console.log);
}
