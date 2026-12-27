'use strict';
// Temporary folders for the tests, gone soon after the test process, however it
// ended. Not a test file itself (`make test` runs *.test.js).
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// This process's folder, which holds all the others.
let root;
function makeRoot() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-runner-test-'));
  // Removed from outside, since a process that is stopped can't do it: `cat` ends
  // when this one is gone and its end of the pipe with it. Detached, so that a
  // Ctrl-C doesn't reach it. Something the test started may still be writing there
  // the first time.
  const remover = spawn('sh', ['-c', 'cat; rm -rf "$0" || { sleep 1; rm -rf "$0"; }', root], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
  remover.unref();
  remover.stdin.unref();
}

// A new folder, whose name starts with `prefix`.
function temp(prefix) {
  if (!root) makeRoot();
  return fs.mkdtempSync(path.join(root, prefix));
}

module.exports = { temp };
