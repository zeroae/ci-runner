'use strict';
// The template's own promises, read from template.yaml as text.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require('../scripts/build-template.js');

const file = path.join(__dirname, '..', 'template.yaml');
const template = fs.readFileSync(file, 'utf8');
const built = build(file);
// A blank line inside a policy must not hide the grants that follow it.
const resource = (name, source = template) => source.split(new RegExp(`\\n  ${name}:\\n`))[1].split(/\n(?=  \S|\S)/)[0].trimEnd() + '\n';
const launchTemplates = (s) => new Set([...s.matchAll(/launch-template\/\$\{(\w+)\}/g)].map((m) => m[1]));

test('the arm64 launch template is the x64 one with the arm64 AL2023 image', () => {
  const x64 = resource('RunnerLaunchTemplate');
  const arm = resource('Arm64RunnerLaunchTemplate');
  assert.match(x64, /ImageId: resolve:ssm:\/aws\/service\/ami-amazon-linux-latest\/al2023-ami-kernel-default-x86_64\n/);
  assert.match(arm, /ImageId: resolve:ssm:\/aws\/service\/ami-amazon-linux-latest\/al2023-ami-kernel-default-arm64\n/);
  const same = (s) => s.split('LaunchTemplateData:')[1].replace(/ImageId: .*\n/, '');
  assert.equal(same(arm), same(x64), 'disk, IMDSv2, security group, shutdown and tags');
  assert.doesNotMatch(arm, /IamInstanceProfile|UserData|InstanceType/);
  assert.match(arm, /LaunchTemplateName: !Sub "\$\{AWS::StackName\}-runner-arm64"/);
});

test('the launcher\'s role launches from both launch templates and no other', () => {
  const role = resource('LauncherRole');
  assert.deepEqual(launchTemplates(role), new Set(['RunnerLaunchTemplate', 'Arm64RunnerLaunchTemplate']));
  assert.doesNotMatch(role, /launch-template\/\*/);
  // Every statement that names one launch template names both.
  for (const stmt of role.split(/\n {14}- Effect: /).slice(1)) {
    const lts = launchTemplates(stmt);
    if (lts.size) assert.equal(lts.size, 2, stmt);
  }
  assert.match(resource('LauncherFunction'), /ARM64_LAUNCH_TEMPLATE_ID: !Ref Arm64RunnerLaunchTemplate\n/);
});

test('the launcher may send its own queue a job over and over: Lambda\'s recursive loop detection is off for it alone', () => {
  assert.match(resource('LauncherFunction'), /\n {6}RecursiveLoop: Allow\n/);
  assert.equal((template.match(/RecursiveLoop:/g) || []).length, 1);
});

// The image push (ADR-0002).
test('GitHub\'s OIDC provider is created only when ExistingOidcProviderArn is empty', () => {
  assert.match(template, /^ {2}ExistingOidcProviderArn:\n {4}Type: String\n {4}Default: ""\n/m);
  assert.match(template, /^Conditions:\n {2}CreateProvider: !Equals \[!Ref ExistingOidcProviderArn, ""\]\n/m);
  const p = resource('GitHubOidcProvider');
  assert.match(p, /^ {4}Type: AWS::IAM::OIDCProvider\n {4}Condition: CreateProvider\n/);
  assert.match(p, /Url: https:\/\/token\.actions\.githubusercontent\.com\n/);
  assert.match(p, /ClientIdList: \[sts\.amazonaws\.com\]\n/);
});

test('the image push role trusts only zeroae/ci-runner\'s main, through whichever provider', () => {
  const r = resource('ImagePushRole');
  assert.match(r, /RoleName: !Sub "PowerUserPB-\$\{AWS::StackName\}-image-push"/);
  const trust = r.split('AssumeRolePolicyDocument:')[1].split(/\n {6}\w/)[0];
  assert.equal((trust.match(/- Effect: Allow/g) || []).length, 1, 'one trust statement');
  assert.match(trust, /Federated: !If \[CreateProvider, !Ref GitHubOidcProvider, !Ref ExistingOidcProviderArn\]/);
  assert.match(trust, /Action: sts:AssumeRoleWithWebIdentity/);
  assert.match(trust, /StringEquals:\n\s+token\.actions\.githubusercontent\.com:aud: sts\.amazonaws\.com\n\s+token\.actions\.githubusercontent\.com:sub: repo:zeroae@11018406\/ci-runner@1455021495:ref:refs\/heads\/main$/);
  assert.doesNotMatch(trust, /StringLike|\*/, 'no wildcard in the trust');
});

const publishing = () => resource('ImagePushRole').split('PolicyDocument:')[2].split(/\n {14}- Effect: /).slice(1);

