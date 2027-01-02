'use strict';
// launcher: consumes the queue the webhook fills. For each job: an App JWT, an
// installation token, a check that the job is still queued, a JIT config in
// the runner group, and one machine: on EC2 the #cloud-config and one instance
// from the launch template, on Fargate one task of the runner's task
// definition, or, for a job with the service label, one made for the job.
// Inlined into the template; the build bundles ./cloud-config.js and
// ./services.js.
const crypto = require('node:crypto');
const os = require('node:os');
const { renderCloudConfig } = require('./cloud-config.js');
const { createServices, startedTask } = require('./services.js');

const API = 'https://api.github.com';
// A size label's vCPUs -> the instance size, at 4 GB per vCPU, per family.
const SIZES = { 2: 'large', 4: 'xlarge', 8: '2xlarge', 16: '4xlarge' };
// An architecture -> its families, offered at every size in the stack's AZs.
const FAMILIES = { x64: ['m8i', 'm8a', 'm7i', 'm6i', 'm6a', 'm7a'], arm64: ['m7g', 'm6g', 'm8g'] };
const CAPACITY = { 'ci-spot': 'spot', 'ci-ondemand': 'on-demand', 'ci-fargate-spot': 'fargate-spot', 'ci-fargate': 'fargate' };
// A Fargate capacity's capacity provider.
const PROVIDER = { 'ci-fargate-spot': 'FARGATE_SPOT', 'ci-fargate': 'FARGATE' };
// Fargate offers no arm64 in this AZ, so arm64 tasks skip a subnet there.
const NO_ARM64_AZ = 'use1-az3';
// ECS allows only these characters in a tag (EC2 allows any).
const ECS_TAG_CHARS = /[^\p{L}\p{Z}\p{N}_.:/=+\-@]/gu;
const ecsTag = ([key, v]) => ({ key, value: String(v).replace(ECS_TAG_CHARS, '_').slice(0, 256) });

// An EC2 (Key, Value) or ECS (key, value) tag list as an object, keyed
// without the ci-runner: prefix. The notifier carries a copy.
const tagsOf = (tags) => Object.fromEntries((tags || []).map((x) => [(x.Key ?? x.key).replace(/^ci-runner:/, ''), x.Value ?? x.value]));

// A queued job is checked again this many seconds after each check (#51): a
// runner that idled out, or never got the job, is replaced by the next check.
// SQS allows a delay of up to 900 seconds.
const RECHECK_SECONDS = 300;
// A job whose runners never take it (the repo left the group, labels nothing
// matches) is relaunched no sooner than this after its last launch: 15 minutes,
// a runner's idle exit, for the first relaunch, doubling for each after, up to
// 60 minutes. A held concurrency group still frees into a runner within the
// hour. The message carries the count and the time of the job's last launch;
// one without them (the webhook's) has had none.
const relaunchGapMs = (launches) => Math.min(15 * 2 ** (launches - 1), 60) * 60e3;
// A job GitHub can't read yet (#60) is read again this many seconds later, for
// up to 5 minutes from its first 404: GitHub could read the jobs it 404'd
// within seconds (2.6 s for one, from the launcher's logs, 2026-11-24).
const UNREADABLE_RETRY_SECONDS = 10;
const UNREADABLE_BOUND_MS = 5 * 60e3;
// A job still queued this long after its first message is given up.
// GitHub cancels a queued job at 24 hours; this stops the re-sends, and the
// paid relaunches, for one it never does, since Lambda's recursive loop
// detection is off (RecursiveLoop in the template).
const QUEUED_BOUND_MS = 25 * 3600e3;
// A failed message comes back this many seconds later. The queue alone would
// hold it for its visibility timeout, which is longer than the launcher can run.
const RETRY_SECONDS = 120;

// How long a place in the waiting line counts, should nothing renew or end it: a
// waiting job's, well past its next check 60 s on; a launching job's, past the
// longest the launcher can run (its Timeout in the template); and a launched
// job's, until its machine is surely listed.
const PLACE_SECONDS = { waiting: 240, launching: 930, launched: 30 };
// The most a call for the waiting line may take, its tries included.
const LINE_CALL_MS = 3e3;

// The most a GitHub call may take. The launcher may run for minutes, for a service
// job; a call that hangs must not take an ordinary job's launch as long.
const GITHUB_CALL_MS = 30e3;

const b64u = (s) => Buffer.from(s).toString('base64url');

