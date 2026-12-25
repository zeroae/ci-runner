#!/usr/bin/env python3
"""Resume a service job in its own task: start.py [<volume directory>...], the task's start script.

It sits in handoff/ of an unpacked version, beside the runner's bin/. The job
comes in WORKER_BOOTSTRAP, the runner's entry of the job's secret: base64 of
gzip of a JSON object with `job` (the assignment, as text) and the runner's
three configuration files, each base64. Other keys are ignored. The arguments are
where the services' volumes are mounted here, for volumes.py.
"""
import base64
import gzip
import json
import os
import subprocess
import sys
from pathlib import Path

CONFIGURATION = ('.runner', '.credentials', '.credentials_rsaparams')

here = Path(__file__).resolve().parent
os.chdir(here.parent)

# Popped, so that neither the runner nor a step inherits it.
bootstrap = json.loads(gzip.decompress(base64.b64decode(os.environ.pop('WORKER_BOOTSTRAP'))))
files = {name: base64.b64decode(bootstrap[name]) for name in CONFIGURATION}
files['.assigned-job'] = bootstrap['job'].encode()
mask = os.umask(0o077)
for name, content in files.items():
    with open(name, 'xb') as f:
        f.write(content)
os.umask(mask)

if sys.argv[1:]:
    subprocess.run(['sudo', sys.executable, str(here / 'volumes.py'), *sys.argv[1:]], check=True)

# Python itself sets this where no locale is set; an ordinary job has none.
os.environ.pop('LC_CTYPE', None)
os.environ['CI_RESUME_JOB'] = '1'
# The worker refuses command: and entrypoint: of a service unless GitHub has switched
# them on for the job, or this is set. The launcher took them either way.
os.environ['ACTIONS_SERVICE_CONTAINER_COMMAND'] = 'true'
os.environ['ACTIONS_RUNNER_CONTAINER_HOOKS'] = str(here / 'hook.js')
os.execv('bin/Runner.Listener', ['bin/Runner.Listener', 'run'])
