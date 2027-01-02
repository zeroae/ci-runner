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
const { volumeLaunch } = require('./volumes.js');
const { unpack } = require('./unpack.js');

// The runner's container in the task. The launcher's RunTask overrides it by name.
const RUNNER = 'runner';
const MARKER = 'zeroae/volume:v1';
const WORKSPACE = 'workspace';
// Allow protocol 1 only for the immutable build proved in Spec #121
// (565089e). Never infer it from missing fields in a listener report.
const DISK_ONLY_VERSION = '2.339.1-9ef516219aa2';
// handoff/start.py exits with EX_CONFIG only when preparing the workspace fails.
const WORKSPACE_ERROR = 78;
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
// The file proving the listener has the job can precede the App's view of it.
const ASSIGNMENT_MS = 30e3;
// How long the patched runner may take to report a failed job, and to exit.
const REPORT_MS = 30e3;
const EXIT_MS = 5e3;
// How long a job waits out a lack of capacity: from the first request for its task to
// the last new one, and between two. An attempt already made may still get its capacity
// then, or its answer from ECS, for a while after it was made: Fargate takes 13 to 21 s
// to place a task when it has the capacity.
const SHORTAGE_MS = 300e3;
const ATTEMPT_MS = 15e3;
const LATE_MS = 60e3;
// How long the services have to become healthy, once their task has its capacity.
const SERVICES_MS = 360e3;
// The launcher's time left below which no task is started, so that it can still
// report the job failed, and below which it stops watching for the takeover.
const LAUNCH_MARGIN_MS = 90e3;
const WATCH_MARGIN_MS = 65e3;
// What a call to GitHub or ECS may take: 30 s, but 5 s once more would eat into the
// margin above. So the job is still failed, and its task stopped, if every call hangs:
// the last look begins with 65 s left and ends with 52 (5 + 5, and 3 of waiting), a
// read and the report leave 25, and a read, the search for a task that may have been
// started, the stop and the runner's exit leave 5. The launcher then gives up the job's
// place in line, which takes 3 at most.
const CALL_MS = 30e3;
const LAST_CALL_MS = 5e3;
// What reporting a job failed leaves for reading what GitHub made of it.
const REPORTED_MARGIN_MS = 25e3;
// The signed link to the task's archive is used as soon as the task's runner starts,
// once the services are healthy. One serves every attempt: it is signed in the launcher's
// own run and for as long as that may take, so its time can't run out while the launcher
// waits for the task. It also ends with the credentials that sign it. The SDK takes those
// from the launcher's environment, which nothing is known to change during a run, so a
// later link would last no longer.
const LINK_SECONDS = 15 * 60;

// What differs between a job's architectures, by its label: ECS's name for it, and the
// part of a version that its task runs.
const ARCHES = {
  x64: { cpu: 'X86_64', archive: 'task.tar.gz' },
  arm64: { cpu: 'ARM64', archive: 'task-arm64.tar.gz' },
};

// The tags a job stack takes from its task's: they name the main stack, and the
// job and runner that the task carries too.
const STACK_TAGS = ['ci-runner:stack', 'ci-runner:runner', 'ci-runner:repo', 'ci-runner:job-id', 'ci-runner:run-id'];

