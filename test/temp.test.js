'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { temp } = require('./temp.js');

// A process that makes a folder with a file in it in `dir`, and then does `then`.
const script = (then) => `
  const dir = require(${JSON.stringify(path.join(__dirname, 'temp.js'))}).temp('left-');
  require('node:fs').writeFileSync(dir + '/file', '');
  console.log(dir);
  ${then}`;

test('a temporary folder is gone after its process, also after one that failed', () => {
  for (const [then, status] of [['', 0], ['throw new Error("failed")', 1]]) {
    const dir = temp('temp-');
    const r = spawnSync(process.execPath, ['-e', script(then)], { env: { ...process.env, TMPDIR: dir }, encoding: 'utf8' });
    assert.equal(r.status, status, r.stderr);
    assert.ok(r.stdout.startsWith(path.join(dir, 'left-')), 'it was there');
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('and after one that was stopped', async () => {
  const dir = temp('temp-');
  const child = spawn(process.execPath, ['-e', script('setInterval(() => {}, 1000)')], { env: { ...process.env, TMPDIR: dir }, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  await once(child.stdout, 'data');
  assert.equal(fs.readdirSync(dir).length, 1);
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [143, null]);
  assert.deepEqual(fs.readdirSync(dir), []);
});
