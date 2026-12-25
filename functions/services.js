'use strict';
// The service path of the launcher: a job on a Fargate capacity that carries
// the service label. The patched runner (patched-runner/) accepts the job here,
// so that its services are known, and holds it while a task made for them
// starts; the task then takes the job over. docs/stack.md, "A service job".
// Bundled into the launcher; no dependency beyond what is passed in.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { unpack } = require('./unpack.js');

// The runner's container in the task. The launcher's RunTask overrides it by name.
const RUNNER = 'runner';
// The container that makes the volumes writable, in a job that has any, before the
// services that mount them start. No service can have its name: a service's id, by
// GitHub's rule, starts with a letter or _.
const OPENER = '0-volumes';
// The most containers that ECS takes in one task.
const CONTAINERS = 10;
// What the patched runner writes beside its bin/, and the task's needs back.
const CONFIGURATION = ['.runner', '.credentials', '.credentials_rsaparams'];
// The most a Secrets Manager secret holds, in bytes.
const SECRET_LIMIT = 65536;
// The largest template CloudFormation takes in a call, in bytes.
const TEMPLATE_LIMIT = 51200;

// How often the patched runner's files, the job stack and GitHub are looked at.
const FILES_MS = 200;
const STACK_MS = 2000;
const GITHUB_MS = 3000;
// GitHub gives a waiting job to its runner within seconds. One that doesn't
// come is held back (a concurrency group), and is tried again later.
const ACCEPT_MS = 180e3;
// How long the patched runner may take to report a failed job, and to exit.
const REPORT_MS = 30e3;
const EXIT_MS = 5e3;
// The launcher's time left below which no task is started, so that it can still
// report the job failed, and below which it stops watching for the takeover.
const LAUNCH_MARGIN_MS = 90e3;
const WATCH_MARGIN_MS = 60e3;
// What a call to GitHub or ECS may take: 30 s, but 5 s once more would eat into the
// margin above. So the job is still failed, and its task stopped, if every call hangs:
// the last look begins with 60 s left and ends with 47 (5 + 5, and 3 of waiting), a
// read and the report leave 25, and a read, the stop and the runner's exit leave 10.
const CALL_MS = 30e3;
const LAST_CALL_MS = 5e3;
// What reporting a job failed leaves for reading what GitHub made of it.
const REPORTED_MARGIN_MS = 25e3;
// The signed link to the task's archive is used as soon as the task starts,
// after ECS has pulled the services' images.
const LINK_SECONDS = 15 * 60;

// The tags a job stack takes from its task's: they name the main stack, and the
// job and runner that the task carries too.
const STACK_TAGS = ['ci-runner:stack', 'ci-runner:runner', 'ci-runner:repo', 'ci-runner:job-id', 'ci-runner:run-id'];

// The runner container's start. The container's first process turns into the
// start script, and that into the runner, so nothing keeps the secret in an
// environment a step can read in /proc. That is why the image's wrapper
// (ci-runner-idle-exit) runs only on the side, without the secret, to cap
// cargo's jobs, and why the task has no init process.
const START = [
  'cd /home/runner',
  'env -u WORKER_BOOTSTRAP /usr/local/bin/ci-runner-idle-exit true',
  'url=$(printf %s "$WORKER_BOOTSTRAP" | base64 -d | gunzip | jq -r .archive)',
  'rm -rf bin externals',
  'curl -fsSL --retry 3 "$url" | tar -xzf -',
  'exec handoff/start.py',
].join('\n');

// A job as GitHub has it, or nothing.
const completed = (job) => Boolean(job && job.status === 'completed');
const cancelled = (job) => completed(job) && job.conclusion === 'cancelled';
const started = (job) => Boolean(job && (job.steps || []).some((s) => s.started_at));
// What a job without a job label of its own is failed with, if it took the runner
// of the job that is launched here (ADR-0004).
const SWAPPED = 'This job took a CI runner made for another job. Give it a job label of its own: see the README of zeroae/ci-runner.';
const ELSEWHERE = 'Use ci-spot or ci-ondemand instead.';

// A port as declared, N or N:N, over TCP; nothing for any other.
const portOf = (declared) => {
  const m = /^(\d{1,5})(?::(\d{1,5}))?(?:\/tcp)?$/.exec(declared);
  return m && (m[2] === undefined || m[2] === m[1]) && Number(m[1]) >= 1 && Number(m[1]) <= 65535 ? Number(m[1]) : undefined;
};
// What is wrong with one that portOf doesn't take.
function portProblem(declared) {
  if (/\/udp$/i.test(declared)) return 'with UDP';
  const [, first, second] = /^(\d+):(\d+)(?:\/tcp)?$/.exec(declared) || [];
  return first !== second ? 'with two different numbers' : 'that are not like 6379 or 6379:6379';
}

// A string split into words as on EC2, where GitHub's runner hands it to .NET
// (Process.Unix.cs, ParseArgumentsIntoList): spaces and tabs end a word, unless
// they are in double quotes. In those, "" is a quote. A backslash means itself but
// before a double quote, where two are one and an odd one makes the quote literal.
// Single quotes, newlines and $ mean nothing.
function wordsOf(text) {
  const words = [];
  let word;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (!quoted && (text[i] === ' ' || text[i] === '\t')) {
      if (word !== undefined) words.push(word);
      word = undefined;
      continue;
    }
    word ??= '';
    if (text[i] === '\\') {
      let end = i;
      while (text[end] === '\\') end++;
      const slashes = end - i;
      const literal = text[end] === '"' && slashes % 2 === 1;
      word += '\\'.repeat(text[end] === '"' ? Math.floor(slashes / 2) : slashes) + (literal ? '"' : '');
      i = literal ? end : end - 1;
    } else if (text[i] !== '"') {
      word += text[i];
    } else if (quoted && text[i + 1] === '"') {
      word += '"';
      i++;
    } else {
      quoted = !quoted;
    }
  }
  return word === undefined ? words : [...words, word];
}

