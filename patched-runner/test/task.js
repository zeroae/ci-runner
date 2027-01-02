'use strict';
// Run the versioned task entrypoint and its worker hook without GitHub or ECS.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { temp } = require('../../test/temp.js');

// A published version's layout, whose runner reports what it was started with.
function start(bootstrap, layout = [], name = 'app', capacityGiB) {
  const root = temp('start-');
  fs.mkdirSync(path.join(root, 'bin'));
  fs.mkdirSync(path.join(root, 'handoff'));
  for (const file of ['start.py', 'hook.js', 'save.js']) fs.copyFileSync(path.join(__dirname, '..', file), path.join(root, 'handoff', file));
  const workspace = path.join(fs.realpathSync(root), '_work', name, name);
  // Only the simulated mount reports the task disk's capacity. Keep the
  // real statvfs check in start.py independent of the test host's /tmp.
  if (capacityGiB !== undefined) fs.writeFileSync(path.join(root, 'bin/sitecustomize.py'), `
import os
from types import SimpleNamespace
statvfs = os.statvfs
os.statvfs = lambda path: (SimpleNamespace(f_frsize=4096, f_blocks=${capacityGiB} * 262144)
                           if str(path) == ${JSON.stringify(workspace)} else statvfs(path))
del os.environ['PYTHONPATH']
`);
  if (typeof bootstrap === 'function') bootstrap = bootstrap(workspace, root);
  fs.writeFileSync(path.join(root, 'bin', 'Runner.Listener'),
    `#!${process.execPath}\nconsole.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: process.env }));\nprocess.exit(3);\n`, { mode: 0o755 });
  const r = spawnSync('python3', [path.join(root, 'handoff', 'start.py')], {
    cwd: os.tmpdir(), encoding: 'utf8', env: {
      PATH: path.join(root, 'bin') + ':' + process.env.PATH, KEPT: 'yes', SERVICE_LAYOUT: JSON.stringify(layout),
      ...(capacityGiB !== undefined && { PYTHONPATH: path.join(root, 'bin') }),
      ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT: '1',
      ...(bootstrap && { WORKER_BOOTSTRAP: bootstrap }),
    },
  });
  const read = (f) => fs.existsSync(path.join(root, f)) && { text: fs.readFileSync(path.join(root, f), 'utf8'), mode: fs.statSync(path.join(root, f)).mode & 0o777 };
  const left = Object.fromEntries(['.runner', '.credentials', '.credentials_rsaparams', '.assigned-job'].map((f) => [f, read(f)]));
  const realRoot = fs.realpathSync(root);
  return { ...r, left, root: realRoot, workspace, runner: r.stdout && JSON.parse(r.stdout) };
}

function prepare({ runner, root, workspace }, services, dir = workspace, env = {}) {
  const responseFile = path.join(root, 'response');
  fs.writeFileSync(responseFile, '');
  const input = JSON.stringify({ command: 'prepare_job', responseFile, args: { services } });
  const { status, stderr } = spawnSync(process.execPath, [runner.env.ACTIONS_RUNNER_CONTAINER_HOOKS], {
    input, encoding: 'utf8', env: { ...runner.env, ...env, GITHUB_WORKSPACE: dir },
  });
  const text = fs.readFileSync(responseFile, 'utf8');
  return { status, stderr, response: text && JSON.parse(text) };
}

module.exports = { start, prepare };
