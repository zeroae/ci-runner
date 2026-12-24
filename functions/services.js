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
// What the patched runner writes beside its bin/, and the task's needs back.
const CONFIGURATION = ['.runner', '.credentials', '.credentials_rsaparams'];
// The most a Secrets Manager secret holds.
const SECRET_LIMIT = 65536;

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
const LAUNCH_MARGIN_MS = 60e3;
const WATCH_MARGIN_MS = 20e3;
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

// A port as declared, N or N:N, over TCP; nothing for any other.
const portOf = (declared) => {
  const m = /^(\d{1,5})(?::(\d{1,5}))?(?:\/tcp)?$/.exec(declared);
  return m && (m[2] === undefined || m[2] === m[1]) && Number(m[1]) >= 1 && Number(m[1]) <= 65535 ? Number(m[1]) : undefined;
};

// Why the job can't run with its services in one Fargate task, or nothing. What
// passes here goes into a CloudFormation template, which would resolve a
// {{resolve:...}} in it with the launcher's rights: so ids, images and ports
// must be made of the characters such names have.
function refusal({ container, services, error }, arch) {
  if (error) return error;
  const why = () => {
    if (arch !== 'x64') return `${arch} is not supported`;
    if (container) return 'container: needs Docker';
    const taken = new Set();
    for (const { id, image, ports, settings } of services) {
      if (!/^[A-Za-z0-9_-]+$/.test(id) || id === RUNNER) return `a service can't be named ${id}`;
      if (!/^[A-Za-z0-9][\w.:/@-]*$/.test(image)) return `the image of the service ${id} is not a valid name`;
      if (settings.length) return `the service ${id} sets ${settings.join(', ')}`;
      const own = new Set(ports.map(portOf));
      for (const port of own) {
        if (port === undefined) return `the service ${id} declares a port that is not of the form 6379 or 6379:6379`;
        if (taken.has(port)) return `two services declare port ${port}`;
        taken.add(port);
      }
    }
    return undefined;
  };
  const reason = why();
  return reason && `This job can't run with its services on a Fargate capacity: ${reason}. Use ci-spot or ci-ondemand.`;
}

// The job stack: the job's task definition, and the secret, which is empty
// here. Whoever can read a stack can read its template, so nothing secret goes
// in it.
function jobTemplate(name, services, { cpu, memory }, env) {
  const Tags = [{ Key: 'ci-runner:stack', Value: env.STACK_NAME }];
  const LogConfiguration = { LogDriver: 'awslogs', Options: {
    'awslogs-group': env.RUNNER_LOG_GROUP, 'awslogs-region': { Ref: 'AWS::Region' }, 'awslogs-stream-prefix': 'runner',
  } };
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
        ContainerDefinitions: [
          { Name: RUNNER, Image: env.RUNNER_IMAGE, Essential: true, LogConfiguration,
            EntryPoint: ['/bin/bash', '-eo', 'pipefail', '-c', START],
            Environment: [{ Name: 'SERVICE_LAYOUT', Value: JSON.stringify(services.map(({ id, image, ports }) => ({ id, image, ports }))) }],
            Secrets: [{ Name: 'WORKER_BOOTSTRAP', ValueFrom: { Ref: 'Secret' } }],
            DependsOn: services.map(({ id }) => ({ ContainerName: id, Condition: 'START' })) },
          ...services.map(({ id, image }) => ({ Name: id, Image: image, Essential: false, LogConfiguration })),
        ],
      } },
    },
    Outputs: { Secret: { Value: { Ref: 'Secret' } }, TaskDefinition: { Value: { Ref: 'TaskDefinition' } } },
  };
}