// A service's command: as words. On EC2 it ends docker's arguments, which GitHub's
// runner trims, so a newline at its end is lost there.
const commandOf = ({ command = '' }) => wordsOf(command.trimEnd());

// Whether CloudFormation would replace something in one of these texts, with the
// launcher's rights, if it were in a template.
const resolves = (...texts) => texts.some((text) => /\{\{\s*resolve/i.test(text));
const RESOLVES = 'with {{resolve:...}}, which AWS would replace';

// A duration as Docker writes it, such as 1m30s, in seconds; NaN for any other.
const NANOSECONDS = { ns: 1, us: 1e3, '\u00b5s': 1e3, '\u03bcs': 1e3, ms: 1e6, s: 1e9, m: 60e9, h: 3600e9 };
function secondsOf(text) {
  if (text === '0') return 0;
  if (!/^\+?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|\u00b5s|\u03bcs|ms|s|m|h))+$/.test(text)) return NaN;
  const parts = [...text.matchAll(/([\d.]+)([a-z\u00b5\u03bc]+)/g)];
  return Math.round(parts.reduce((sum, [, n, unit]) => sum + Number(n) * NANOSECONDS[unit], 0)) / 1e9;
}
const countOf = (text) => (/^[1-9]\d*$/.test(text) ? Number(text) : NaN);

// The health options with a number: ECS's name and range for each, and Docker's
// default, which is not ECS's.
const HEALTH = {
  '--health-interval': { key: 'Interval', of: secondsOf, least: 5, most: 300, value: 30 },
  '--health-timeout': { key: 'Timeout', of: secondsOf, least: 2, most: 60, value: 30 },
  '--health-retries': { key: 'Retries', of: countOf, least: 1, most: 10, value: 3 },
  '--health-start-period': { key: 'StartPeriod', of: secondsOf, least: 0, most: 300, value: 0 },
};
const HEALTH_CMD = '--health-cmd';
const NO_IMAGE_CHECK = 'since Fargate never runs a check built into an image';

// What a service's options: ask for: { check }, ECS's health check, or nothing for
// a service without one; or { problem }, what can't be done, which names an option
// and never a value. As in Docker, an option's last value wins.
function healthOf({ options = '' }) {
  const words = wordsOf(options);
  const given = {};
  while (words.length) {
    const [, name, rest] = /^(--[^\s=]*|-[^-])(.*)$/su.exec(words.shift()) || [];
    const known = name === HEALTH_CMD || HEALTH[name];
    if (name && !known) return { problem: `sets ${name}` };
    if (!name || (rest && rest[0] !== '=')) return { problem: 'sets options with a word that is no option: double quotes group words, single quotes don\'t' };
    given[name] = rest ? rest.slice(1) : words.shift();
    if (given[name] === undefined) return { problem: `sets ${name} without a value` };
  }
  const [first] = Object.keys(given);
  if (!first) return {};
  const cmd = given[HEALTH_CMD];
  if (cmd === undefined) return { problem: `sets ${first} without ${HEALTH_CMD}: add one, ${NO_IMAGE_CHECK}` };
  if (cmd === '') return { problem: `sets ${HEALTH_CMD} to nothing: give it a command, ${NO_IMAGE_CHECK}` };
  // Both go into the template: the command, and the options as they are, for the hook.
  if (resolves(options, cmd)) return { problem: `sets options ${RESOLVES}` };
  const check = { Command: ['CMD-SHELL', cmd] };
  for (const [name, { key, of, least, most, value }] of Object.entries(HEALTH)) {
    check[key] = given[name] === undefined ? value : of(given[name]);
    if (!Number.isInteger(check[key]) || check[key] < least || check[key] > most) {
      return { problem: `sets ${name} to something other than ${of === countOf ? `a whole number from ${least} to ${most}` : `${least} to ${most} whole seconds, written like 10s or 1m`}` };
    }
  }
  return { check };
}

// A service's volume, NAME:PATH or NAME:PATH:MODE as Docker writes it, or what is
// wrong with it, without its value. One without a name may still have a mode.
function volumeOf(declared) {
  const [name, target, ...modes] = declared.split(':');
  if (!name || target === undefined || (!modes.length && target === 'ro')) return { problem: 'without a name: write it like data:/path' };
  if (/^[.~]|[\\/]/.test(name)) return { problem: 'from a host folder or the Docker socket' };
  // As ECS has it: unlike Docker's, a name can't have a dot.
  if (!/^[\w-]{1,255}$/.test(name)) return { problem: 'with a name that is not made of up to 255 letters, digits, _ and -' };
  if (!target.startsWith('/') || path.posix.resolve(target) === '/') return { problem: 'with a path that is not absolute, or is / itself' };
  if (modes.length > 1 || !['ro', 'rw', undefined].includes(modes[0])) return { problem: 'with a mode other than ro or rw' };
  return { name, target, readOnly: modes[0] === 'ro' };
}
// What is wrong with a service's volumes, or nothing.
function volumesProblem(volumes) {
  if (resolves(...volumes)) return RESOLVES;
  const { problem } = volumes.map(volumeOf).find((v) => v.problem) || {};
  if (problem) return problem;
  const targets = new Set(volumes.map((v) => path.posix.resolve(volumeOf(v).target)));
  return targets.size < volumes.length ? 'with one path twice' : undefined;
}
// Where the job's steps find a named volume.
const inRunner = (name) => `/mnt/services/${name}`;

// What is wrong with services that hold the job's GitHub token where the template
// would show it, or nothing. GitHub takes `github.token` in every setting, but the
// `secrets` context only under env: and credentials:, and drops an earlier job's
// output that holds a secret. The masked secrets aren't looked for: one as short as
// a port would refuse good jobs. Whatever is named here may hold the token itself.
const CANT = 'This job can\'t run with its services on a Fargate capacity';
function exposure(services, token) {
  const holds = (value) => Boolean(token) && JSON.stringify(value ?? '').includes(JSON.stringify(token).slice(1, -1));
  for (const { id, env = {}, ...declared } of services) {
    const setting = Object.keys(declared).find((name) => holds(declared[name]));
    const where = holds(id) ? 'a service has the job\'s GitHub token in its name'
      : setting ? `the service ${id} sets ${setting} with the job's GitHub token`
        : holds(Object.keys(env)) && `the service ${id} sets env with the job's GitHub token in a variable's name`;
    if (where) return `${CANT}: ${where}, which AWS would show. Pass it as a value under env: instead.`;
  }
  return undefined;
}

