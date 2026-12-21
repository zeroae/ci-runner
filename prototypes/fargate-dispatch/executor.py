"""Start the ephemeral listener on the job task with its one assigned job."""
import base64
import gzip
import json
import os
from pathlib import Path
import shutil

# Restore only this job's ephemeral runner configuration. The repository
# registration token stays in Lambda. No assignment or config on argv.
bootstrap = json.loads(gzip.decompress(base64.b64decode(os.environ.pop('WORKER_BOOTSTRAP'))))
mask = os.umask(0o077)
for name in ('.runner', '.credentials', '.credentials_rsaparams'):
    with Path(name).open('xb') as f:
        f.write(base64.b64decode(bootstrap[name]))
with Path('.assigned-job').open('x') as f:
    f.write(bootstrap['job'])
os.umask(mask)
shutil.copyfile('/opt/ci-probe/Runner.Listener.dll', 'bin/Runner.Listener.dll')
os.environ['CI_RESUME_JOB'] = '1'
os.execv('/usr/bin/timeout', ['timeout', '-k', '60', '32m', 'bin/Runner.Listener', 'run'])
