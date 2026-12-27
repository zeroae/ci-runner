'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { temp } = require('./temp.js');

// Runs a process that makes two folders, with a file in one, and then does `then`;
// stops it with `signal`, if given. Answers how it ended, once `dir`, its place for
// temporary folders, is empty again, or after 20 s.
async function run(then, signal) {
  const dir = temp('temp-');
  const child = spawn(process.execPath, ['-e', `
    const { temp } = require(${JSON.stringify(path.join(__dirname, 'temp.js'))});
    require('node:fs').writeFileSync(temp('a-') + '/file', '');
    require('node:fs').writeSync(1, temp('b-'));
    ${then}`], { env: { ...process.env, TMPDIR: dir }, stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  const [made] = await once(child.stdout, 'data');
  assert.ok(String(made).startsWith(path.join(dir, 'ci-runner-test-')), 'it was there');
  if (signal) child.kill(signal);
  const ended = await closed;
  for (let i = 0; i < 200 && fs.readdirSync(dir).length; i++) await sleep(100);
  return { ended, left: fs.readdirSync(dir) };
}

test('temporary folders go with their process, also with one that failed', async () => {
  assert.deepEqual(await run(''), { ended: [0, null], left: [] });
  assert.deepEqual(await run('throw new Error("failed")'), { ended: [1, null], left: [] });
});

test('and with one that is stopped, at once, in the middle of its work', async () => {
  const busy = 'require("node:child_process").spawnSync("sleep", ["5"])';
  for (const signal of ['SIGTERM', 'SIGKILL']) assert.deepEqual(await run(busy, signal), { ended: [null, signal], left: [] });
});
