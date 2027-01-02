'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { build, LIMIT } = require('../scripts/build-template.js');
const { temp } = require('./temp.js');

const root = path.join(__dirname, '..');

test('only the launcher passes the dedicated workspace role to ECS and gets the stack size ceiling', () => {
  const stack = build(path.join(root, 'template.yaml'));
  const block = (name) => stack.split(`\n  ${name}:\n`)[1]?.split(/\n  \w+:/)[0];
  assert.match(block('WorkspaceMaxGiB') || '', /Type: Number\n    Default: 200\n    MinValue: 50\n    MaxValue: 16384/);
  assert.match(block('LauncherFunction'), /WORKSPACE_MAX_GIB: !Ref WorkspaceMaxGiB\n/);
  assert.match(block('LauncherFunction'), /VOLUME_ROLE_ARN: !GetAtt WorkspaceVolumeRole.Arn\n/);
  const role = block('WorkspaceVolumeRole');
  assert.match(role, /Principal: \{ Service: ecs\.amazonaws\.com \}\n +Action: sts:AssumeRole\n +Condition:\n +StringEquals:\n +aws:SourceAccount: !Ref AWS::AccountId/);
  assert.match(role, /ManagedPolicyArns:\n +- arn:aws:iam::aws:policy\/service-role\/AmazonECSInfrastructureRolePolicyForVolumes\s*$/);
  assert.doesNotMatch(role, /Policies:|ecs-tasks|Federated/);
  assert.match(block('LauncherRole'), /Action: iam:PassRole\n +Resource: !GetAtt WorkspaceVolumeRole\.Arn\n +Condition:\n +StringEquals:\n +iam:PassedToService: ecs\.amazonaws\.com\n/);
  assert.equal(stack.match(/!GetAtt WorkspaceVolumeRole\.Arn/g).length, 2);
  assert.doesNotMatch(stack, /^ +(?:TaskRoleArn|IamInstanceProfile):/m);
});

test('the sweeper can delete only this stack\'s workspace disks with a launch tag', () => {
  const stack = build(path.join(root, 'template.yaml'));
  const role = stack.split('\n  SweeperRole:\n')[1].split(/\n  \w+:/)[0];
  const statements = role.split(/\n +- Effect: /).slice(1).map((s) => s.trim().split(/\n +/));
  const volumes = statements.filter((s) => s.some((line) => /ec2:(DescribeVolumes|DeleteVolume)/.test(line)));
  assert.deepEqual(volumes, [
    ['Allow', 'Action: [ec2:DescribeInstances, ec2:DescribeVolumes]', 'Resource: "*"'],
    ['Allow', 'Action: ec2:DeleteVolume',
      'Resource: !Sub "arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:volume/*"',
      'Condition:', 'StringEquals:', 'aws:ResourceTag/ci-runner:stack: !Ref AWS::StackName',
      'aws:ResourceTag/ci-runner:purpose: workspace',
      'StringLike:', 'aws:ResourceTag/ci-runner:runner: !Sub "${AWS::StackName}-??????????????-?*"'],
  ]);
  assert.equal(stack.match(/ec2:DeleteVolume\b/g).length, 1);
  assert.doesNotMatch(stack, /^ +(?:TaskRoleArn|IamInstanceProfile):/m);
});

// Each ZipFile the build writes, decoded: [{ indent, code }].
const zipFiles = (out) => [...out.matchAll(/^( *)ZipFile: (".*")$/gm)].map((m) => ({ indent: m[1], code: JSON.parse(m[2]) }));

// Runs inlined code the way Lambda would: as index.js, with nothing beside it.
function load(code) {
  const mod = { exports: {} };
  const req = (id) => { if (id.startsWith('.')) throw new Error(`no ${id} beside index.js`); return require(id); };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, req);
  return mod.exports;
}