test('the image push role may push only to the stack\'s image repo', () => {
  const statements = publishing().filter((s) => /ecr:/.test(s));
  assert.equal(statements.length, 2);
  assert.match(statements[0], /^Allow\n {16}Action: ecr:GetAuthorizationToken\n {16}Resource: "\*"/);
  assert.match(statements[1], /Resource: !GetAtt ImageRepository\.Arn(\n {14}#.*)*\n?$/);
  assert.doesNotMatch(statements[1], /ecr:\*|Delete|SetRepositoryPolicy|PutLifecyclePolicy/);
  assert.match(statements[1], /ecr:PutImage/);
});

// What publish.sh does as the weekly update, and no more: it never deletes the
// live pointer, and never writes or removes a refused mark.
test('the same role may do on the runner bucket what the update does, and nothing else', () => {
  const list = (v) => v.replace(/^\[|\]$/g, '').split(', ');
  const rights = publishing().filter((s) => !/ecr:/.test(s)).map((s) => {
    const [, actions, resources] = s.match(/^Allow\n {16}Action: (.+)\n {16}Resource: (.+)(?:\n {14}#.*)*\n?$/);
    return [list(actions), list(resources).map((r) => r.replace(/^!Sub "\$\{RunnerBucket\.Arn\}(.*)"$/, '$1'))];
  });
  assert.deepEqual(rights, [
    [['s3:ListBucket'], ['!GetAtt RunnerBucket.Arn']],
    [['s3:GetObject'], ['/live', '/candidate', '/record/*']],
    [['s3:PutObject'], ['/versions/*', '/live', '/candidate', '/record/*']],
    [['s3:DeleteObject'], ['/versions/*', '/candidate']],
  ]);
});

test('the image repo keeps the last 4 tagged images', () => {
  const r = resource('ImageRepository');
  assert.match(r, /^ {4}Type: AWS::ECR::Repository\n/);
  const text = r.split(/LifecyclePolicyText: \|\n/)[1];
  assert.ok(text, 'no LifecyclePolicyText block');
  const { rules } = JSON.parse(text);
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].selection, {
    tagStatus: 'tagged', tagPatternList: ['*'], countType: 'imageCountMoreThan', countNumber: 4,
  });
  assert.deepEqual(rules[0].action, { type: 'expire' });
});

// The Fargate capacities (#29, ADR-0002-001).
const statements = (policy) => policy.split(/\n {14}- Effect: /).slice(1);

test('the cluster offers both Fargate capacity providers', () => {
  const c = resource('RunnerCluster');
  assert.match(c, /^ {4}Type: AWS::ECS::Cluster\n/);
  assert.match(c, /CapacityProviders: \[FARGATE, FARGATE_SPOT\]\n/);
  assert.match(c, /ClusterName: !Ref AWS::StackName\n/);
});

test('the two task definitions differ only in architecture and family: ECR image, wrapper, 50 GB, no task role', () => {
  const x64 = resource('RunnerTaskDefinition');
  const arm = resource('Arm64RunnerTaskDefinition');
  assert.match(x64, /CpuArchitecture: X86_64 \}/);
  assert.match(arm, /CpuArchitecture: ARM64 \}/);
  assert.match(x64, /Family: !Sub "\$\{AWS::StackName\}-runner"\n/);
  assert.match(arm, /Family: !Sub "\$\{AWS::StackName\}-runner-arm64"\n/);
  const same = (s) => s.split('Properties:')[1].replace(/Family: .*\n/, '').replace(/CpuArchitecture: \w+/, '');
  assert.equal(same(arm), same(x64));
  assert.match(x64, /^ {4}Type: AWS::ECS::TaskDefinition\n/);
  assert.match(x64, /RequiresCompatibilities: \[FARGATE\]\n/);
  assert.match(x64, /NetworkMode: awsvpc\n/);
  assert.match(x64, /EphemeralStorage: \{ SizeInGiB: 50 \}\n/);
  assert.match(x64, /ExecutionRoleArn: !GetAtt RunnerExecutionRole\.Arn\n/);
  assert.doesNotMatch(built, /^ +(?:TaskRoleArn|IamInstanceProfile):/m, 'no job gets a role');
  assert.match(x64, /Image: !Sub "\$\{ImageRepository\.RepositoryUri\}:latest"\n/);
  assert.match(x64, /- Name: runner\n/);
  assert.match(x64, /\n +exec \/usr\/local\/bin\/ci-runner-idle-exit "\$@"\n/);
  assert.match(x64, /awslogs-group: !Ref RunnerTaskLogGroup\n/);
  assert.doesNotMatch(x64, /Privileged|docker\.sock/, 'no Docker on Fargate');
});

test('the ordinary Fargate tasks have the hook that refuses Docker; the image and EC2 don\'t', () => {
  const HOOKS = /ACTIONS_RUNNER_CONTAINER_HOOKS|fargate\/hook/;
  for (const name of ['RunnerTaskDefinition', 'Arm64RunnerTaskDefinition']) {
    const [, value] = resource(name).match(/- Name: ACTIONS_RUNNER_CONTAINER_HOOKS\n +Value: (.*)\n/);
    // The runner takes a .js file, and runs it with its own node.
    assert.match(value, /^\/home\/runner\/[\w-]+\.js$/);
    assert.match(resource(name), /- Name: CI_RUNNER_HOOK\n +Value: \|\n +\/\/@inline fargate\/hook\.js\n/);
  }
  const others = template.replace(resource('RunnerTaskDefinition'), '').replace(resource('Arm64RunnerTaskDefinition'), '').replace(/^ *#.*\n/gm, '');
  assert.doesNotMatch(others, HOOKS, 'no launch template, and no function\'s environment');
  const root = path.join(__dirname, '..');
  for (const file of [...fs.readdirSync(path.join(root, 'image')).map((f) => `image/${f}`), 'functions/cloud-config.js', 'functions/launcher.js', 'functions/services.js', 'scripts/hand-launch.sh']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), HOOKS, file);
  }
});

test('the image itself sets no entrypoint, so EC2 runs it as before', () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'image', 'Dockerfile'), 'utf8');
  assert.doesNotMatch(dockerfile, /^\s*(ENTRYPOINT|CMD)\b/m);
  assert.match(dockerfile, /^COPY --chmod=0755 ci-runner-idle-exit \/usr\/local\/bin\/ci-runner-idle-exit$/m);
});

test('the tasks log to /ecs/<stack>-runner, kept 7 days', () => {
  const g = resource('RunnerTaskLogGroup');
  assert.match(g, /LogGroupName: !Sub "\/ecs\/\$\{AWS::StackName\}-runner"\n/);
  assert.match(g, /RetentionInDays: 7\n/);
});

