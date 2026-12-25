'use strict';
// build.sh in a folder of its own, with a small patch, against a stand-in for
// GitHub: `curl` answers from a table, and git clones a repo on this disk. The
// .NET SDK is a `docker` that leaves the file GitHub's build would leave.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const API = 'https://api.github.com/repos/actions/runner';
const FILES = path.join(__dirname, '..');
const temp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));
const sh = (cwd, script, env) => execFileSync('bash', ['-ec', script], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' }).trim();
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const CURL = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const url = args.find((a) => a.startsWith('https://'));
const web = JSON.parse(fs.readFileSync(path.join(__dirname, 'web.json')));
fs.appendFileSync(path.join(__dirname, 'asked'), url + '\\n');
if (!(url in web)) { console.error('curl: (22) The requested URL returned error: 404'); process.exit(22); }
const bytes = Buffer.from(web[url], 'base64');
if (args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o') + 1], bytes); else process.stdout.write(bytes);
`;
// docker run ... -v <src>:/runner ... <command>
const DOCKER = `#!/bin/bash
echo "$*" >> "$(dirname "$0")/ran"
for a; do case $a in *:/runner) src=\${a%:/runner} ;; esac; done
[[ "$*" != *'dev.sh test'* || ! -e $(dirname "$0")/tests-fail ]] || exit 1
mkdir -p "$src/_layout/bin"
cp "$src/listener.cs" "$src/_layout/bin/Runner.Listener.dll"
`;

// GitHub with these releases, the first of them the newest full one.
function setup(...releases) {
  const dir = temp('build-');
  const bin = path.join(dir, 'bin');
  const here = path.join(dir, 'patched-runner');
  const upstream = path.join(dir, 'upstream');
  for (const d of [bin, here, path.join(upstream, 'src')]) fs.mkdirSync(d, { recursive: true });
  for (const f of ['build.sh', 'start.py', 'hook.js']) fs.copyFileSync(path.join(FILES, f), path.join(here, f));
  fs.writeFileSync(path.join(here, 'listener.patch'), '--- a/listener.cs\n+++ b/listener.cs\n@@ -1 +1 @@\n-theirs\n+ours\n');
  fs.writeFileSync(path.join(bin, 'curl'), CURL, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'docker'), DOCKER, { mode: 0o755 });

  const git = { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x', GIT_CONFIG_GLOBAL: '/dev/null' };
  sh(upstream, 'git init -q; echo \'{"sdk":{"version":"8.0.0"}}\' > src/global.json', git);
  const web = {};
  const put = (url, body) => { web[url] = Buffer.from(typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body).toString('base64'); };
  const made = {};
  // Oldest first, as their commits came.
  for (const r of [...releases].reverse()) {
    const commit = sh(upstream, `echo ${r.listener || 'theirs'} > listener.cs; echo ${r.name} > version; git add -A; git commit -qm ${r.name}; git tag v${r.name}; git rev-parse HEAD`, git);
    const root = temp('archive-');
    sh(root, 'mkdir bin; cd bin; echo stock > Runner.Listener.dll; touch Runner.Listener Runner.Listener.runtimeconfig.json Lib.dll Runner.Worker.dll; echo \'{"targets":{"net8.0":{"Runner.Listener/1":{"runtime":{"Runner.Listener.dll":{}}},"Lib/1":{"runtime":{"lib/Lib.dll":{}}}}}}\' > Runner.Listener.deps.json');
    const file = `actions-runner-linux-x64-${r.name}.tar.gz`;
    const archive = execFileSync('tar', ['-czf', '-', '-C', root, '.']);
    const about = { tag_name: `v${r.name}`, prerelease: !!r.prerelease, draft: false, assets: [{ name: `actions-runner-osx-x64-${r.name}.tar.gz`, digest: `sha256:${'0'.repeat(64)}` }, { name: file, digest: r.digest === undefined ? `sha256:${sha256(archive)}` : r.digest }] };
    put(`${API}/releases/tags/v${r.name}`, about);
    if (!r.prerelease) put(`${API}/releases/latest`, about);
    put(`${API}/commits/v${r.name}`, { sha: r.commit || commit });
    put(`https://github.com/actions/runner/releases/download/v${r.name}/${file}`, archive);
    made[r.name] = { release: r.name, commit, sha256: sha256(archive) };
  }
  fs.writeFileSync(path.join(bin, 'web.json'), JSON.stringify(web));
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${upstream}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/actions/runner.git',
  };
  return {
    here, made, bin,
    build: (...args) => spawnSync(path.join(here, 'build.sh'), args, { env, encoding: 'utf8' }),
    asked: () => (fs.existsSync(path.join(bin, 'asked')) ? fs.readFileSync(path.join(bin, 'asked'), 'utf8').trim().split('\n') : []),
    left: () => (fs.existsSync(path.join(dir, 'build/patched-runner')) ? fs.readdirSync(path.join(dir, 'build/patched-runner')) : []),
  };
}
function ok(r) {
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
const inArchive = (file, name) => execFileSync('tar', ['-xzOf', file, `./${name}`], { encoding: 'utf8' });

test('it takes GitHub\'s newest full release, and says which commit and archive that is', () => {
  const g = setup({ name: '2.341.0', prerelease: true }, { name: '2.340.0' }, { name: '2.339.1' });
  assert.deepEqual(JSON.parse(ok(g.build('release'))), g.made['2.340.0']);
  assert.match(ok(g.build('version')), /^2\.340\.0-[0-9a-f]{12}$/);
});

test('a release can be named, but never a pre-release or one that isn\'t there', () => {
  const g = setup({ name: '2.341.0', prerelease: true }, { name: '2.340.0' }, { name: '2.339.1' });
  assert.deepEqual(JSON.parse(ok(g.build('release', '2.339.1'))), g.made['2.339.1']);
  for (const [name, why] of [['2.341.0', /2\.341\.0 is not a full release/], ['2.999.0', /didn't say what its release 2\.999\.0 is/]]) {
    for (const command of ['release', 'version', 'build']) {
      const r = g.build(command, name);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, why);
      assert.equal(r.stdout, '');
    }
  }
  assert.deepEqual(g.left(), []);
});

test('the hash in a version\'s name covers our own files, and not the release', () => {
  const g = setup({ name: '2.340.0' }, { name: '2.339.1' });
  const [newest, older] = ['', '2.339.1'].map((r) => ok(g.build('version', r)).split('-'));
  assert.deepEqual([newest[0], older[0]], ['2.340.0', '2.339.1']);
  assert.equal(newest[1], older[1]);
  for (const f of ['listener.patch', 'start.py', 'hook.js', 'build.sh']) {
    const before = ok(g.build('version'));
    fs.appendFileSync(path.join(g.here, f), '\n');
    assert.notEqual(ok(g.build('version')), before, f);
  }
});

test('a version holds GitHub\'s archive with our listener, and the record of its release', () => {
  const g = setup({ name: '2.340.0' });
  const dir = ok(g.build('build'));
  assert.equal(path.basename(dir), ok(g.build('version')));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['launcher.tar.gz', 'release.json', 'task.tar.gz']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'release.json'))), g.made['2.340.0']);
  for (const f of ['launcher.tar.gz', 'task.tar.gz']) assert.equal(inArchive(path.join(dir, f), 'bin/Runner.Listener.dll'), 'ours\n', f);
  assert.equal(inArchive(path.join(dir, 'task.tar.gz'), 'handoff/hook.js'), fs.readFileSync(path.join(FILES, 'hook.js'), 'utf8'));
});