// Why the job can't run with its services in one Fargate task, or nothing: the
// message it is failed with, which names services and settings, never a value.
// What passes here goes into a CloudFormation template, which would resolve a
// {{resolve:...}} in it with the launcher's rights: so ids, images, ports and the
// names of variables and volumes must be made of the characters such names have, and
// options:, command:, entrypoint: and the paths of volumes must not have one.
function refusal({ container, services, error }, arch, token) {
  // GitHub's own words, with the job's secrets masked.
  if (error) return `GitHub could not evaluate this job's services: ${error}`;
  // First, since the messages below show names.
  const exposed = exposure(services, token);
  if (exposed) return exposed;
  const why = () => {
    if (arch !== 'x64') return `ci-services is not supported on ${arch} yet`;
    if (container) return 'container: needs Docker';
    const taken = new Map();
    for (const { id, image, ports, env = {}, options, command = '', entrypoint = '', volumes = [], settings, ...others } of services) {
      if (!/^[A-Za-z_][\w-]*$/.test(id) || id === RUNNER) return `a service can't be named ${id}`;
      if (!/^[A-Za-z0-9][\w.:/@-]*$/.test(image)) return `the image of the service ${id} is not a valid name`;
      // The patched runner names in `settings` what it gives no value of: today
      // credentials, and in an older one every setting but image and ports.
      // Anything else it says of a service is a setting this launcher doesn't know.
      const unsupported = [...settings, ...Object.keys(others)];
      if (unsupported.length) return `the service ${id} sets ${unsupported.join(', ')}`;
      if (!Object.keys(env).every((name) => /^[\w.-]+$/.test(name))) return `the service ${id} sets env with a name that is not made of letters, digits, _, . and -`;
      const { problem } = healthOf({ options });
      if (problem) return `the service ${id} ${problem}`;
      if (resolves(command, ...commandOf({ command }))) return `the service ${id} sets command ${RESOLVES}`;
      if (resolves(entrypoint)) return `the service ${id} sets entrypoint ${RESOLVES}`;
      const volumeProblem = volumesProblem(volumes);
      if (volumeProblem) return `the service ${id} sets volumes ${volumeProblem}`;
      const odd = ports.find((p) => portOf(p) === undefined);
      if (odd !== undefined) return `the service ${id} sets ports ${portProblem(odd)}`;
      for (const port of new Set(ports.map(portOf))) {
        if (taken.has(port)) return `the services ${taken.get(port)} and ${id} use the same port`;
        taken.set(port, id);
      }
    }
    const withVolumes = services.some((s) => s.volumes?.length);
    const most = CONTAINERS - (withVolumes ? 2 : 1);
    if (services.length > most) return `it has ${services.length} services, and a task holds at most ${most}${withVolumes ? ' if one has volumes' : ''}`;
    return undefined;
  };
  const reason = why();
  return reason && `${CANT}: ${reason}. ${ELSEWHERE}`;
}

// The ARN of the task that RunTask started, or its reasons for none, thrown,
// without the values of the task's services, if it has any.
function startedTask({ tasks, failures }, services = []) {
  if (tasks && tasks[0]) return tasks[0].taskArn;
  const why = new Set((failures || []).map((f) => withoutValues(`${f.reason}${f.detail ? `: ${f.detail}` : ''}`, services)));
  throw new Error(`no task launched: ${[...why].join('; ') || 'no failure given'}`);
}

const plural = (ids, one, more) => (ids.length > 1 ? `services ${ids.join(', ')} ${more}` : `service ${ids[0]} ${one}`);
// A task's containers that the runner waits for: `checked` names the services with
// a health check.
const checkedIn = (task, checked) => ((task && task.containers) || []).filter((c) => checked.includes(c.name));

// Who ended a task that ECS could not start the runner in, for a service it waited
// for stopped. ECS says neither that nor which, and by then it has stopped them all.
// A service may answer that with any exit code, so an error doesn't point to one. Only
// a service that was healthy and ended by a signal was surely stopped by ECS: one that
// ran out of memory has a reason. All the others are named.
const BY_SIGNAL = [137, 143];
function stoppedBefore(task, checked) {
  if (task.stopCode !== 'TaskFailedToStart' || task.containers.some((c) => c.reason)) return [];
  const ended = checkedIn(task, checked).filter((c) => Number.isInteger(c.exitCode));
  const suspects = ended.filter((c) => c.healthStatus !== 'HEALTHY' || !BY_SIGNAL.includes(c.exitCode));
  const ids = (suspects.length ? suspects : ended).map((c) => c.name);
  return ids.length ? [`${ids.length > 1 ? 'one of the ' : 'the '}${plural(ids, 'stopped', 'stopped')} while the job waited for its services to be healthy`] : [];
}

// Why the volumes could not be opened, or nothing. If the task is ending, one that was
// stopped with it, or has no image, as the runner then, leaves the reason to the task.
function notOpened(task, services) {
  const { reason, exitCode } = ((task && task.containers) || []).find((c) => c.name === OPENER) || {};
  const ending = task && (task.desiredStatus === 'STOPPED' || task.stopCode);
  const withTask = reason ? reason.startsWith('CannotPull') : BY_SIGNAL.includes(exitCode);
  if (!(reason || exitCode) || (ending && withTask)) return undefined;
  return `The volumes of this job's services could not be made writable, so its steps didn't run: ${reason ? withoutValues(reason, services) : `${OPENER} ended with code ${exitCode}`}`;
}

