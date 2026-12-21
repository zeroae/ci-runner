import json
from pathlib import Path

root = Path(__file__).resolve().parent
template = (root / 'template.yaml').read_text()
slot = (root / 'listener.yaml').read_text()
jobs = (root / 'job.yaml').read_text()
bootstrap = """set -eu
curl -fsSL --retry 3 "$ARTIFACT_URL" -o /tmp/artifact.tgz
echo "$ARTIFACT_SHA  /tmp/artifact.tgz" | sha256sum -c -
sudo mkdir -p /opt/ci-probe
sudo tar xzf /tmp/artifact.tgz -C /opt/ci-probe
unset ARTIFACT_URL
exec """
print(template.replace('INLINE_DEFINITIONS', jobs.replace('JOB_RESOURCE', 'Blueprint'))
    .replace('INLINE_SLOTS', ''.join(slot.replace('SLOT', str(i)) for i in (1, 2)))
    .replace('INLINE_LAMBDA', json.dumps((root / 'job-stack.js').read_text() + '\n' + (root / 'api.js').read_text()))
    .replace('INLINE_EXECUTOR', json.dumps(bootstrap + '/usr/bin/python3 /opt/ci-probe/executor.py'))
    .replace('INLINE_LISTENER', json.dumps(bootstrap + '/bin/bash /opt/ci-probe/listener.sh')))