test('the record of a release builds the same version again, with nothing looked up', () => {
  const g = setup({ name: '2.340.0' }, { name: '2.339.1' });
  const record = fs.readFileSync(path.join(ok(g.build('build', '2.339.1')), 'release.json'), 'utf8');
  const asked = g.asked().length;
  const dir = ok(g.build('build', record));
  assert.equal(path.basename(dir), ok(g.build('version', record)));
  assert.equal(fs.readFileSync(path.join(dir, 'release.json'), 'utf8'), record);
  assert.deepEqual(g.asked().slice(asked), []);
});

test('nothing is built from another commit or another archive than the release\'s', () => {
  const g = setup({ name: '2.340.0' });
  const good = g.made['2.340.0'];
  for (const [bad, why] of [
    [{ ...good, commit: 'a'.repeat(40) }, /v2\.340\.0 is now .*, not a{40}/],
    [{ ...good, sha256: 'b'.repeat(64) }, /checksum/],
    [{ ...good, commit: undefined }, /a release needs/],
    [{ ...good, release: '../2.340.0' }, /a release needs/],
  ]) {
    const r = g.build('build', JSON.stringify(bad));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, why);
  }
  assert.deepEqual(g.left().filter((f) => f !== 'src'), []);
});

test('a release without GitHub\'s checksum of the archive is refused', () => {
  const g = setup({ name: '2.340.0', digest: null });
  const r = g.build('build');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /a release needs/);
});

test('a patch that doesn\'t apply, or a test that fails, ends in failure', () => {
  const moved = setup({ name: '2.340.0', listener: 'rewritten' });
  for (const command of ['source', 'test', 'build']) {
    const r = moved.build(command);
    assert.notEqual(r.status, 0, command);
    assert.match(r.stderr, /the patch does not apply to 2\.340\.0/);
  }
  const g = setup({ name: '2.340.0' });
  ok(g.build('test'));
  assert.match(fs.readFileSync(path.join(g.bin, 'ran'), 'utf8'), /dev\.sh test/);
  fs.writeFileSync(path.join(g.bin, 'tests-fail'), '');
  assert.notEqual(g.build('test').status, 0);
});

test('it says whether main has changed a file that decides a version since this commit, and nothing else counts', () => {
  const dir = temp('main-');
  const git = { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x', GIT_CONFIG_GLOBAL: '/dev/null' };
  sh(dir, `git init -qb main main; mkdir main/patched-runner; cp ${FILES}/{build.sh,start.py,hook.js,listener.patch,report.js} main/patched-runner; cd main; git add -A; git commit -qm one`, git);
  // As actions/checkout leaves it: one commit, and a head that is on no branch.
  sh(dir, `git clone -q --depth 1 file://${dir}/main run; git -C run checkout -q --detach`, git);
  const outdated = () => spawnSync(path.join(dir, 'run/patched-runner/build.sh'), ['outdated'], { env: { ...process.env, ...git }, encoding: 'utf8' });
  const change = (file) => sh(path.join(dir, 'main'), `echo '#' >> ${file}; git add -A; git commit -qm more`, git);

  assert.equal(outdated().status, 3);
  for (const file of ['README.md', 'patched-runner/report.js']) change(file);
  assert.equal(outdated().status, 3);
  for (const file of ['build.sh', 'start.py', 'hook.js', 'listener.patch']) {
    change(`patched-runner/${file}`);
    assert.equal(outdated().status, 0, file);
    sh(path.join(dir, 'main'), 'git revert --no-edit HEAD', git);
    assert.equal(outdated().status, 3, file);
  }
  fs.renameSync(path.join(dir, 'main'), path.join(dir, 'gone'));
  assert.ok(![0, 3].includes(outdated().status));
});
