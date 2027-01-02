#!/usr/bin/env python3
"""Resume a service job in its own task: the task's start script.

It sits in handoff/ of an unpacked version, beside the runner's bin/. The job
comes in WORKER_BOOTSTRAP, the runner's entry of the job's secret: base64 of
gzip of a JSON object with `job` (the assignment, as text) and the runner's
three configuration files, each base64. A volume marker also gives the
expected workspace path and settings. Other keys are ignored.
"""
import base64
import gzip
import json
import os
from pathlib import Path
import subprocess
import sys

CONFIGURATION = ('.runner', '.credentials', '.credentials_rsaparams')
MARKER = 'zeroae/volume:v1'


def workspace_error(message):
    # The launcher can see the runner container's exit status, not its log.
    print(message, file=sys.stderr)
    raise SystemExit(os.EX_CONFIG)


def prepare_workspace(workspace, layout):
    markers = [service for service in layout if service['image'] == MARKER]
    if not markers and workspace is None:
        return
    if len(markers) != 1 or not workspace or sorted(markers[0]['env']) != sorted(workspace['env']):
        workspace_error('Workspace layout mismatch. Check launcher and patched runner compatibility.')

    directory = Path(workspace['path'])
    work = Path.cwd() / '_work'
    # Never fall back to the container filesystem, or follow a link outside the checkout.
    if (directory.parent.parent != work or directory.name != directory.parent.name
            or directory.resolve() != directory or not directory.is_dir()
            or subprocess.call(['mountpoint', '-q', '--', directory]) != 0):
        workspace_error('The workspace needs a fresh disk mounted at the checkout directory.')

    # ECS can create all three directories as root. The runner writes tracking
    # files and temporary files under _work, outside the mounted checkout.
    paths = [work, directory.parent, directory]
    if any(p.stat().st_uid != os.getuid() for p in paths):
        subprocess.run(['sudo', '-n', 'chown', f'{os.getuid()}:{os.getgid()}', '--', *paths],
                       check=True, stderr=subprocess.DEVNULL)
    directory.chmod(0o700)
    if any(directory.iterdir()) or not all(os.access(p, os.W_OK | os.X_OK) for p in paths):
        workspace_error('The workspace must be empty and writable by the runner.')


here = Path(__file__).resolve().parent
os.chdir(here.parent)

# Popped, so that neither the runner nor a step inherits it.
bootstrap = json.loads(gzip.decompress(base64.b64decode(os.environ.pop('WORKER_BOOTSTRAP'))))
try:
    prepare_workspace(bootstrap.get('workspace'), json.loads(os.environ.get('SERVICE_LAYOUT', '[]')))
except (KeyError, ValueError, TypeError, OSError, RuntimeError, subprocess.CalledProcessError):
    workspace_error('Could not prepare the workspace disk. Check the mount and launcher version.')
files = {name: base64.b64decode(bootstrap[name]) for name in CONFIGURATION}
files['.assigned-job'] = bootstrap['job'].encode()
if bootstrap.get('workspace'):
    # The worker traces the whole assignment, including plain marker values.
    os.environ.pop('ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT', None)
    # The hook can compare marker values without exposing them in SERVICE_LAYOUT.
    files[here / 'workspace.json'] = json.dumps(bootstrap['workspace']).encode()
mask = os.umask(0o077)
for name, content in files.items():
    with open(name, 'xb') as f:
        f.write(content)
os.umask(mask)

# Python itself sets this where no locale is set; an ordinary job has none.
os.environ.pop('LC_CTYPE', None)
os.environ['CI_RESUME_JOB'] = '1'
# The worker refuses command: and entrypoint: of a service unless GitHub has switched
# them on for the job, or this is set. The launcher took them either way.
os.environ['ACTIONS_SERVICE_CONTAINER_COMMAND'] = 'true'
os.environ['ACTIONS_RUNNER_CONTAINER_HOOKS'] = str(here / 'hook.js')
os.execv('bin/Runner.Listener', ['bin/Runner.Listener', 'run'])