test('the execution role may only pull the stack\'s image, write the task log group and read the service jobs\' secrets', () => {
  const r = resource('RunnerExecutionRole');
  assert.match(r, /RoleName: !Sub "PowerUserPB-\$\{AWS::StackName\}-runner-exec"/);
  assert.match(r, /Principal: \{ Service: ecs-tasks\.amazonaws\.com \}/);
  const st = statements(r.split('PolicyDocument:')[2]);
  assert.equal(st.length, 4);
  assert.match(st[0], /^Allow\n {16}Action: ecr:GetAuthorizationToken\n {16}Resource: "\*"\n?$/);
  assert.match(st[1], /^Allow\n {16}Action: \[ecr:BatchGetImage, ecr:GetDownloadUrlForLayer, ecr:BatchCheckLayerAvailability\]\n {16}Resource: !GetAtt ImageRepository\.Arn\n?$/);
  assert.match(st[2], /^Allow\n {16}Action: \[logs:CreateLogStream, logs:PutLogEvents\]\n {16}Resource: !GetAtt RunnerTaskLogGroup\.Arn\n?$/);
  assert.match(st[3], /^Allow\n {16}Action: secretsmanager:GetSecretValue\n {16}Resource: !Sub "arn:[^"]*:secret:\$\{AWS::StackName\}-job-\*"\n?$/);
});

// A service job's stack, secret and task definition are named <stack>-job-*.
const JOB_RESOURCE = /(:stack\/|:secret:|:task-definition\/)\$\{AWS::StackName\}-job-\*/;

test('the launcher runs the two ordinary task definitions in the cluster and passes only the execution and volume roles', () => {
  const st = statements(resource('LauncherRole', built)).filter((s) => !JOB_RESOURCE.test(s));
  const run = st.find((s) => /Action: ecs:RunTask\n/.test(s));
  assert.ok(run, 'no ecs:RunTask statement');
  assert.match(run, /Resource: \[!Ref RunnerTaskDefinition, !Ref Arm64RunnerTaskDefinition\]\n/);
  assert.match(run, /ArnEquals:\n\s+ecs:cluster: !GetAtt RunnerCluster\.Arn/);
  const pass = st.filter((s) => /iam:PassRole/.test(s)).map((s) => s.trim().split(/\n +/));
  assert.deepEqual(pass, [
    ['Allow', 'Action: iam:PassRole', 'Resource: !GetAtt RunnerExecutionRole.Arn',
      'Condition:', 'StringEquals:', 'iam:PassedToService: ecs-tasks.amazonaws.com'],
    ['Allow', 'Action: iam:PassRole', 'Resource: !GetAtt WorkspaceVolumeRole.Arn',
      'Condition:', 'StringEquals:', 'iam:PassedToService: ecs.amazonaws.com'],
  ]);
  const tag = st.find((s) => /Action: ecs:TagResource\n/.test(s));
  assert.match(tag, /ecs:CreateAction: RunTask/);
  // The budget reads the cluster's tasks, and a service job's may be stopped, by
  // the sweeper's own grant; nothing else on ECS.
  const stop = (role) => statements(resource(role)).filter((s) => /StopTask/.test(s)).map((s) => s.match(/^Allow\n *Action: (.*)\n *Resource: (.*)\n?/).slice(1));
  assert.equal(stop('LauncherRole').length, 1);
  assert.deepEqual(stop('LauncherRole'), stop('SweeperRole'));
  assert.deepEqual(stop('LauncherRole')[0], ['[ecs:DescribeTasks, ecs:StopTask]', '!Sub "arn:${AWS::Partition}:ecs:${AWS::Region}:${AWS::AccountId}:task/${RunnerCluster}/*"']);
  for (const s of st.filter((x) => /ecs:/.test(x))) {
    assert.doesNotMatch(s, /Action: .*(ecs:\*|ecs:(Create|Delete|Update|Register))/, s);
    assert.match(s, /RunnerCluster|RunnerTaskDefinition/, `${s}: not limited to the cluster`);
  }
});

test('the launcher gets the stack size ceiling and the role dedicated to ECS volume management', () => {
  assert.match(resource('WorkspaceMaxGiB', built), /Type: Number\n    Default: 200\n    MinValue: 50\n    MaxValue: 16384/);
  assert.match(resource('LauncherFunction', built), /WORKSPACE_MAX_GIB: !Ref WorkspaceMaxGiB\n/);
  assert.match(resource('LauncherFunction', built), /VOLUME_ROLE_ARN: !GetAtt WorkspaceVolumeRole\.Arn\n/);
  assert.match(resource('LauncherFunction', built), /BROKER_INVOKER_ROLE_ARN: !GetAtt BrokerInvokerRole\.Arn\n/);
  assert.match(resource('LauncherFunction', built), /BROKER_REGION: !Ref AWS::Region\n/);
  const role = resource('WorkspaceVolumeRole', built);
  assert.match(role, /Principal: \{ Service: ecs\.amazonaws\.com \}\n +Action: sts:AssumeRole\n +Condition:\n +StringEquals:\n +aws:SourceAccount: !Ref AWS::AccountId/);
  assert.match(role, /ManagedPolicyArns:\n +- arn:aws:iam::aws:policy\/service-role\/AmazonECSInfrastructureRolePolicyForVolumes\s*$/);
  assert.doesNotMatch(role, /Policies:|ecs-tasks|Federated/);
  assert.equal(built.match(/!GetAtt WorkspaceVolumeRole\.Arn/g).length, 2);
});

test('the sweeper can delete only this stack\'s workspace disks with a launch tag', () => {
  const volumes = statements(resource('SweeperRole', built)).filter((s) => /ec2:(DescribeVolumes|DeleteVolume)/.test(s))
    .map((s) => s.trim().split(/\n +/));
  assert.deepEqual(volumes, [
    ['Allow', 'Action: [ec2:DescribeInstances, ec2:DescribeVolumes]', 'Resource: "*"'],
    ['Allow', 'Action: ec2:DeleteVolume',
      'Resource: !Sub "arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:volume/*"',
      'Condition:', 'StringEquals:', 'aws:ResourceTag/ci-runner:stack: !Ref AWS::StackName',
      'aws:ResourceTag/ci-runner:purpose: workspace',
      'StringLike:', 'aws:ResourceTag/ci-runner:runner: !Sub "${AWS::StackName}-??????????????-?*"'],
  ]);
  assert.equal(built.match(/ec2:DeleteVolume\b/g).length, 1);
});

