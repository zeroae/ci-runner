"""Run the Actions worker with a task-local workspace."""
import asyncio
import json
import os
from pathlib import Path
import shutil
import ssl
import sys


async def connect():
    context = ssl.create_default_context(cadata=os.environ.pop('DISPATCH_CERT'))
    address = os.environ.pop('DISPATCH_ADDRESS')
    port = int(os.environ.pop('DISPATCH_PORT'))
    password = os.environ.pop('WORKER_BOOTSTRAP').encode()
    for _ in range(60):
        try:
            source, sink = await asyncio.open_connection(address, port, ssl=context, server_hostname='dispatcher')
            sink.write(password)
            await sink.drain()
            # The first native protocol byte confirms the dispatcher accepted this worker.
            return source, sink, await asyncio.wait_for(source.readexactly(1), 10)
        except (ConnectionError, asyncio.IncompleteReadError, TimeoutError):
            await asyncio.sleep(1)
    raise TimeoutError('Dispatcher did not accept the worker')


async def run():
    handoff = os.environ['HANDOFF_ON_DISCONNECT'] == 'true'
    if handoff:
        for assembly in ('Runner.Worker.dll', 'Runner.Common.dll'):
            shutil.copyfile(Path('/opt/ci-probe', assembly), Path('/home/runner/bin', assembly))
    source, sink, first = await connect()
    settings = dict(agentName=os.environ['RUNNER_LABEL'], workFolder='_work', isHostedServer=True)
    Path('.runner').write_text(json.dumps(settings))
    # The listener sends one job and may send a cancellation. The worker reports its result by exit code.
    incoming, write_fd = os.pipe()
    read_fd, outgoing = os.pipe()
    worker = await asyncio.create_subprocess_exec(
        '/home/runner/bin/Runner.Worker', 'spawnclient', str(incoming), str(outgoing), pass_fds=(incoming, outgoing),
        cwd='/home/runner/bin')
    os.close(incoming)
    os.close(outgoing)

    async def forward():
        data = first
        while data:
            view = memoryview(data)
            while view:
                written = await asyncio.to_thread(os.write, write_fd, view)
                view = view[written:]
            try:
                data = await source.read(65536)
            except (ConnectionError, ssl.SSLError):
                return

    sending = asyncio.create_task(forward())
    finished = asyncio.create_task(worker.wait())
    try:
        done, _ = await asyncio.wait([sending, finished], return_when=asyncio.FIRST_COMPLETED)
        if finished not in done:
            await sending
            if not handoff:
                raise ConnectionError('Dispatcher disconnected')
            # EOF on the native pipe signals the worker to supervise its own job.
            os.close(write_fd)
            write_fd = None
            print('Dispatcher disconnected, waiting for local worker', flush=True)
            code = await asyncio.wait_for(finished, 21 * 60)
            print('Detached worker exited', code, flush=True)
            # TaskResultUtil uses 100 + TaskResult. ECS expects zero on success.
            return 0 if code in (100, 101) else 1
        sending.cancel()
        await asyncio.gather(sending, return_exceptions=True)
        code = finished.result()
        sink.write(bytes([code if code >= 0 else 1]))
        await sink.drain()
        print('Worker exited', code, flush=True)
        # Let the listener stop the task after it receives the result.
        await asyncio.wait_for(source.read(1), 10)
        return 0
    finally:
        sending.cancel()
        if write_fd is not None:
            os.close(write_fd)
        os.close(read_fd)
        sink.close()
        if worker.returncode is None:
            worker.terminate()
            try:
                await asyncio.wait_for(worker.wait(), 30)
            except TimeoutError:
                worker.kill()
                await worker.wait()


if __name__ == '__main__':
    sys.exit(asyncio.run(run()))