test('an inline marker and its ZipFile line become one double-quoted ZipFile string', () => {
  const dir = temp('tpl-');
  const src = "'use strict';\n\nexports.handler = () => \"a\\\\b\";\n";
  fs.writeFileSync(path.join(dir, 'f.js'), src);
  fs.writeFileSync(path.join(dir, 't.yaml'), 'A:\n  Code:\n    ZipFile: |\n      //@inline f.js\nB: 2\n');
  const out = build(path.join(dir, 't.yaml'));
  assert.equal(out.split('\n').length, 5, 'one line for the code');
  assert.deepEqual(zipFiles(out), [{ indent: '    ', code: src.replace(/\n$/, '') }]);
  assert.match(out, /\nB: 2\n$/);
  assert.equal(load(zipFiles(out)[0].code).handler(), 'a\\b');
});

test('an inlined file\'s local require() is bundled in, so the result runs on its own', () => {
  const dir = temp('tpl-');
  fs.writeFileSync(path.join(dir, 'lib.js'), "'use strict';\nconst secret = 41;\nmodule.exports = { answer: () => secret + 1 };\n");
  fs.writeFileSync(path.join(dir, 'f.js'), "'use strict';\nconst { answer } = require('./lib.js');\nconst secret = 'x';\nexports.value = answer() + secret;\n");
  fs.writeFileSync(path.join(dir, 't.yaml'), 'A:\n  ZipFile: |\n    //@inline f.js\n');
  const [{ code }] = zipFiles(build(path.join(dir, 't.yaml')));
  assert.equal(load(code).value, '42x');
});

test('a file is inlined under any key, such as the value of a container\'s environment variable', () => {
  const dir = temp('tpl-');
  fs.writeFileSync(path.join(dir, 'h.js'), "// a comment\nconsole.log(\"a\\n\");\n");
  fs.writeFileSync(path.join(dir, 't.yaml'), 'A:\n  - Name: HOOK\n    Value: |\n      //@inline h.js\nB: 2\n');
  assert.equal(build(path.join(dir, 't.yaml')), 'A:\n  - Name: HOOK\n    Value: "console.log(\\"a\\\\n\\");"\nB: 2\n');
});

test('whole-line // comments are dropped, but not inside a template literal', () => {
  const dir = temp('tpl-');
  const src = "'use strict';\n// a comment, with a ` in it\n  // indented\nconst t = `a\n// kept: part of the string\nb`;\nexports.t = t; // trailing stays\n";
  fs.writeFileSync(path.join(dir, 'f.js'), src);
  fs.writeFileSync(path.join(dir, 't.yaml'), 'A:\n  ZipFile: |\n    //@inline f.js\n');
  const [{ code }] = zipFiles(build(path.join(dir, 't.yaml')));
  assert.equal(code, "'use strict';\nconst t = `a\n// kept: part of the string\nb`;\nexports.t = t; // trailing stays");
  assert.equal(load(code).t, 'a\n// kept: part of the string\nb');
});

test('whole-line YAML comments are dropped, but not inside a block scalar', () => {
  const dir = temp('tpl-');
  fs.writeFileSync(path.join(dir, 't.yaml'),
    '# top\nDescription: >-\n  text\n  # kept: block content\nA:\n    # indented comment\n  B: 1 # trailing stays\n');
  assert.equal(build(path.join(dir, 't.yaml')),
    'Description: >-\n  text\n  # kept: block content\nA:\n  B: 1 # trailing stays\n');
});

test('the real template embeds every function, each runnable alone, under the S3 deploy\'s 1 MB limit', () => {
  const out = build(path.join(root, 'template.yaml'));
  assert.doesNotMatch(out, /^ *\/\/@inline /m);
  const zips = zipFiles(out);
  assert.equal(zips.length, (fs.readFileSync(path.join(root, 'template.yaml'), 'utf8').match(/^ *\/\/@inline functions\//gm) || []).length);
  for (const fn of ['setup', 'webhook', 'launcher', 'sweeper']) {
    // The function's own resource: from its FunctionName to the next resource.
    const own = out.split(`FunctionName: !Sub "\${AWS::StackName}-${fn}"`)[1].split(/\n  \w+:\n    Type: /)[0];
    const [zip] = zipFiles(own);
    assert.ok(zip, `${fn} not inlined`);
    assert.equal(typeof load(zip.code).handler, 'function', `${fn} has no handler when inlined`);
  }
  assert.equal(LIMIT, 1048576);
  assert.ok(Buffer.byteLength(out) < LIMIT);
});