function createServices({ s3, cloudformation, jobSecret, ecs, env, now, sleep, tmp }) {
  const work = path.join(tmp, 'ci-runner-services');
  let fetched;

  // The version that was live when this copy of the launcher had its first
  // service job; every job of this copy, and its task, uses that one. Fetched
  // then rather than when the copy starts, so ordinary jobs never wait for it.
  function patchedRunner() {
    fetched ??= (async () => {
      const version = (await s3.get('live')).toString().trim();
      const archive = await s3.get(`versions/${version}/launcher.tar.gz`);
      // What a copy that was cut off left in this same place.
      fs.rmSync(work, { recursive: true, force: true });
      const dir = path.join(work, version);
      unpack(archive, dir);
      return { version, dir };
    })().catch((e) => { fetched = undefined; throw e; });
    return fetched;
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
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, CI_HANDOFF_DIR: files, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' },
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
    const holds = () => !exited && !has('stopped');
    return {
      holds,
      // The job is accepted and renewed; false when GitHub gave it none by then.
      async accepted(ms) {
        await until(() => has('ready') || !holds(), ms);
        if (has('ready')) return true;
        if (holds()) return false;
        throw new Error(`the patched runner stopped before it held the job: ${output.trim().split('\n').slice(-3).join(' | ')}`);
      },
      services: () => JSON.parse(fs.readFileSync(path.join(files, 'services'), 'utf8')),
      // The job's secret, as start.py reads it, with the task's archive.
      bootstrap: (archive) => gzipSync(JSON.stringify({
        job: fs.readFileSync(path.join(files, 'job'), 'utf8'), archive,
        ...Object.fromEntries(CONFIGURATION.map((f) => [f, fs.readFileSync(path.join(root, f), 'base64')])),
      })).toString('base64'),
      release: () => tell('release'),
      // Reports the job failed on GitHub. A job no longer held (cancelled, or
      // lost) has been reported, or can't be.
      async fail(message) {
        if (!holds()) return;
        tell('failed', message);
        await until(() => !holds(), REPORT_MS);
      },
      // One that holds no job is stopped at once, before GitHub gives it one.
      async close() {
        if (has('ready')) {
          tell('done');
          await until(() => exited, EXIT_MS);
        }
        if (!exited) child.kill('SIGKILL');
        await closed;
        fs.rmSync(root, { recursive: true, force: true });
      },
    };
  }

  // Creates the job stack and answers its outputs. A stack that fails is left
  // as it is: only the sweeper deletes job stacks.
  async function createJobStack(name, template, tags, remaining) {
    await cloudformation.createStack({
      // With the token, a call sent twice makes one stack and no error.
      StackName: name, ClientRequestToken: name, TemplateBody: JSON.stringify(template), OnFailure: 'DO_NOTHING',
      Tags: tags.filter((t) => STACK_TAGS.includes(t.key)).map((t) => ({ Key: t.key, Value: t.value })),
    });
    for (;;) {
      const [stack] = (await cloudformation.describeStacks({ StackName: name })).Stacks;
      if (stack.StackStatus === 'CREATE_COMPLETE') return Object.fromEntries(stack.Outputs.map((o) => [o.OutputKey, o.OutputValue]));
      if (stack.StackStatus !== 'CREATE_IN_PROGRESS') {
        // The first resource that failed; the others were cancelled for it.
        const failed = (await cloudformation.describeStackEvents({ StackName: name })).StackEvents
          .filter((e) => e.ResourceStatus === 'CREATE_FAILED' && e.LogicalResourceId !== name).pop();
        throw new Error(`the job stack ${name} failed: ${(failed && failed.ResourceStatusReason) || stack.StackStatusReason || stack.StackStatus}`);
      }
      if (remaining() < LAUNCH_MARGIN_MS) throw new Error(`the job stack ${name} took too long`);
      await sleep(STACK_MS);
    }
  }

  // The job as GitHub has it. Once a job is accepted, one failed read must not
  // lose it.
  async function readAgain(readJob) {
    for (let tries = 1; ; tries++) {
      try { return await readJob(); } catch (e) { if (tries === 3) throw e; }
      await sleep(GITHUB_MS);
    }
  }

  // Lets the task's runner connect, and watches the job until its first step
  // starts there: that runner renews the job before it starts a worker, so until
  // then this one must.
  async function takeover(held, readJob, runnerId, remaining) {
    held.release();
    while (held.holds() && remaining() > WATCH_MARGIN_MS) {
      const job = await readJob().catch(() => null);
      if (job && job.runner_id === runnerId && (job.steps || []).some((s) => s.started_at)) return 'taken over';
      if (job && job.status === 'completed') return 'completed without a step';
      await sleep(GITHUB_MS);
    }
    return held.holds() ? 'not seen' : 'no longer held';
  }

  // Launches one service job: { name, runnerId, jitConfig } is its registration,
  // `arch` its architecture, `request` the RunTask of its task but for the task
  // definition, `readJob` reads the job from GitHub and `remaining` tells the
  // milliseconds the launcher has left. Answers { task, handoff, version } or
  // { failure, accepted }. An accepted job never queues again, so its failure is
  // already reported on GitHub. A job that was given to no runner has
  // `unassigned` too.
  return async function launchServiceJob({ name, runnerId, jitConfig, arch, request, readJob, remaining }) {
    let held;
    let accepted = false;
    try {
      const { version, dir } = await patchedRunner();
      held = start(dir, jitConfig);
      const ours = (job) => Boolean(job && job.status === 'in_progress' && job.runner_id === runnerId);
      // A job that arrives just as the wait ends is seen on GitHub, and waited for.
      accepted = (await held.accepted(ACCEPT_MS)) || (ours(await readJob()) && (await held.accepted(REPORT_MS)));
      if (!accepted) return { failure: `GitHub gave the runner no job in ${ACCEPT_MS / 1000} s`, accepted, unassigned: true };

      const report = held.services();
      const refused = refusal(report, arch);
      if (refused) throw new Error(refused);
      const secret = held.bootstrap(await s3.link(`versions/${version}/task.tar.gz`, LINK_SECONDS));
      if (secret.length > SECRET_LIMIT) throw new Error(`This job is too large to hand over: ${secret.length} bytes, compressed, of the ${SECRET_LIMIT} a secret holds.`);

      // <stack>-job-<stamp>-<job id>, from the runner's <stack>-<stamp>-<job id>.
      const stackName = `${env.STACK_NAME}-job${name.slice(env.STACK_NAME.length)}`;
      const stack = await createJobStack(stackName, jobTemplate(stackName, report.services, request.overrides, env), request.tags, remaining);
      await jobSecret.put({ SecretId: stack.Secret, SecretString: secret });

      // A job cancelled or lost meanwhile gets no task.
      if (!ours(await readAgain(readJob)) || !held.holds()) throw new Error('the job is no longer this runner\'s');
      if (remaining() < LAUNCH_MARGIN_MS) throw new Error('no time left to start the task');
      const r = await ecs.runTask({ ...request, taskDefinition: stack.TaskDefinition, startedBy: stackName });
      const task = r.tasks && r.tasks[0] && r.tasks[0].taskArn;
      if (!task) throw new Error(`no task launched: ${(r.failures || []).map((f) => `${f.reason}${f.detail ? `: ${f.detail}` : ''}`).join('; ') || 'no failure given'}`);
      // From here on nothing may turn a launched task into a failure.
      return { task, version, handoff: await takeover(held, readJob, runnerId, remaining).catch((e) => `not seen: ${e.message}`) };
    } catch (e) {
      const failure = String(e.message || e);
      if (accepted) await held.fail(failure);
      return { failure, accepted };
    } finally {
      if (held) await held.close().catch(() => {});
    }
  };
}

module.exports = { createServices };