test('the launcher keeps the waiting line in its own table, whose lapsed places expire', () => {
  const grants = statements(resource('LauncherRole', built)).filter((s) => /WaitingTable/.test(s));
  assert.equal(grants.length, 1);
  assert.match(grants[0], /Action: \[dynamodb:PutItem, dynamodb:Query, dynamodb:DeleteItem\]\n\s+Resource: !GetAtt WaitingTable\.Arn$/);
  assert.match(resource('LauncherFunction'), /\n {10}WAITING_TABLE: !Ref WaitingTable\n/);
  assert.match(resource('WaitingTable'), /\n {6}TimeToLiveSpecification: \{ AttributeName: until, Enabled: true \}\n/);
});

test('the launcher records attempts and readers and refreshes only restored history in its own catalog', () => {
  const grants = statements(resource('LauncherRole', built)).filter((s) => /dynamodb:/.test(s) && !/WaitingTable/.test(s));
  assert.deepEqual(grants.map((s) => s.trim().split(/\n +/)), [
    ['Allow', 'Action: dynamodb:GetItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["history/*", "attempt/*"]'],
    ['Allow', 'Action: dynamodb:PutItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["attempt/*"]'],
    ['Allow', 'Action: dynamodb:ConditionCheckItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["history/*"]'],
    ['Allow', 'Action: dynamodb:UpdateItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["readers/*"]'],
    ['Allow', 'Action: dynamodb:UpdateItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["history/*"]',
      'ForAllValues:StringEquals:', 'dynamodb:Attributes: [pk, generation, snapshot, expiresAt]'],
  ]);
  assert.match(resource('LauncherRole', built), /Action: ec2:DescribeSnapshots\n +Resource: "\*"/);
  assert.doesNotMatch(resource('LauncherRole', built), /ec2:(Create|Delete|Modify)Snapshot/);
  const table = resource('VolumeTable', built);
  assert.match(table, /Type: AWS::DynamoDB::Table/);
  assert.match(table, /BillingMode: PAY_PER_REQUEST/);
  assert.match(table, /AttributeName: pk, AttributeType: S/);
  assert.match(table, /AttributeName: pk, KeyType: HASH/);
  assert.doesNotMatch(table, /TimeToLiveSpecification|KeyType: RANGE/);
  assert.match(resource('LauncherFunction', built), /VOLUME_TABLE: !Ref VolumeTable\n/);
  assert.match(resource('SweeperFunction', built), /VOLUME_TABLE: !Ref VolumeTable\n/);
});

test('only the sweeper retires snapshots and deletes stale catalog records', () => {
  assert.match(resource('SweeperFunction', built), /ACCOUNT_ID: !Ref AWS::AccountId\n/);
  const role = resource('SweeperRole', built);
  const snapshots = statements(role).filter((s) => /ec2:.*Snapshot/.test(s));
  assert.deepEqual(snapshots.map((s) => s.trim().split(/\n +/)), [
    ['Allow', 'Action: ec2:DescribeSnapshots', 'Resource: "*"'],
    ['Allow', 'Action: ec2:DeleteSnapshot', 'Resource: !Sub "arn:${AWS::Partition}:ec2:${AWS::Region}::snapshot/*"',
      'Condition:', 'StringEquals:', 'ec2:Owner: !Ref AWS::AccountId',
      'aws:ResourceTag/ci-runner:stack: !Ref AWS::StackName', 'aws:ResourceTag/ci-runner:purpose: workspace',
      'StringLike:', 'aws:ResourceTag/ci-runner:runner: !Sub "${AWS::StackName}-??????????????-?*"',
      'aws:ResourceTag/ci-runner:attempt: "attempt/?*/?*/?*/?*"', 'aws:ResourceTag/ci-runner:claim: "?*"'],
  ]);
  assert.equal(built.match(/ec2:DeleteSnapshot\b/g).length, 1);
  const sweeper = statements(role).filter((s) => /dynamodb:/.test(s));
  assert.deepEqual(sweeper.map((s) => s.trim().split(/\n +/)), [
    ['Allow', 'Action: dynamodb:Scan', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringEquals:', 'dynamodb:Attributes: [pk, readers, retiring, snapshot, generation, expiresAt, histories, attempts, state, claim, disk, runner_name, destination]',
      'StringEquals:', 'dynamodb:Select: SPECIFIC_ATTRIBUTES'],
    ['Allow', 'Action: dynamodb:UpdateItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["readers/*"]'],
    ['Allow', 'Action: dynamodb:ConditionCheckItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["attempt/*", "history/*", "readers/*"]'],
    ['Allow', 'Action: dynamodb:UpdateItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["history/*", "quota/*"]',
      'ForAnyValue:StringEquals:', 'dynamodb:EnclosingOperation: ["TransactWriteItems"]'],
    ['Allow', 'Action: dynamodb:DeleteItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["attempt/*", "pending/history/*", "quota/*", "readers/*"]',
      'ForAnyValue:StringEquals:', 'dynamodb:EnclosingOperation: ["TransactWriteItems"]'],
  ]);
  assert.equal(built.match(/!GetAtt VolumeTable\.Arn/g).length, 16);
});

