'use strict';
// A runner bucket in aws-emulator's S3 for one test, and publish.sh run on it.
// Every command here waits without blocking, so tests with a bucket each can
// run side by side: the AWS CLI takes most of a second to start.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const script = path.join(__dirname, '..', 'publish.sh');
const temp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));
let made = 0;

async function runnerBucket(aws) {
  const name = `ci-runner-runners-${String(made += 1).padStart(12, '0')}`;
  const env = { PATH: process.env.PATH, HOME: os.tmpdir(), ...aws.cliEnv, RUNNER_BUCKET: name, PROFILE: '', REGION: 'us-east-1' };
  const run = (file, args, more) => new Promise((resolve) => {
    execFile(file, args, { env: { ...env, ...more }, encoding: 'utf8' }, (e, stdout, stderr) => resolve({ status: e ? e.code : 0, stdout, stderr }));
  });
  async function cli(...args) {
    const r = await run('aws', args);
    if (r.status !== 0) throw new Error(`aws ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  }
  await cli('s3api', 'create-bucket', '--bucket', name);

  // An `aws` that first runs `then` when its arguments match a shell pattern.
  async function shim(pattern, then) {
    const dir = temp('aws-');
    const real = (await run('sh', ['-c', 'command -v aws'])).stdout.trim();
    fs.writeFileSync(path.join(dir, 'aws'), `#!/bin/bash\nreal=${real}\nif [[ "$*" == $PATTERN ]]; then ${then}; fi\nexec "$real" "$@"\n`, { mode: 0o755 });
    return { PATH: `${dir}:${env.PATH}`, PATTERN: pattern };
  }

  // Writes an object as someone with the AWS CLI would.
  async function put(key, text) {
    const file = path.join(temp('put-'), 'object');
    fs.writeFileSync(file, text);
    await cli('s3api', 'put-object', '--bucket', name, '--key', key, '--body', file);
  }
  const keys = async () => {
    const out = await cli('s3api', 'list-objects-v2', '--bucket', name, '--query', 'Contents[].Key', '--output', 'json');
    return JSON.parse(out || 'null') || [];
  };
  // Published versions, oldest first. S3 dates objects to the second, so each
  // waits for the next one.
  async function published(archives, versions) {
    for (const [i, v] of versions.entries()) {
      if (i) await new Promise((r) => setTimeout(r, 1100));
      const dir = temp('version-');
      for (const f of archives) fs.writeFileSync(path.join(dir, `${f}.tar.gz`), `${f} of ${v}`);
      await cli('s3', 'cp', '--only-show-errors', '--recursive', dir, `s3://${name}/versions/${v}/`);
    }
  }
  return {
    // publish.sh with these arguments; publishWith adds to its environment.
    publish: (...args) => run(script, args),
    publishWith: (more, ...args) => run(script, args, more),
    // publish.sh while S3 refuses every call whose arguments match a shell
    // pattern. It throws if none did, so a test can't pass without its refusal.
    async publishRefusing(pattern, args, more) {
      const r = await run(script, args, { ...more, ...await shim(pattern, 'echo "An error occurred (AccessDenied)" >&2; exit 254') });
      if (!r.stderr.includes('AccessDenied')) throw new Error(`no call matched ${pattern}: ${r.stderr}`);
      return r;
    },
    // publish.sh when someone else writes the live pointer just before it does.
    async publishOvertaken(version, args) {
      const file = path.join(temp('put-'), 'object');
      fs.writeFileSync(file, `${version}\n`);
      return run(script, args, await shim('*put-object*--key live *', `"$real" s3api put-object --bucket ${name} --key live --body ${file} >/dev/null`));
    },
    put,
    keys,
    read: (key) => cli('s3', 'cp', '--only-show-errors', `s3://${name}/${key}`, '-'),
    remove: (key) => cli('s3api', 'delete-object', '--bucket', name, '--key', key),
    published: (...versions) => published(['task', 'task-arm64', 'launcher'], versions),
    // The same from before a version had an arm64 archive.
    publishedForX64: (...versions) => published(['task', 'launcher'], versions),
  };
}

module.exports = { runnerBucket };
