'use strict';
// `make -n` must only print. It still runs a recipe line that holds $(MAKE) or
// starts with `+`, and once published to the live bucket that way. This runs on a
// copy of the Makefile, beside stand-ins that only note that they were called, so
// that nothing real can be reached when it fails either.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const makefile = fs.readFileSync(path.join(__dirname, '..', 'Makefile'), 'utf8');
const targets = [...makefile.matchAll(/^(runner-[a-z-]+):/gm)].map((m) => m[1]);

// `make` with these arguments, on this Makefile: how it ended, and which stand-ins
// it called with what.
function make(text, ...args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'makefile-'));
  const log = path.join(dir, 'called');
  const standIn = (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\necho "\${0##*/} $*" >> '${log}'\n`, { mode: 0o755 });
  };
  for (const c of ['aws', 'gh', 'node', 'docker', 'curl', 'git']) standIn(path.join(dir, 'bin', c));
  for (const s of ['build.sh', 'publish.sh', 'prove.js', 'update.js']) standIn(path.join(dir, 'patched-runner', s));
  fs.writeFileSync(path.join(dir, 'Makefile'), text);
  // A fresh environment: under `make test`, this process holds make's own flags.
  const r = spawnSync('make', args, {
    cwd: dir, encoding: 'utf8', env: { PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`, HOME: dir },
  });
  return { ...r, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
}

// Which stand-ins `make -n <target>` calls, given this Makefile.
function called(text, target) {
  const r = make(text, '-n', target, 'VERSION=2.339.1-0123456789ab', 'RELEASE=2.339.1');
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(r.stdout, '', 'it prints the recipe');
  return r.calls.map((c) => c.split(' ')[0]);
}

test('make -n of a patched runner target runs nothing', () => {
  assert.ok(targets.includes('runner-publish') && targets.includes('runner-live'));
  for (const target of targets) assert.deepEqual(called(makefile, target), [], target);
});

test('that check sees a recipe line that make -n would run', () => {
  for (const [from, to] of [
    ['$(RUNNER) publish\n', '$(RUNNER) publish && $(MAKE) --version\n'],
    ['\tRELEASE=$$(patched-runner', '\t+RELEASE=$$(patched-runner'],
  ]) {
    const faulty = makefile.replace(from, () => to);
    assert.notEqual(faulty, makefile);
    assert.ok(called(faulty, 'runner-publish').includes('publish.sh'), to);
  }
});

test('a proof without a version starts no workflow, which would run a whole update', () => {
  const none = make(makefile, 'runner-prove');
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /make runner-prove VERSION=/);
  assert.deepEqual(none.calls, []);
  const one = make(makefile, 'runner-prove', 'VERSION=2.339.1-0123456789ab');
  assert.deepEqual([one.status, one.calls], [0, ['gh workflow run patched-runner.yml --ref main -f version=2.339.1-0123456789ab']]);
});

// publish.sh refuses to do either without a version (patched-runner/test/publish.test.js).
test('the other targets that take a version hand publish.sh none, and call nothing else', () => {
  for (const command of ['candidate', 'live']) assert.deepEqual(make(makefile, `runner-${command}`).calls, [`publish.sh ${command}`]);
});
