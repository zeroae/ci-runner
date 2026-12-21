"""Run the image's unmodified Actions worker with a task-local workspace."""
import asyncio
import json
import os
from pathlib import Path
import ssl
import sys


async def connect():
    context = ssl.create_default_context(cadata=os.environ.pop('DISPATCH_CERT'))
    address = os.environ.pop('DISPATCH_ADDRESS')
    password = os.environ.pop('WORKER_BOOTSTRAP').encode()
    for _ in range(60):
        try:
            source, sink = await asyncio.open_connection(address, 9443, ssl=context, server_hostname='dispatcher')
            sink.write(password)
            await sink.drain()
            # The first native protocol byte confirms the dispatcher accepted this worker.
            return source, sink, await asyncio.wait_for(source.readexactly(1), 10)
        except (ConnectionError, asyncio.IncompleteReadError, TimeoutError):
            await asyncio.sleep(1)
    raise TimeoutError('Dispatcher did not accept the worker')


async def run():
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
            data = await source.read(65536)
        raise ConnectionError('Dispatcher disconnected')

    sending = asyncio.create_task(forward())
    finished = asyncio.create_task(worker.wait())
    try:
        done, _ = await asyncio.wait([sending, finished], return_when=asyncio.FIRST_COMPLETED)
        if finished not in done:
            await sending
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
        os.close(write_fd)
        os.close(read_fd)
        sink.close()
        if worker.returncode is None:
            worker.terminate()


if __name__ == '__main__':
    sys.exit(asyncio.run(run()))
