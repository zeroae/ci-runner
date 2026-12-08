"""OpenSSH forced command on the execution task. The SSH channel owns the process group."""
import json
import os
import select
import signal
import subprocess
import sys

step = json.loads(sys.stdin.buffer.readline())
env = dict(os.environ, **step["environmentVariables"])
with open("/run/ci-probe-metadata") as metadata:
    env["ECS_CONTAINER_METADATA_URI_V4"] = metadata.read()
env["PATH"] = ":".join([*step.get("prependPath", []), env["PATH"]])
args = [value.strip('"') for value in step["entryPointArgs"] if value]
process = subprocess.Popen([step["entryPoint"], *args], cwd=step["workingDirectory"],
                           env=env, stdin=subprocess.DEVNULL, start_new_session=True)
while process.poll() is None:
    readable, _, _ = select.select([sys.stdin], [], [], 0.2)
    if readable and not os.read(0, 1):
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
        break
sys.exit(process.returncode if process.returncode >= 0 else 128 - process.returncode)
