'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gunzipSync, gzipSync } = require('node:zlib');
const { unpack } = require('../functions/unpack.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'unpack-'));
// An archive as patched-runner/build.sh makes one.
const tar = (dir, ...args) => gzipSync(execFileSync('tar', ['--format=ustar', '--sort=name', '--mtime=@0', '-C', dir, '-cf', '-', ...args, '.']));

test('unpacks what tar packed: folders, bytes, modes and long names', () => {
  const from = tmp();
  const long = `bin/${'d'.repeat(90)}/${'f'.repeat(90)}`;
  fs.mkdirSync(path.join(from, path.dirname(long)), { recursive: true });
  fs.writeFileSync(path.join(from, long), 'long');
  const bytes = Buffer.from(Array.from({ length: 1500 }, (_, i) => i % 256));
  fs.writeFileSync(path.join(from, 'bin/Runner.Listener'), bytes, { mode: 0o755 });
  fs.writeFileSync(path.join(from, 'bin/block'), 'x'.repeat(512), { mode: 0o644 });
  fs.writeFileSync(path.join(from, 'bin/empty'), '', { mode: 0o644 });
  const to = path.join(tmp(), 'new/folder');
  unpack(tar(from), to);
  assert.equal(execFileSync('diff', ['-r', from, to]).toString(), '');
  assert.deepEqual(fs.readFileSync(path.join(to, 'bin/Runner.Listener')), bytes);
  assert.equal(fs.statSync(path.join(to, 'bin/Runner.Listener')).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(to, 'bin/block')).mode & 0o777, 0o644);
});

test('an entry it doesn\'t know, or one outside the folder, stops it', () => {
  const from = tmp();
  fs.writeFileSync(path.join(from, 'a'), 'a');
  fs.symlinkSync('a', path.join(from, 'link'));
  assert.throws(() => unpack(tar(from), tmp()), /link/);
  fs.rmSync(path.join(from, 'link'));
  assert.throws(() => unpack(tar(from, '--transform=s|a|../a|'), tmp()), /outside/);
});

test('half an archive is an error, not half a runner', () => {
  const from = tmp();
  fs.writeFileSync(path.join(from, 'a'), 'a'.repeat(5000));
  const whole = tar(from);
  assert.throws(() => unpack(whole.subarray(0, whole.length - 20), tmp()));
  assert.throws(() => unpack(gzipSync(gunzipSync(whole).subarray(0, 3000)), tmp()), /ends early/);
});