function appJwt(appId, pem, nowMs) {
  // GitHub allows for clock drift this way
  const iat = Math.floor(nowMs / 1000) - 60;
  const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ iat, exp: iat + 540, iss: String(appId) }))}`;
  return `${data}.${crypto.sign('sha256', Buffer.from(data), pem).toString('base64url')}`;
}

// The shape of a message enqueued before the size labels (no vcpus or arch),
// and of an instance or task launched before the shape tags.
const DEFAULT_SHAPE = { vcpus: 4, arch: 'x64' };
const shapeOf = (m) => ({ vcpus: m.vcpus === undefined ? DEFAULT_SHAPE.vcpus : m.vcpus, arch: m.arch === undefined ? DEFAULT_SHAPE.arch : m.arch });

function valid(m, org) {
  return m && typeof m.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(m.repo) && m.repo.split('/')[0] === org
    && Number.isInteger(m.job_id) && Number.isInteger(m.installation_id) && m.label in CAPACITY
    && Array.isArray(m.labels) && Number.isInteger(shapeOf(m).vcpus) && Object.hasOwn(SIZES, shapeOf(m).vcpus)
    && Object.hasOwn(FAMILIES, shapeOf(m).arch);
}

function createHandler({ secret, fetch: request, ec2, ecs, sqs, dynamodb, launchServiceJob, now, env, log = console.log }) {
  const org = env.GITHUB_ORG;
  const subnets = env.SUBNET_IDS.split(',');
  const budgets = { spot: env.SPOT_VCPU_CAP, 'on-demand': env.ONDEMAND_VCPU_CAP, 'fargate-spot': env.FARGATE_SPOT_VCPU_CAP, fargate: env.FARGATE_VCPU_CAP };
  // The job's own message, delayed: its next check (#51).
  const checkLater = (m) => ({ QueueUrl: env.QUEUE_URL, MessageBody: JSON.stringify(m), DelaySeconds: RECHECK_SECONDS });
  const tokens = new Map(); // installation id -> { token, until }
  let app;
  let groupId;
  // When the read of a job under way must have ended, if it was given a time.
  let readEnds;
  const fetch = (url, init) => request(url, { ...init, timeout: readEnds ? Math.max(1, readEnds - now()) : GITHUB_CALL_MS });

  async function gh(method, path, token, body) {
    const res = await fetch(API + path, {
      method, body: body && JSON.stringify(body),
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'ci-runner', authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${(json && json.message) || ''}`), { status: res.status });
    return json;
  }

  async function installationToken(id) {
    const c = tokens.get(id);
    if (c && c.until > now()) return c.token;
    if (!app) {
      const s = await secret.get();
      if (!s.private_key) throw new Error('the App is not set up');
      app = { id: s.app_id, key: s.private_key };
    }
    const r = await gh('POST', `/app/installations/${id}/access_tokens`, appJwt(app.id, app.key, now()));
    tokens.set(id, { token: r.token, until: Date.parse(r.expires_at) - 5 * 60e3 });
    return r.token;
  }

  async function runnerGroup(token) {
    if (groupId) return groupId;
    for (let page = 1; ; page++) {
      const r = await gh('GET', `/orgs/${org}/actions/runner-groups?per_page=100&page=${page}`, token);
      const g = r.runner_groups.find((x) => x.name === env.RUNNER_GROUP);
      if (g) return (groupId = g.id);
      if (r.runner_groups.length < 100) throw new Error(`no runner group named ${env.RUNNER_GROUP}`);
    }
  }

  // This stack's instances that are not terminated, one record each: its job
  // (the ci-runner:job-id tag), its shape from the shape tags, and whether it
  // is still serving that job (pending or running). An instance launched before
  // the shape tags has the default shape, and its capacity is Spot only with
  // the Spot marker (On-Demand has no InstanceLifecycle).
  async function instancesLive() {
    const out = [];
    let NextToken;
    do {
      const r = await ec2.describeInstances({
        Filters: [
          { Name: 'tag:ci-runner:stack', Values: [env.STACK_NAME] },
          { Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'stopped'] },
        ],
        NextToken,
      });
      for (const res of r.Reservations || []) {
        for (const i of res.Instances || []) {
          const t = tagsOf(i.Tags);
          const capacity = CAPACITY[t.capacity] || (i.InstanceLifecycle === 'spot' ? 'spot' : 'on-demand');
          out.push({ id: i.InstanceId, job: t['job-id'], runner: t['runner-id'], name: t.runner, capacity, vcpus: Number(t.vcpus) || DEFAULT_SHAPE.vcpus, serving: ['pending', 'running'].includes(i.State.Name) });
        }
      }
      NextToken = r.NextToken;
    } while (NextToken);
    return out;
  }

  // The tags a runner's instance or task carries: the job, for the notifier
  // and the re-check (#51), and the shape, for the budgets.
  function jobTags(m, name, runnerId, labelsSep) {
    const { vcpus, arch } = shapeOf(m);
    return [
      ['ci-runner:runner', name], ['ci-runner:runner-id', runnerId], ['ci-runner:label', m.label], ['ci-runner:repo', m.repo],
      ['ci-runner:job-id', m.job_id], ['ci-runner:run-id', m.run_id], ['ci-runner:head-sha', m.head_sha],
      ['ci-runner:job-name', m.job_name], ['ci-runner:labels', m.labels.join(labelsSep)],
      ['ci-runner:capacity', m.label], ['ci-runner:vcpus', vcpus], ['ci-runner:arch', arch],
    ];
  }

  // The RunTask of a job's one Fargate task, but for its task definition and
  // its command, which differ for a service job.
  function taskRequest(m, name, runnerId) {
    const { vcpus, arch } = shapeOf(m);
    const azs = env.SUBNET_AZ_IDS.split(',');
    // Inside a task nproc can report the host's CPUs, not the task's, so
    // tools that size their parallelism from it get the task's vCPUs here.
    // The runner's environment reaches every step. No CARGO* or CMAKE*
    // variable: Swatinem/rust-cache hashes them into its key, and a Fargate
    // job would miss the cache an EC2 job saved. The image's entrypoint turns
    // CI_RUNNER_VCPUS into cargo's jobs in ~/.cargo/config.toml instead.
    const environment = [['CI_RUNNER_VCPUS', vcpus], ['MAKEFLAGS', `-j${vcpus}`],
      ...(env.IDLE_SECONDS ? [['IDLE_SECONDS', env.IDLE_SECONDS]] : [])].map(([n, v]) => ({ name: n, value: String(v) }));
    return {
      cluster: env.CLUSTER, count: 1,
      capacityProviderStrategy: [{ capacityProvider: PROVIDER[m.label], weight: 1 }],
      networkConfiguration: { awsvpcConfiguration: {
        subnets: subnets.filter((s, i) => arch !== 'arm64' || azs[i] !== NO_ARM64_AZ),
        securityGroups: [env.SECURITY_GROUP_ID], assignPublicIp: 'ENABLED',
      } },
      overrides: {
        cpu: String(vcpus * 1024), memory: String(vcpus * 4096),
        containerOverrides: [{ name: 'runner', environment }],
      },
      // Labels joined by spaces: ECS refuses a comma in a tag.
      tags: [['ci-runner:stack', env.STACK_NAME], ...jobTags(m, name, runnerId, ' ')].map(ecsTag),
    };
  }

  // One Fargate task. The task definition's start command ends in the image's
  // ci-runner-idle-exit, which runs this command and gives it the idle exit.
  // Overriding the entrypoint or its variables too would lose the hook.
  async function launchTask(m, name, runnerId, jitConfig) {
    const request = taskRequest(m, name, runnerId);
    request.overrides.containerOverrides[0].command = ['./run.sh', '--jitconfig', jitConfig];
    return startedTask(await ecs.runTask({ ...request, taskDefinition: shapeOf(m).arch === 'arm64' ? env.ARM64_TASK_DEFINITION : env.TASK_DEFINITION }));
  }

  // One Fargate task holding the job and its services (./services.js), or
  // nothing for a job that ended on GitHub before its task took it over.
  async function launchServiceTask(m, name, runnerId, jitConfig, { readJob, readWorkflow, remaining }) {
    const job = { repo: m.repo, job_id: m.job_id };
    const { vcpus, arch } = shapeOf(m);
    const { failure, unassigned, ...outcome } = await launchServiceJob({
      repo: m.repo, name, runnerId, jitConfig, arch, request: taskRequest(m, name, runnerId), readJob, readWorkflow, queued: m, remaining,
      // A job larger than a budget would wait there until it is given up (#83).
      capacity: m.label, other: Object.keys(PROVIDER).find((l) => l !== m.label && vcpus <= Number(budgets[CAPACITY[l]])),
      // Without `handoff`, by which the runbook counts one line for each job.
      retrying: (retry) => log(JSON.stringify({ ...job, ...retry })),
    });
    if (failure) throw Object.assign(new Error(failure), { unassigned });
    log(JSON.stringify({ ...job, ...outcome }));
    return ['failed', 'cancelled'].includes(outcome.handoff) ? undefined : outcome.task;
  }

  // The cluster's tasks, one record each, as instancesLive. A task holds its
  // vCPUs until it is STOPPED: one told to stop (desired STOPPED) still holds
  // them while it deprovisions, but is no longer serving its job.
  async function tasksLive() {
    const out = [];
    for (const desiredStatus of ['RUNNING', 'STOPPED']) {
      let nextToken;
      do {
        const r = await ecs.listTasks({ cluster: env.CLUSTER, desiredStatus, nextToken });
        if ((r.taskArns || []).length) {
          const d = await ecs.describeTasks({ cluster: env.CLUSTER, tasks: r.taskArns, include: ['TAGS'] });
          for (const task of d.tasks || []) {
            const t = tagsOf(task.tags);
            if (task.lastStatus === 'STOPPED') continue;
            out.push({ id: task.taskArn, job: t['job-id'], runner: t['runner-id'], name: t.runner, capacity: CAPACITY[t.capacity], vcpus: Number(t.vcpus) || DEFAULT_SHAPE.vcpus, serving: desiredStatus === 'RUNNING' });
          }
        }
        nextToken = r.nextToken;
      } while (nextToken);
    }
    return out;
  }

  async function launchInstance(m, name, runnerId, jitConfig) {
    const { vcpus, arch } = shapeOf(m);
    // Each architecture has its own launch template, for its own AL2023 image.
    const lt = arch === 'arm64' ? env.ARM64_LAUNCH_TEMPLATE_ID : env.LAUNCH_TEMPLATE_ID;
    const userData = renderCloudConfig({ jitConfig, ...(env.IDLE_SECONDS ? { idleSeconds: Number(env.IDLE_SECONDS) } : {}) });
    // CreateFleet can't override user-data: a version per launch carries it.
    const v = await ec2.createLaunchTemplateVersion({
      LaunchTemplateId: lt, SourceVersion: '$Default', VersionDescription: name,
      LaunchTemplateData: { UserData: Buffer.from(userData).toString('base64') },
    });
    const version = String(v.LaunchTemplateVersion.VersionNumber);
    const type = CAPACITY[m.label];
    const tag = (Key, Value) => ({ Key, Value: String(Value).slice(0, 256) });
    try {
      const fleet = await ec2.createFleet({
        Type: 'instant',
        TargetCapacitySpecification: { TotalTargetCapacity: 1, DefaultTargetCapacityType: type },
        ...(type === 'spot' ? { SpotOptions: { AllocationStrategy: 'capacity-optimized' } } : { OnDemandOptions: { AllocationStrategy: 'lowest-price' } }),
        LaunchTemplateConfigs: [{
          LaunchTemplateSpecification: { LaunchTemplateId: lt, Version: version },
          Overrides: FAMILIES[arch].flatMap((f) => subnets.map((SubnetId) => ({ InstanceType: `${f}.${SIZES[vcpus]}`, SubnetId }))),
        }],
        TagSpecifications: [{
          ResourceType: 'instance',
          Tags: jobTags(m, name, runnerId, ',').map(([k, v]) => tag(k, v)),
        }],
      });
      const id = fleet.Instances && fleet.Instances[0] && fleet.Instances[0].InstanceIds[0];
      if (!id) {
        const errs = [...new Set((fleet.Errors || []).map((e) => `${e.ErrorCode}: ${e.ErrorMessage}`))];
        throw new Error(`no instance launched: ${errs.join('; ') || 'no error given'}`);
      }
      return id;
    } finally {
      await ec2.deleteLaunchTemplateVersions({ LaunchTemplateId: lt, Versions: [version] });
    }
  }

  // The waiting line of each capacity, a table that every copy of the launcher
  // shares. A place's key is its capacity and its order: when the job's first
  // message reached the queue, or when GitHub last held the job back.
  const placeKey = (m) => ({ capacity: { S: CAPACITY[m.label] }, place: { S: `${m.line_from || m.first_seen}#${m.job_id}` } });

  // Without its table the budget alone decides, as it did before the line: a call
  // that fails is logged, and never fails the job.
  async function lineCall(m, op, input) {
    try {
      return await dynamodb[op]({ TableName: env.WAITING_TABLE, ...input });
    } catch (e) {
      log(JSON.stringify({ repo: m.repo, job_id: m.job_id, no_line: `${op}: ${e.message}` }));
      return {};
    }
  }

  // Takes the job's place, or renews it. Once the job launches, its place names
  // the runner.
  const takePlace = (m, state, runner) => lineCall(m, 'putItem', { Item: {
    ...placeKey(m), job: { S: String(m.job_id) }, vcpus: { N: String(shapeOf(m).vcpus) },
    until: { N: String(Math.floor(now() / 1000) + PLACE_SECONDS[state]) }, ...(runner && { runner: { S: runner } }),
  } });
  const leaveLine = (m) => lineCall(m, 'deleteItem', { Key: placeKey(m) });

  // The vCPUs that the line keeps from a job: those of each job before it, counted
  // once however many messages it has, and of each launch whose machine isn't
  // listed yet, wherever its place is.
  async function vcpusKept(m, machines) {
    const { capacity, place } = placeKey(m);
    const listed = new Set(machines.map((x) => x.name));
    const kept = new Map();
    let ExclusiveStartKey;
    do {
      const r = await lineCall(m, 'query', {
        // Named with a #, since DynamoDB reserves the word capacity.
        KeyConditionExpression: '#capacity = :capacity', ExpressionAttributeNames: { '#capacity': 'capacity' },
        ExpressionAttributeValues: { ':capacity': capacity }, ConsistentRead: true, ExclusiveStartKey,
      });
      for (const i of r.Items || []) {
        const counts = i.runner ? !listed.has(i.runner.S) : i.place.S < place.S && i.job.S !== String(m.job_id);
        if (counts && Number(i.until.N) > now() / 1000) kept.set((i.runner || i.job).S, Number(i.vcpus.N));
      }
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return [...kept.values()].reduce((n, v) => n + v, 0);
  }

  // Whether a machine's runner is busy on GitHub. A machine with no runner-id
  // tag, or whose runner GitHub no longer has, is taken as not busy.
  async function runnerBusy(x, token) {
    if (!x.runner) return false;
    const r = await gh('GET', `/orgs/${org}/actions/runners/${x.runner}`, token).catch((e) => { if (e.status !== 404) throw e; });
    return Boolean(r && r.busy);
  }

  // One check of a job. It returns true if the job's place in line stays: it
  // waits for the budget, or has just launched.
  async function handle(received, remaining) {
    // GitHub sends queued before it can read the job (#60). A job never read
    // yet that reads 404 is tried again on a new message, as a deferral is, so
    // waiting never counts towards the dead-letter queue; past the bound it is
    // dropped. One read before (it has had a launch, or was re-sent marked
    // read) and now 404 is gone (a deleted run), and is dropped at once.
    const { unreadable_since: since, read: wasRead, ...m } = received;
    const job = { repo: m.repo, job_id: m.job_id };
    const launches = Number.isInteger(m.launches) && m.launches > 0 ? m.launches : 0;
    // A message re-sent with no launch yet carries that its job was read.
    const onward = launches ? m : { ...m, read: true };
    const token = await installationToken(m.installation_id);
    // A service job is read for minutes, so look up the token each time.
    // With `ms`, both calls end by then. A 404 returns no evidence.
    const readFromRepo = async (path, ms) => {
      readEnds = ms && now() + ms;
      try {
        const fresh = await installationToken(m.installation_id);
        return await gh('GET', `/repos/${m.repo}${path}`, fresh).catch((e) => { if (e.status !== 404) throw e; });
      } finally {
        readEnds = undefined;
      }
    };
    const read = (ms) => readFromRepo(`/actions/jobs/${m.job_id}`, ms);
    // workflow_job alone doesn't tell a push from pull_request_target.
    // Read this attempt of the caller, even when a newer attempt exists.
    const readWorkflow = async (ms) => {
      const until = now() + ms;
      const repository = await readFromRepo('', ms);
      const run = await readFromRepo(`/actions/runs/${m.run_id}/attempts/${m.volume.run_attempt}`, Math.max(1, until - now()));
      return { repository, run };
    };
    // Whether GitHub still has the job queued; a job it hasn't is dropped, logged.
    const queued = (j) => {
      const dropped = !j ? 'job not found' : j.status !== 'queued' && j.status;
      if (dropped) log(JSON.stringify({ ...job, dropped }));
      return !dropped;
    };

    const first = await read();
    if (!first && !launches && wasRead !== true) {
      const from = Number.isFinite(since) ? since : now();
      if (now() - from < UNREADABLE_BOUND_MS) {
        await sqs.sendMessage({ QueueUrl: env.QUEUE_URL, MessageBody: JSON.stringify({ ...m, unreadable_since: from }), DelaySeconds: UNREADABLE_RETRY_SECONDS });
        return log(JSON.stringify({ ...job, retrying: 'job not readable yet', since: new Date(from).toISOString() }));
      }
      return log(JSON.stringify({ ...job, dropped: 'job not found', never_readable_s: Math.round((now() - from) / 1000) }));
    }
    if (!queued(first)) return;
    const queuedFor = now() - m.first_seen;
    if (queuedFor >= QUEUED_BOUND_MS) return log(JSON.stringify({ ...job, dropped: 'queued too long', queued_h: Math.round(queuedFor / 3600e3) }));

    // One listing serves both checks. A job whose runner is still serving it is
    // not launched again: its check goes on, so a runner that idles out without
    // the job is replaced by a later check (#51). A runner busy while its job is
    // still queued runs another job (a swap, which only a job without a job
    // label can cause: ADR-0004), and so serves this one no more.
    const type = CAPACITY[m.label];
    const machines = await (PROVIDER[m.label] ? tasksLive() : instancesLive());
    const serving = machines.filter((x) => x.serving && x.job === String(m.job_id));
    const swapped = [];
    for (const x of serving) {
      if (!(await runnerBusy(x, token))) {
        await sqs.sendMessage(checkLater(onward));
        return log(JSON.stringify({ ...job, served: x.id }));
      }
      swapped.push(x.id);
    }
    // Every runner of the job is busy: one may have just taken the job itself.
    if (swapped.length && !queued(await read())) return;

    // Launched before and not served now: wait out the gap before a relaunch.
    // A newly swapped job doesn't wait: its runner took another job, and it
    // gets a runner now, as it did when the webhook re-queued it. The message
    // remembers the swapped machines, so one still busy on a later check (the
    // relaunch's runner gone, the job still held) waives the gap only once.
    const known = Array.isArray(m.swapped) ? m.swapped : [];
    const newlySwapped = swapped.some((id) => !known.includes(id));
    if (launches && !newlySwapped && now() - m.launched_at < relaunchGapMs(launches)) {
      await sqs.sendMessage(checkLater(m));
      return log(JSON.stringify({ ...job, waiting: `relaunch ${launches + 1} from ${new Date(m.launched_at + relaunchGapMs(launches)).toISOString()}` }));
    }

    // A job launches only when the budget has room for it and for every job
    // before it in line, or small jobs would take each vCPU that comes free and a
    // large one would never launch. Otherwise it goes back on the queue as a new
    // message, so retries don't pile up towards the dead-letter queue.
    const budget = Number(budgets[type]);
    const held = machines.filter((x) => x.capacity === type).reduce((n, x) => n + x.vcpus, 0);
    const { vcpus } = shapeOf(m);
    // A job larger than the whole budget never launches (#83): it takes no place,
    // or it would close the capacity.
    const fits = vcpus <= budget;
    // The place comes before the look at the line, so that of two jobs checked at
    // the same moment the later one counts the earlier.
    if (fits) await takePlace(m, 'waiting');
    const kept = fits ? await vcpusKept(m, machines) : 0;
    if (held + kept + vcpus > budget) {
      await sqs.sendMessage({ QueueUrl: env.QUEUE_URL, MessageBody: JSON.stringify(onward), DelaySeconds: 60 });
      log(JSON.stringify({ ...job, deferred: `${held}+${vcpus} of ${budget} ${type} vCPUs`, ...(kept && { kept_vcpus: kept }), ...(swapped.length && { swapped }) }));
      return fits;
    }

    // The sweeper reads the UTC mint stamp in the name as the registration's
    // grace period, and matches the runner to its instance by these tags.
    const stamp = new Date(now()).toISOString().replace(/\D/g, '').slice(0, 14);
    const name = `${env.STACK_NAME}-${stamp}-${m.job_id}`;
    await takePlace(m, 'launching', name);
    let r;
    try {
      r = await gh('POST', `/orgs/${org}/actions/runners/generate-jitconfig`, token, {
        name, runner_group_id: await runnerGroup(token), labels: m.labels, work_folder: '_work',
      });
      // On EC2 a job's services run in Docker, so the service label changes nothing.
      const launch = !PROVIDER[m.label] ? launchInstance : m.services === true ? launchServiceTask : launchTask;
      const machine = await launch(m, name, r.runner.id, r.encoded_jit_config, { readJob: read, readWorkflow, remaining });
      // GitHub never queues an accepted job again, so there is nothing to check.
      if (!machine) return;
      await takePlace(m, 'launched', name);
      log(JSON.stringify({ ...job, launched: machine, runner: name, label: m.label, ...shapeOf(m), ...(swapped.length && { swapped }) }));
    } catch (e) {
      // Unregister now rather than leave it to the sweeper; the retry mints anew.
      // A service job's launch may have outlasted the token.
      if (r) {
        await installationToken(m.installation_id)
          .then((fresh) => gh('DELETE', `/orgs/${org}/actions/runners/${r.runner.id}`, fresh)).catch(() => {});
      }
      // A failed launch frees the job's vCPUs for the others until its retry, which
      // takes the same place again. With no runner nothing was launched, so the job
      // goes on waiting in its place.
      await (r ? leaveLine(m) : takePlace(m, 'waiting'));
      if (!e.unassigned) throw e;
      // A service job GitHub held back (a concurrency group) is tried again at
      // the next check. It had no machine, so no launch is counted, and none of
      // the message's retries is spent. It goes to the end of the line: a few such
      // jobs, each back at the front in turn, would hold up the rest for good.
      log(JSON.stringify({ ...job, unassigned: e.message }));
      await sqs.sendMessage(checkLater({ ...onward, line_from: now() }));
      return;
    }
    // After the launch, so a failed send here never removes a live runner: the
    // retry then finds it served and sends the check.
    const remembered = [...new Set([...known, ...swapped])];
    await sqs.sendMessage(checkLater({ ...m, launches: launches + 1, launched_at: now(), ...(remembered.length && { swapped: remembered }) }));
    return true;
  }

  return async (event, context) => {
    const batchItemFailures = [];
    for (const rec of event.Records || []) {
      let m;
      try { m = JSON.parse(rec.body); } catch { m = null; }
      if (!valid(m, org)) { log(JSON.stringify({ dropped: 'malformed message', messageId: rec.messageId })); continue; }
      // Every message of the job carries when its first one reached the queue. A
      // failed message comes back unchanged, so one without it is dated by when SQS
      // got it, which is the same at every try.
      if (!Number.isFinite(m.first_seen)) m.first_seen = Number(rec.attributes && rec.attributes.SentTimestamp) || now();
      // After an error the place stays as handle left it: a waiting job still has it
      // at its retry, unless the check fails twice in a row.
      let stays = true;
      try {
        stays = await handle(m, () => context.getRemainingTimeInMillis());
      } catch (e) {
        log(JSON.stringify({ repo: m.repo, job_id: m.job_id, error: String(e.message || e) }));
        try {
          await sqs.changeMessageVisibility({ QueueUrl: env.QUEUE_URL, ReceiptHandle: rec.receiptHandle, VisibilityTimeout: RETRY_SECONDS });
        } catch (err) {
          log(JSON.stringify({ repo: m.repo, job_id: m.job_id, retry: `only after the queue's visibility timeout: ${err.message}` }));
        }
        batchItemFailures.push({ itemIdentifier: rec.messageId });
      }
      // Any other end frees the job's vCPUs for the others.
      if (stays !== true) await leaveLine(m);
    }
    return { batchItemFailures };
  };
}

