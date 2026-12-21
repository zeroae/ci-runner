"""Run one assigned job locally. Translate ECS shutdown into a native worker cancellation."""
import base64
import gzip
import json
import os
from pathlib import Path
import shutil
import signal
import struct
import subprocess
import sys
import tempfile


def main():
    # Re-exec with a clean environment before starting any workflow processes.
    if 'WORKER_BOOTSTRAP' in os.environ:
        with tempfile.TemporaryFile() as payload:
            payload.write(gzip.decompress(base64.b64decode(os.environ.pop('WORKER_BOOTSTRAP'))))
            payload.seek(0)
            os.dup2(payload.fileno(), 0)
            os.execv('/usr/bin/python3', ['python3', __file__])

    body = sys.stdin.buffer.read().decode().encode('utf-16-le')
    # Drop the unlinked assignment file and reserve fd 0 before allocating pipes.
    with open(os.devnull, 'rb') as empty:
        os.dup2(empty.fileno(), 0)
    settings = dict(agentName=os.environ['RUNNER_LABEL'], workFolder='_work', isHostedServer=True)
    Path('.runner').write_text(json.dumps(settings))
    shutil.copyfile('/opt/ci-probe/Runner.Worker.dll', '/home/runner/bin/Runner.Worker.dll')
    incoming, write_fd = os.pipe()
    read_fd, outgoing = os.pipe()
    # The pinned runner's ProcessChannel uses two little-endian ints followed by UTF-16LE.
    signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGTERM])
    worker = subprocess.Popen(
        ['/home/runner/bin/Runner.Worker', 'spawnclient', str(incoming), str(outgoing)],
        cwd='/home/runner/bin', stdin=subprocess.DEVNULL, pass_fds=(incoming, outgoing),
        preexec_fn=lambda: signal.pthread_sigmask(signal.SIG_UNBLOCK, [signal.SIGTERM]))
    os.close(incoming)
    os.close(outgoing)

    def cancel(*_):
        print('Sending CancelRequest to the worker', flush=True)
        os.write(write_fd, struct.pack('<ii', 2, 0))

    with os.fdopen(write_fd, 'wb', buffering=0) as channel:
        channel.write(struct.pack('<ii', 1, len(body)) + body)
        signal.signal(signal.SIGTERM, cancel)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, [signal.SIGTERM])
        try:
            code = worker.wait(timeout=31 * 60)
        except subprocess.TimeoutExpired:
            worker.kill()
            worker.wait()
            raise
    os.close(read_fd)
    print('Worker exited', code, flush=True)
    return 0 if code in (100, 101) else 1


if __name__ == '__main__':
    raise SystemExit(main())
