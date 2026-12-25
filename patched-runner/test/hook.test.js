'use strict';
// The hook as the runner's worker runs it: a request on its input, then its
// response file and its exit code.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const inTask = [
  { id: 'redis', image: 'redis:7', ports: ['6379:6379'], env: ['PASSWORD', 'EMPTY'], options: '--health-cmd "redis-cli ping"' },
  { id: 'web', image: 'nginx:stable', ports: ['80', '443/tcp'], env: [] },
];
// A service as the worker sends it (HookInput.cs), with the settings it always sends.
const service = (image, portMappings, environmentVariables = {}, createOptions = null) => ({
  image, portMappings, dockerfile: null, entryPointArgs: [], entryPoint: null, workingDirectory: null,
  createOptions, registry: null, environmentVariables, systemMountVolumes: [], userMountVolumes: [],
});
const asDeclared = () => [service('redis:7', ['6379:6379'], { EMPTY: '', PASSWORD: 's3cret' }, '--health-cmd "redis-cli ping"'), service('nginx:stable', ['80', '443/tcp'])];

function hook(command, args, layout = inTask) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-'));
  const responseFile = path.join(dir, 'response.json');
  // The worker creates the file empty, then reads it back.
  fs.writeFileSync(responseFile, '');
  const { status, stderr } = spawnSync(process.execPath, [path.join(__dirname, '..', 'hook.js')], {
    input: JSON.stringify({ command, responseFile, args, state: null }),
    env: { ...process.env, SERVICE_LAYOUT: JSON.stringify(layout) }, encoding: 'utf8',
  });
  const text = fs.readFileSync(responseFile, 'utf8');
  fs.rmSync(dir, { recursive: true });
  return { status, stderr, response: text && JSON.parse(text) };
}

test('matching services are reported with their ports, in every form, by container port', () => {
  const r = hook('prepare_job', { container: null, services: asDeclared() });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.response, { context: { services: [
    { id: 'redis', network: 'task', ports: { 6379: '6379' } },
    { id: 'web', network: 'task', ports: { 80: '80', 443: '443' } },
  ] } });
});

test('services that differ from the task\'s stop the job, and the message names the difference', () => {
  const [redis, web] = asDeclared();
  for (const [services, message] of [
    [[redis], /declares 1 service.*task has 2/],
    [[{ ...redis, image: 'redis:8' }, web], /redis.*image.*redis:8.*redis:7/],
    [[{ ...redis, portMappings: ['6380:6379'] }, web], /redis.*ports.*6380:6379.*6379:6379/],
    [[web, redis], /redis.*image/],
    [[{ ...redis, environmentVariables: { PASSWORD: 's3cret' } }, web], /redis.*env.*\["PASSWORD"\].*\["EMPTY","PASSWORD"\]/],
    [[redis, { ...web, environmentVariables: { TOKEN: 's3cret' } }], /web.*env.*\["TOKEN"\].*\[\]/],
    // Options may hold anything, so they aren't shown.
    [[{ ...redis, createOptions: '--health-cmd s3cret' }, web], /^The service redis differs from the task's: its options are not the same\.$/m],
    [[{ ...redis, createOptions: null }, web], /redis.*options/],
    [[redis, { ...web, createOptions: '--health-cmd s3cret' }], /web.*options/],
  ]) {
    const r = hook('prepare_job', { container: null, services });
    assert.equal(r.status, 1);
    assert.match(r.stderr, message);
    assert.doesNotMatch(r.stderr, /s3cret/, 'names only');
    assert.equal(r.response, '');
  }
});

test('env: values are not compared: the task has no way to know them', () => {
  const [redis, web] = asDeclared();
  assert.equal(hook('prepare_job', { container: null, services: [{ ...redis, environmentVariables: { PASSWORD: 'other', EMPTY: 'x' } }, web] }).status, 0);
});

test('a task that an older launcher built, which refuses env: and options:, says nothing of them', () => {
  const layout = inTask.map(({ env, options, ...service }) => service);
  const services = asDeclared().map((s) => ({ ...s, environmentVariables: {}, createOptions: '' }));
  assert.equal(hook('prepare_job', { container: null, services }, layout).status, 0);
});

test('a job container or a container step is refused: there is no Docker on Fargate', () => {
  const job = hook('prepare_job', { container: service('node:24', []), services: asDeclared() });
  const step = hook('run_container_step', service('alpine', []));
  for (const r of [job, step]) {
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no Docker.*ci-spot/);
  }
});

test('the job\'s cleanup has nothing to do: ECS stops the services with the task', () => {
  assert.equal(hook('cleanup_job', {}).status, 0);
});