// Service jobs (#78).
test('for a service job the launcher may make and read the job\'s own resources only, and neither delete them nor read the secret', () => {
  const all = statements(resource('LauncherRole'));
  const st = all.filter((s) => JOB_RESOURCE.test(s));
  const actions = st.map((s) => s.match(/Action: (.*)/)[1]);
  assert.deepEqual(actions, [
    '[cloudformation:CreateStack, cloudformation:DescribeStacks, cloudformation:DescribeStackEvents]',
    '[secretsmanager:CreateSecret, secretsmanager:TagResource, secretsmanager:DescribeSecret]',
    'secretsmanager:PutSecretValue',
    '[ecs:RegisterTaskDefinition, ecs:TagResource]',
    'ecs:RunTask',
  ]);
  for (const s of st) assert.equal((s.match(/arn:/g) || []).length, 1, s);
  // What CloudFormation does with the launcher's rights, it alone may do.
  for (const i of [1, 3]) assert.match(st[i], /StringEquals:\n\s+aws:CalledViaLast: cloudformation\.amazonaws\.com(\n|$)/);
  assert.match(st[4], /ArnEquals:\n\s+ecs:cluster: !GetAtt RunnerCluster\.Arn/);
  // Nothing of the kind outside those resources.
  for (const s of all.filter((x) => !st.includes(x))) assert.doesNotMatch(s, /cloudformation:|CreateSecret|PutSecretValue|RegisterTask/, s);
  const read = all.filter((s) => /s3:/.test(s));
  assert.equal(read.length, 2);
  assert.match(read[0], /^Allow\n {16}Action: s3:GetObject\n {16}Resource: \[!Sub "\$\{RunnerBucket\.Arn\}\/live", !Sub "\$\{RunnerBucket\.Arn\}\/candidate", !Sub "\$\{RunnerBucket\.Arn\}\/versions\/\*"\]\n/);
  // So that S3 says "not found" for a candidate that isn't there.
  assert.match(read[1], /^Allow\n {16}Action: s3:ListBucket\n {16}Resource: !GetAtt RunnerBucket\.Arn\n?$/);
});

test('no repo gets the candidate unless the stack is told which one, by a parameter that is empty by default', () => {
  assert.match(template, /\n {2}CanaryRepo:\n {4}Type: String\n {4}Default: ""\n/);
  assert.match(resource('LauncherFunction'), /\n {10}CANARY_REPO: !Ref CanaryRepo\n/);
});

test('the queue hides a message for longer than the launcher can run', () => {
  const visibility = Number(resource('JobQueue').match(/VisibilityTimeout: (\d+)/)[1]);
  const timeout = Number(resource('LauncherFunction').match(/\n {6}Timeout: (\d+)/)[1]);
  // Lambda's most: a service job may wait 5 minutes for capacity.
  assert.equal(timeout, 900);
  assert.ok(visibility > timeout, `${visibility} <= ${timeout}`);
});

test('the launcher has the memory and the temporary space the patched runner takes', () => {
  assert.match(resource('LauncherFunction'), /\n {6}MemorySize: 1536\n/);
  assert.match(resource('LauncherFunction'), /\n {6}EphemeralStorage: \{ Size: 512 \}\n/);
});

// Tasks get the instances' lifecycle (#30).
test('a second notifier rule matches every change of a Fargate Spot reclaim in the cluster', () => {
  const rule = resource('NotifierTaskRule');
  assert.match(rule, /^ {4}Type: AWS::Events::Rule\n/);
  assert.match(rule, /Name: !Sub "\$\{AWS::StackName\}-notifier-tasks"\n/);
  assert.equal(rule.split('EventPattern:\n')[1].split(/\n {6}\w/)[0], [
    '        source: [aws.ecs]',
    '        detail-type: [ECS Task State Change]',
    '        detail:',
    '          clusterArn: [!GetAtt RunnerCluster.Arn]',
    '          stopCode: [SpotInterruption]',
  ].join('\n'));
  assert.match(rule, /Arn: !GetAtt NotifierFunction\.Arn\n/);
  const perm = resource('NotifierTaskRulePermission');
  assert.match(perm, /Principal: events\.amazonaws\.com\n/);
  assert.match(perm, /SourceArn: !GetAtt NotifierTaskRule\.Arn\n/);
});

test('the webhook may invoke only the notifier, and knows its name', () => {
  const lambda = statements(resource('WebhookRole')).filter((s) => /lambda:/.test(s));
  assert.equal(lambda.length, 1);
  assert.match(lambda[0], /^Allow\n {16}Action: lambda:InvokeFunction\n {16}Resource: !GetAtt NotifierFunction\.Arn\n/);
  assert.match(resource('WebhookFunction'), /\n {10}NOTIFIER_FUNCTION: !Ref NotifierFunction\n/);
});

test('the notifier may describe only the cluster\'s tasks, and nothing else on ECS', () => {
  const ecs = statements(resource('NotifierRole')).filter((s) => /ecs:/.test(s));
  assert.deepEqual(ecs, [
    'Allow\n                Action: ecs:DescribeTasks\n                Resource: !Sub "arn:${AWS::Partition}:ecs:${AWS::Region}:${AWS::AccountId}:task/${RunnerCluster}/*"\n',
  ]);
});

test('the webhook touches no instance and no task, and knows no cluster', () => {
  // The job label ended swaps, and with them the swap repair, the only user
  // of these (ADR-0004).
  assert.deepEqual(statements(resource('WebhookRole')).filter((s) => /ec2:|ecs:/.test(s)), []);
  assert.doesNotMatch(resource('WebhookFunction'), /CLUSTER:/);
});