// What a service that ECS can't start is told with, in place of ECS's reason, which
// quotes its settings; nothing for one that sets none, or that started.
const START_SETTINGS = ['entrypoint', 'command', 'volumes'];
const START_ERRORS = /no such file or directory|permission denied|executable file not found in \$PATH|exec format error|not a directory|is a directory|read-only file system/g;
function unstartable({ name, reason = '' }, services) {
  const settings = START_SETTINGS.filter((s) => (services.find(({ id }) => id === name) || {})[s]?.length);
  if (!settings.length || !reason.startsWith('CannotStartContainerError')) return undefined;
  const error = (reason.match(START_ERRORS) || []).pop();
  return `the service ${name} could not be started${error ? ` (${error})` : ''}: check its ${settings.join(' and ')}`;
}

// How much of a value AWS may quote at one place of its reason: the characters there
// that are the value's, or 0. AWS may cut a value off, or the whole reason, at 255
// characters or more. A value may also be a word that AWS uses itself, such as `a` or
// `start`: it counts only where it stands in quotes, in brackets or after a colon.
const LIKE_AWS = /^(?:.{0,3}|\p{L}+|\d+|[\p{L}\s]{0,11})$/su;
function quotedAt(reason, at, value) {
  let n = 0;
  while (n < value.length && reason[at + n] === value[n]) n++;
  const whole = n === value.length;
  const cutOff = at + n === reason.length && reason.length >= 255;
  if (!whole && n < (cutOff ? 4 : 12)) return 0;
  const before = reason.slice(Math.max(0, at - 2), at);
  const after = whole ? reason.slice(at + n, at + n + 1) : '';
  const apart = LIKE_AWS.test(value.slice(0, n))
    ? /(?:["'`[({<]|: )$/.test(before) && /^(?:$|["'`\])}>,:\\])/.test(after)
    : !/\w\w$/.test(before.slice(-1) + value[0]) && !/^\w\w/.test(value[n - 1] + after);
  return apart ? n : 0;
}

// AWS's reason with the name of the setting in place of each value of a service that
// it quotes, as written, split into words, or escaped as in JSON. For AWS's text only:
// a value may also be a word of the launcher's own, such as ci-spot.
function withoutValues(reason, services) {
  // It quotes the image only, which may be the same word.
  if (reason.includes('CannotPullContainerError')) return reason;
  const values = services.flatMap(({ id, entrypoint, volumes = [], ...service }) => {
    const words = commandOf(service);
    const { check } = healthOf(service);
    return Object.entries({
      command: [service.command, words.join(' '), ...words], entrypoint: [entrypoint],
      options: [service.options, check && check.Command[1]],
      volumes: volumes.flatMap((v) => { const { name, target } = volumeOf(v); return [v, name, target, path.posix.resolve(target), inRunner(name)]; }),
    }).flatMap(([setting, texts]) => texts.filter(Boolean).flatMap((t) => [t, JSON.stringify(t).slice(1, -1)]).map((text) => ({ text, label: `[${setting} of ${id}]` })));
  });
  let shown = '';
  for (let at = 0; at < reason.length;) {
    let most = 0;
    let label;
    for (const v of values) {
      const n = quotedAt(reason, at, v.text);
      if (n > most) [most, label] = [n, v.label];
    }
    shown += label || reason[at];
    at += most || 1;
  }
  return shown;
}

// What a call to AWS answers, or its error, without the values that it quotes.
const quotingNone = (call, services) => call.catch((e) => { throw new Error(withoutValues(String(e.message || e), services)); });

// Why a task that has ended did, in ECS's words, or nothing for one that may
// still run the job. One told to stop may: its runner has not ended yet.
function endOf(task, checked, services) {
  if (!task || !(task.stopCode === 'TaskFailedToStart' || ['DEPROVISIONING', 'STOPPED'].includes(task.lastStatus))) return undefined;
  const containers = task.containers || [];
  const ours = containers.map((c) => unstartable(c, services)).filter(Boolean);
  // The task repeats the reason of the container it failed for, not always one of
  // ours. Each then gets its own reason, with its name.
  const repeated = (c) => c.reason && task.stoppedReason && (task.stoppedReason.includes(c.reason) || c.reason.includes(task.stoppedReason));
  const stoppedReason = ours.length && containers.some(repeated) ? '' : task.stoppedReason || task.stopCode || 'no reason given';
  const runner = containers.find((c) => c.name === RUNNER);
  return [
    ...(stoppedReason ? [withoutValues(stoppedReason, services)] : []),
    ...ours,
    ...stoppedBefore({ ...task, containers }, checked),
    ...containers.filter((c) => c.reason && !unstartable(c, services) && !stoppedReason.includes(c.reason)).map((c) => `${c.name}: ${withoutValues(c.reason, services)}`),
    ...(runner && Number.isInteger(runner.exitCode) ? [`the runner exited with code ${runner.exitCode}`] : []),
  ].join('; ');
}

// The entry of the job's secret that the runner's container gets, and those of a
// service: its env: values, by variable. An id has no dot, so no two are the same.
// GITHUB_ACTIONS is left out: as in GitHub's runner, a service always gets ours.
const RUNNER_ENTRY = 'runner';
const entriesOf = ({ id, env = {} }) => Object.entries(env).filter(([name]) => name !== 'GITHUB_ACTIONS')
  .map(([name, value]) => ({ name, entry: `${id}.${name}`, value }));

// The job's secret: the runner's entry, and one for each env: value.
function secretOf(bootstrap, services) {
  const values = Object.fromEntries(services.flatMap(entriesOf).map(({ entry, value }) => [entry, value]));
  const secret = JSON.stringify({ [RUNNER_ENTRY]: bootstrap, ...values });
  const size = Buffer.byteLength(secret);
  if (size > SECRET_LIMIT) {
    const job = Buffer.byteLength(JSON.stringify({ [RUNNER_ENTRY]: bootstrap }));
    throw new Error(`This job's secret is too large to hand over: ${size} bytes of at most 65,536.${size > job ? ` Its services' env: takes ${size - job}, names and JSON escapes included.` : ''}`
      + ` The job itself takes ${job}, compressed: its steps, secrets, env:, inputs and matrix. Shorten what you can, or use ci-spot or ci-ondemand instead.`);
  }
  return secret;
}

// For a job whose services declare more than one task can hold.
const tooLarge = (what) => new Error(`This job's services are too large for one Fargate task: ${what}. Declare less for them: fewer or shorter names under env:, or a shorter command:, options: or volumes:. Or use ci-spot or ci-ondemand instead.`);

// The job stack: the job's task definition, and the secret, which is empty
// here. Whoever can read a stack can read its template, so nothing secret goes
// in it: of an env: value, only the variable's name and the entry that holds it.
function jobTemplate(name, version, services, { cpu, memory }, env) {
  const Tags = [{ Key: 'ci-runner:stack', Value: env.STACK_NAME }];
  const LogConfiguration = { LogDriver: 'awslogs', Options: {
    'awslogs-group': env.RUNNER_LOG_GROUP, 'awslogs-region': { Ref: 'AWS::Region' }, 'awslogs-stream-prefix': 'runner',
  } };
  // ECS gives the container the value of one entry of the secret.
  const fromSecret = (Name, entry) => ({ Name, ValueFrom: { 'Fn::Sub': `\${Secret}:${entry}::` } });
  const layout = services.map(({ id, image, ports, env: values = {}, options, command, entrypoint, volumes }) => (
    { id, image, ports, env: Object.keys(values), options, command, entrypoint, volumes }));
  // With no host path, a volume is new for the task and goes with it.
  const volumes = [...new Set(services.flatMap((s) => s.volumes || []).map((v) => volumeOf(v).name))];
  // As GitHub's runner does on EC2 (DockerCommandManager.DockerCreate).
  const always = (names) => [{ Name: 'GITHUB_ACTIONS', Value: 'true' }, ...(names.includes('CI') ? [] : [{ Name: 'CI', Value: 'true' }])];
  const mountPoints = volumes.map((v) => ({ SourceVolume: v, ContainerPath: inRunner(v) }));
  return {
    Description: 'One service job of ci-runner: its task definition and its secret.',
    Resources: {
      Secret: { Type: 'AWS::SecretsManager::Secret', Properties: { Name: name, Tags } },
      TaskDefinition: { Type: 'AWS::ECS::TaskDefinition', Properties: {
        // A family of its own: ECS refuses revisions of one family registered
        // at the same moment, as the jobs of a matrix would be.
        Family: name, Tags,
        RequiresCompatibilities: ['FARGATE'], NetworkMode: 'awsvpc', Cpu: cpu, Memory: memory,
        EphemeralStorage: { SizeInGiB: 50 }, RuntimePlatform: { OperatingSystemFamily: 'LINUX', CpuArchitecture: 'X86_64' },
        // ECS's own role. No task role: a job finds no AWS credentials.
        ExecutionRoleArn: env.EXECUTION_ROLE_ARN,
        ...(volumes.length && { Volumes: volumes.map((v) => ({ Name: v })) }),
        ContainerDefinitions: [
          { Name: RUNNER, Image: env.RUNNER_IMAGE, Essential: true, LogConfiguration,
            EntryPoint: ['/bin/bash', '-eo', 'pipefail', '-c', START],
            ...(volumes.length && { MountPoints: mountPoints }),
            Environment: [
              { Name: 'SERVICE_LAYOUT', Value: JSON.stringify(layout) },
              // For the job's steps: the proof of a candidate checks it.
              { Name: 'CI_RUNNER_VERSION', Value: version },
            ],
            Secrets: [fromSecret('WORKER_BOOTSTRAP', RUNNER_ENTRY)],
            // ECS doesn't start it if one of them ends first.
            DependsOn: services.map((service) => ({ ContainerName: service.id, Condition: healthOf(service).check ? 'HEALTHY' : 'START' })) },
          // Fargate gives a volume to root, or to the owner that a service's image has for
          // it, so no other user could write there. This opens the top directory to every
          // user, unless the image keeps it closed to others: its service may insist on it.
          ...(volumes.length ? [{ Name: OPENER, Image: env.RUNNER_IMAGE, Essential: false, User: '0', LogConfiguration,
            EntryPoint: ['find', ...volumes.map(inRunner), ...'-maxdepth 0 -perm /007 -exec chmod a+rwx {} +'.split(' ')], MountPoints: mountPoints }] : []),
          ...services.map((service) => {
            const entries = entriesOf(service);
            const { check } = healthOf(service);
            const words = commandOf(service);
            return { Name: service.id, Image: service.image, Essential: false, LogConfiguration,
              Environment: always(entries.map((e) => e.name)), Secrets: entries.map((e) => fromSecret(e.name, e.entry)),
              // One program, as on EC2. ECS then drops the image's default command.
              ...(service.entrypoint && { EntryPoint: [service.entrypoint] }),
              ...(words.length && { Command: words }),
              ...(service.volumes?.length && { MountPoints: service.volumes.map(volumeOf)
                .map(({ name: v, target, readOnly }) => ({ SourceVolume: v, ContainerPath: target, ReadOnly: readOnly })),
              DependsOn: [{ ContainerName: OPENER, Condition: 'SUCCESS' }] }),
              ...(check && { HealthCheck: check }) };
          }),
        ],
      } },
    },
    Outputs: { Secret: { Value: { Ref: 'Secret' } }, TaskDefinition: { Value: { Ref: 'TaskDefinition' } } },
  };
}

function createServices({ s3, cloudformation, jobSecret, ecs, env, now, sleep, tmp }) {
  const work = path.join(tmp, 'ci-runner-services');
  // The version each pointer named when this copy of the launcher last read it,
  // and the versions unpacked in the copy.
  const pointed = {};
  const unpacked = new Set();

  async function read(pointer) {
    pointed[pointer] = (await s3.get(pointer)).toString().trim();
    return pointed[pointer];
  }

  // The canary repo's jobs try the candidate, when there is one; every other job
  // gets the live version. A candidate that can't be read is an error, never "no
  // candidate": the job would pass on the live version, and prove nothing.
  async function versionFor(repo) {
    if (env.CANARY_REPO && repo === `${env.GITHUB_ORG}/${env.CANARY_REPO}`) {
      try {
        return await read('candidate');
      } catch (e) {
        if (e.name !== 'NoSuchKey') throw new Error(`the candidate can't be read: ${e.message}`);
        delete pointed.candidate;
      }
    }
    return read('live');
  }

  // The patched runner for one job, which uses this version to its end, its task
  // included. The pointers are read for each job, so a version goes live, or is
  // rolled back, without a restart. Only what they name stays unpacked, two
  // versions at most: the copy's temporary space holds no more than a few. A copy
  // handles one job at a time, so nothing removed here is in use.
  async function patchedRunner(repo) {
    const version = await versionFor(repo);
    const dir = path.join(work, version);
    fs.mkdirSync(work, { recursive: true });
    for (const name of fs.readdirSync(work)) {
      if (unpacked.has(name) && Object.values(pointed).includes(name)) continue;
      // An old version, or what a copy that was cut off left in this same place.
      unpacked.delete(name);
      fs.rmSync(path.join(work, name), { recursive: true, force: true });
    }
    if (!unpacked.has(version)) {
      unpack(await s3.get(`versions/${version}/launcher.tar.gz`), dir);
      unpacked.add(version);
    }
    return { version, dir };
  }

  async function until(check, ms) {
    const end = now() + ms;
    while (!check() && now() < end) await sleep(FILES_MS);
  }

  // Runs the patched runner for one job, in a root of its own: it writes the
  // runner's configuration there. They talk through files (docs/stack.md,
  // "The patched runner").
  function start(dir, jitConfig) {
    const root = fs.mkdtempSync(path.join(work, 'job-'));
    const files = path.join(root, 'handoff');
    fs.mkdirSync(files);
    fs.cpSync(path.join(dir, 'bin'), path.join(root, 'bin'), { recursive: true });
    // Its environment is only this: none of the launcher's AWS credentials.
    const child = spawn(path.join(root, 'bin/Runner.Listener'), ['run', '--jitconfig', jitConfig], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: env.PATH, HOME: root, TMPDIR: root, CI_HANDOFF_DIR: files, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' },
    });
    let output = '';
    let exited = false;
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d) => { output = (output + d).slice(-2000); });
    const closed = new Promise((resolve) => {
      child.on('error', (e) => { output += e.message; }).on('close', () => { exited = true; resolve(); });
    });
    const has = (name) => fs.existsSync(path.join(files, name));
    const tell = (name, text = '') => {
      fs.writeFileSync(path.join(files, `${name}.tmp`), text);
      fs.renameSync(path.join(files, `${name}.tmp`), path.join(files, name));
    };
    // It runs, and has not reported how its job ended.
    const running = () => !exited && !has('stopped');
    const lastWords = () => output.trim().split('\n').slice(-3).join(' | ');
    return {
      running,
      lastWords,
      // Whether it holds a job by then: one it has accepted, and renews.
      async holdsWithin(ms) {
        await until(() => has('ready') || !running(), ms);
        return has('ready');
      },
      services: () => JSON.parse(fs.readFileSync(path.join(files, 'services'), 'utf8')),
      // The job's github.token: where the runner that evaluated the services took it
      // from. If the assignment has none, that is empty for them too.
      token: () => JSON.parse(fs.readFileSync(path.join(files, 'job'), 'utf8')).variables?.['system.github.token']?.value,
      // The runner's entry of the job's secret, as start.py reads it, with the task's archive.
      bootstrap: (archive) => gzipSync(JSON.stringify({
        job: fs.readFileSync(path.join(files, 'job'), 'utf8'), archive,
        ...Object.fromEntries(CONFIGURATION.map((f) => [f, fs.readFileSync(path.join(root, f), 'base64')])),
      })).toString('base64'),
      release: () => tell('release'),
      // Has the job reported failed on GitHub. A job no longer held can't be.
      async fail(message, ms) {
        if (!running()) return;
        tell('failed', message);
        await until(() => !running(), ms);
      },
      // Ends it at once, so that GitHub can't give it a job any more.
      async stop() {
        if (!exited) child.kill('SIGKILL');
        await closed;
      },
      async close() {
        if (has('ready')) {
          // The runner looks for `done` first, and would not report a failure.
          if (!has('failed')) tell('done');
          await until(() => exited, EXIT_MS);
        }
        await this.stop();
        fs.rmSync(root, { recursive: true, force: true });
      },
    };
  }

  // Creates the job stack and answers its outputs. A stack that fails is left
  // as it is: only the sweeper deletes job stacks.
  async function createJobStack(name, version, services, { overrides, tags }, remaining) {
    const body = JSON.stringify(jobTemplate(name, version, services, overrides, env));
    if (Buffer.byteLength(body) > TEMPLATE_LIMIT) {
      throw tooLarge(`${Buffer.byteLength(body)} bytes of at most 51,200 in its CloudFormation template`);
    }
    await quotingNone(cloudformation.createStack({
      // With the token, a call sent twice makes one stack and no error.
      StackName: name, ClientRequestToken: name, TemplateBody: body, OnFailure: 'DO_NOTHING',
      Tags: tags.filter((t) => STACK_TAGS.includes(t.key)).map((t) => ({ Key: t.key, Value: t.value })),
    }), services);
    for (;;) {
      const [stack] = (await quotingNone(cloudformation.describeStacks({ StackName: name }), services)).Stacks;
      if (stack.StackStatus === 'CREATE_COMPLETE') return Object.fromEntries(stack.Outputs.map((o) => [o.OutputKey, o.OutputValue]));
      if (stack.StackStatus !== 'CREATE_IN_PROGRESS') {
        // The first resource that failed; the others were cancelled for it.
        const failed = (await quotingNone(cloudformation.describeStackEvents({ StackName: name }), services)).StackEvents
          .filter((e) => e.ResourceStatus === 'CREATE_FAILED' && e.LogicalResourceId !== name).pop();
        const reason = (failed && failed.ResourceStatusReason) || stack.StackStatusReason || stack.StackStatus;
        // Only ECS knows how it counts a task definition, so its word is taken.
        const [, size] = /Actual length: '(\d+)'\. Max allowed length is '65536'/.exec(reason) || [];
        throw size ? tooLarge(`${size} bytes of at most 65,536 in its task definition`) : new Error(`the job stack ${name} failed: ${withoutValues(reason, services)}`);
      }
      if (remaining() < LAUNCH_MARGIN_MS) throw new Error(`the job stack ${name} took too long`);
      await sleep(STACK_MS);
    }
  }

  // The job as GitHub has it now. Once a job is accepted, reads that fail for half
  // a minute must not lose it.
  async function readThroughErrors(readJob, remaining) {
    for (let tries = 1; ; tries++) {
      try { return await readJob(); } catch (e) { if (tries === 10 || remaining() < LAUNCH_MARGIN_MS) throw e; }
      await sleep(GITHUB_MS);
    }
  }

  const died = (held) => new Error(`the patched runner stopped while it held the job: ${held.lastWords()}`);

  // Watches until the job's first step starts in the task. Its runner renews the
  // job before it starts a worker, so until then this one must. If this one dies,
  // the assignment still lasts for minutes, so only GitHub and the task tell how it
  // went. Answers how the handoff ended, or throws the reason if the job is still to
  // be failed.
  // ECS starts the task's runner once the services with a health check are healthy, for which
  // nothing in the task can fail the job. Until then this runner keeps its session
  // too, so that GitHub tells it of a cancellation. A runner that connects before
  // the session is released tries again 30 s later.
  async function takeover(held, task, services, { request, runnerId, readJob, remaining, callMs }) {
    const began = now();
    const checked = services.filter((s) => healthOf(s).check).map((s) => s.id);
    let released = false;
    // Those that ECS has not shown as healthy, by its last word.
    let waiting = checked;
    // Once seen it stays so, and the task's runner never starts.
    let unopened;
    const release = () => {
      if (released || waiting.length) return;
      held.release();
      released = true;
    };
    release();
    while (remaining() > WATCH_MARGIN_MS) {
      // The task is read first: a job with no step after its task's end gets none.
      const shown = await ecs.describeTasks({ cluster: request.cluster, tasks: [task] }, callMs()).then((r) => (r.tasks && r.tasks[0]) || undefined, () => undefined);
      const end = endOf(shown, checked, services);
      const health = checkedIn(shown, checked);
      if (health.length) waiting = health.filter((c) => c.healthStatus !== 'HEALTHY').map((c) => c.name);
      // ECS shows a service's health up to 10 s late, but not that it started the
      // runner, for which all of them were healthy.
      if (shown && (shown.containers || []).some((c) => c.name === RUNNER && c.lastStatus === 'RUNNING')) waiting = [];
      release();
      unopened ||= notOpened(shown, services);
      const unhealthy = health.filter((c) => c.healthStatus === 'UNHEALTHY').map((c) => c.name);
      const job = await readJob().catch(() => null);
      if (cancelled(job)) return { handoff: 'cancelled' };
      if (started(job) && job.runner_id === runnerId) return { handoff: 'taken over' };
      if (completed(job)) throw new Error(`GitHub ended the job before its first step, as ${job.conclusion}`);
      // Nothing closed its session, so the task's runner could not connect.
      if (!released && !held.running()) throw died(held);
      // The services that wait for them never start, but ECS may keep the task for the others.
      if (unopened && job !== null) throw new Error(unopened);
      if (end && job !== null) throw new Error(`The job's task ended before its first step: ${end}`);
      if (unhealthy.length && job !== null) throw new Error(`The ${plural(unhealthy, 'is unhealthy: its', 'are unhealthy: their')} --health-cmd kept failing.`);
      await sleep(GITHUB_MS);
    }
    // GitHub could not be read since.
    if (unopened) throw new Error(unopened);
    if (!released) throw new Error(`The ${plural(waiting, 'was', 'were')} still not healthy ${Math.round((now() - began) / 1000)} s after the job's task was started, and a CI runner can't wait longer.`);
    // Its task may still take it over, as long as the assignment lasts.
    return { handoff: 'not seen', why: 'no step had started when the launcher\'s time ran out' };
  }

  // Stops the task of a job that ended before it took the job over: its services, or
  // its wait for them, would go on. Answers why, if it can't: the sweeper stops the
  // task then, 2 hours after its start.
  async function stop(task, { request, callMs }) {
    try {
      await ecs.stopTask({ cluster: request.cluster, task, reason: 'ci-runner launcher: the job ended before its first step' }, callMs());
      return {};
    } catch (e) {
      return { unstopped: String(e.message || e) };
    }
  }

  // The job as GitHub has it once `state` holds, or as last read after 3 looks:
  // GitHub may take a moment to show a change. Nothing if it can't be read.
  async function readUntil(readJob, state, remaining) {
    let job;
    for (let tries = 1; ; tries++) {
      job = (await readJob().catch(() => undefined)) || job;
      if ((job && state(job)) || tries === 3 || remaining() < REPORTED_MARGIN_MS) return job;
      await sleep(GITHUB_MS);
    }
  }

  // Ends a held job that can't go on: fails it on GitHub with the reason, unless
  // it was cancelled or its first step has started after all. The reason is
  // `unreported` unless GitHub shows the job as ended once it was told.
  async function giveUp(held, why, { runnerId, readJob, remaining }) {
    // If the patched runner has stopped, it may have just reported a cancellation.
    let job = held.running() ? await readJob().catch(() => undefined) : await readUntil(readJob, completed, remaining);
    // GitHub never moves an accepted job, so if ours is another runner's, ended
    // with none, or is still queued after a while, then this runner holds a job
    // without a job label: a swap.
    const elsewhere = (j) => Boolean(j && j.runner_id !== runnerId && (j.runner_id || completed(j)));
    let swapped = elsewhere(job);
    if (!swapped && cancelled(job)) return { handoff: 'cancelled' };
    if (!swapped && started(job)) return { handoff: 'taken over' };
    const told = held.running() && (swapped || !completed(job));
    if (told) {
      await held.fail(swapped ? SWAPPED : why, Math.max(EXIT_MS, Math.min(REPORT_MS, remaining() - REPORTED_MARGIN_MS))).catch(() => {});
      // It may have been reporting a cancellation already, so what GitHub says counts.
      if (!swapped) job = await readUntil(readJob, completed, remaining);
    }
    swapped ||= elsewhere(job) || Boolean(job && job.status === 'queued' && job.runner_id !== runnerId);
    if (swapped) return { failure: 'GitHub gave the runner another job', unassigned: true };
    if (cancelled(job)) return { handoff: 'cancelled' };
    return { handoff: 'failed', why, ...(!(told && completed(job)) && { unreported: true }) };
  }

  // Waits for the runner to hold a job. `given` is whether it does, or GitHub
  // shows ours as given to it all the same: that one never queues again, so it
  // must end as a failed one, with the reason `why` it isn't held. Without
  // `given`, `why` says what went wrong, and `unassigned` that GitHub gave none.
  async function waitForJob(held, latest, runnerId) {
    // Whatever its status: one cancelled since keeps the runner's id.
    const isGiven = (job) => Boolean(job && job.runner_id === runnerId);
    if (await held.holdsWithin(ACCEPT_MS)) return { given: true };
    let given = false;
    if (held.running()) {
      // A job that arrives just as the wait ends is seen on GitHub, and waited
      // for, or has arrived by the time GitHub has answered.
      given = isGiven(await latest().catch(() => undefined));
      if (await held.holdsWithin(given ? REPORT_MS : 0)) return { given: true };
    }
    const crash = held.running() ? undefined : `the patched runner stopped before it held the job: ${held.lastWords()}`;
    const notHeld = { given: true, why: crash || 'the patched runner did not take the job GitHub gave it' };
    if (given) return notHeld;
    const notGiven = { given: false, why: crash || `GitHub gave the runner no job in ${ACCEPT_MS / 1000} s`, unassigned: !crash };
    // Only a runner that is stopped can't be given the job any more.
    await held.stop();
    try {
      return isGiven(await latest()) ? notHeld : notGiven;
    } catch (e) {
      return { given: false, why: `${notGiven.why}, and GitHub doesn't say whether it has one: ${e.message}` };
    }
  }

  // Launches one service job of `repo`: { name, runnerId, jitConfig } is its registration,
  // `arch` its architecture, `request` the RunTask of its task but for the task
  // definition, `readJob(ms)` reads the job from GitHub within that time and
  // `remaining` tells the milliseconds the launcher has left. Answers { handoff, why, task, version }
  // for a job that was accepted: it never queues again, and if it failed, that is
  // already reported on GitHub, unless it is `unreported`. Otherwise answers
  // { failure }, with `unassigned` for a job that wasn't given to this runner.
  return async function launchServiceJob(launch) {
    const { repo, name, runnerId, jitConfig, arch, request, remaining } = launch;
    const callMs = () => Math.max(LAST_CALL_MS, Math.min(CALL_MS, remaining() - WATCH_MARGIN_MS));
    const readJob = () => launch.readJob(callMs());
    // The launch, whose calls to GitHub and ECS end in time.
    const timed = { ...launch, readJob, callMs };
    let held;
    let given = false;
    let version;
    let task;
    const ended = async (outcome) => ({
      ...outcome, ...(task && !['taken over', 'not seen'].includes(outcome.handoff) && await stop(task, timed)), task, version,
    });
    try {
      const runner = await patchedRunner(repo);
      version = runner.version;
      held = start(runner.dir, jitConfig);
      const ours = (j) => Boolean(j && j.status === 'in_progress' && j.runner_id === runnerId);
      // The job, after a moment if GitHub doesn't show it with this runner yet.
      const latest = async () => {
        const j = await readThroughErrors(readJob, remaining);
        return ours(j) || completed(j) ? j : readUntil(readJob, ours, remaining);
      };
      const wait = await waitForJob(held, latest, runnerId);
      given = wait.given;
      if (!given) return { failure: wait.why, unassigned: wait.unassigned };
      if (wait.why) throw new Error(wait.why);

      const report = held.services();
      const refused = refusal(report, arch, held.token());
      if (refused) throw new Error(refused);
      const secret = secretOf(held.bootstrap(await s3.link(`versions/${version}/task.tar.gz`, LINK_SECONDS)), report.services);

      // <stack>-job-<stamp>-<job id>, from the runner's <stack>-<stamp>-<job id>.
      const stackName = `${env.STACK_NAME}-job${name.slice(env.STACK_NAME.length)}`;
      const stack = await createJobStack(stackName, version, report.services, request, remaining);
      await jobSecret.put({ SecretId: stack.Secret, SecretString: secret });

      // A job cancelled or lost meanwhile gets no task.
      const job = await latest();
      if (!held.running()) throw died(held);
      if (!ours(job)) throw new Error(job && !completed(job) ? SWAPPED : 'GitHub no longer has the job in progress');
      if (remaining() < LAUNCH_MARGIN_MS) throw new Error('no time left to start the task');
      task = startedTask(await quotingNone(ecs.runTask({ ...request, taskDefinition: stack.TaskDefinition, startedBy: stackName }), report.services), report.services);
      return await ended(await takeover(held, task, report.services, timed));
    } catch (e) {
      const why = String(e.message || e);
      return given ? await ended(await giveUp(held, why, timed)) : { failure: why };
    } finally {
      if (held) await held.close().catch(() => {});
    }
  };
}

module.exports = { createServices, startedTask };
