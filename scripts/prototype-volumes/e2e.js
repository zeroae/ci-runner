// PROTOTYPE. A disposable branch and isolated broker. Run with e2e.sh.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { CloudFormation } = require('@aws-sdk/client-cloudformation');
const { DynamoDB } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocument } = require('@aws-sdk/lib-dynamodb');
const { EC2 } = require('@aws-sdk/client-ec2');
const { ECS } = require('@aws-sdk/client-ecs');
const { SecretsManager } = require('@aws-sdk/client-secrets-manager');
const { S3, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { createServices } = require('../../functions/services');
const proofStack = require('./proof-stack');
const [arch, variant = 'full'] = process.argv.slice(2);
const { REPO } = process.env;
const name = 'vproof-' + crypto.randomBytes(6).toString('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), name));
const cf = new CloudFormation(),
  ec2 = new EC2(),
  ecs = new ECS(),
  s3 = new S3();
const sm = new SecretsManager();
const db = DynamoDBDocument.from(new DynamoDB({}));
const cluster = 'ci-runner';
const TableName = name;
const tags = [{ Key: 'volume-proof', Value: name }];
const stacks = [],
  runners = [],
  tasks = [];
const file = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
const emit = (event, fields = {}) => console.log(JSON.stringify({ event, at: Date.now(), ...fields }));
const requireProof = (ok, why) => {
  if (!ok) throw Error(why);
};
const outputs = stack => Object.fromEntries(stack.Outputs.map(o => [o.OutputKey, o.OutputValue]));
const get = async pk => (await db.get({ TableName, Key: { pk }, ConsistentRead: true })).Item;
const put = Item => db.put({ TableName, Item, ConditionExpression: 'attribute_not_exists(pk)' });
let meta, commit, run, stack, env, infra, s3Files, network, cap;
function github(part, body, method) {
  const value = execFileSync(
    'gh',
    ['api', '-X', method || (body ? 'POST' : 'GET'), 'repos/' + REPO + part, ...(body ? ['--input', '-'] : [])],
    { input: body && JSON.stringify(body), stdio: ['pipe', 'pipe', 'pipe'], timeout: 25000 }
  );
  return value.length ? JSON.parse(value) : undefined;
}
const jobs = () => github('/actions/runs/' + run + '/jobs').jobs;
const identity = j => [meta.id, run, j.run_attempt, j.check_run_url.split('/').pop()].join('/');
async function wait(reason, fn, seconds = 180, interval = 1300) {
  const end = Date.now() + seconds * 1000;
  do {
    const result = await fn();
    if (result) return result;
    await sleep(interval);
  } while (Date.now() < end);
  throw Error('Timed out: ' + reason);
}

async function create(input) {
  const result = await cf.createStack(input);
  stacks.push(result.StackId);
  return result;
}
async function capacity() {
  const list = await ecs.listTasks({ cluster });
  if (list.nextToken) return false;
  const running = list.taskArns.length ? (await ecs.describeTasks({ cluster, tasks: list.taskArns })).tasks : [];
  return (
    running.filter(t => t.capacityProviderName !== 'FARGATE_SPOT').reduce((sum, t) => sum + Number(t.cpu), 0) + 4096 <=
    cap * 1024
  );
}
async function start() {
  requireProof(
    REPO &&
      ['arm64', 'x64'].includes(arch) &&
      ['full', 'sibling', 'layout', 'race', 'failure', 'cancel', 'read', 'missing'].includes(variant),
    'Expected REPO and a supported architecture and variant'
  );
  meta = github('');
  stack = (await cf.describeStacks({ StackName: cluster })).Stacks[0];
  const params = Object.fromEntries(stack.Parameters.map(p => [p.ParameterKey, p.ParameterValue]));
  requireProof(
    meta.private &&
      !meta.archived &&
      meta.permissions.admin &&
      meta.owner.login === params.GitHubOrg &&
      meta.name === params.CanaryRepo &&
      String(meta.owner.id) === params.GitHubOrgId,
    'Use the configured private canary'
  );
  cap = Number(params.FargateVcpuCap);
  await wait('On-Demand capacity', capacity);
  const out = outputs(stack);
  const base = (await ecs.describeTaskDefinition({ taskDefinition: out.TaskDefinitionArn })).taskDefinition;
  const runner = base.containerDefinitions[0];
  env = {
    PATH: process.env.PATH,
    STACK_NAME: name,
    RUNNER_IMAGE: runner.image,
    EXECUTION_ROLE_ARN: base.executionRoleArn,
    RUNNER_LOG_GROUP: runner.logConfiguration.options['awslogs-group'],
  };
  const { Subnets } = await ec2.describeSubnets({ SubnetIds: out.SubnetIds.split(',') });
  network = {
    awsvpcConfiguration: {
      assignPublicIp: 'ENABLED',
      securityGroups: [out.SecurityGroupId],
      subnets: Subnets.filter(s => s.AvailabilityZoneId !== 'use1-az3').map(s => s.SubnetId),
    },
  };
  const Bucket = out.RunnerBucketName;
  const version = (await (await s3.getObject({ Bucket, Key: 'live' })).Body.transformToString()).trim();
  requireProof(/^\d+\.\d+\.\d+-[a-f0-9]{12}$/.test(version), 'Unexpected version');
  const directory = path.resolve('build/patched-runner', version);
  // The local launcher needs its host's native patched listener. The task uses the published archive.
  const archive = os.arch() === 'arm64' ? 'task-arm64.tar.gz' : 'task.tar.gz';
  execFileSync('tar', ['-C', tmp, '-xzf', path.join(directory, archive), './bin']);
  const listener = execFileSync('tar', ['--format=ustar', '-C', tmp, '-czf', '-', 'bin'], {
    maxBuffer: 128 * 1024 ** 2,
  });
  s3Files = {
    get: async key => (key === 'live' ? version : listener),
    has: async Key => !!(await s3.headObject({ Bucket, Key })),
    link: (Key, expiresIn) => getSignedUrl(s3, new GetObjectCommand({ Bucket, Key }), { expiresIn }),
  };
  emit('provision', { name, arch, variant, version });
  const template = proofStack(name, meta, stack.StackId.split(':')[4]);
  await create({
    StackName: name,
    TemplateBody: JSON.stringify(template),
    Tags: tags,
    Capabilities: ['CAPABILITY_NAMED_IAM'],
  });
  infra = await wait(
    'broker stack',
    async () => {
      const [s] = (await cf.describeStacks({ StackName: name })).Stacks;
      if (s.StackStatus === 'CREATE_COMPLETE') return outputs(s);
      if (s.StackStatus !== 'CREATE_IN_PROGRESS') {
        for (const e of (await cf.describeStackEvents({ StackName: name })).StackEvents.filter(
          e => e.ResourceStatus === 'CREATE_FAILED'
        ))
          emit('create failed', {
            resource: e.LogicalResourceId,
            reason: e.ResourceStatusReason.split(' (Service:')[0]
              .replaceAll(REPO, '<repo>')
              .replace(/\d{12}/g, '<account>')
              .slice(0, 230),
          });
        throw Error('broker provisioning failed');
      }
    },
    240,
    2500
  );
  await put({ pk: 'head', generation: 0 });
}

function workflow() {
  let yml = file('job.yml')
    .replaceAll('PROBE_LABEL', name)
    .replace('timeout-minutes: 5', 'timeout-minutes: 12')
    .replace("SAVE: 'true'", "SAVE: 'true'\n          WAIT_FOR_SNAPSHOT: 'true'");
  if (variant === 'sibling')
    yml = yml
      .replace('workspace:${{ github.workspace }}', 'build:${{ github.workspace }}/target')
      .replace('path: .', 'path: src')
      .replace('clean: false', 'clean: true');
  if (['failure', 'cancel', 'missing', 'read', 'layout'].includes(variant)) yml = yml.replace('[one, two]', '[one]');
  if (variant === 'missing') yml = yml.replace('      id-token: write\n', '');
  if (variant === 'read') {
    yml += yml
      .slice(yml.indexOf('  build:\n'))
      .replace('  build:', '  reader:\n    needs: build')
      .replace('      id-token: write\n', '')
      .replace("SAVE: 'true'", "SAVE: 'false'");
  }
  if (variant === 'layout') {
    const job = yml.slice(yml.indexOf('  build:\n'));
    yml = yml.slice(0, yml.indexOf('        env:')) + job.slice(job.indexOf('    steps:'));
    yml += job.replace('  build:', '  extend:\n    needs: build');
    yml += job
      .replace('  build:', '  move:\n    needs: extend')
      .replace(
        'registry:/home/runner/.cargo/registry',
        [
          'registry:/home/runner/.cache/build',
          '          - fresh:/home/runner/.cache/extra',
          '      sidecar:',
          '        image: public.ecr.aws/docker/library/redis:7-alpine',
          '        volumes: [registry:/data]',
          '        options: >-',
          '          --health-cmd "test ! -e /data/.proof && touch /data/sidecar && redis-cli ping"',
          '          --health-interval 5s --health-timeout 5s --health-retries 10',
        ].join('\n')
      );
  }
  if (variant === 'failure') yml += '      - run: exit 1\n';
  if (variant === 'cancel') yml += '      - name: Hold for cancellation\n        run: sleep 120\n';
  if (variant === 'race')
    yml = yml
      .replace(/    concurrency:\n      group: .*\n/, '')
      .replace("WAIT_FOR_SNAPSHOT: 'true'", "WAIT_FOR_SNAPSHOT: 'false'")
      .replace('self-hosted, ' + name, 'self-hosted, "' + name + '-${{ matrix.lane }}"');
  const tree = github('/git/trees', {
    tree: [{ path: '.github/workflows/probe.yml', type: 'blob', mode: '100644', content: yml }],
  });
  commit = github('/git/commits', { tree: tree.sha, message: 'Disposable EBS handoff proof', parents: [] }).sha;
  github('/git/refs', { ref: 'refs/heads/' + name, sha: commit });
}
const snapshot = async id => (await ec2.describeSnapshots({ SnapshotIds: [id] })).Snapshots[0];

// The controller independently reads the final GitHub attempt. Only its CAS can publish.
async function publish(pk, index) {
  const row = await get(pk);
  const job = github('/actions/jobs/' + row.job);
  requireProof(identity(job) === pk && job.runner_id === row.runner && job.status === 'completed', 'Final job binding');
  if (job.conclusion !== 'success') {
    emit('discard', { index, conclusion: job.conclusion });
    return;
  }
  const began = Date.now();
  const completed = await wait(
    'snapshot ready',
    async () => {
      const current = await snapshot(row.snapshot);
      if (current.State === 'error') throw Error('Snapshot failed');
      return current.State === 'completed' && current;
    },
    300
  );
  requireProof(completed.VolumeId === row.disk && completed.Encrypted, 'Wrong snapshot source');
  await db.update({
    TableName,
    Key: { pk: 'head' },
    UpdateExpression: 'SET generation = :next, #snap = :s',
    ConditionExpression: 'generation = :old',
    ExpressionAttributeNames: { '#snap': 'snapshot' },
    ExpressionAttributeValues: { ':old': row.generation, ':next': row.generation + 1, ':s': row.snapshot },
  });
  emit('publish', {
    index,
    waited_ms: Date.now() - began,
    generation: row.generation + 1,
    ebs_ms: completed.CompletionTime - completed.StartTime,
  });
  return row.snapshot;
}

// Apply the marker to the actual service job template. Only the runner gets the disk.
function configure(input, ctx) {
  const body = JSON.parse(input.TemplateBody);
  const family = input.StackName;
  const task = body.Resources.TaskDefinition.Properties;
  body.Resources.Secret.Properties.Name = 'ci-runner-job-' + family;
  const runner = task.ContainerDefinitions[0];
  if (!runner.DependsOn.length) delete runner.DependsOn;
  task.Volumes = [...(task.Volumes || []), { Name: 'saved', ConfiguredAtLaunch: true }];
  runner.MountPoints = [...(runner.MountPoints || []), { SourceVolume: 'saved', ContainerPath: ctx.mount }];
  const layout = runner.Environment.find(e => e.Name === 'SERVICE_LAYOUT');
  layout.Value = JSON.stringify([
    { ...ctx.marker, env: Object.keys(ctx.marker.env || {}) },
    ...JSON.parse(layout.Value),
  ]);
  const values = {
    PROOF_MOUNT: ctx.mount,
    PROOF_INVOKER: infra.Invoke,
    PROOF_BROKER: name,
    PROOF_RESTORED: ctx.seed ? 'yes' : 'no',
    PROOF_LAYOUT: ctx.layout || '',
    ACTIONS_RUNNER_HOOK_JOB_STARTED: '/probe/setup.sh',
    ACTIONS_RUNNER_HOOK_JOB_COMPLETED: '/probe/save.sh',
  };
  runner.Environment.push(...Object.entries(values).map(([Name, Value]) => ({ Name, Value })));
  const hookFiles = execFileSync('tar', [
    '-C',
    __dirname,
    '-czf',
    '-',
    'observe.js',
    'setup.sh',
    'save.sh',
    'request-save.js',
  ]);
  const report = Buffer.from(JSON.stringify({ services: [ctx.marker] })).toString('base64');
  const start = runner.EntryPoint.pop();
  requireProof(runner.EntryPoint.at(-1) === '-c', 'Unexpected runner entrypoint');
  runner.EntryPoint.push(
    [
      'sudo install -d -o runner /probe "$PROOF_MOUNT" /home/runner/_work',
      'mkdir /tmp/held',
      'echo ' + report + ' | base64 -d >/tmp/held/services',
      'echo ' + hookFiles.toString('base64') + ' | base64 -d | tar -C /probe -xzf -',
      start,
    ].join('\n')
  );
  return create({ ...input, Tags: tags, TemplateBody: JSON.stringify(body) });
}

async function launch(index) {
  await wait('capacity', capacity);
  const label = variant === 'race' ? name + (index === 1 ? '-one' : '-two') : name;
  const queued = await wait('queued job', () => jobs().find(j => j.status === 'queued' && j.labels.includes(label)));
  const id = queued.id;
  const readJob = async () => github('/actions/jobs/' + id);
  const runnerName = name + '-' + index;
  const jit = github('/actions/runners/generate-jitconfig', {
    name: runnerName,
    runner_group_id: 1,
    labels: ['self-hosted', label],
    work_folder: '_work',
  });
  const runnerId = jit.runner.id;
  runners.push(runnerId);
  const ctx = {};
  const request = {
    cluster,
    networkConfiguration: network,
    capacityProviderStrategy: [{ capacityProvider: 'FARGATE', weight: 1 }],
    platformVersion: '1.4.0',
    overrides: { cpu: '2048', memory: '8192' },
    tags: [
      { key: 'ci-runner:capacity', value: 'ci-fargate' },
      { key: 'ci-runner:vcpus', value: '2' },
      { key: 'volume-proof', value: name },
    ],
  };
  const deadline = Date.now() + 900000;
  const launcher = createServices({
    now: Date.now,
    sleep,
    tmp: path.join(tmp, String(index)),
    env,
    s3: s3Files,
    jobSecret: { put: input => sm.putSecretValue(input) },
    cloudformation: {
      createStack: input => configure(input, ctx),
      describeStacks: input => cf.describeStacks(input),
      describeStackEvents: input => cf.describeStackEvents(input),
    },
    ecs: {
      describeTasks: input => ecs.describeTasks(input),
      listTasks: input => ecs.listTasks(input),
      stopTask: input => ecs.stopTask(input),
      runTask: async input => {
        await wait('capacity', capacity);
        const family = input.startedBy;
        const disk = {
          roleArn: infra.Disk,
          volumeType: 'gp3',
          sizeInGiB: 50,
          encrypted: true,
          filesystemType: 'ext4',
          terminationPolicy: { deleteOnTermination: true },
          snapshotId: ctx.seed,
          tagSpecifications: [
            {
              resourceType: 'volume',
              tags: [
                { key: 'volume-proof', value: name },
                { key: 'proof-job', value: family },
              ],
            },
          ],
        };
        const result = await ecs.runTask({
          ...input,
          clientToken: name + '-' + input.clientToken,
          volumeConfigurations: [{ name: 'saved', managedEBSVolume: disk }],
        });
        const task = result.tasks?.[0]?.taskArn;
        if (task) {
          tasks.push(task);
          const j = await readJob();
          requireProof(
            j.runner_id === runnerId && j.status === 'in_progress' && identity(j) === ctx.pk,
            'Task binding'
          );
          await put({
            pk: ctx.pk,
            commit,
            runner: runnerId,
            job: id,
            task,
            family,
            cluster,
            save: ctx.save,
            generation: ctx.generation,
          });
          emit('launched', { index, generation: ctx.generation, restored: !!ctx.seed });
        }
        return result;
      },
    },
  });
  emit('queued', { index });
  const result = await launcher({
    repo: REPO,
    name: runnerName,
    runnerId,
    jitConfig: jit.encoded_jit_config,
    arch,
    request,
    readJob,
    remaining: () => deadline - Date.now(),
    retrying: () => emit('capacity retry'),
    capacity: 'ci-fargate',
    volumeProbe: async services => {
      const [marker, ...rest] = services;
      const parent = '/home/runner/_work/' + meta.name;
      const workspace = parent + '/' + meta.name;
      const sibling = variant === 'sibling';
      const expected = [
        sibling ? 'build:' + workspace + '/target' : 'workspace:' + workspace,
        'registry:/home/runner/.cargo/registry',
      ];
      const implicit = variant === 'layout' && index === 1;
      const moved = variant === 'layout' && index === 3;
      if (moved) expected.splice(1, 1, 'registry:/home/runner/.cache/build', 'fresh:/home/runner/.cache/extra');
      requireProof(
        rest.length === Number(moved) && marker.image === 'zeroae/volume:v1' && marker.id === 'persistent',
        'Unexpected services'
      );
      if (implicit)
        requireProof(!marker.volumes?.length && !Object.keys(marker.env || {}).length, 'Expected marker alone');
      else
        requireProof(
          JSON.stringify(marker.volumes) === JSON.stringify(expected) &&
            marker.env.WAIT_FOR_SNAPSHOT === String(variant !== 'race') &&
            marker.env.SAVE === String(variant !== 'read' || index === 1),
          'Unexpected fixture marker'
        );
      // The listener's ready file can precede the API showing its assignment.
      const j = await wait(
        'listener binding',
        async () => {
          const current = await readJob();
          return current.runner_id === runnerId && current.status === 'in_progress' && current;
        },
        30,
        800
      );
      ctx.pk = identity(j);
      ctx.marker = marker;
      ctx.mount = sibling ? '/volume' : parent;
      ctx.save = marker.env?.SAVE !== 'false';
      if (variant === 'layout') ctx.layout = String(index);
      emit('marker', { index, workspace: true, save: ctx.save });
      // The table is private to this destination, with at most three launch records.
      // No token or row key is passed from the previous launcher.
      const before = await get('head');
      const pending = (await db.scan({ TableName, ConsistentRead: true })).Items.filter(
        row => row.pk !== 'head' && row.generation === before.generation && row.snapshot
      );
      if (pending.length && marker.env?.WAIT_FOR_SNAPSHOT === 'true') {
        requireProof(pending.length === 1, 'Expected one pending writer');
        emit('discovered', { index, state: (await snapshot(pending[0].snapshot)).State });
        await publish(pending[0].pk, index - 1);
      }
      const head = await get('head');
      ctx.generation = head.generation;
      ctx.seed = head.snapshot;
      requireProof((index > 1 && variant !== 'race') === !!ctx.seed, 'Unexpected restore');
      return rest;
    },
  });
  if (result.handoff !== 'taken over') {
    const message = result.why || result.failure || result.handoff;
    emit('handoff failed', {
      detail: message
        .replaceAll(REPO, '<repo>')
        .replaceAll(meta.name, '<repo>')
        .replace(/\d{12}/g, '<account>')
        .slice(0, 250),
    });
    throw Error('No worker handoff');
  }
  emit('handoff', { index });
  let seen = false,
    cancelled = false;
  const job = await wait(
    'conclusion',
    async () => {
      const record = await get(ctx.pk);
      const all = jobs();
      const active = all.find(j => j.id === id);
      if (record.snapshot && !seen) {
        seen = true;
        emit('pending', {
          index,
          writer: active.status,
          siblings: all.filter(j => j.id !== id).map(j => j.status),
          claim_to_snapshot_ms: record.accepted - record.started,
          state: (await snapshot(record.snapshot)).State,
        });
      }
      if (
        variant === 'cancel' &&
        !cancelled &&
        active.steps.some(s => s.name === 'Hold for cancellation' && s.status === 'in_progress')
      ) {
        github('/actions/runs/' + run + '/cancel', {});
        cancelled = true;
      }
      return active.conclusion && active;
    },
    200,
    700
  );
  const row = await get(ctx.pk);
  emit('conclusion', {
    index,
    result: job.conclusion,
    receipt: !!row.snapshot,
    replay: !!row.replayed,
    steps: job.steps.map(s => s.conclusion),
  });
  const expected = { failure: 'failure', cancel: 'cancelled', missing: 'failure' }[variant] || 'success';
  requireProof(job.conclusion === expected, 'Unexpected job result');
  if (variant === 'missing' || !ctx.save) {
    requireProof(!row.started && !row.snapshot, 'Unexpected save');
    return;
  }
  requireProof(row.replayed && row.snapshot && seen, 'Missing broker acknowledgement or replay');
  return ctx.pk;
}

const filters = [{ Name: 'tag:volume-proof', Values: [name] }];
async function clean() {
  emit('cleanup');
  // A transient GitHub failure must not prevent removing the AWS resources.
  try {
    if (run && github('/actions/runs/' + run).status !== 'completed') {
      try {
        github('/actions/runs/' + run + '/cancel', {});
      } catch {}
    }
    for (const id of runners) {
      try {
        github('/actions/runners/' + id, undefined, 'DELETE');
      } catch {}
    }
    if (commit) {
      const branch = github('/git/ref/heads/' + name);
      if (branch.object.sha === commit) github('/git/refs/heads/' + name, undefined, 'DELETE');
    }
  } catch {
    process.exitCode = 1;
    emit('verify canary cleanup', { name });
  }
  for (const arn of tasks) {
    const t = (await ecs.describeTasks({ cluster, tasks: [arn] })).tasks[0];
    if (t.desiredStatus === 'RUNNING') await ecs.stopTask({ cluster, task: arn, reason: 'End of proof' });
  }
  if (tasks.length)
    await wait(
      'stopped tasks',
      async () => {
        const r = await ecs.describeTasks({ cluster, tasks });
        return r.tasks.length === tasks.length && r.tasks.every(t => t.lastStatus === 'STOPPED');
      },
      240,
      3000
    );
  const disks = async () => (await ec2.describeVolumes({ Filters: filters })).Volumes;
  await wait(
    'ECS disk deletion',
    async () => (await disks()).every(d => !d.Attachments.length && ['deleting', 'deleted'].includes(d.State)),
    240,
    3000
  );
  const snapshots = async () => (await ec2.describeSnapshots({ OwnerIds: ['self'], Filters: filters })).Snapshots;
  const saved = await snapshots();
  for (const s of saved) await ec2.deleteSnapshot({ SnapshotId: s.SnapshotId });
  await Promise.all(stacks.reverse().map(StackName => cf.deleteStack({ StackName })));
  await wait(
    'scratch stack deletion',
    async () =>
      (
        await Promise.all(stacks.map(async StackName => (await cf.describeStacks({ StackName })).Stacks[0].StackStatus))
      ).every(s => s === 'DELETE_COMPLETE'),
    300,
    4000
  );
  emit('removed', {
    stacks: stacks.length,
    stopped: tasks.length,
    deleted: saved.length,
    snapshots: (await snapshots()).length,
    deleting: (await disks()).length,
  });
}

async function main() {
  await start();
  workflow();
  run = await wait(
    'workflow',
    () => github('/actions/runs?branch=' + name).workflow_runs.find(r => r.head_sha === commit)?.id
  );
  if (variant === 'race') {
    const attempts = await Promise.allSettled([launch(1), launch(2)]);
    for (const a of attempts) if (a.status === 'rejected') throw a.reason;
    const results = await Promise.allSettled(attempts.map((a, i) => publish(a.value, i + 1)));
    const winners = results.filter(r => r.status === 'fulfilled');
    const losers = results.filter(r => r.reason?.name === 'ConditionalCheckFailedException');
    const head = await get('head');
    requireProof(
      winners.length === 1 && losers.length === 1 && head.generation === 1 && head.snapshot === winners[0].value,
      'Expected one atomic publication'
    );
    emit('verified', { generation: 1, rejected: 1 });
    return;
  }
  const count = { full: 2, sibling: 2, read: 2, layout: 3 }[variant] || 1;
  let last;
  for (let i = 1; i <= count; i++) last = await launch(i);
  if (last) await publish(last, count);
  const { generation } = await get('head');
  requireProof(generation === (variant === 'read' ? 1 : count > 1 ? count : 0), 'Unexpected generation');
  emit('verified', { generation });
}
function report(error) {
  process.exitCode = 1;
  emit('error', {
    kind: error.name,
    message: error.status
      ? 'external command failed'
      : error.message
          .replaceAll(REPO || 'REPO', '<repo>')
          .replace(/\d{12}/g, '<account>')
          .slice(0, 200),
    line: error.stack
      .split('\n')
      .find(l => l.includes('e2e.js:'))
      ?.split('e2e.js:')
      .pop(),
  });
}
main()
  .catch(report)
  .finally(async () => {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (stacks.length) await clean();
  })
  .catch(report);
