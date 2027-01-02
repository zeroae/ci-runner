'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFile, spawn, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const http = require('node:http');
const { bootstrap, resume, completion, permission } = require('./volume-worker.js');
const { volumeJob } = require('./volume-job.js');
const { volumeBroker } = require('./volume-save.js');
const { temp } = require('./temp.js');

const attempt = 'attempt/123/444/2/987';
const role = 'arn:aws:iam::123456789012:role/PowerUserPB-ci-runner-broker-invoker';

test('the marker alone and explicit SAVE true give only a verified writer the private broker settings', async () => {
  for (const [arch, env] of [['x64', undefined], ['arm64', { SAVE: 'true' }]]) {
    const t = volumeJob({ arch });
    Object.assign(t.marker, { env, oidc: true });
    await t.launch();
    assert.equal(t.logs.find((l) => l.handoff)?.handoff, 'taken over', JSON.stringify(t.logs));
    assert.equal(t.catalog.items.get(attempt).save, true);
    const { workspace } = bootstrap(t);
    assert.deepEqual(workspace.env, env ?? {});
    assert.deepEqual(workspace.save, { attempt, role, region: 'us-east-1', stack: 'ci-runner' });
    assert.equal(workspace.restore, false);
    assert.doesNotMatch(JSON.stringify([t.templates, t.logs, t.ecs.requests]), /broker-invoker|raw-assignment|ghs_|oidc|signed\.example/);
  }
});

test('missing permission fails the writer before any task, even with an always() step', async () => {
  for (const env of [undefined, { SAVE: 'true' }]) {
    const t = volumeJob();
    Object.assign(t.marker, { env, oidc: false });
    await t.launch();
    assert.match(t.logs.find((l) => l.handoff)?.why ?? '', /id-token: write.*SAVE.*false/);
    assert.equal(t.github.job.conclusion, 'failure');
    assert.deepEqual([t.templates, t.secrets, t.ecs.requests], [[], [], []]);
    assert.equal(t.catalog.items.size, 0);
  }
});

test('a requested save without a verified launch is explicitly disabled and needs no token', async () => {
  for (const reason of ['pull_request_target', 'old message', 'unreadable history']) {
    const t = volumeJob();
    delete t.marker.env;
    t.marker.oidc = false;
    if (reason === 'pull_request_target') t.assignment.event_name = t.github.run.event = reason;
    const message = await t.enqueue();
    if (reason === 'old message') delete message.volume;
    if (reason === 'unreadable history') {
      t.marker.oidc = true;
      t.catalog.get = async () => { throw new Error('private catalog details'); };
    }
    await t.launch(message);
    assert.equal(t.ecs.tasks.size, 1, JSON.stringify(t.logs));
    assert.equal(bootstrap(t).workspace.save, false);
    assert.ok(!t.catalog.items.get(attempt)?.save);
    const handoff = t.logs.find((l) => l.handoff);
    assert.equal(handoff.handoff, 'taken over');
    if (reason === 'unreadable history') {
      assert.equal(handoff.volumeSaveSkipped, 'history_unavailable');
      assert.equal(handoff.attempt, attempt);
      assert.equal(handoff.job_id, 555);
      const task = resume(t);
      assert.equal(task.runner.env.ACTIONS_RUNNER_HOOK_JOB_COMPLETED, undefined);
      assert.match(task.prepare().stderr, /::warning::.*save skipped/);
      assert.doesNotMatch(JSON.stringify(t.logs), /private catalog details|raw-assignment|ghs_/);
    } else assert.equal(handoff.volumeSaveSkipped, undefined);
  }
});