// The artifact store (#65, ADR-0005).
for (const [role, suffix] of [['ArtifactRole', 'artifact'], ['BrokerInvokerRole', 'broker-invoker']]) {
  const name = `!Sub "PowerUserPB-\${AWS::StackName}-${suffix}"`;

  test(`${role} trusts only org repos' tokens for STS, through whichever provider`, () => {
    const r = resource(role, built);
    assert.ok(r.includes(`RoleName: ${name}\n`));
    assert.match(r, /PermissionsBoundary: arn:aws:iam::aws:policy\/PowerUserAccess\n/);
    assert.match(r, /MaxSessionDuration: 3600\n/);
    // A second statement can start with Sid or use flow style instead of "- Effect".
    const trust = r.split('AssumeRolePolicyDocument:\n')[1].split(/\n {6}\w/)[0];
    assert.equal(trust, [
      '        Version: "2012-10-17"',
      '        Statement:',
      '          - Effect: Allow',
      '            Principal:',
      '              Federated: !If [CreateProvider, !Ref GitHubOidcProvider, !Ref ExistingOidcProviderArn]',
      '            Action: sts:AssumeRoleWithWebIdentity',
      '            Condition:',
      '              StringEquals:',
      '                token.actions.githubusercontent.com:aud: sts.amazonaws.com',
      '              StringLike:',
      '                token.actions.githubusercontent.com:sub:',
      '                  - !Sub "repo:${GitHubOrg}/*"',
      '                  - !Sub "repo:${GitHubOrg}@${GitHubOrgId}/*"',
    ].join('\n'));
  });

  test(`${role} may only invoke its named private brokers`, () => {
    const r = resource(role, built);
    assert.doesNotMatch(r, /ManagedPolicyArns/);
    const policies = r.split('      Policies:\n')[1].split(/\n {6}\w/)[0].trimEnd();
    assert.equal(policies, [
      `        - PolicyName: ${name}`,
      '          PolicyDocument:',
      '            Version: "2012-10-17"',
      '            Statement:',
      '              - Effect: Allow',
      '                Action: lambda:InvokeFunction',
      ...(role === 'ArtifactRole' ? ['                Resource: !GetAtt ArtifactBrokerFunction.Arn'] : [
        '                Resource:',
        '                  - !GetAtt ArtifactBrokerFunction.Arn',
        '                  - !GetAtt VolumeBrokerFunction.Arn',
      ]),
    ].join('\n'));
  });
}

test('the org id is a parameter beside the org, and the broker knows it, the stack and the bucket', () => {
  assert.match(template, /^ {2}GitHubOrg:\n {4}Type: String\n {4}Default: zeroae\n {2}GitHubOrgId:\n {4}Type: String\n {4}Default: "11018406"\n/m);
  const fn = resource('ArtifactBrokerFunction', built);
  assert.match(fn, /FunctionName: !Sub "\$\{AWS::StackName\}-artifact-broker"\n/);
  assert.match(fn, /Role: !GetAtt ArtifactBrokerRole\.Arn\n/);
  assert.match(fn, /\n {10}GITHUB_ORG_ID: !Ref GitHubOrgId\n/);
  assert.match(fn, /\n {10}STACK_NAME: !Ref AWS::StackName\n/);
  assert.match(fn, /\n {10}BUCKET: !Ref ArtifactBucket\n/);
});

test('the broker\'s role may put, get and list in the artifact bucket, and nothing else but its log', () => {
  const role = resource('ArtifactBrokerRole', built);
  assert.match(role, /RoleName: !Sub "PowerUserPB-\$\{AWS::StackName\}-artifact-broker"\n/);
  const st = statements(role.split('PolicyDocument:')[2]);
  assert.deepEqual(st, [
    'Allow\n                Action: [logs:CreateLogStream, logs:PutLogEvents]\n                Resource: !GetAtt ArtifactBrokerLogGroup.Arn',
    'Allow\n                Action: [s3:PutObject, s3:GetObject]\n                Resource: !Sub "${ArtifactBucket.Arn}/*"',
    'Allow\n                Action: s3:ListBucket\n                Resource: !GetAtt ArtifactBucket.Arn\n',
  ]);
});

test('the artifact bucket is private, encrypted, kept on a stack delete, and forgets objects after 7 days', () => {
  const b = resource('ArtifactBucket');
  assert.match(b, /^ {4}Type: AWS::S3::Bucket\n {4}DeletionPolicy: Retain\n {4}UpdateReplacePolicy: Retain\n/);
  assert.match(b, /BucketName: !Sub "\$\{AWS::StackName\}-artifacts-\$\{AWS::AccountId\}"\n/);
  assert.match(b, /SSEAlgorithm: AES256\n/);
  assert.match(b, /BlockPublicAcls: true\n\s+BlockPublicPolicy: true\n\s+IgnorePublicAcls: true\n\s+RestrictPublicBuckets: true\n/);
  assert.match(b, /ObjectOwnership: BucketOwnerEnforced\n/);
  assert.match(b, /Rules:\n\s+- Id: expire-after-7-days\n\s+Status: Enabled\n\s+ExpirationInDays: 7\n/);
});

test('the bucket refuses object reads and writes that don\'t come through the stack\'s S3 endpoint', () => {
  const p = resource('ArtifactBucketPolicy');
  assert.match(p, /Bucket: !Ref ArtifactBucket\n/);
  const st = p.split(/\n {10}- Effect: /).slice(1);
  assert.equal(st.length, 1);
  assert.equal(st[0], [
    'Deny',
    '            Principal: "*"',
    '            Action: [s3:GetObject, s3:PutObject]',
    '            Resource: !Sub "${ArtifactBucket.Arn}/*"',
    '            Condition:',
    '              StringNotEquals:',
    '                aws:SourceVpce: !Ref S3GatewayEndpoint',
    '',
  ].join('\n'));
});

test('the S3 gateway endpoint is on the stack\'s route table, with the default full-access policy', () => {
  const e = resource('S3GatewayEndpoint');
  assert.match(e, /^ {4}Type: AWS::EC2::VPCEndpoint\n/);
  assert.match(e, /VpcEndpointType: Gateway\n/);
  assert.match(e, /ServiceName: !Sub "com\.amazonaws\.\$\{AWS::Region\}\.s3"\n/);
  assert.match(e, /VpcId: !Ref Vpc\n/);
  assert.match(e, /RouteTableIds: \[!Ref RouteTable\]\n/);
  // A narrower policy would break ECR layer pulls and jobs' own S3 use.
  assert.doesNotMatch(e, /PolicyDocument/);
});