module.exports = { createHandler };

// The service path's own adapters, made at the first service job of this copy,
// so that ordinary jobs never wait for their SDK clients to load.
function liveServices(ecs, ddbc, within, describeSnapshots) {
  const ECS = require('@aws-sdk/client-ecs');
  const S3 = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  const CF = require('@aws-sdk/client-cloudformation');
  const sm = require('@aws-sdk/client-secrets-manager');
  const { DynamoDBDocument } = require('@aws-sdk/lib-dynamodb');
  const catalog = DynamoDBDocument.from(ddbc);
  const s3c = new S3.S3Client({});
  // An accepted job is lost if a call for it is throttled for good.
  const cfc = new CF.CloudFormationClient({ maxAttempts: 8 });
  const smc = new sm.SecretsManagerClient({ maxAttempts: 8 });
  // The service module repeats a request itself, to know what became of each.
  const once = new ECS.ECSClient({ maxAttempts: 1 });
  const object = (Key) => new S3.GetObjectCommand({ Bucket: process.env.RUNNER_BUCKET, Key });
  return createServices({
    ec2: { describeSnapshots },
    catalog: {
      get: (i, ms) => catalog.get(i, within(ms)),
      put: (i, ms) => catalog.put(i, within(ms)),
      transactWrite: (i, ms) => catalog.transactWrite(i, within(ms)),
      update: (i, ms) => catalog.update(i, within(ms)),
    },
    s3: {
      // The time is for the body too, which the SDK's signal may not cover.
      get: (key, ms) => new Promise((resolve, reject) => {
        const late = setTimeout(() => reject(new Error(`reading ${key} took more than ${ms / 1000} s`)), ms);
        s3c.send(object(key), within(ms)).then((r) => r.Body.transformToByteArray()).then((b) => resolve(Buffer.from(b)), reject).finally(() => clearTimeout(late));
      }),
      // The role's s3:GetObject covers it, and with its s3:ListBucket S3 answers 404 for
      // what isn't there, not 403. S3 gives no words here, only a status.
      has: (key, ms) => s3c.send(new S3.HeadObjectCommand({ Bucket: process.env.RUNNER_BUCKET, Key: key }), within(ms)).then(() => true, (e) => {
        if (e.$metadata?.httpStatusCode === 404) return false;
        throw new Error(`${key} can't be looked for: ${e.name} ${e.$metadata?.httpStatusCode ?? e.message}`);
      }),
      link: (key, expiresIn) => getSignedUrl(s3c, object(key), { expiresIn }),
    },
    cloudformation: {
      createStack: (i, ms) => cfc.send(new CF.CreateStackCommand(i), within(ms)),
      describeStacks: (i, ms) => cfc.send(new CF.DescribeStacksCommand(i), within(ms)),
      describeStackEvents: (i, ms) => cfc.send(new CF.DescribeStackEventsCommand(i), within(ms)),
    },
    jobSecret: { put: (i, ms) => smc.send(new sm.PutSecretValueCommand(i), within(ms)) },
    ecs: { ...ecs, runTask: (i, ms) => once.send(new ECS.RunTaskCommand(i), within(ms)) },
    env: process.env,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    tmp: os.tmpdir(),
  });
}

