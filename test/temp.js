'use strict';
// Temporary folders for the tests, gone when the test process ends, however its
// tests went. Not a test file itself (`make test` runs *.test.js).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const made = [];
process.on('exit', () => {
  // A process that a test started may still be writing in one.
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
// By itself, a signal ends the process without its `exit`.
for (const [signal, number] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]]) process.once(signal, () => process.exit(128 + number));

// A new folder, whose name starts with `prefix`.
function temp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

module.exports = { temp };