// The published versions of the patched runner (patched-runner/).
test('the runner bucket is private, encrypted, the stack\'s, kept on a stack delete, and never expires its objects', () => {
  const b = resource('RunnerBucket');
  assert.match(b, /^ {4}Type: AWS::S3::Bucket\n {4}DeletionPolicy: Retain\n {4}UpdateReplacePolicy: Retain\n/);
  assert.match(b, /BucketName: !Sub "\$\{AWS::StackName\}-runners-\$\{AWS::AccountId\}"\n/);
  assert.match(b, /SSEAlgorithm: AES256\n/);
  for (const k of ['BlockPublicAcls', 'BlockPublicPolicy', 'IgnorePublicAcls', 'RestrictPublicBuckets']) assert.match(b, new RegExp(`${k}: true\\n`));
  assert.match(b, /ObjectOwnership: BucketOwnerEnforced\n/);
  assert.match(b, /Key: ci-runner:stack, Value: !Ref AWS::StackName/);
  assert.doesNotMatch(b, /Lifecycle|Expiration/);
  assert.match(template, /\n {2}RunnerBucketName:\n(?: {4}Description: .*\n)? {4}Value: !Ref RunnerBucket\n/);
});

test('the runner bucket refuses to overwrite a published version, whoever writes', () => {
  const p = resource('RunnerBucketPolicy');
  assert.match(p, /Bucket: !Ref RunnerBucket\n/);
  const [deny, ...rest] = p.split(/\n {10}- Effect: /).slice(1);
  assert.equal(rest.length, 0, 'one statement');
  assert.match(deny, /^Deny\n {12}Principal: "\*"\n {12}Action: s3:PutObject\n {12}Resource: !Sub "\$\{RunnerBucket\.Arn\}\/versions\/\*"\n/);
  assert.match(deny, /Condition:\n {14}"Null":\n {16}s3:if-none-match: "true"\n {14}Bool:\n {16}s3:ObjectCreationOperation: "true"\n$/);
});

test('the built stack publishes both role ARNs, the same broker name and the bucket', () => {
  const outputs = built.split(/^Outputs:$/m)[1];
  assert.match(outputs, /\n  ArtifactRoleArn:\n(?:    Description: .*\n)?    Value: !GetAtt ArtifactRole\.Arn\n/);
  assert.match(outputs, /\n  BrokerInvokerRoleArn:\n(?:    Description: .*\n)?    Value: !GetAtt BrokerInvokerRole\.Arn\n/);
  assert.match(outputs, /\n  ArtifactBrokerFunctionName:\n(?:    Description: .*\n)?    Value: !Ref ArtifactBrokerFunction\n/);
  assert.match(outputs, /\n  ArtifactBucketName:\n(?:    Description: .*\n)?    Value: !Ref ArtifactBucket\n/);
});

