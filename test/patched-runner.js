'use strict';
// A stand-in for the patched runner, packed as a version's launcher.tar.gz is.
// It writes the files docs/stack.md describes ("The patched runner"), as the
// plan in its JIT config says, and notes in the plan's `seen` file what it saw:
//   report      what `services` says, over a job that declares none
//   job         the assignment's text
//   dies        exits before it holds the job
//   unassigned  is given no job, or only once the file it names exists
//   cancelled   is told the job is cancelled, and reports it: as soon as it holds
//               it, once released if this is 'released', just before it would
//               report the job failed if this is 'failing', or else once the
//               file it names exists in the handoff's folder
//   deaf        never reports the job failed
// It notes a message of several lines as one, with \r between them.
//   crashes     exits without a word: as soon as it holds the job, or once
//               released if this is 'released', or as cancelled takes a file
// Not a test file itself (`make test` runs *.test.js).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');

// Runner.Listener run --jitconfig <config>
const FAKE_RUNNER = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const root = path.dirname(__dirname);
const plan = JSON.parse(Buffer.from(process.argv[4], 'base64'));
const file = (name) => path.join(process.env.CI_HANDOFF_DIR, name);
const saw = (line) => fs.appendFileSync(plan.seen, line + '\\n');
saw('started ' + JSON.stringify({ pid: process.pid, argv: process.argv.slice(2, 4), env: process.env, cwd: process.cwd(), root, mode: fs.statSync(root).mode & 0o777 }));
if (plan.dies) { console.log('Runner version 2.339.1 is deprecated.'); process.exit(1); }
for (const f of ['.runner', '.credentials', '.credentials_rsaparams']) fs.writeFileSync(path.join(root, f), 'content of ' + f);
function hold() {
  fs.writeFileSync(file('services'), JSON.stringify({ container: false, services: [], error: null, ...plan.report }));
  fs.writeFileSync(file('job'), plan.job || '{"token":"job-token"}');
  fs.writeFileSync(file('ready'), '');
}
if (!plan.unassigned) hold();
let released = false;
setInterval(() => {
  if (typeof plan.unassigned === 'string' && !fs.existsSync(file('ready')) && fs.existsSync(plan.unassigned)) hold();
  if (!released && fs.existsSync(file('release'))) { released = true; saw('release'); }
  const now = (when) => when && (when === true || fs.existsSync(file({ released: 'release', failing: 'failed' }[when] || when)));
  if (now(plan.cancelled)) { saw('cancelled'); fs.writeFileSync(file('stopped'), ''); process.exit(0); }
  if (now(plan.crashes)) { saw('crashed'); console.log('Out of memory.'); process.exit(139); }
  // The runner looks for these two only while it holds the job, in this order.
  if (!fs.existsSync(file('ready'))) return;
  if (fs.existsSync(file('done'))) { saw('done'); fs.writeFileSync(file('stopped'), ''); process.exit(0); }
  if (plan.cancelled !== 'failing' && !plan.deaf && fs.existsSync(file('failed'))) { saw('failed ' + fs.readFileSync(file('failed'), 'utf8').replaceAll('\\n', '\\r')); fs.writeFileSync(file('stopped'), ''); process.exit(0); }
}, 5);
`;
const archive = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin/Runner.Listener'), FAKE_RUNNER, { mode: 0o755 });
  const tar = gzipSync(execFileSync('tar', ['--format=ustar', '-C', dir, '-cf', '-', '.']));
  fs.rmSync(dir, { recursive: true });
  return tar;
})();

const jitConfig = (plan) => Buffer.from(JSON.stringify(plan)).toString('base64');

module.exports = { archive, jitConfig };
