'use strict';
// Repo conventions that are mechanical enough to check: IAM naming, the
// environment contract between template.yaml and functions/*.js, and the
// copies of the GitHub helpers. Judgement calls live in CODING_STANDARDS.md.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const template = read('template.yaml');

// A resource's Type can follow Condition or other attributes.
const resources = template.split(/^Resources:$/m)[1].split(/^\w/m)[0]
  .split(/\n(?=  \w+:)/).slice(1)
  .map((b) => ({ name: b.match(/^ {2}(\w+):/)[1], type: b.match(/^ {4}Type: +(\S+)/m)[1], body: b }));

test('every IAM role and policy is PowerUserPB-${AWS::StackName}-*, and every role has the boundary', () => {
  // GitHub's OIDC provider is named by its URL, and has no policy.
  const iam = resources.filter((r) => r.type.startsWith('AWS::IAM::') && r.type !== 'AWS::IAM::OIDCProvider');
  assert.ok(iam.length > 0);
  for (const r of iam) {
    assert.match(r.type, /^AWS::IAM::(Role|ManagedPolicy)$/, `${r.name}: inline the policy in its role instead`);
    const names = [...r.body.matchAll(/(?:RoleName|ManagedPolicyName|PolicyName): (.*)/g)].map((m) => m[1]);
    assert.ok(names.length > 0, `${r.name} has no explicit name`);
    for (const n of names) assert.match(n, /^!Sub "PowerUserPB-\$\{AWS::StackName\}-[\w-]+"$/, `${r.name}: ${n}`);
    if (r.type === 'AWS::IAM::ManagedPolicy') {
      // Roles can name a caller by logical ID or by its physical name.
      const caller = /\b(ArtifactRole|BrokerInvokerRole)\b|\bPowerUserPB-(\$\{AWS::StackName\}|[\w-]+)-(artifact|broker-invoker)(?![\w-])/;
      assert.doesNotMatch(r.body, caller, 'keep grants to the broker callers inline');
    } else {
      // PowerUserAccess allows no iam:PassRole, so a role that passes one has
      // the account's ZAEPowerUserBoundary: PowerUserAccess plus PassRole on
      // PowerUserPB* roles only.
      const boundary = /Action: iam:PassRole\n/.test(r.body)
        ? /PermissionsBoundary: !Sub "arn:\$\{AWS::Partition\}:iam::\$\{AWS::AccountId\}:policy\/ZAEPowerUserBoundary"\n/
        : /PermissionsBoundary: arn:aws:iam::aws:policy\/PowerUserAccess\n/;
      assert.match(r.body, boundary, `${r.name} has no boundary, or the wrong one`);
    }
  }
  assert.match(read('Makefile'), /--capabilities CAPABILITY_NAMED_IAM/);
});

test('only the two broker callers and the main-branch publisher trust web identities', () => {
  // Retire ArtifactRole from this list when pinned callers, queued jobs and reruns have migrated.
  const roles = resources.filter((r) => r.type === 'AWS::IAM::Role' && /Federated:|sts:AssumeRoleWithWebIdentity/.test(r.body));
  assert.deepEqual(roles.map((r) => r.name).sort(), ['ArtifactRole', 'BrokerInvokerRole', 'ImagePushRole']);
});

test('only the launcher, sweeper, volume broker and publisher have catalog access', () => {
  const grants = resources.filter((r) => r.type.startsWith('AWS::IAM::') && /\bVolumeTable\b/.test(r.body));
  assert.deepEqual(grants.map((r) => r.name).sort(), ['LauncherRole', 'SweeperRole', 'VolumeBrokerRole', 'VolumePublisherRole']);
});

test('neither broker has a Function URL or resource policy', () => {
  for (const r of resources.filter((r) => ['AWS::Lambda::Url', 'AWS::Lambda::Permission'].includes(r.type))) {
    assert.doesNotMatch(r.body, /(Artifact|Volume)BrokerFunction|(artifact|volume)-broker/, r.name);
  }
});

