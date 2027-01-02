'use strict';
// Feed the launcher's private bootstrap and public layout to the versioned
// entrypoint, simulating just the mount and runner root in a disposable task.
const assert = require('node:assert/strict');
const { gzipSync, gunzipSync } = require('node:zlib');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const { start, prepare } = require('../patched-runner/test/task.js');

function bootstrap(t) {
  return JSON.parse(gunzipSync(Buffer.from(JSON.parse(t.secrets.at(-1)).runner, 'base64')));
}

function resume(t, mount = () => {}, capacityGiB = t.ecs.requests.at(-1).volumeConfigurations[0].managedEBSVolume.sizeInGiB) {
  const runner = JSON.parse(t.templates[0]).Resources.TaskDefinition.Properties.ContainerDefinitions[0];
  const layout = JSON.parse(runner.Environment.find((e) => e.Name === 'SERVICE_LAYOUT').Value);
  const data = bootstrap(t);
  const task = start((dir, root) => {
    assert.equal(data.workspace.path, t.marker.workspace);
    data.workspace.path = dir;
    fs.mkdirSync(dir, { recursive: true });
    mount(data.workspace, root);
    fs.writeFileSync(path.join(root, 'bin/mountpoint'), `#!/bin/sh\ntest "$3" = "${dir}"\n`, { mode: 0o755 });
    return gzipSync(JSON.stringify(data)).toString('base64');
  }, layout, path.basename(t.marker.workspace), capacityGiB);
  task.prepare = (env = {}, marker = t.marker) => prepare(task, [
    { image: marker.image, environmentVariables: marker.env ?? {} },
  ], task.workspace, env);
  task.cleanup = ({ state }) => {
    const result = spawnSync(process.execPath, [task.runner.env.ACTIONS_RUNNER_CONTAINER_HOOKS], {
      env: task.runner.env, encoding: 'utf8', input: JSON.stringify({ command: 'cleanup_job', state, args: {} }),
    });
    assert.equal(result.status, 0, result.stderr);
  };
  return task;
}

const permission = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/id', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-secret' };

// GitHub's ScriptHandler gives hooks the system connection's OIDC endpoint.
// The CLI consumes the STS token by file and invokes the real broker handler.
function completion(task, broker) {
  const events = [], args = [], dirs = [];
  const env = { ...task.runner.env, ...permission, GITHUB_WORKSPACE: task.workspace };
  const tokens = { 'sts.amazonaws.com': broker.request({ aud: 'sts.amazonaws.com' }).token, 'ci-runner-volumes': broker.request().token };
  const deps = {
    env,
    async fetch(url, input) {
      assert.equal(url.origin, 'https://oidc.example');
      assert.equal(input.headers.Authorization, 'Bearer request-secret');
      const audience = url.searchParams.get('audience');
      events.push(audience);
      return { ok: true, json: async () => ({ value: tokens[audience] }) };
    },
    async exec(file, argv, options) {
      if (file === '/usr/bin/python3') {
        assert.deepEqual(options.env, {});
        await promisify(execFile)(file, argv, options);
        return;
      }
      args.push([file, ...argv]);
      if (file === '/usr/bin/sync') {
        assert.deepEqual(argv, ['-f', '--', task.workspace]);
        events.push('flush');
        return;
      }
      assert.equal(file, '/usr/local/bin/aws');
      const { env, cwd } = options;
      dirs.push(cwd);
      assert.equal(cwd, env.HOME);
      assert.match(cwd, /^\/dev\/shm\//);
      assert.equal(fs.statSync(cwd).mode & 0o777, 0o700);
      assert.equal(env.AWS_ROLE_ARN, 'arn:aws:iam::123456789012:role/PowerUserPB-ci-runner-broker-invoker');
      assert.equal(env.AWS_REGION, 'us-east-1');
      assert.equal(env.AWS_MAX_ATTEMPTS, '1');
      assert.equal(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined);
      assert.equal(env.AWS_WEB_IDENTITY_TOKEN_FILE, cwd + '/identity');
      for (const name of ['identity', 'payload']) assert.equal(fs.statSync(cwd + '/' + name).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(env.AWS_WEB_IDENTITY_TOKEN_FILE, 'utf8'), tokens['sts.amazonaws.com']);
      assert.deepEqual(argv.slice(0, 3), ['lambda', 'invoke', '--function-name']);
      events.push(argv[3]);
      assert.deepEqual(argv.slice(4), ['--payload', 'fileb://' + cwd + '/payload', cwd + '/reply']);
      const payload = JSON.parse(fs.readFileSync(cwd + '/payload', 'utf8'));
      assert.deepEqual(payload, { token: tokens['ci-runner-volumes'] });
      fs.writeFileSync(cwd + '/cache', 'temporary-secret');
      const response = await broker.handler(payload);
      fs.writeFileSync(argv.at(-1), JSON.stringify(response));
      return { stdout: '{"StatusCode":200}' };
    },
  };
  const run = async () => {
    const complete = require(env.ACTIONS_RUNNER_HOOK_JOB_COMPLETED);
    const output = await complete(deps);
    for (const dir of dirs) assert.ok(!fs.existsSync(dir));
    return output;
  };
  return { run, events, args, deps };
}

module.exports = { bootstrap, resume, permission, completion };