// The runner container's start. The container's first process turns into the
// start script, and that into the runner, so nothing keeps the secret in an
// environment a step can read in /proc. That is why the image's wrapper
// (ci-runner-idle-exit) runs only on the side, without the secret, to cap
// cargo's jobs, and why the task has no init process.
const startCommand = (marker) => [
  'cd /home/runner',
  'env -u WORKER_BOOTSTRAP /usr/local/bin/ci-runner-idle-exit true',
  'url=$(printf %s "$WORKER_BOOTSTRAP" | base64 -d | gunzip | jq -r .archive)',
  'rm -rf bin externals',
  // The signed link also contains a session token. Feed curl its config
  // on stdin. Check the archive ahead of start.py, since a restore-only
  // version would accept the workspace and ignore the save instruction.
  ...(marker ? [
    'curl -fsSL --retry 3 --config - <<<"url = $url" | tar -xzf -',
    'if [[ ! -r handoff/save.js ]]; then',
    '  printf %s "$WORKER_BOOTSTRAP" | base64 -d | gunzip | jq -e ".workspace.save == null" >/dev/null || exit 78',
    'fi',
  ] : ['curl -fsSL --retry 3 "$url" | tar -xzf -']),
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

// The worker checks the whole declaration in order. Only the sidecars need
// containers, ordinary service volumes, secrets or a health check.
function layoutOf({ services: declaration, container, error }) {
  const services = declaration.filter((s) => s.image !== MARKER);
  const marker = declaration.find((s) => s.image === MARKER);
  const { SIZE = '50' } = marker?.env || {};
  return { container, error, declaration, services, marker, sizeInGiB: marker && countOf(SIZE) };
}

// The workspace path comes from the patched listener's github.workspace. A version
// that omits it also lacks the task-side checks, so never guess a path for it.
function markerProblem({ id, image, ports, settings, env: values = {}, workspaceVersion, workspace, oidc, ...other }, repo, sizeInGiB, limit, diskOnly) {
  const name = repo.split('/')[1];
  const incompatible = diskOnly ? workspaceVersion !== undefined || oidc !== undefined : workspaceVersion !== 2;
  if (incompatible || !/^[\w.-]+$/.test(name) || name === '.' || name === '..' || workspace !== `/home/runner/_work/${name}/${name}`) {
    return 'The patched runner did not report the expected workspace. Check that the launcher and patched runner both support workspace disks.';
  }
  // Runner housekeeping owns these paths under _work. The image keeps the tool cache under /opt.
  if (['_temp', '_actions', '_update', '_PipelineMapping'].includes(name)) {
    return 'The repository name is reserved by the runner under _work. Remove the volume marker or rename the repository.';
  }
  if (!/^[A-Za-z_][\w-]*$/.test(id)) return 'The volume marker has an invalid name.';
  const field = settings[0] || (ports.length && 'ports') || Object.keys(other)[0];
  if (field) return `The volume marker does not support ${field}.`;
  const extra = Object.keys(values).find((key) => !['SAVE', 'SIZE'].includes(key));
  if (extra !== undefined) return `The volume marker does not support env${/^[\w.-]+$/.test(extra) ? '.' + extra : ' with this variable name'}.`;
  if (diskOnly && values.SAVE !== 'false') return "This patched runner needs explicit SAVE: 'false' on the volume marker. It supports only a fresh workspace.";
  if (!['true', 'false', undefined].includes(values.SAVE)) return 'Set SAVE to true or false on the volume marker.';
  // A restore-only v2 listener would pair us with a task that cannot save.
  if (values.SAVE !== 'false' && typeof oidc !== 'boolean') {
    return 'This patched runner does not support saving a workspace. Ask the CI runner operator to update it.';
  }
  if (!(sizeInGiB >= 1 && sizeInGiB <= Number(limit))) return `The volume marker needs SIZE in whole GiB from 1 to ${limit}.`;
}

// Why the job can't run with its services in one Fargate task, or nothing: the
// message it is failed with, which names services and settings, never a value.
// What passes here goes into a CloudFormation template, which would resolve a
// {{resolve:...}} in it with the launcher's rights: so ids, images, ports and the
// names of variables and volumes must be made of the characters such names have, and
// options:, command:, entrypoint: and the paths of volumes must not have one.
function refusal({ container, error, declaration, services, marker, sizeInGiB }, token, env, repo, diskOnly) {
  // GitHub's own words, with the job's secrets masked.
  if (error) return `GitHub could not evaluate this job's services: ${error}`;
  // First, since the messages below show names.
  const exposed = exposure(declaration, token);
  if (exposed) return exposed;
  if (marker) {
    if (declaration.length - services.length > 1) return 'Use only one volume marker per job.';
    const problem = markerProblem(marker, repo, sizeInGiB, env.WORKSPACE_MAX_GIB, diskOnly);
    if (problem) return problem;
  }
  const why = () => {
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

// Why a job can't run on a version that has nothing for its architecture. Only whoever
// holds the stack can change the version.
const noArchive = (arch, version) => `This service job can't run on ${arch} now: the CI runners use version ${version} of the patched runner, which was made without ${arch}. Nothing is wrong with the workflow, so don't change it. Re-run the job once whoever runs the CI runners has moved them to a version with ${arch}.`;

// Why RunTask started no task, in ECS's words.
const refusalsIn = ({ failures }) => [...new Set((failures || []).map((f) => `${f.reason}${f.detail ? `: ${f.detail}` : ''}`))].join('; ') || 'no failure given';

// The ARN of the task that RunTask started, or its reasons for none, thrown.
function startedTask(answer) {
  if (answer.tasks && answer.tasks[0]) return answer.tasks[0].taskArn;
  throw new Error(`no task launched: ${refusalsIn(answer)}`);
}

// A task's containers that the runner waits for: `checked` names the services with
// a health check.
const checkedIn = (task, checked) => ((task && task.containers) || []).filter((c) => checked.includes(c.name));

// How a container ends that was told to: by one of these signals.
const BY_SIGNAL = [137, 143];

// Why the volumes could not be opened, or nothing. If the task is ending, one that was
// stopped with it, or has no image, as the runner then, leaves the reason to the task.
function notOpened(task, about) {
  const { reason, exitCode } = ((task && task.containers) || []).find((c) => c.name === OPENER) || {};
  const ending = task && (task.desiredStatus === 'STOPPED' || task.stopCode);
  const withTask = reason ? reason.startsWith('CannotPull') || isOfTask(reason) : BY_SIGNAL.includes(exitCode);
  if (!(reason || exitCode) || (ending && withTask)) return undefined;
  return `The volumes of this job's services could not be made writable, so its steps didn't run: ${reason ? ecsReason(reason, about) : `${OPENER} ended with code ${exitCode}`}`;
}

// Said of a service's image where that may be why it failed, and nothing shows it.
const MAY_LACK = 'may have no arm64 version';

// What a service that ECS can't start is told with, in place of ECS's reason, which
// quotes its settings; nothing for one that started, or that sets none, unless its image
// may be why.
const START_SETTINGS = ['entrypoint', 'command', 'volumes'];
const START_ERRORS = /no such file or directory|permission denied|executable file not found in \$PATH|exec format error|not a directory|is a directory|read-only file system/g;
function unstartable({ name, reason = '' }, { arch, services }) {
  const service = services.find(({ id }) => id === name) || {};
  const settings = START_SETTINGS.filter((s) => service[s]?.length);
  if (!reason.startsWith('CannotStartContainerError')) return undefined;
  const error = (reason.match(START_ERRORS) || []).pop();
  // On arm64 this is how a program built for x64 ends, before any setting is to blame.
  if (arch === 'arm64' && error === 'exec format error') {
    return `the service ${name} could not be started (${error}): its image, ${service.image}, ${MAY_LACK}${settings.length ? `. If it has one, check its ${settings.join(' and ')}` : ''}`;
  }
  if (!settings.length) return undefined;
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

// ECS can quote SIZE with units, after the field name or as "Value '…'
// at 'volumeConfigurations.1.managedEBSVolume.sizeInGiB'". Even the field
// index may be the same number.
function ecsReason(reason, { services, sizeInGiB }) {
  // Redacting a number inside a service setting first could leave the
  // rest of the setting visible.
  const text = withoutValues(reason, services);
  if (!sizeInGiB || isOfPull(reason)) return text;
  return text.replace(/\b\d+(?=\b|Gi?B\b)/gi, (n, at) => {
    if (n !== String(sizeInGiB)) return n;
    const after = text.slice(at + n.length);
    if (/^['"]?\s*Gi?B\b/i.test(after)) return '[SIZE]';
    if (/^['")\]]?\s+(?:at|for parameter)\s+\S*\bsize(?:InGiB)?\b/i.test(after)) return '[SIZE]';
    if (/^['")]\s+for (?:parameter volumeSize|sizeInGiB)\b/i.test(after)) return '[SIZE]';
    const before = text.slice(0, at);
    if (after.startsWith(')') && /\bvolume size \($/i.test(before)) return '[SIZE]';
    return /\bsize(?:InGiB)?(?:\s+(?:of|is))?[\s:='"]+$/i.test(before) ? '[SIZE]' : n;
  });
}

// What a call to AWS answers, or its error, without the values that it quotes.
const quotingNone = (call, services) => call.catch((e) => { throw new Error(withoutValues(String(e.message || e), services)); });

// The kinds of reason that AWS gives, by its words: the one place that tells them
// apart. Any other reason is `other`. AWS documents its words neither for a lack of
// capacity nor for the account's limit: these are the ones known.
const KINDS = [
  // The image is there, but not for the task's architecture: measured in #95.
  ['platform', /^CannotPullContainerError.*does not contain descriptor matching platform/s],
  ['image', /^CannotPullContainerError/],
  ['start', /^Cannot(?:Start|Create)ContainerError/],
  ['capacity', /^(?:\w+: )?Capacity is unavailable/i],
  ['limit', /^(?:\w+: )?You.ve reached the limit on the number of /i],
];
const kindOf = (reason) => (KINDS.find(([, words]) => words.test(reason)) || ['other'])[0];
// The kinds of a failed pull.
const isOfPull = (reason) => ['image', 'platform'].includes(kindOf(reason));
// The kinds that are about the whole task, also where ECS gives one for a container.
const isOfTask = (reason) => ['capacity', 'limit'].includes(kindOf(reason));
// AWS's reason, with a word on what it means where it could be taken for a shortage.
const explained = (reason, text = reason) => (kindOf(reason) === 'limit' ? `${text} (this is the AWS account's own limit, not a lack of capacity: re-run the job later, or have the limit raised)` : text);

// Whether ECS has had a machine for the task. ECS documents PENDING as waiting for one,
// but Fargate shows a task as PENDING until all its containers have started, and shows
// that it pulls their images only once the pull is over. Its network interface is attached
// before that, to the machine. Of the reasons that ECS gives for a container, only these
// need a machine. The notifier has a copy.
const hadMachine = (task) => Boolean(task.pullStartedAt) || ['ACTIVATING', 'RUNNING'].includes(task.lastStatus)
  || (task.attachments || []).some((a) => a.type === 'ElasticNetworkInterface' && a.status === 'ATTACHED')
  || (task.containers || []).some((c) => c.lastStatus === 'RUNNING' || Number.isInteger(c.exitCode) || /^Cannot(?:Pull|Create|Start)ContainerError/.test(c.reason));
// The reason of a task that ECS stops because there is no capacity for it, or nothing.
// It is one that never had a machine: AWS gives SpotInterruption for a reclaim too. The
// task may say only that it failed to start, and a container why.
function lackOf(task) {
  const { stopCode, stoppedReason, containers = [] } = task;
  const reasons = [stoppedReason, ...containers.map((c) => c.reason)];
  return reasons.find((reason) => kindOf(reason) === 'capacity') || (stopCode === 'SpotInterruption' ? stoppedReason || stopCode : undefined);
}

// What a job is failed with when capacity didn't come back: `capacity` is its label, and
// `other` the other Fargate one's, if the job fits there. `ending` is what went
// wrong last, if that wasn't a lack of capacity.
const noCapacity = ({ capacity, other }, tries, ms, ending) => new Error(`AWS had no ${capacity} capacity for this job: its CI runner asked for it ${tries === 1 ? 'once' : `${tries} times`} in ${Math.round(ms / 1000)} s. ${ending ? `What went wrong last: ${ending.replace(/\.$/, '')}. ` : ''}${other
  ? `Re-run it later, or with ${other} in its runs-on, which has capacity of its own.` : 'Re-run it later.'}`);

// What an error of RunTask says of the task. AWS answers with a 4xx when it did nothing,
// a throttled request included. After a 5xx, or no answer in time, the task may have
// been started: ECS's docs say to repeat the request with its token. So may it after two
// 4xx: ConflictException is about a task that the token already has, and
// RequestAbortedException is a request cut off before its answer.
const UNSURE = ['ConflictException', 'RequestAbortedException', 'RequestTimeoutException', 'RequestTimeout'];
const isThrottle = ({ name, $metadata }) => $metadata?.httpStatusCode === 429 || /Throttl|TooManyRequests|RequestLimitExceeded/.test(name);
const isRefusal = ({ name, $metadata }) => $metadata?.httpStatusCode >= 400 && $metadata.httpStatusCode < 500 && !UNSURE.includes(name);

// What is said of an image with no arm64 version, which is that of one of these services:
// ECS may not say which. For an arm64 job only: on x64, AWS's own words stay.
const INSTEAD = 'Use another image, or x64 instead of arm64 in runs-on.';
const noVersionIn = (services, cut) => (services.length === 1
  ? `the image of the service ${services[0].id}, ${cut(services[0].image)}, has no arm64 version. ${INSTEAD}`
  : `the image of one of its services has no arm64 version, and AWS doesn't say which: ${services.map(({ id, image }) => `${id} (${cut(image)})`).join(', ')}. ${INSTEAD}`);
const lacksArm64 = (reason, arch) => arch === 'arm64' && kindOf(reason) === 'platform';

// What is said of a service that exited, wherever it is said. On arm64 its image may be
// why: one built for x64 only is started all the same, and its program then ends at once.
// The code doesn't tell: that one is 255, which any program may end with (#95), and a script
// in the image may give another error. But a program that ended with 0 did run, and one that
// a signal ended ran or was stopped by ECS. So nothing is said of the image then, nor where
// ECS gives a reason, or has shown the service as healthy.
const exitOf = ({ name, exitCode, reason, healthStatus }, arch) => `${name} exited with code ${exitCode}${
  arch === 'arm64' && ![0, ...BY_SIGNAL].includes(exitCode) && !reason && healthStatus !== 'HEALTHY' ? ` (its image ${MAY_LACK})` : ''}`;

// How a service failed, as ECS shows its container, or nothing: { name, kind, say, ran,
// blamed }. `kind` is the kind of ECS's reason, or without one `exit` or `unhealthy`.
// `say(cut)` tells it, with AWS's text as `cut` leaves it; a reason about the whole task
// is none of the service's. One that isn't `blamed` has no
// health check and exited, which by itself never fails the job: it may be a one-off
// that prepares files. So it is only told of if ECS gives a reason.
function failureOf(c, about) {
  const { arch, checked, services } = about;
  const exited = Number.isInteger(c.exitCode);
  const blamed = checked.includes(c.name) || !exited;
  const own = c.reason && !isOfTask(c.reason) ? c.reason : '';
  const kind = own ? kindOf(own) : exited ? 'exit' : 'unhealthy';
  if (!own && !(exited ? blamed : c.healthStatus === 'UNHEALTHY')) return undefined;
  const reason = ecsReason(own, about);
  // Any other kind, one that KINDS gets later too, is told in ECS's words.
  const other = (cut) => (exited ? `${exitOf(c, arch)} (${cut(reason)})${blamed ? '' : ', which by itself doesn\'t fail the job'}` : `${c.name}: ${cut(reason)}`);
  const say = {
    platform: (cut) => (lacksArm64(own, arch) ? noVersionIn(services.filter(({ id }) => id === c.name), cut) : say.image(cut)),
    image: (cut) => `the image of the service ${c.name} could not be pulled: ${cut(reason)}`,
    start: (cut) => unstartable(c, { arch, services }) || `${c.name}: ${cut(reason)}`,
    exit: () => exitOf(c, arch),
    unhealthy: () => `${c.name} is unhealthy: its --health-cmd kept failing`,
  };
  return { name: c.name, kind, say: say[kind] || other, blamed, ran: !['platform', 'image', 'start'].includes(kind) && hasRun(c) };
}
// Whether a container is known to have run, and so has a log. ECS may show its health
// before it shows it as RUNNING. A health check runs inside the container, so either
// result of one proves it; UNKNOWN is also what one that never started has.
const hasRun = (c) => Number.isInteger(c.exitCode) || c.lastStatus === 'RUNNING' || ['HEALTHY', 'UNHEALTHY'].includes(c.healthStatus);
// Those of a task's services, the ones that are blamed first.
function failuresIn(task, about) {
  const all = ((task && task.containers) || []).filter((c) => about.services.some(({ id }) => id === c.name))
    .map((c) => failureOf(c, about)).filter(Boolean);
  return [...all.filter((f) => f.blamed), ...all.filter((f) => !f.blamed)];
}

// Where a service's own log is, a stream that the awslogs driver names, and where that
// opens in the CloudWatch console, which reads a name encoded twice, with $ for %.
const LOG_PREFIX = 'runner';
const streamOf = (id, task) => `${LOG_PREFIX}/${id}/${task.split('/').pop()}`;
function logLink(id, { group, task }) {
  const region = task.split(':')[3];
  const [g, stream] = [group, streamOf(id, task)].map((name) => encodeURIComponent(encodeURIComponent(name)).replaceAll('%', '$'));
  return `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#logsV2:log-groups/log-group/${g}/log-events/${stream}`;
}

// The message for a job that didn't start: what happened, which `what(cut)` tells, and
// each service that failed on a line of its own. A link ends its line, so that nothing
// after it is taken for a part of it.
// GitHub's worker cuts a message off after 4,096 characters, since a longer one can't
// become an annotation on the job's page (actions/runner 2.339.1, ExecutionContext.cs,
// _maxIssueMessageLength). The patched runner's listener sends ours as it is, so it is
// kept within that here: AWS's reasons lose their middle, as an end like "not found"
// says the most, and only names far longer than usual cost the links.
const MESSAGE_LIMIT = 4096;
function messageOf(what, failures, where) {
  let message;
  for (const [most, links] of [[Infinity, true], [1000, true], [500, true], [250, true], [120, true], [60, true], [60, false]]) {
    const cut = (text) => (text.length <= most ? text : `${text.slice(0, most / 2)} ... ${text.slice(-most / 2)}`);
    message = [
      what(cut),
      ...failures.map((f) => `${f.say(cut)}${f.ran && links ? `. Its log: ${logLink(f.name, where)}` : ''}`),
      ...(links ? [] : [`Their logs are in ${where.group}, each in the stream ${streamOf('<service>', where.task)}.`]),
    ].join('\n');
    if (message.length <= MESSAGE_LIMIT) break;
  }
  return message;
}

// An image as the registry's errors name it, in full and by its repository's path alone,
// where Docker Hub's short names are written out.
function imageOf(image) {
  const [, path, version = ':latest'] = /^(.*?)((?::[^:/@]+)?(?:@.+)?)$/.exec(image).map((part) => part || undefined);
  const parts = path.split('/');
  const registry = parts.length > 1 && /[.:]/.test(parts[0]) ? parts.shift() : 'docker.io';
  const repository = [...(registry === 'docker.io' && parts.length === 1 ? ['library'] : []), ...parts].join('/');
  return { whole: `${registry}/${repository}${version}`, repository: `/${repository}` };
}

// The task, with the reason that an image couldn't be pulled at each container with that
// image: Fargate gives it for the task alone. An error may name the image in full, or only
// its repository (a rate limit), or not at all (an image for another platform). ECS shows a
// digest of each image that was pulled, but also of one for another platform: that of its
// list. Where that leaves a doubt, the reason says "maybe", as `maybe` tells.
function withPullReason(task, services) {
  const { stoppedReason: reason, containers = [] } = task;
  if (!isOfPull(reason) || containers.some((c) => isOfPull(c.reason))) return task;
  const names = (text, ends) => new RegExp(`(?:(?<![\\w.-])|(?=/))${text.replace(/[^\w]/g, '\\$&')}(?![${ends}])`).test(reason);
  const suspects = containers.filter((c) => c.image && (!c.imageDigest || kindOf(reason) === 'platform')).map((c) => ({ ...c, ...imageOf(c.image) }));
  // A name goes on after an @, with a digest; a repository's has ended there.
  const inFull = suspects.filter((c) => names(c.whole, '\\w.@-'));
  const known = inFull.length ? inFull : suspects.filter((c) => names(c.repository, '\\w.-'));
  if (inFull.length || known.length === 1) {
    return { ...task, containers: containers.map((c) => (known.some(({ name }) => name === c.name) ? { ...c, reason } : c)) };
  }
  const maybe = (known.length ? known : suspects).map((c) => c.name).filter((name) => services.some(({ id }) => id === name));
  if (!maybe.length) return task;
  return { ...task, maybe: true, stoppedReason: `${reason} (maybe the image of ${maybe.length > 1 ? 'one of the services' : 'the service'} ${maybe.join(', ')})` };
}

// Whether a service's image can't be pulled and another service's wasn't pulled either.
// AWS tells of only one image, so the other may be wrong too, or ECS had not come to it.
// A reason that no container has is either told with a "maybe", of the services whose image
// it may be, or not about a service's image. Two services may spell one image differently.
function othersUnpulled({ containers = [], maybe = false }, services) {
  const own = containers.filter((c) => services.some(({ id }) => id === c.name));
  const told = containers.filter((c) => isOfPull(c.reason));
  const unpulled = new Set(own.filter((c) => !c.imageDigest).map((c) => imageOf(c.image).whole));
  if (!told.length) return maybe && unpulled.size > 1;
  told.forEach((c) => unpulled.delete(imageOf(c.image).whole));
  return own.some((c) => told.includes(c)) && unpulled.size > 0;
}

// Why a task that has ended did, as the message for its job, or nothing for one that
// may still run the job. One told to stop may: its runner has not ended yet.
function endOf(ended, about) {
  if (!ended || !(ended.stopCode === 'TaskFailedToStart' || ['DEPROVISIONING', 'STOPPED'].includes(ended.lastStatus))) return undefined;
  const { arch, services, sizeInGiB } = about;
  const task = withPullReason(ended, services);
  const containers = task.containers || [];
  const failures = failuresIn(task, about);
  const reasons = failures.filter((f) => f.kind !== 'exit');
  const others = containers.filter((c) => c.reason && !isOfTask(c.reason) && !services.some(({ id }) => id === c.name));
  // The task repeats the reason of the container it failed for, not always all of it. A
  // service's is told with its name instead.
  const { stoppedReason } = task;
  const repeats = (c) => c.reason && stoppedReason && !others.includes(c)
    && (c.reason.includes(stoppedReason) || (unstartable(c, about) && stoppedReason.includes(c.reason)));
  // One about the whole task is told once, wherever ECS gives it, and in full if one of
  // them is cut off.
  const [ofTask] = [stoppedReason, ...containers.map((c) => c.reason)].filter(isOfTask).sort((a, b) => b.length - a.length);
  const ownReason = isOfTask(stoppedReason) || containers.some(repeats) ? '' : stoppedReason || task.stopCode || 'no reason given';

  // For an image with no arm64 version, unless it can only be the runner's.
  const noVersion = services.length > 0 && lacksArm64(ownReason, arch) && !others.some((c) => lacksArm64(c.reason, arch));
  // Its message lists each service whose image it may be, unless a container has the reason.
  const listed = noVersion && !failures.some((f) => f.kind === 'platform');
  const own = (cut) => {
    if (!noVersion) return cut(ecsReason(ownReason, about));
    return listed ? noVersionIn(services, cut) : '';
  };

  // ECS ends a task that it can't start the runner in, for a service it waited for
  // stopped, and says neither that nor which: by then it has stopped them all. A
  // service may answer that with any exit code, so an error doesn't point to one. Only
  // a service that was healthy and ended by a signal was surely stopped by ECS: one
  // that ran out of memory has a reason. All the others are named.
  let exits = task.stopCode === 'TaskFailedToStart' ? failures.filter((f) => f.kind === 'exit') : [];
  const shown = ({ name }) => containers.find((c) => c.name === name);
  const bySignal = (f) => BY_SIGNAL.includes(shown(f).exitCode);
  let stopped = '';
  if (ofTask || noVersion || others.length || reasons.some((f) => f.blamed)) {
    // Something else ended it. Only an error may be a failure of the service's own.
    exits = exits.filter((f) => shown(f).exitCode !== 0 && !bySignal(f))
      .map((f) => ({ ...f, say: (cut) => `${f.say(cut)}, maybe only because the task ended` }));
  } else if (exits.length) {
    const named = exits.filter((f) => !(shown(f).healthStatus === 'HEALTHY' && bySignal(f)));
    if (named.length) exits = named;
    stopped = `${exits.length > 1 ? 'one of the services' : `the service ${exits[0].name}`} stopped while the job waited for its services to be healthy:`;
  }
  const { exitCode } = shown({ name: RUNNER }) || {};
  const setupFailure = about.restoring
    ? 'restored workspace setup failed. Check the task log for unsafe or unreadable paths, filesystem size and mount errors. For unsafe contents, change the marker service ID to start a fresh history.'
    : 'workspace setup failed. Ask the CI runner operator to check the disk mount and ownership, then verify that the launcher and patched runner versions are compatible.';
  const what = (cut) => [
    own(cut),
    ofTask && explained(ofTask, cut(ecsReason(ofTask, about))),
    ...reasons.filter((f) => !f.ran).map((f) => f.say(cut)),
    !listed && othersUnpulled(task, services) && 'other images weren\'t pulled either and may be wrong too',
    ...others.filter((c) => !ownReason.includes(c.reason)).map((c) => `${c.name}: ${cut(ecsReason(c.reason, about))}`),
    sizeInGiB && exitCode === WORKSPACE_ERROR
      ? setupFailure
      : Number.isInteger(exitCode) && `the runner exited with code ${exitCode}`,
    stopped,
  ].filter(Boolean).join('; ');
  return messageOf((cut) => `The job's task ended before its first step: ${what(cut)}`.trimEnd(), [...exits, ...reasons.filter((f) => f.ran)], about);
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

// Match every disk of this launch to its task by the unique runner name,
// even after the job stack is gone. No repository or job contents on the disk tags.
function workspaceVolume(name, sizeInGiB, env, source) {
  return { name: WORKSPACE, managedEBSVolume: {
    roleArn: env.VOLUME_ROLE_ARN, volumeType: 'gp3', sizeInGiB, encrypted: true,
    ...(source && { snapshotId: source.snapshot, filesystemType: 'xfs' }),
    terminationPolicy: { deleteOnTermination: true },
    tagSpecifications: [{ resourceType: 'volume', tags: [
      { key: 'ci-runner:stack', value: env.STACK_NAME }, { key: 'ci-runner:purpose', value: 'workspace' },
      { key: 'ci-runner:runner', value: name },
    ] }],
  } };
}

// The job stack: the job's task definition, and the secret, which is empty
// here. Whoever can read a stack can read its template, so nothing secret goes
// in it: of an env: value, only the variable's name and the entry that holds it.
function jobTemplate(name, version, { declaration, services, marker }, { arch, request: { overrides: { cpu, memory } } }, env) {
  const Tags = [{ Key: 'ci-runner:stack', Value: env.STACK_NAME }];
  const LogConfiguration = { LogDriver: 'awslogs', Options: {
    'awslogs-group': env.RUNNER_LOG_GROUP, 'awslogs-region': { Ref: 'AWS::Region' }, 'awslogs-stream-prefix': LOG_PREFIX,
  } };
  // ECS gives the container the value of one entry of the secret.
  const fromSecret = (Name, entry) => ({ Name, ValueFrom: { 'Fn::Sub': `\${Secret}:${entry}::` } });
  const layout = declaration.map(({ id, image, ports, env: values = {}, options, command, entrypoint, volumes }) => (
    { id, image, ports, env: Object.keys(values), options, command, entrypoint, volumes }));
  // With no host path, a volume is new for the task and goes with it.
  const volumes = [...new Set(services.flatMap((s) => s.volumes || []).map((v) => volumeOf(v).name))];
  // In a marked job reserve the ECS name 'workspace' for the runner. Give
  // every ordinary volume its own index so no workflow name can collide.
  // The hook and /mnt/services still use the names from the declaration.
  const sources = new Map(volumes.map((v, i) => [v, marker ? `service-${i}` : v]));
  // As GitHub's runner does on EC2 (DockerCommandManager.DockerCreate).
  const always = (names) => [{ Name: 'GITHUB_ACTIONS', Value: 'true' }, ...(names.includes('CI') ? [] : [{ Name: 'CI', Value: 'true' }])];
  const mountPoints = volumes.map((v) => ({ SourceVolume: sources.get(v), ContainerPath: inRunner(v) }));
  const disks = volumes.map((v) => ({ Name: sources.get(v) }));
  const runnerMounts = [...mountPoints];
  if (marker) {
    disks.push({ Name: WORKSPACE, ConfiguredAtLaunch: true });
    runnerMounts.push({ SourceVolume: WORKSPACE, ContainerPath: marker.workspace });
  }
  return {
    Description: 'One service job of ci-runner: its task definition and its secret.',
    Resources: {
      Secret: { Type: 'AWS::SecretsManager::Secret', Properties: { Name: name, Tags } },
      TaskDefinition: { Type: 'AWS::ECS::TaskDefinition', Properties: {
        // A family of its own: ECS refuses revisions of one family registered
        // at the same moment, as the jobs of a matrix would be.
        Family: name, Tags,
        RequiresCompatibilities: ['FARGATE'], NetworkMode: 'awsvpc', Cpu: cpu, Memory: memory,
        EphemeralStorage: { SizeInGiB: 50 }, RuntimePlatform: { OperatingSystemFamily: 'LINUX', CpuArchitecture: ARCHES[arch].cpu },
        // ECS's own role. No task role: a job finds no AWS credentials.
        ExecutionRoleArn: env.EXECUTION_ROLE_ARN,
        ...(disks.length && { Volumes: disks }),
        ContainerDefinitions: [
          { Name: RUNNER, Image: env.RUNNER_IMAGE, Essential: true, LogConfiguration,
            EntryPoint: ['/bin/bash', '-eo', 'pipefail', '-c', startCommand(marker)],
            ...(runnerMounts.length && { MountPoints: runnerMounts }),
            Environment: [
              { Name: 'SERVICE_LAYOUT', Value: JSON.stringify(layout) },
              // For the job's steps: the proof of a candidate checks it.
              { Name: 'CI_RUNNER_VERSION', Value: version },
            ],
            Secrets: [fromSecret('WORKER_BOOTSTRAP', RUNNER_ENTRY)],
            // ECS doesn't start it if one of them ends first.
            ...(services.length && { DependsOn: services.map((service) => ({ ContainerName: service.id, Condition: healthOf(service).check ? 'HEALTHY' : 'START' })) }) },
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
                .map(({ name: v, target, readOnly }) => ({ SourceVolume: sources.get(v), ContainerPath: target, ReadOnly: readOnly })),
              DependsOn: [{ ContainerName: OPENER, Condition: 'SUCCESS' }] }),
              ...(check && { HealthCheck: check }) };
          }),
        ],
      } },
    },
    Outputs: { Secret: { Value: { Ref: 'Secret' } }, TaskDefinition: { Value: { Ref: 'TaskDefinition' } } },
  };
}

function createServices({ catalog, ec2, s3, cloudformation, jobSecret, ecs, env, now, sleep, tmp }) {
  const work = path.join(tmp, 'ci-runner-services');
  // The version each pointer named when this copy of the launcher last read it,
  // and the versions unpacked in the copy.
  const pointed = {};
  const unpacked = new Set();

  async function read(pointer) {
    pointed[pointer] = (await s3.get(pointer, CALL_MS)).toString().trim();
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
  // `archive` is the task's part of it, or nothing if the version was made before there
  // was one for arm64.
  async function patchedRunner(repo, arch) {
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
      unpack(await s3.get(`versions/${version}/launcher.tar.gz`, CALL_MS), dir);
      unpacked.add(version);
    }
    // Every version has the one for x64. If S3 can't say, the launch fails and is retried:
    // GitHub's job isn't accepted yet.
    const archive = `versions/${version}/${ARCHES[arch].archive}`;
    return {
      version, dir, diskOnly: version === DISK_ONLY_VERSION,
      archive: arch === 'x64' || await s3.has(archive, CALL_MS) ? archive : undefined,
    };
  }

  async function until(check, ms) {
    const end = now() + ms;
    while (!check() && now() < end) await sleep(FILES_MS);
  }

  // Runs the patched runner for one job, in a root of its own: it writes the
  // runner's configuration there. They talk through files (docs/stack.md,
  // "The patched runner").
  function start({ dir, diskOnly }, jitConfig, arch) {
    const root = fs.mkdtempSync(path.join(work, 'job-'));
    const files = path.join(root, 'handoff');
    fs.mkdirSync(files);
    fs.cpSync(path.join(dir, 'bin'), path.join(root, 'bin'), { recursive: true });
    // Its environment is only this: none of the launcher's AWS credentials. It evaluates
    // the services' env:, whose runner.arch is that of the task, not of the launcher.
    const child = spawn(path.join(root, 'bin/Runner.Listener'), ['run', '--jitconfig', jitConfig], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: env.PATH, HOME: root, TMPDIR: root, CI_HANDOFF_DIR: files, CI_TASK_ARCH: arch,
        CI_WORKSPACE_VERSION: diskOnly ? '1' : '2', DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1',
      },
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
    // JSON.parse can quote a fragment of the assignment in its error.
    const readReport = (file) => {
      try { return JSON.parse(fs.readFileSync(path.join(files, file), 'utf8')); }
      catch { throw new Error('The patched runner did not provide a readable assignment.'); }
    };
    return {
      running,
      lastWords,
      // Whether it holds a job by then: one it has accepted, and renews.
      async holdsWithin(ms) {
        await until(() => has('ready') || !running(), ms);
        return has('ready');
      },
      services: () => readReport('services'),
      // The job's github.token: where the runner that evaluated the services took it
      // from. If the assignment has none, that is empty for them too.
      token: () => readReport('job').variables?.['system.github.token']?.value,
      // The runner's entry of the job's secret, as start.py reads it, with the task's archive.
      bootstrap: (archive, { marker, sizeInGiB }, { source, writer } = {}) => gzipSync(JSON.stringify({
        job: fs.readFileSync(path.join(files, 'job'), 'utf8'), archive,
        workspace: marker && (diskOnly ? { path: marker.workspace, env: marker.env } : {
          version: marker.workspaceVersion, path: marker.workspace, env: marker.env ?? {}, restore: !!source,
          // An opted-out reader still works with a restore-only v2 task.
          ...(marker.env?.SAVE !== 'false' && { save: writer ? {
            attempt: writer, role: env.BROKER_INVOKER_ROLE_ARN, region: env.BROKER_REGION, stack: env.STACK_NAME,
          } : false }),
          ...(source && { sizeInGiB, rename: source.rename }),
        }),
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
  async function createJobStack(name, version, layout, launch) {
    const { services } = layout;
    const { request: { tags }, remaining, callMs } = launch;
    const body = JSON.stringify(jobTemplate(name, version, layout, launch, env));
    if (Buffer.byteLength(body) > TEMPLATE_LIMIT) {
      throw tooLarge(`${Buffer.byteLength(body)} bytes of at most 51,200 in its CloudFormation template`);
    }
    await quotingNone(cloudformation.createStack({
      // With the token, a call sent twice makes one stack and no error.
      StackName: name, ClientRequestToken: name, TemplateBody: body, OnFailure: 'DO_NOTHING',
      Tags: tags.filter((t) => STACK_TAGS.includes(t.key)).map((t) => ({ Key: t.key, Value: t.value })),
    }, callMs()), services);
    for (;;) {
      const [stack] = (await quotingNone(cloudformation.describeStacks({ StackName: name }, callMs()), services)).Stacks;
      if (stack.StackStatus === 'CREATE_COMPLETE') return Object.fromEntries(stack.Outputs.map((o) => [o.OutputKey, o.OutputValue]));
      if (stack.StackStatus !== 'CREATE_IN_PROGRESS') {
        // The first resource that failed; the others were cancelled for it.
        const failed = (await quotingNone(cloudformation.describeStackEvents({ StackName: name }, callMs()), services)).StackEvents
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

  async function readAssignment({ readJob, remaining, runnerId }, held) {
    const end = now() + ASSIGNMENT_MS;
    let job;
    do {
      if (!held.running()) throw died(held);
      job = await readJob(Math.max(1, Math.min(end - now(), LAST_CALL_MS))).catch(() => undefined);
      if (completed(job) || (job?.status === 'in_progress' && job.runner_id && (job.runner_id !== runnerId || job.runner_name))) break;
      if (remaining() < LAUNCH_MARGIN_MS || now() + GITHUB_MS >= end) break;
      await sleep(GITHUB_MS);
    } while (now() < end);
    return job;
  }

  const died = (held) => new Error(`the patched runner stopped while it held the job: ${held.lastWords()}`);

  // Watches until the job's first step starts in the task. Its runner renews the
  // job before it starts a worker, so until then this one must. If this one dies,
  // the assignment still lasts for minutes, so only GitHub and the task tell how it
  // went. Answers how the handoff ended, or throws the reason if the job is still to
  // be failed.
  // ECS starts the task's runner once it has a machine for the task and the services with
  // a health check are healthy, for which nothing in the task can fail the job. Until then
  // this runner keeps its session too, so that GitHub tells it of a cancellation. A runner
  // that connects before the session is released tries again 30 s later.
  // If ECS stops the task because it has no capacity for it, answers { lack }, its reason,
  // once the task has ended: no part of it can run any more. `lastly` is when no new task
  // would be started for the job; from then on this throws what `unplaced` makes.
  async function takeover(held, attempt, { services, sizeInGiB }, { arch, request, runnerId, readJob, remaining, callMs, lastly, unplaced, restoring }) {
    const { task } = attempt;
    const began = now();
    const checked = services.filter((s) => healthOf(s).check).map((s) => s.id);
    const about = { arch, checked, services, sizeInGiB, restoring, group: env.RUNNER_LOG_GROUP, task };
    let released = false;
    // The task as last shown, and why it ended, once it has.
    let seen;
    let end;
    // Those that ECS has not shown as healthy, by its last word.
    let waiting = checked;
    // Once seen it stays so, and the task's runner never starts.
    let unopened;
    // When ECS first showed that it has a machine for the task.
    let placed;
    const release = () => {
      if (released || !placed || waiting.length) return;
      held.release();
      released = true;
    };
    // The services' time starts with the machine, however long ECS took to find one.
    const timeLeft = () => released || now() < (placed ? placed + SERVICES_MS : Math.max(lastly, began + LATE_MS));
    while (remaining() > WATCH_MARGIN_MS && timeLeft()) {
      // The task is read first: a job with no step after its task's end gets none.
      const shown = await ecs.describeTasks({ cluster: request.cluster, tasks: [task] }, callMs()).then((r) => {
        // Only the current task can prove a restore has ended.
        if (restoring && (r.failures?.length || r.tasks?.length !== 1 || r.tasks[0]?.taskArn !== task)) return;
        return r.tasks?.[0];
      }, () => undefined);
      seen = shown || seen;
      if (shown?.taskArn === task && ['STOPPED', 'DELETED'].includes(shown.lastStatus)) attempt.stopped = true;
      if (shown && hadMachine(shown)) placed ??= now();
      const lack = shown && !placed && lackOf(shown);
      if (!lack) end = endOf(shown, about) || end;
      const health = checkedIn(shown, checked);
      if (health.length) waiting = health.filter((c) => c.healthStatus !== 'HEALTHY').map((c) => c.name);
      // ECS shows a service's health up to 10 s late, but not that it started the
      // runner, for which all of them were healthy.
      const running = shown?.containers?.some((c) => c.name === RUNNER && c.lastStatus === 'RUNNING');
      if (running) waiting = [];
      // A network interface can be attached while EBS is still trying
      // to create the disk. Retain the session for a possible cold retry.
      if (!restoring || running || shown?.lastStatus === 'RUNNING') release();
      const failedRestore = restoring && !released && seen?.stopCode === 'TaskFailedToStart'
        && !seen.startedAt && !(seen.containers || []).some(hasRun);
      unopened ||= lack ? undefined : notOpened(shown, about);
      const job = await readJob().catch(() => null);
      if (cancelled(job)) return { handoff: 'cancelled' };
      if (started(job) && job.runner_id === runnerId) return { handoff: 'taken over' };
      if (completed(job)) throw new Error(`GitHub ended the job before its first step, as ${job.conclusion}`);
      // Nothing closed its session, so the task's runner could not connect.
      if (!released && !held.running()) throw died(held);
      // The services that wait for them never start, but ECS may keep the task for the others.
      if (unopened && job !== null) throw new Error(unopened);
      if (lack && now() >= lastly) break;
      // ECS documents STOPPED as the end; before it, the task's network is taken down.
      if (lack && ['STOPPED', 'DELETED'].includes(shown.lastStatus)) return { lack };
      if (end && job !== null) {
        if (!failedRestore) throw new Error(end);
        if (attempt.stopped) return { refused: end };
      }
      if (health.some((c) => c.healthStatus === 'UNHEALTHY') && job !== null) {
        const failures = failuresIn(shown, about);
        const several = failures.filter((f) => f.blamed).length > 1;
        throw new Error(messageOf(() => `${several ? 'Services' : 'A service'} failed before the job's first step:`, failures, about));
      }
      await sleep(GITHUB_MS);
    }
    // GitHub could not be read since.
    if (unopened) throw new Error(unopened);
    if (!released && end) throw new Error(end);
    if (!placed) throw seen ? unplaced() : new Error(`ECS did not show the job's task for ${Math.round((now() - began) / 1000)} s after it was started, so the job could not be handed to it`);
    if (!released) {
      const seconds = Math.round((now() - placed) / 1000);
      if (restoring && !waiting.length) {
        throw new Error(`The runner with the restored workspace did not start within ${seconds} s. Check the task and workspace disk in ECS.`);
      }
      const failures = failuresIn(seen, about);
      const late = waiting.filter((id) => !failures.some((f) => f.name === id))
        .map((name) => ({ name, say: () => `${name} is still not healthy`, ran: checkedIn(seen, [name]).some(hasRun) }));
      throw new Error(messageOf(() => `The job's services were not all healthy ${seconds} s after AWS had a machine for its task, and a CI runner can't wait longer:`, [...failures, ...late], about));
    }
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

  // Asks ECS for the job's task: { task }, or { lack }, its reason, if it has no capacity,
  // or { ending }, what went wrong last if it can't go on asking. Throws any other reason.
  // Without a sure answer the same request is sent again, with its token, for which ECS
  // starts no second task; until one comes, `attempt.unsure` says that there may be a task.
  // No request is sent after `last`, but for one that repeats an unsure
  // one: that is no new attempt, and may go out until `lastRepeat`. `check` is the launch's,
  // and `pause` waits.
  // The launcher's client for this sends each request once: if the SDK repeated it, the
  // last answer could be a refusal of the repeat, and hide that the first had none.
  async function requestTask(attempt, input, layout, { check, pause, last, lastRepeat, remaining, callMs }) {
    for (let wait = GITHUB_MS; ; wait = Math.min(2 * wait, ATTEMPT_MS)) {
      let error;
      try {
        const answer = await ecs.runTask(input, callMs());
        // An incomplete workspace launch can still own a task. Replay the
        // same token until ECS supplies its ARN or a definite refusal.
        if (layout.marker && !answer.tasks?.[0]?.taskArn && (answer.tasks?.length || !answer.failures?.length)) {
          throw new Error('Incomplete ECS workspace task response.');
        }
        attempt.unsure = undefined;
        if (answer.tasks && answer.tasks[0]) return { task: answer.tasks[0].taskArn };
        const why = refusalsIn(answer);
        if (kindOf(why) === 'capacity') return { lack: why };
        return { refused: `no task launched: ${explained(why, ecsReason(why, layout))}` };
      } catch (e) {
        const text = String(e.message || e);
        const kind = kindOf(text);
        error = explained(text, ecsReason(text, layout));
        if (!isRefusal(e)) attempt.unsure = `ECS did not say whether it started the job's task: ${error}`;
        else if (kind === 'capacity' && !attempt.unsure) return { lack: text };
        else if (kind === 'limit' || (kind !== 'capacity' && !isThrottle(e))) {
          if (attempt.unsure) throw new Error(error);
          return { refused: error };
        }
      }
      await pause(wait);
      const end = attempt.unsure ? lastRepeat : last;
      const stopped = await check(end);
      if (stopped || now() >= end || remaining() <= WATCH_MARGIN_MS) return { ending: [attempt.unsure || error, stopped].filter(Boolean).join('; ') };
    }
  }

  // The tasks of a job stack that ECS shows as told to run. It may show one late.
  async function tasksOf(startedBy, { request, remaining, callMs }) {
    for (let tries = 1; ; tries++) {
      // ECS takes no other filter beside startedBy, and then lists only such tasks.
      const { taskArns = [] } = await ecs.listTasks({ cluster: request.cluster, startedBy }, callMs());
      if (taskArns.length || tries === 3 || remaining() < REPORTED_MARGIN_MS) return taskArns;
      await sleep(GITHUB_MS);
    }
  }

  // Stops what an attempt may have left running, for a job that ended before a task took
  // it over. Answers the task, and why it may still run, if so.
  async function cleanUp({ task, unsure }, startedBy, launch) {
    if (!unsure) return { task, ...(task && await stop(task, launch)) };
    try {
      const [found] = await tasksOf(startedBy, launch);
      if (found) return { task: found, ...await stop(found, launch) };
      return { unstopped: `${unsure}. It shows none started by ${startedBy}` };
    } catch (e) {
      return { unstopped: `${unsure}. Its tasks can't be listed either: ${e.message || e}` };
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
  // `arch` its architecture, `capacity` its label and `other` that of the other Fargate
  // one, if the job fits there, `request` the RunTask of its task but for the task
  // definition, `retrying` is told of each new attempt after a lack of capacity,
  // `readJob(ms)` reads the job from GitHub within that time and
  // `remaining` tells the milliseconds the launcher has left. Answers { handoff, why, task, version }
  // for a job that was accepted: it never queues again, and if it failed, that is
  // already reported on GitHub, unless it is `unreported`. Otherwise answers
  // { failure }, with `unassigned` for a job that wasn't given to this runner.
  return async function launchServiceJob(launch) {
    const { repo, name, runnerId, jitConfig, arch, request, remaining, retrying } = launch;
    const callMs = () => Math.max(LAST_CALL_MS, Math.min(CALL_MS, remaining() - WATCH_MARGIN_MS));
    const readJob = () => launch.readJob(callMs());
    // The launch, whose calls to GitHub and ECS end in time.
    const timed = { ...launch, readJob, callMs };
    let held;
    let given = false;
    let version;
    // <stack>-job-<stamp>-<job id>, from the runner's <stack>-<stamp>-<job id>.
    const launchId = name.slice(env.STACK_NAME.length + 1);
    const stackName = `${env.STACK_NAME}-job-${launchId}`;
    // The one under way: its task, or that ECS hasn't said whether there is one.
    let attempt = {};
    let volume;
    let skipped;
    const ended = async (outcome) => {
      const handed = ['taken over', 'not seen'].includes(outcome.handoff);
      // A stop request or a failed search after a lost reply proves nothing
      // about a disk still being provisioned. Let the sweeper reconcile it.
      const finished = !attempt.unsure && (!attempt.task || attempt.stopped);
      let pending;
      try {
        if (!handed) await volume?.end();
        if (volume?.source && (outcome.handoff === 'taken over' || finished)) await volume.release(outcome.handoff === 'taken over');
      } catch {
        pending = true;
      }
      const cleanup = handed ? { task: attempt.task } : await cleanUp(attempt, stackName, timed);
      return { ...outcome, ...cleanup, version, ...skipped, ...(pending && { volumeCleanupPending: true }) };
    };
    try {
      const runner = await patchedRunner(repo, arch);
      version = runner.version;
      held = start(runner, jitConfig, arch);
      const ours = (j) => Boolean(j && j.status === 'in_progress' && j.runner_id === runnerId);
      const confirm = (job) => {
        if (!ours(job)) throw new Error(job && !completed(job) ? SWAPPED : 'GitHub no longer has the job in progress');
        if (volume && !volume.matches(job)) throw new Error('GitHub no longer shows the same volume job attempt.');
      };
      // The job, after a moment if GitHub doesn't show it with this runner yet.
      const settled = (j) => (ours(j) || completed(j) ? j : readUntil(readJob, ours, remaining));
      const latest = async () => settled(await readThroughErrors(readJob, remaining));
      const wait = await waitForJob(held, latest, runnerId);
      given = wait.given;
      if (!given) return { failure: wait.why, unassigned: wait.unassigned };
      if (wait.why) throw new Error(wait.why);

      const report = held.services();
      const layout = layoutOf(report);
      const { services, marker } = layout;
      const refused = refusal(layout, held.token(), env, repo, runner.diskOnly);
      if (refused) throw new Error(refused);
      if (!runner.archive) throw new Error(noArchive(arch, version));
      if (marker && runner.diskOnly) {
        // The #121 listener never sends assignment evidence. Even a signed
        // delivery must not let this build select or bind a history.
        if (report.assignment !== undefined) throw new Error('The workspace assignment does not match the selected patched runner.');
      } else if (marker && report.assignment && launch.queued?.volume) {
        const job = await readAssignment(launch, held);
        confirm(job);
        volume = await volumeLaunch({
          catalog, table: env.VOLUME_TABLE, ec2, launch: timed, assignment: report.assignment, marker, job,
          family: stackName, now, sleep, canRetry: () => remaining() > WATCH_MARGIN_MS,
          skipSave: (attemptKey, reason) => { skipped = { attempt: attemptKey, volumeSaveSkipped: reason }; },
        });
      }
      const coldSize = layout.sizeInGiB;
      if (volume?.source) {
        if (marker.env?.SIZE === undefined) layout.sizeInGiB = volume.source.sizeInGiB;
        if (layout.sizeInGiB < volume.source.sizeInGiB || layout.sizeInGiB > Number(env.WORKSPACE_MAX_GIB)) {
          throw new Error('SIZE cannot shrink a saved workspace or exceed the stack limit. For a fresh history, change the marker service ID.');
        }
      }
      // Before the stack is made: it may be too large.
      const link = await s3.link(runner.archive, LINK_SECONDS);
      const bootstrap = () => secretOf(held.bootstrap(link, layout, volume), services);
      const secret = bootstrap();
      const stack = await createJobStack(stackName, version, layout, timed);
      const taskRequest = { ...request, taskDefinition: stack.TaskDefinition, startedBy: stackName };
      const configure = async (SecretString) => {
        await jobSecret.put({ SecretId: stack.Secret, SecretString }, callMs());
        if (marker) taskRequest.volumeConfigurations = [workspaceVolume(name, layout.sizeInGiB, env, volume?.source)];
      };
      await configure(secret);

      // Before each request: a job cancelled or lost meanwhile gets no task, so this throws.
      // While the job waits for ECS, until `end`, a read that fails costs only time: there
      // is no request without a good one. Answers why there can be none, or nothing.
      const check = async (end) => {
        for (;;) {
          let job;
          let unread = 'it did not show the job';
          try { job = await (end ? readJob().then(settled) : latest()); } catch (e) { if (!end) throw e; unread = e.message || e; }
          if (!held.running()) throw died(held);
          if (job || !end) confirm(job);
          const late = remaining() < LAUNCH_MARGIN_MS;
          if (job) return late ? 'no time left to start the task' : undefined;
          if (late || now() >= end) return `GitHub could not be read, to tell whether the job was still this CI runner's: ${unread}`;
          await pause(GITHUB_MS);
        }
      };
      // A runner that is told of a cancellation stops, so the wait ends then.
      const pause = async (ms) => {
        await until(() => !held.running(), ms);
        if (!held.running()) throw died(held);
      };
      let first;
      let lack;
      // How many attempts there were, and what the job is failed with if they were in vain.
      let tries = 0;
      const short = (ending) => noCapacity(launch, tries, now() - first, ending);
      for (;;) {
        const last = first + SHORTAGE_MS;
        if (lack && now() >= last) throw short();
        const stopped = await check(lack && last);
        if (stopped) throw lack ? short(stopped) : new Error(stopped);
        if (lack && now() >= last) throw short();
        tries++;
        if (lack) retrying({ no_capacity: launch.capacity, reason: ecsReason(lack, layout), attempt: tries, waited_s: Math.round((now() - first) / 1000) });
        const began = now();
        first ??= began;
        const lastly = first + SHORTAGE_MS;
        // ECS gives a token its first answer again, a refusal too, so each attempt has its
        // own. A runner's name is used once, so its part here makes the token one job's.
        const input = { ...taskRequest, clientToken: `${launchId}-${tries}` };
        const answer = await requestTask(attempt, input, layout, { check, pause, last: lastly, lastRepeat: Math.max(lastly, began + LATE_MS), remaining, callMs });
        if (answer.ending) throw lack ? short(answer.ending) : new Error(answer.ending);
        let { refused: failure } = answer;
        ({ task: attempt.task, lack } = answer);
        if (attempt.task) {
          if (volume) {
            // The ECS reply might have been lost for minutes.
            confirm(await readAssignment(launch, held));
            await volume.bind(attempt.task);
          }
          const outcome = await takeover(held, attempt, layout, { ...timed, lastly, unplaced: short, restoring: !!volume?.source });
          if (outcome.handoff) return await ended(outcome);
          ({ refused: failure, lack } = outcome);
          attempt = {};
          if (lack) await volume?.bind(null);
        }
        if (failure) {
          if (!await volume?.startColdIfMissing()) throw new Error(failure);
          layout.sizeInGiB = coldSize;
          await configure(bootstrap());
          continue;
        }
        await pause(ATTEMPT_MS);
      }
    } catch (e) {
      const why = String(e.message || e);
      return given ? await ended(await giveUp(held, why, timed)) : { failure: why };
    } finally {
      if (held) await held.close().catch(() => {});
    }
  };
}

module.exports = { createServices, startedTask };
