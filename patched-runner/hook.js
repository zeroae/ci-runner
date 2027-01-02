'use strict';
// The container hook of a service job's task: the runner's worker runs it in
// place of Docker, with a request on its input. The task already holds the
// services, as sidecars, so this only checks that they are the ones the worker
// evaluated, and tells it their ports. SERVICE_LAYOUT is the `services` the
// task was built from, with the names of the variables under env:, never their
// values: [{id, image, ports, env, options, command, entrypoint, volumes}].
const fs = require('node:fs');
const path = require('node:path');

const MARKER = 'zeroae/volume:v1';

const NO_DOCKER = 'A Fargate runner has no Docker: it runs services: only. Use ci-spot or ci-ondemand for container: jobs and Docker actions.';

// A service listens on its container port, whichever form declared it:
// 6379, 6379:6379 or 6379:6379/tcp. GitHub looks a port up by its number.
const portsOf = (mappings) => Object.fromEntries(mappings.map((m) => m.split(':').pop().split('/')[0]).map((p) => [p, p]));

// The worker splits a command at every space, and drops the empty words
// (HookInput.cs), so that is all of it that can be compared.
const comparable = (args) => args.map((arg) => arg.trim()).filter(Boolean);

function check(expected, { image, portMappings, environmentVariables, createOptions, entryPoint, entryPointArgs, userMountVolumes }) {
  const compare = (what, worker, task) => {
    if (JSON.stringify(worker) !== JSON.stringify(task)) {
      throw new Error(`The service ${expected.id} differs from the task's: its ${what} is ${JSON.stringify(worker)}, the task has ${JSON.stringify(task)}.`);
    }
  };
  compare('image', image, expected.image);
  compare('ports', portMappings ?? [], expected.ports);
  // An older launcher sends no `env`: it refuses a service that has any.
  compare('env', Object.keys(environmentVariables ?? {}).sort(), (expected.env ?? []).sort());
  // Absent on both sides if there are none. Never shown: they may hold anything.
  for (const [setting, worker, task] of [
    ['options', createOptions || '', expected.options || ''],
    ['entrypoint', entryPoint || '', expected.entrypoint || ''],
    ['command', comparable(entryPointArgs ?? []), comparable((expected.command || '').split(' '))],
    ['volumes', (userMountVolumes ?? []).map((v) => v.userProvidedValue), expected.volumes ?? []],
  ]) {
    if (JSON.stringify(worker) !== JSON.stringify(task)) throw new Error(`The service ${expected.id} doesn't have the same ${setting}: as in the task.`);
  }
}

function checkMarker(expected, worker) {
  try {
    check(expected, worker);
    const { path: dir, env, version, restore, device, inode } = JSON.parse(fs.readFileSync(path.join(__dirname, 'workspace.json'), 'utf8'));
    const mounted = fs.lstatSync(dir, { bigint: true });
    if (version !== 2 || typeof restore !== 'boolean' || !mounted.isDirectory()
      || String(mounted.dev) !== device || String(mounted.ino) !== inode) throw new Error();
    // The launcher refuses credentials on a marker. The worker must agree.
    if (!worker.registry && dir === process.env.GITHUB_WORKSPACE && fs.realpathSync(dir) === dir && Number(mounted.uid) === process.getuid()
        && Object.entries(env).every(([name, value]) => worker.environmentVariables[name] === value)) {
      fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
      return;
    }
  } catch {
    // Neither the worker's settings nor the private path belong in an error.
  }
  throw new Error('The volume marker or workspace differs from the task. Check the launcher and patched runner versions.');
}

function main({ command, responseFile, args }) {
  // ECS stops the services with the task.
  if (command === 'cleanup_job') return;
  if (command !== 'prepare_job' || args.container) throw new Error(NO_DOCKER);
  const layout = JSON.parse(process.env.SERVICE_LAYOUT);
  if (args.services.length !== layout.length) {
    throw new Error(`The job declares ${args.services.length} service(s), the task has ${layout.length}.`);
  }
  layout.forEach((expected, i) => {
    const worker = args.services[i];
    if (expected.image === MARKER || worker.image === MARKER) checkMarker(expected, worker);
    else check(expected, worker);
  });
  // GitHub assigns ports by position in the complete declaration, including a
  // marker's empty slot (ContainerHookManager.UpdateJobContext).
  const services = layout.map(({ id, ports }) => ({ id, network: 'task', ports: portsOf(ports) }));
  fs.writeFileSync(responseFile, JSON.stringify({ context: { services } }));
}

let input = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => { input += chunk; }).on('end', () => {
  try {
    main(JSON.parse(input));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
});