test('a writer starts with the packaged completion hook and the worker checks permission and marker agreement', async () => {
  const t = volumeJob({ writer: true });
  await t.launch();
  const task = resume(t);
  assert.equal(task.status, 3, task.stderr);
  assert.equal(task.runner.env.ACTIONS_RUNNER_HOOK_JOB_COMPLETED, task.root + '/handoff/save.js');
  assert.equal(task.prepare(permission).status, 0);
  for (const key of Object.keys(permission)) {
    const refused = task.prepare({ ...permission, [key]: '' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /id-token: write/);
    assert.doesNotMatch(refused.stderr, /request-secret|oidc\.example/);
  }
  assert.equal(task.prepare({ ...permission, ACTIONS_RUNNER_HOOK_JOB_COMPLETED: '' }).status, 1);
  assert.equal(task.prepare(permission, { ...t.marker, env: { SAVE: 'false' } }).status, 1);
});

test('startup refuses incomplete or conflicting save settings and a stale task without its hook', async () => {
  const t = volumeJob();
  t.marker.oidc = true;
  t.marker.env.SAVE = 'true';
  await t.launch();
  for (const change of [
    (w) => { delete w.save; },
    (w) => { w.save = true; },
    (w) => { delete w.save.role; },
    (w) => { w.env.SAVE = 'false'; },
    (w) => { w.env.SAVE = 'private-value'; },
    (w, root) => fs.unlinkSync(root + '/handoff/save.js'),
  ]) {
    const task = resume(t, change);
    assert.equal(task.status, 78, String(change));
    assert.equal(task.runner, '');
    assert.doesNotMatch(task.stderr, /broker-invoker|private-value|raw-assignment|ghs_/);
  }
});

test('readers need no volume OIDC and only an unverified save request warns', async () => {
  for (const reader of [true, false]) {
    const t = volumeJob();
    if (!reader) {
      delete t.marker.env;
      t.marker.oidc = false;
      t.assignment.event_name = 'pull_request_target';
    }
    await t.launch();
    const task = resume(t);
    assert.equal(task.runner.env.ACTIONS_RUNNER_HOOK_JOB_COMPLETED, undefined);
    const result = task.prepare();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(t.logs.find((l) => l.handoff).volumeSaveSkipped, undefined);
    if (reader) assert.equal(result.stderr, '');
    else assert.match(result.stderr, /::warning::.*save skipped/);
  }
});

test('a cold writer flushes after cleanup and waits for a discoverable pending receipt while GitHub still sees it running', async () => {
  const t = volumeJob({ writer: true });
  await t.launch();
  const broker = volumeBroker(t);
  const task = resume(t);
  const setup = task.prepare(permission);
  assert.equal(setup.status, 0, setup.stderr);
  fs.writeFileSync(task.workspace + '/product', 'bytes after checkout cleanup');
  task.cleanup(setup.response);
  const save = completion(task, broker);
  // Hold the broker's commit over an event-loop turn. A hook that just
  // starts the invocation would already have let the job finish.
  const { transactWrite } = t.catalog;
  const commits = [];
  let returned = false;
  t.catalog.transactWrite = async (input) => {
    await new Promise(setImmediate);
    commits.push({ returned, status: t.github.job.status });
    return transactWrite(input);
  };
  const output = await save.run();
  returned = true;
  assert.deepEqual(commits, Array(2).fill({ returned: false, status: 'in_progress' }));
  assert.match(output, /pending receipt/i);
  assert.match(output, /not yet published/i);
  assert.equal(t.github.job.status, 'in_progress');
  const row = t.catalog.items.get(attempt);
  assert.equal(row.state, 'pending');
  assert.equal(row.snapshot, broker.snapshots[0].SnapshotId);
  assert.ok(t.catalog.items.get('pending/' + row.destination).attempts.has(attempt));
  assert.equal(t.catalog.items.has(row.destination), false);
  assert.equal(broker.snapshots[0].State, 'pending');
  assert.deepEqual(save.events, ['flush', 'sts.amazonaws.com', 'ci-runner-volumes', 'ci-runner-volume-broker']);
  assert.deepEqual(fs.readdirSync(task.workspace), ['product']);
  assert.doesNotMatch(JSON.stringify([output, save.args, t.templates, t.logs, broker.logs]), /request-secret|eyJ|raw-assignment|ghs_|temporary-secret/);
});

async function writer() {
  const t = volumeJob();
  t.marker.env.SAVE = 'true';
  t.marker.oidc = true;
  await t.launch();
  const broker = volumeBroker(t);
  const task = resume(t);
  return { t, task, broker, save: completion(task, broker) };
}

test('pausing new saves after launch warns at completion without claiming quota or taking a snapshot', async () => {
  const { t, task, broker, save } = await writer();
  task.cleanup(task.prepare(permission).response);
  const before = structuredClone(t.catalog.items);
  broker.deps.env.VOLUME_SAVES = 'paused';
  assert.match(await save.run(), /^::warning::.*refused by the volume broker/);
  assert.deepEqual(broker.logs, [{ attempt, state: 'skipped', reason: 'paused' }]);
  assert.deepEqual(t.catalog.items, before);
  assert.deepEqual(broker.snapshots, []);
});

test('an always() completion hook without successful setup and cleanup cannot request a snapshot', async () => {
  const { task, save, broker } = await writer();
  task.cleanup({});
  assert.match(await save.run(), /^::warning::.*skipped/);
  const setup = task.prepare(permission);
  assert.equal(setup.status, 0, setup.stderr);
  assert.match(await save.run(), /^::warning::.*skipped/);
  task.cleanup(setup.response);
  fs.renameSync(task.workspace, task.workspace + '-original');
  fs.mkdirSync(task.workspace);
  assert.match(await save.run(), /^::warning::.*skipped/);
  assert.deepEqual(save.events, []);
  assert.deepEqual(broker.snapshots, []);
});

test('a missing OIDC credential or a repeated token stops before the invocation', async () => {
  for (const failure of ['missing', 'repeated']) {
    const { task, save, broker } = await writer();
    task.cleanup(task.prepare(permission).response);
    if (failure === 'missing') {
      delete save.deps.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
      save.deps.fetch = () => { save.events.push('unexpected fetch'); };
    } else {
      save.deps.fetch = async () => ({ ok: true, json: async () => ({ value: 'private-token' }) });
    }
    assert.match(await save.run(), /^::warning::.*obtain GitHub tokens/);
    assert.deepEqual(save.events, ['flush']);
    assert.equal(save.args.length, 1);
    assert.deepEqual(broker.snapshots, []);
  }
});

test('a failed flush, lost reply, refusal or invalid acknowledgement warns without disclosing details or publishing', async () => {
  for (const failure of ['flush', 'token', 'refused', 'invoke', 'lost', 'published', 'empty']) {
    const { t, task, broker, save } = await writer();
    task.cleanup(task.prepare(permission).response);
    const error = () => { throw new Error('secret-diagnostic'); };
    const { exec } = save.deps;
    if (failure === 'token') save.deps.fetch = error;
    if (failure === 'refused') broker.handler = async () => ({ error: 'secret-diagnostic' });
    if (failure === 'published') broker.handler = async () => ({ state: 'published', receipt: 'secret-diagnostic' });
    if (failure === 'empty') broker.handler = async () => ({ state: 'pending' });
    save.deps.exec = async (...args) => {
      if (failure === 'flush' && args[0] === '/usr/bin/sync') error();
      const result = await exec(...args);
      if (result && failure === 'lost') error();
      if (result && failure === 'invoke') return { stdout: '{"StatusCode":200,"FunctionError":"secret-diagnostic"}' };
      return result;
    };
    const output = await save.run();
    assert.match(output, /^::warning::.*attempt\/123\/444\/2\/987/, failure);
    assert.doesNotMatch(output, /secret|eyJ|raw-assignment|ghs_|published/);
    if (failure === 'refused') assert.match(output, /refused/i);
    if (failure === 'flush') assert.deepEqual(save.events, []);
    const row = t.catalog.items.get(attempt);
    const received = ['lost', 'invoke'].includes(failure);
    assert.equal(row.state, received ? 'pending' : 'active');
    assert.equal(broker.snapshots.length, received ? 1 : 0);
    assert.equal(t.catalog.items.has(row.destination), false);
  }
});

test('a crashed workspace check or missing interpreter warns without blaming contents or requesting tokens', async () => {
  const { task, save, broker } = await writer();
  task.cleanup(task.prepare(permission).response);
  fs.writeFileSync(task.root + '/handoff/start.py', 'raise RuntimeError("private failure")\n');
  const result = spawnSync(process.execPath, [task.runner.env.ACTIONS_RUNNER_HOOK_JOB_COMPLETED], {
    env: { ...task.runner.env, GITHUB_WORKSPACE: task.workspace }, encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  const warning = `::warning::Workspace save (${attempt}) failed, could not verify the workspace.`;
  assert.equal(result.stdout.trim(), warning);
  assert.equal(await save.run(), warning);
  const { exec } = save.deps;
  save.deps.exec = (file, args, options) => file === '/usr/bin/python3'
    ? promisify(execFile)(task.root + '/missing-python', args, options) : exec(file, args, options);
  assert.equal(await save.run(), warning);
  assert.deepEqual(save.events, []);
  assert.deepEqual(broker.snapshots, []);
});

test('one deadline covers preflight, flush, both token requests and the invocation, including a hung reply', { timeout: 8000 }, async () => {
  for (const hang of ['preflight', 'flush', 'token', 'invoke']) {
    const { task, save, broker } = await writer();
    task.cleanup(task.prepare(permission).response);
    const { exec, fetch } = save.deps;
    const signals = [];
    const wait = (signal) => new Promise((resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    save.deps.exec = async (file, argv, options) => {
      signals.push(options.signal);
      if (hang === 'preflight' && file === '/usr/bin/python3') return wait(options.signal);
      if (hang === 'flush' && file === '/usr/bin/sync') return wait(options.signal);
      const answer = await exec(file, argv, options);
      return answer && hang === 'invoke' ? wait(options.signal) : answer;
    };
    save.deps.fetch = (url, options) => {
      signals.push(options.signal);
      return hang === 'token' ? wait(options.signal) : fetch(url, options);
    };
    save.deps.timeout = 400;
    const output = await save.run();
    assert.match(output, /^::warning::.*timed out/, hang);
    assert.ok(signals.every((s) => s.aborted && s === signals[0]));
    assert.equal(signals.length, { preflight: 1, flush: 2, token: 4, invoke: 5 }[hang]);
    assert.equal(broker.snapshots.length, hang === 'invoke' ? 1 : 0);
  }
});

test('interrupting the actual hook during OIDC exits successfully with a safe warning', async (ctx) => {
  const { task, broker } = await writer();
  task.cleanup(task.prepare(permission).response);
  const oidc = http.createServer();
  oidc.listen(0, '127.0.0.1');
  ctx.after(() => { oidc.close(); oidc.closeAllConnections(); });
  await once(oidc, 'listening');
  const child = spawn(process.execPath, [task.runner.env.ACTIONS_RUNNER_HOOK_JOB_COMPLETED], {
    cwd: task.workspace, timeout: 10000, killSignal: 'SIGKILL',
    env: { ...task.runner.env, ...permission, GITHUB_WORKSPACE: task.workspace,
      ACTIONS_ID_TOKEN_REQUEST_URL: 'http://127.0.0.1:' + oidc.address().port + '/private-url' },
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  oidc.once('request', () => child.kill('SIGTERM'));
  assert.deepEqual(await once(child, 'close'), [0, null], output);
  assert.match(output, /^::warning::.*interrupted/);
  assert.doesNotMatch(output, /private-url|request-secret|Error:/);
  assert.deepEqual(broker.snapshots, []);
});

test('the always() hook can leave a receipt after a post step failed or the job was cancelled', async () => {
  for (const conclusion of ['failure', 'cancelled']) {
    const { t, task, save, broker } = await writer();
    const setup = task.prepare(permission);
    t.github.job.steps.push({ name: 'Post checkout', status: 'completed', conclusion });
    task.cleanup(setup.response);
    const output = await save.run();
    assert.match(output, /pending receipt/);
    assert.equal(t.github.job.status, 'in_progress');
    Object.assign(t.github.job, { status: 'completed', conclusion });
    const saved = t.catalog.items.get(attempt);
    assert.equal(saved.state, 'pending');
    assert.equal(saved.snapshot, broker.snapshots[0].SnapshotId);
    assert.equal(t.catalog.items.has(saved.destination), false);
  }
});

test('a restore-only task archive can start a reader but never a writer, even with a current listener', async () => {
  for (const saving of [true, false]) {
    const t = volumeJob({ writer: saving });
    await t.launch();
    const runner = JSON.parse(t.templates[0]).Resources.TaskDefinition.Properties.ContainerDefinitions[0];
    // Execute the actual entry point in a disposable runner home. Stand in
    // for the archive download with a version that has no completion hook.
    const home = temp('handoff-');
    fs.mkdirSync(home + '/handoff');
    fs.writeFileSync(home + '/handoff/start.py', '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(home + '/curl', '#!/bin/sh\necho "$*" >arguments\ncat >config\ntar czf - handoff\n', { mode: 0o755 });
    const [file, ...args] = runner.EntryPoint.map((arg) => arg.replace('cd /home/runner', 'cd "$HOME"')
      .replace('/usr/local/bin/ci-runner-idle-exit', '/bin/true'));
    assert.doesNotMatch(args.join(' '), /\/home\/runner/);
    const result = spawnSync(file, args, {
      cwd: home, encoding: 'utf8', env: { HOME: home, PATH: home + ':' + process.env.PATH, WORKER_BOOTSTRAP: JSON.parse(t.secrets[0]).runner },
    });
    assert.equal(result.status, saving ? 78 : 0, result.stderr);
    assert.doesNotMatch(fs.readFileSync(home + '/arguments', 'utf8'), /signed\.example/);
    assert.equal(fs.readFileSync(home + '/config', 'utf8'), 'url = https://signed.example\n');
  }
});

test('two new histories race for place 100 and only the excess save warns at completion', async () => {
  const first = volumeJob({ writer: true });
  const { catalog } = first;
  const quota = 'quota/123';
  const previous = Array.from({ length: 99 }, (_, i) => 'history/123/' + String(i).padStart(64, '0'));
  catalog.items.set(quota, { pk: quota, histories: new Set(previous) });
  const second = volumeJob({ writer: true, catalog, job: 556, check: 988, jobId: 'other' });
  const snapshots = [];
  const results = await Promise.all([first, second].map(async (t) => {
    await t.launch();
    const task = resume(t);
    const setup = task.prepare(permission);
    assert.equal(setup.status, 0, setup.stderr);
    task.cleanup(setup.response);
    const broker = volumeBroker(t, { snapshots });
    const output = await completion(task, broker).run();
    return { output, broker };
  }));
  assert.equal(snapshots.length, 1);
  const winner = results.find(({ output }) => /pending receipt/.test(output));
  const loser = results.find(({ output }) => /::warning::.*skipped.*100/.test(output));
  assert.ok(winner && loser);
  assert.deepEqual(loser.broker.logs, [{ attempt: loser.broker.attempt, state: 'skipped', reason: 'quota' }]);
  const { destination } = catalog.items.get(winner.broker.attempt);
  assert.deepEqual(catalog.items.get(quota).histories, new Set([...previous, destination]));
});

test('completion skips a workspace that startup would reject, without credentials or replacing the last good save', async () => {
  const first = await writer();
  const { catalog } = first.t;
  first.task.cleanup(first.task.prepare(permission).response);
  assert.match(await first.save.run(), /pending receipt/);
  const { snapshots } = first.broker;
  snapshots[0].State = 'completed';
  Object.assign(first.t.github.job, { status: 'completed', conclusion: 'success' });
  const publish = require('../functions/volume-publisher.js').createHandler(first.broker.deps);
  await publish();
  const { destination } = catalog.items.get(attempt);
  const t = volumeJob({ catalog, job: 556, check: 988, writer: true });
  t.ec2.snapshots.set('snap-1', snapshots[0]);
  await t.launch();
  const broker = volumeBroker(t, { snapshots });
  const published = structuredClone(catalog.items.get(destination));
  assert.equal(published.snapshot, 'snap-1');
  assert.equal(bootstrap(t).workspace.restore, true);
  const python = (dir, ...args) => {
    const result = spawnSync('python3', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  for (const seed of [
    (dir) => python(dir, '-m', 'venv', '--without-pip', '--symlinks', '.venv'),
    (dir) => fs.symlinkSync('/private-target', dir + '/private-link'),
    (dir) => { fs.mkdirSync(dir + '/.git'); fs.symlinkSync('config', dir + '/.git/private-link'); },
    (dir) => python(dir, '-c', 'import os; os.mkfifo("private-fifo")'),
    (dir) => python(dir, '-c', 'import socket; socket.socket(socket.AF_UNIX).bind("private-socket")'),
    ...(process.getuid() ? [(dir) => fs.mkdirSync(dir + '/private-dir', { mode: 0 })] : []),
  ]) {
    const task = resume(t);
    const setup = task.prepare(permission);
    seed(task.workspace);
    task.cleanup(setup.response);
    const save = completion(task, broker);
    const warning = await save.run();
    assert.match(warning, /^::warning::.*skipped.*unsafe.*unreadable.*outside the workspace/i);
    assert.deepEqual(save.events, []);
    assert.equal(snapshots.length, 1);
    assert.deepEqual(catalog.items.get(destination), published);

    const blocked = resume(t, ({ path }) => seed(path));
    assert.equal(blocked.status, 78);
    assert.equal(blocked.runner, '');
    assert.match(blocked.stderr, /marker.*fresh history/i);
    assert.doesNotMatch(warning + blocked.stderr, /private-|\.venv|Traceback|request-secret/);
    for (const dir of [task.workspace, blocked.workspace]) {
      if (fs.existsSync(dir + '/private-dir')) fs.chmodSync(dir + '/private-dir', 0o700);
    }
  }
  const safe = ({ path }) => fs.symlinkSync('product', path + '/relative');
  const task = resume(t, safe);
  assert.equal(task.status, 3, task.stderr);
  task.cleanup(task.prepare(permission).response);
  assert.match(await completion(task, broker).run(), /pending receipt/);
});