test('no runner has a role a job can reach (CODING_STANDARDS.md, IAM)', () => {
  // A job can run a container on the instance's network (the runner's own, or one
  // it starts through the socket), so IMDS would hand an instance profile to any
  // job; a task role reaches a job the same way. Adding
  // one is a security-control change for the owner first, so this fails until it is made.
  const runners = resources.filter((r) => ['AWS::ECS::TaskDefinition', 'AWS::EC2::LaunchTemplate'].includes(r.type));
  assert.ok(runners.length >= 3, 'the runner task definitions and launch templates');
  for (const r of runners) {
    assert.doesNotMatch(r.body, /TaskRoleArn|IamInstanceProfile/, `${r.name} gives a job a role (see CODING_STANDARDS.md, IAM)`);
  }
  assert.ok(!resources.some((r) => r.type === 'AWS::IAM::InstanceProfile'), 'an instance profile (see CODING_STANDARDS.md, IAM)');
});

// Read but deliberately not set by the template: a test or hand-run override.
// PATH is Lambda's own, and only patched-runner/proof-app.yaml sets APP_PERMISSIONS.
const OPTIONAL_ENV = new Set(['IDLE_SECONDS', 'PATH', 'APP_PERMISSIONS']);

test('every env var a function reads is set on that function in the template', () => {
  const fns = resources.filter((r) => r.type === 'AWS::Lambda::Function');
  assert.equal(fns.length, 8);
  for (const fn of fns) {
    const file = fn.body.match(/\/\/@inline (\S+)/)[1];
    const set = new Set([...(fn.body.split(/Variables:\n/)[1] || '').matchAll(/^ {10}([A-Z0-9_]+):/gm)].map((m) => m[1]));
    let src = read(file);
    for (const [, dep] of src.matchAll(/require\('\.\/([\w.-]+\.js)'\)/g)) src += read(path.join(path.dirname(file), dep));
    const used = new Set([...src.matchAll(/\benv\.([A-Z0-9_]+)/g)].map((m) => m[1]));
    for (const v of used) if (!OPTIONAL_ENV.has(v)) assert.ok(set.has(v), `${file} reads ${v}, which ${fn.name} doesn't set`);
    for (const v of set) assert.ok(used.has(v), `${fn.name} sets ${v}, which ${file} never reads`);
  }
});

test('the launcher, notifier, sweeper, volume broker and github.js carry identical copies of the GitHub helpers', () => {
  const pick = (src, re) => (src.match(re) || [])[0];
  const helpers = {
    API: /^const API = .*$/m,
    b64u: /^const b64u = .*$/m,
    appJwt: /^function appJwt\([^]*?\n\}$/m,
    gh: /^ {2}async function gh\([^]*?\n {2}\}$/m,
  };
  // The patched runner's scripts sign as an App too, but print none of GitHub's answers.
  const proof = 'patched-runner/github.js';
  const files = ['launcher', 'notifier', 'sweeper', 'volume-github'].map((f) => `functions/${f}.js`);
  for (const [name, re] of Object.entries(helpers)) {
    const [first, ...rest] = [...files, ...(name === 'gh' ? [] : [proof])].map((f) => ({ f, code: pick(read(f), re) }));
    assert.ok(first.code, `${first.f} has no ${name}`);
    for (const o of rest) assert.equal(o.code, first.code, `${o.f}'s ${name} differs from ${first.f}'s`);
  }
});

test('the launcher and the notifier read tags the same way', () => {
  // Each strips the ci-runner: prefix, so t.capacity means the same everywhere.
  const re = /^const tagsOf = .*$/m;
  const [launcher, ...rest] = ['launcher', 'notifier'].map((f) => ({ f, code: (read(`functions/${f}.js`).match(re) || [])[0] }));
  assert.ok(launcher.code, 'the launcher has no tagsOf');
  for (const o of rest) assert.equal(o.code, launcher.code, `${o.f}'s tagsOf differs from the launcher's`);
});

test('the launcher and the notifier tell in the same way whether a task ever had a machine', () => {
  const [launcher, notifier] = ['services', 'notifier'].map((f) => (read(`functions/${f}.js`).match(/^const hadMachine = [^]*?;$/m) || [])[0]);
  assert.ok(launcher, 'the service module has no hadMachine');
  assert.equal(notifier, launcher);
});

test('the tests make their temporary folders with test/temp.js, which removes them', () => {
  for (const dir of ['test', 'patched-runner/test']) {
    for (const f of fs.readdirSync(path.join(root, dir)).filter((name) => name !== 'temp.js' && name !== path.basename(__filename))) {
      assert.ok(!read(`${dir}/${f}`).includes('mkdtemp'), `${dir}/${f} makes its own`);
    }
  }
});