// The page that creates the proof's App, in a temporary stack of its own.
test('the proof\'s App is created by the same resources as the stack\'s own App', () => {
  const proof = fs.readFileSync(path.join(__dirname, '..', 'patched-runner', 'proof-app.yaml'), 'utf8');
  const of = (text) => {
    const blocks = text.split(/^Resources:$/m)[1].split(/^\w/m)[0].split(/\n(?= {2}\w+:\n {4}Type: )/).slice(1);
    return Object.fromEntries(blocks.map((b) => [b.match(/^ {2}(\w+):/)[1], `${b}\n`
      .replace(/^ *#.*\n/gm, '').trimEnd()
      .replace(/^ {6}Description: .*$/m, '').replace(/RetentionInDays: .*$/m, '')
      // What the App is and may do is the difference (test/setup.test.js).
      .replace(/^ {10}(WEBHOOK_URL|GITHUB_ORG|APP_NAME|APP_PERMISSIONS): .*\n/gm, '')
      .replace('@inline ../functions/', '@inline functions/')]));
  };
  const [first, second] = [of(template), of(proof)];
  assert.deepEqual(Object.keys(second), ['AppSecret', 'SetupLogGroup', 'SetupRole', 'SetupFunction', 'SetupUrl', 'SetupUrlPermission', 'SetupUrlInvokePermission']);
  for (const [name, block] of Object.entries(second)) assert.equal(block, first[name], name);
});

test('VolumeSaves defaults to enabled and pausing it changes only the volume broker environment', () => {
  assert.deepEqual(built.split('\n').filter((line) => line.includes('VolumeSaves')), [
    '  VolumeSaves:',
    '          VOLUME_SAVES: !Ref VolumeSaves',
  ]);
  assert.match(resource('VolumeSaves', built), /Type: String\n    Default: enabled\n    AllowedValues: \[enabled, paused\]/);
  assert.match(resource('VolumeBrokerFunction', built), /VOLUME_SAVES: !Ref VolumeSaves\n/);
});

test('only the volume broker role can claim and register a workspace save, with no right to publish', () => {
  const fn = resource('VolumeBrokerFunction', built);
  assert.match(fn, /FunctionName: !Sub "\$\{AWS::StackName\}-volume-broker"\n/);
  assert.match(fn, /Role: !GetAtt VolumeBrokerRole\.Arn\n/);
  assert.match(fn, /LogGroup: !Ref VolumeBrokerLogGroup\n/);
  assert.match(fn, /VOLUME_TABLE: !Ref VolumeTable\n/);
  assert.match(fn, /ACCOUNT_ID: !Ref AWS::AccountId\n/);
  assert.match(fn, /STACK_NAME: !Ref AWS::StackName\n/);
  assert.match(fn, /GITHUB_ORG_ID: !Ref GitHubOrgId\n/);
  assert.match(fn, /SECRET_ARN: !Ref AppSecret\n/);
  const role = resource('VolumeBrokerRole', built);
  assert.doesNotMatch(role, /ManagedPolicyArns/);
  const snapshot = 'Resource: !Sub "arn:${AWS::Partition}:ec2:${AWS::Region}::snapshot/*"';
  const tags = [
    'aws:RequestTag/ci-runner:stack: !Ref AWS::StackName', 'aws:RequestTag/ci-runner:purpose: workspace',
    'StringLike:', 'aws:RequestTag/ci-runner:runner: !Sub "${AWS::StackName}-??????????????-?*"',
    'aws:RequestTag/ci-runner:attempt: "attempt/*"', 'aws:RequestTag/ci-runner:claim: "?*"',
    'ForAllValues:StringEquals:', 'aws:TagKeys: ["ci-runner:stack", "ci-runner:purpose", "ci-runner:runner", "ci-runner:attempt", "ci-runner:claim"]',
  ];
  assert.deepEqual(statements(role).map((s) => s.trim().split(/\n +/)), [
    ['Allow', 'Action: [logs:CreateLogStream, logs:PutLogEvents]', 'Resource: !GetAtt VolumeBrokerLogGroup.Arn'],
    ['Allow', 'Action: secretsmanager:GetSecretValue', 'Resource: !Ref AppSecret'],
    ['Allow', 'Action: dynamodb:GetItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["attempt/*", "quota/*"]'],
    ['Allow', 'Action: dynamodb:UpdateItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["attempt/*", "pending/history/*", "quota/*"]',
      'ForAnyValue:StringEquals:', 'dynamodb:EnclosingOperation: ["TransactWriteItems"]'],
    ['Allow', 'Action: ecs:DescribeTasks', 'Resource: !Sub "arn:${AWS::Partition}:ecs:${AWS::Region}:${AWS::AccountId}:task/${RunnerCluster}/*"',
      'Condition:', 'StringEquals:', 'aws:ResourceTag/ci-runner:stack: !Ref AWS::StackName'],
    ['Allow', 'Action: [ec2:DescribeVolumes, ec2:DescribeSnapshots]', 'Resource: "*"'],
    ['Allow', 'Action: ec2:CreateSnapshot', 'Resource: !Sub "arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:volume/*"',
      'Condition:', 'StringEquals:', 'ec2:ResourceTag/ci-runner:stack: !Ref AWS::StackName',
      'ec2:ResourceTag/ci-runner:purpose: workspace', 'StringLike:', 'ec2:ResourceTag/ci-runner:runner: !Sub "${AWS::StackName}-??????????????-?*"'],
    ['Allow', 'Action: ec2:CreateSnapshot', snapshot, 'Condition:', 'StringEquals:', ...tags],
    ['Allow', 'Action: ec2:CreateTags', snapshot, 'Condition:', 'StringEquals:', 'ec2:CreateAction: CreateSnapshot', ...tags],
  ]);
});

test('only the schedule invokes the volume publisher and it can resolve saves without controlling tasks or snapshots', () => {
  const fn = resource('VolumePublisherFunction', built);
  assert.match(fn, /FunctionName: !Sub "\$\{AWS::StackName\}-volume-publisher"\n/);
  assert.match(fn, /Role: !GetAtt VolumePublisherRole\.Arn\n/);
  assert.match(fn, /LogGroup: !Ref VolumePublisherLogGroup\n/);
  assert.match(fn, /SECRET_ARN: !Ref AppSecret\n/);
  assert.match(fn, /ACCOUNT_ID: !Ref AWS::AccountId\n/);
  assert.match(fn, /STACK_NAME: !Ref AWS::StackName\n/);
  assert.match(fn, /VOLUME_TABLE: !Ref VolumeTable\n/);
  assert.match(resource('VolumePublisherSchedule', built), /Type: AWS::Events::Rule\n[^]*ScheduleExpression: rate\(1 minute\)\n +Targets:\n +- Id: publisher\n +Arn: !GetAtt VolumePublisherFunction\.Arn\n/);
  assert.match(resource('VolumePublisherPermission', built), /Type: AWS::Lambda::Permission\n +Properties:\n +FunctionName: !Ref VolumePublisherFunction\n +Action: lambda:InvokeFunction\n +Principal: events.amazonaws.com\n +SourceArn: !GetAtt VolumePublisherSchedule\.Arn\n/);
  assert.equal(built.match(/(?:!Ref|!GetAtt) VolumePublisherFunction\b/g).length, 2);
  const role = resource('VolumePublisherRole', built);
  assert.doesNotMatch(role, /ManagedPolicyArns/);
  assert.match(role, /Principal: \{ Service: lambda\.amazonaws\.com \}/);
  assert.deepEqual(statements(role).map((s) => s.trim().split(/\n +/)), [
    ['Allow', 'Action: [logs:CreateLogStream, logs:PutLogEvents]', 'Resource: !GetAtt VolumePublisherLogGroup.Arn'],
    ['Allow', 'Action: secretsmanager:GetSecretValue', 'Resource: !Ref AppSecret'],
    ['Allow', 'Action: dynamodb:Query', 'Resource:', '- !GetAtt VolumeTable.Arn', '- !Sub "${VolumeTable.Arn}/index/by-state"',
      'Condition:', 'ForAllValues:StringEquals:', 'dynamodb:LeadingKeys: ["pending", "claiming"]'],
    ['Allow', 'Action: dynamodb:GetItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["attempt/*", "history/*"]'],
    ['Allow', 'Action: dynamodb:ConditionCheckItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["history/*"]'],
    ['Allow', 'Action: dynamodb:UpdateItem', 'Resource: !GetAtt VolumeTable.Arn',
      'Condition:', 'ForAllValues:StringLike:', 'dynamodb:LeadingKeys: ["attempt/*", "pending/history/*", "history/*", "quota/*"]',
      'ForAnyValue:StringEquals:', 'dynamodb:EnclosingOperation: ["TransactWriteItems"]'],
    ['Allow', 'Action: ec2:DescribeSnapshots', 'Resource: "*"'],
  ]);
});
