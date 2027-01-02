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


class UnsafeWorkspace(Exception):
    """Only fixed diagnostics are safe to print in a job log."""


def check_restored_paths(directory):
    # Do not resolve an untrusted link against the runner's filesystem,
    # even to check it. A chain can leave the mount through a later '..'.
    links = {}
    pending = [directory]
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                if entry.is_dir(follow_symlinks=False):
                    pending.append(Path(entry.path))
                elif entry.is_symlink():
                    link = Path(entry.path)
                    if '.git' in link.relative_to(directory).parts:
                        raise UnsafeWorkspace('linked Git metadata')
                    links[link] = Path(os.readlink(link))
                elif not entry.is_file(follow_symlinks=False) or entry.path == str(directory / '.git'):
                    raise UnsafeWorkspace('an unsafe file')

    for link in links:
        current = link.parent
        parts = [link.name]
        count = 0
        while parts:
            name = parts.pop()
            if name == '..':
                if current == directory:
                    raise UnsafeWorkspace('a link that leaves the workspace')
                current = current.parent
            elif current / name in links:
                target = links[current / name]
                count += 1
                if target.is_absolute() or count > 40:
                    raise UnsafeWorkspace('an unsafe link')
                parts.extend(reversed(target.parts))
            else:
                current /= name


def rename_origin(directory, rename):
    # Checkout v6 deletes even ignored files on a URL mismatch. Update
    # only the old default GitHub origin, never a custom checkout. Read
    # just the checked file without following Git configuration includes.
    config = directory / '.git' / 'config'
    if not config.is_file():
        return
    command = ['git', 'config', '--file', config, '--no-includes']
    key = 'remote.origin.url'
    old = 'https://github.com/' + rename['from']
    urls = subprocess.run([*command, '--get-all', key], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if urls.returncode == 0 and urls.stdout == (old + '\n').encode():
        subprocess.run([*command, key, 'https://github.com/' + rename['to']], check=True, stderr=subprocess.DEVNULL)


def prepare_workspace(workspace, layout):
    markers = [service for service in layout if service['image'] == MARKER]
    if not markers and workspace is None:
        return
    if (len(markers) != 1 or not workspace or workspace['version'] != 2
            or not isinstance(workspace['restore'], bool)
            or sorted(markers[0]['env']) != sorted(workspace['env'])):
        workspace_error('Workspace layout mismatch. Check launcher and patched runner compatibility.')

    # An explicit reader needs only the restore protocol. For any other
    # marker the launcher must say whether it verified a writer.
    requested = workspace['env'].get('SAVE', 'true')
    save = workspace.get('save')
    writer = (isinstance(save, dict) and (here / 'save.js').is_file()
              and all(isinstance(save.get(k), str) and save[k] for k in ('attempt', 'stack', 'region', 'role')))
    if not ((requested == 'false' and 'save' not in workspace)
            or (requested == 'true' and (save is False or writer))):
        workspace_error('Workspace save settings mismatch. Check launcher and patched runner compatibility.')

    directory = Path(workspace['path'])
    work = Path.cwd() / '_work'
    paths = [work, directory.parent, directory]
    # Never fall back to the container filesystem, or follow a link outside the checkout.
    if (directory.parent.parent != work or directory.name != directory.parent.name
            or directory.name in ('', '.', '..') or any(p.is_symlink() or not p.is_dir() for p in paths)
            or subprocess.call(['mountpoint', '-q', '--', directory]) != 0):
        workspace_error('The workspace needs a disk mounted at the checkout directory.')

    # ECS can create all three directories as root. The runner writes tracking
    # files and temporary files under _work, outside the mounted checkout.
    if any(p.stat().st_uid != os.getuid() for p in paths):
        subprocess.run(['sudo', '-n', 'chown', f'{os.getuid()}:{os.getgid()}', '--', *paths],
                       check=True, stderr=subprocess.DEVNULL)
    directory.chmod(0o700)
    if not all(os.access(p, os.W_OK | os.X_OK) for p in paths):
        workspace_error('The workspace must be writable by the runner.')
    if workspace['restore']:
        # Check the mounted filesystem, too. XFS reserves space for its
        # internal log, so its data blocks need not total the raw disk size.
        requested = workspace['sizeInGiB'] * (1 << 30)
        disk = os.statvfs(directory)
        if disk.f_blocks * disk.f_frsize < requested - max(128 << 20, requested // 256):
            workspace_error('The restored workspace filesystem is smaller than the requested SIZE.')
        try:
            check_restored_paths(directory)
        except (UnsafeWorkspace, OSError) as error:
            reason = str(error) if isinstance(error, UnsafeWorkspace) else 'an unreadable directory'
            workspace_error(f'The restored workspace contains {reason}. Change the marker ID to start a fresh history.')
        if workspace.get('rename'):
            rename_origin(directory, workspace['rename'])
    elif any(directory.iterdir()):
        workspace_error('A fresh workspace must be empty.')

    # The worker must still be looking at this mount after the runner has
    # prepared its working directories. Node reads both fields as bigints.
    mounted = directory.stat()
    workspace['device'] = str(mounted.st_dev)
    workspace['inode'] = str(mounted.st_ino)


# Completion runs only the same read-only path check, without a bootstrap.
if len(sys.argv) == 3 and sys.argv[1] == '--check-workspace':
    try:
        check_restored_paths(Path(sys.argv[2]))
    except (UnsafeWorkspace, OSError):
        raise SystemExit(os.EX_CONFIG)
    raise SystemExit(0)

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
    os.environ.pop('ACTIONS_RUNNER_HOOK_JOB_COMPLETED', None)
    if bootstrap['workspace'].get('save'):
        os.environ['ACTIONS_RUNNER_HOOK_JOB_COMPLETED'] = str(here / 'save.js')
    # Disable the worker's assignment trace as well as task log streaming.
    os.environ['CI_WORKSPACE_VERSION'] = '2'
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