let live;
let services;
module.exports.handler = async (event, context) => {
  if (!live) {
    const sm = require('@aws-sdk/client-secrets-manager');
    const EC2 = require('@aws-sdk/client-ec2');
    const SQS = require('@aws-sdk/client-sqs');
    const ECS = require('@aws-sdk/client-ecs');
    const DDB = require('@aws-sdk/client-dynamodb');
    const sqsc = new SQS.SQSClient({});
    const ecsc = new ECS.ECSClient({});
    const smc = new sm.SecretsManagerClient({});
    const ec2c = new EC2.EC2Client({});
    const ddbc = new DDB.DynamoDBClient({});
    // Its tries included; without a time, the SDK waits for as long as it takes.
    const within = (ms) => (ms ? { abortSignal: AbortSignal.timeout(ms) } : {});
    const describeSnapshots = (i, ms) => ec2c.send(new EC2.DescribeSnapshotsCommand(i), within(ms));
    const ecs = {
      runTask: (i) => ecsc.send(new ECS.RunTaskCommand(i)),
      listTasks: (i, ms) => ecsc.send(new ECS.ListTasksCommand(i), within(ms)),
      describeTasks: (i, ms) => ecsc.send(new ECS.DescribeTasksCommand(i), within(ms)),
      stopTask: (i, ms) => ecsc.send(new ECS.StopTaskCommand(i), within(ms)),
    };
    live = createHandler({
      secret: { get: async () => JSON.parse((await smc.send(new sm.GetSecretValueCommand({ SecretId: process.env.SECRET_ARN }))).SecretString) },
      fetch: (url, { timeout, ...init }) => globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(timeout) }),
      ec2: {
        createLaunchTemplateVersion: (i) => ec2c.send(new EC2.CreateLaunchTemplateVersionCommand(i)),
        createFleet: (i) => ec2c.send(new EC2.CreateFleetCommand(i)),
        deleteLaunchTemplateVersions: (i) => ec2c.send(new EC2.DeleteLaunchTemplateVersionsCommand(i)),
        describeInstances: (i) => ec2c.send(new EC2.DescribeInstancesCommand(i)),
      },
      ecs,
      dynamodb: {
        putItem: (i) => ddbc.send(new DDB.PutItemCommand(i), within(LINE_CALL_MS)),
        query: (i) => ddbc.send(new DDB.QueryCommand(i), within(LINE_CALL_MS)),
        deleteItem: (i) => ddbc.send(new DDB.DeleteItemCommand(i), within(LINE_CALL_MS)),
      },
      sqs: {
        sendMessage: (i) => sqsc.send(new SQS.SendMessageCommand(i)),
        changeMessageVisibility: (i) => sqsc.send(new SQS.ChangeMessageVisibilityCommand(i)),
      },
      launchServiceJob: (i) => (services ??= liveServices(ecs, ddbc, within, describeSnapshots))(i),
      now: Date.now,
      env: process.env,
    });
  }
  return live(event, context);
};
