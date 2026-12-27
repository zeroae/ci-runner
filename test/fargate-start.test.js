'use strict';
// The start command of an ordinary Fargate task, run by a real shell as ECS
// runs it: the built template's EntryPoint and Environment, then the command
// that the launcher, or a person, gives in RunTask's override.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require('../scripts/build-template.js');
const { temp } = require('./temp.js');

const root = path.join(__dirname, '..');
const HOOK_SOURCE = path.join(root, 'fargate', 'hook.js');
const IDLE_EXIT = '/usr/local/bin/ci-runner-idle-exit';

// { entryPoint, environment } of a task definition in the built template.
const definition = build(path.join(root, 'template.yaml')).split('\n  RunnerTaskDefinition:\n')[1].split(/\n\n/)[0];
const [, program, flag, block, name] = definition.match(/\n {10}EntryPoint:\n {12}- (\S+)\n {12}- (\S+)\n {12}- \|\n((?: {14}.*\n)+) {12}- (\S+)\n/);
const start = block.replace(/^ {14}/gm, '');
const environment = Object.fromEntries([...definition.matchAll(/\n {12}- Name: (\S+)\n {14}Value: (.*)/g)]
  .map(([, key, value]) => [key, value.startsWith('"') ? JSON.parse(value) : value]));
const HOOK_PATH = environment.ACTIONS_RUNNER_CONTAINER_HOOKS;

// This repo's wrapper, with its log in a folder of the test's rather than in /tmp,
// where it leaves it: a runner's machine goes with its job.
const wrapper = path.join(temp('wrapper-'), 'ci-runner-idle-exit');
{
  const text = fs.readFileSync(path.join(root, 'image', 'ci-runner-idle-exit'), 'utf8');
  assert.ok(text.includes('mktemp /tmp/'));
  fs.writeFileSync(wrapper, text.replace('mktemp /tmp/', `mktemp ${path.dirname(wrapper)}/`), { mode: 0o755 });
}

// The process ECS starts, with that wrapper for the image's, and the hook's file
// in a folder of the test's.
function task(command, { hookPath, env } = {}) {
  const dir = temp('start-');
  assert.ok(start.includes(IDLE_EXIT));
  return {
    dir,
    file: program,
    args: [flag, start.replace(IDLE_EXIT, wrapper), name, ...command],
    options: { encoding: 'utf8', timeout: 30000, cwd: dir, env: { PATH: process.env.PATH, HOME: dir, IDLE_SECONDS: '20', IDLE_GRACE_SECONDS: '1', ...environment, ACTIONS_RUNNER_CONTAINER_HOOKS: hookPath || path.join(dir, path.basename(HOOK_PATH)), ...env } },
  };
}
function run(command, options) {
  const t = task(command, options);
  const r = spawnSync(t.file, t.args, t.options);
  return { ...r, dir: t.dir };
}
const envOf = (stdout) => Object.fromEntries(stdout.split('\0').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

test('the runner starts with its arguments and exit status, and finds a hook that works', () => {
  const r = run(['bash', '-c', 'echo "Running job: a"; printf "<%s>" "$@"; echo; echo "$REQUEST" | "$NODE" "$ACTIONS_RUNNER_CONTAINER_HOOKS"; exit 3', './run.sh', '--jitconfig', 'a b\'"$x', ''], { env: { NODE: process.execPath, REQUEST: '{"command":"run_container_step","args":{}}' } });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /<--jitconfig><a b'"\$x><>\n/);
  assert.match(r.stdout, /^::error::A Docker action .*ci-spot or ci-ondemand/m);
});

test('a step\'s environment has only the hook\'s path on top of what it had, and no command line shows the hook', () => {
  const command = ['bash', '-c', 'echo "Running job: a"; printf "\\0"; env -0'];
  const { ACTIONS_RUNNER_CONTAINER_HOOKS, ...now } = envOf(run(command).stdout);
  assert.equal(path.basename(ACTIONS_RUNNER_CONTAINER_HOOKS), path.basename(HOOK_PATH));
  const t = task(command);
  const before = { ...t.options.env };
  for (const key of Object.keys(environment)) delete before[key];
  const direct = envOf(spawnSync(wrapper, command, { ...t.options, env: before }).stdout);
  for (const e of [now, direct]) for (const key of ['HOME', 'PWD', 'OLDPWD']) delete e[key];
  assert.deepEqual(now, direct);
  assert.ok(!('CI_RUNNER_HOOK' in now));
  // A step's `pkill -f node` would match the task's first process, and end the job.
  assert.doesNotMatch(t.args.slice(0, 3).join(' '), /node|\.js|docker/i);
});

test('a hook that can\'t be written, or not whole, is said and left out: the runner starts all the same', () => {
  for (const hookPath of ['/no/such/folder/hook.js', '/dev/full']) {
    const r = run(['bash', '-c', 'echo "Running job: a"; echo "hook=<${ACTIONS_RUNNER_CONTAINER_HOOKS-unset}>"; exit 3'], { hookPath });
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /^hook=<unset>$/m);
    assert.match(r.stderr, /^ci-runner: couldn't write the hook, starting without it$/m);
  }
});

test('a stop of the task reaches the runner, through the process that ECS started', async () => {
  const t = task(['bash', '-c', 'trap "echo stopped; exit" TERM; echo "Running job: a"; while :; do sleep 0.1; done']);
  const child = spawn(t.file, t.args, t.options);
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    // The wrapper took the shell's place: no process stands between.
    if (!out.includes('Running job') && (out + chunk).includes('Running job')) {
      out += `first process: ${fs.readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').split('\0')[1]}\n`;
      child.kill('SIGTERM');
    }
    out += chunk;
  });
  await once(child, 'close');
  assert.match(out, /^first process: .*ci-runner-idle-exit$/m);
  assert.match(out, /^stopped$/m);
});

test('a runner that gets no job is stopped after IDLE_SECONDS', () => {
  const r = run(['bash', '-c', 'echo "Listening for Jobs"; sleep 25'], { env: { IDLE_SECONDS: '1' } });
  assert.match(r.stdout, /no job within 1s, stopping/);
  assert.equal(r.status, 143);
});
