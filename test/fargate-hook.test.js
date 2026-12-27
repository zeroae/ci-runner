'use strict';
// The hook of an ordinary Fargate job, as the runner's worker runs it: a
// request on its input (HookInput.cs, actions/runner 2.339.1), then its lines
// and its exit code. The worker shows a line `::error::<text>` on the job's page.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A container as the worker sends it, with the settings it always sends.
const container = (image, more = {}) => ({
  image, dockerfile: null, entryPointArgs: [], entryPoint: null, workingDirectory: null, createOptions: null, registry: null,
  environmentVariables: { PASSWORD: 's3cret' }, portMappings: [], systemMountVolumes: [], userMountVolumes: [], ...more,
});
const redis = container('redis:7', { portMappings: ['6379:6379'] });

// Runs the hook as a task of that architecture would: only its node differs.
function hook(command, args, arch = 'x64') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-'));
  const responseFile = path.join(dir, 'response.json');
  const cpu = path.join(dir, 'cpu.js');
  fs.writeFileSync(cpu, `Object.defineProperty(process, 'arch', { value: '${arch}' });`);
  // The worker creates the file empty, then reads it back.
  fs.writeFileSync(responseFile, '');
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--require', cpu, path.join(__dirname, '..', 'fargate', 'hook.js')], {
    input: JSON.stringify({ command, responseFile, args, state: null }), encoding: 'utf8',
  });
  const response = fs.readFileSync(responseFile, 'utf8');
  fs.rmSync(dir, { recursive: true });
  return { status, stdout, stderr, response };
}

function refused(r, message) {
  assert.equal(r.status, 1, r.stderr);
  // One command on one line, or the worker shows only its first line, or none.
  assert.match(r.stdout, /^::error::[^\n%]+\n$/);
  assert.match(r.stdout, message);
  assert.equal(r.stderr, '');
}

test('services: on x64 are told to add the service label', () => {
  const r = hook('prepare_job', { container: null, services: [redis] });
  refused(r, /services:.* Add ci-services to runs-on\.$/m);
  assert.doesNotMatch(r.stdout, /ci-spot/);
});

test('services: on arm64 are sent to EC2: the service label doesn\'t help there yet', () => {
  const r = hook('prepare_job', { container: null, services: [redis] }, 'arm64');
  refused(r, /services:.*arm64.* Use ci-spot or ci-ondemand instead\.$/m);
  assert.doesNotMatch(r.stdout, /ci-services/);
});

test('container: is sent to EC2, with or without services:, on both architectures', () => {
  for (const arch of ['x64', 'arm64']) {
    for (const services of [[], [redis]]) {
      const r = hook('prepare_job', { container: container('node:24'), services }, arch);
      refused(r, /container: .*Docker.* Use ci-spot or ci-ondemand instead\.$/m);
      assert.doesNotMatch(r.stdout, /ci-services/);
    }
  }
});

test('a step that runs all the same in a refused container: job, as with `if: always()`, is told the same', () => {
  const r = hook('run_script_step', { entryPointArgs: ['-e', '/__w/_temp/x.sh'], entryPoint: 'sh', environmentVariables: { TOKEN: 's3cret' }, prependPath: [], workingDirectory: '/__w/a/a' });
  refused(r, /container: .* Use ci-spot or ci-ondemand instead\.$/m);
});

test('a Docker action is sent to EC2, from a registry or a Dockerfile, on both architectures', () => {
  for (const arch of ['x64', 'arm64']) {
    for (const action of [container('alpine:3'), container(null, { dockerfile: '/home/runner/_work/_actions/a/b/v1/Dockerfile' })]) {
      const r = hook('run_container_step', action, arch);
      refused(r, /Docker action.* Use ci-spot or ci-ondemand instead\.$/m);
      assert.doesNotMatch(r.stdout, /ci-services|container:/);
    }
  }
});

test('the job\'s clean-up succeeds and says nothing, so the job shows no second error', () => {
  for (const arch of ['x64', 'arm64']) assert.deepEqual(hook('cleanup_job', {}, arch), { status: 0, stdout: '', stderr: '', response: '' });
});
