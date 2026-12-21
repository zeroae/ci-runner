"""Connect one listener's native worker pipe to the assigned Fargate worker over TLS."""
import asyncio
import hashlib
import hmac
import json
import os
from pathlib import Path
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid


def api(op, **params):
    body = json.dumps(dict(op=op, **params)).encode()
    signature = hmac.digest(Path('/tmp/dispatch-key').read_bytes(), body, 'sha256').hex()
    request = urllib.request.Request(os.environ['DISPATCH_URL'] + '/task', body,
                                     {'Content-Type': 'application/json', 'X-Probe-Signature': signature})
    with urllib.request.urlopen(request, timeout=25) as response:
        return json.load(response)


def tls_identity():
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    with tempfile.TemporaryDirectory() as directory:
        key = Path(directory, 'key')
        cert = Path(directory, 'cert')
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
                        '-nodes', '-days', '1', '-subj', '/CN=dispatcher', '-addext', 'subjectAltName=DNS:dispatcher',
                        '-keyout', key, '-out', cert], check=True, stderr=subprocess.DEVNULL)
        context.load_cert_chain(cert, key)
        return context, cert.read_text()


async def serve(read_fd):
    reader = asyncio.StreamReader()
    transport, _ = await asyncio.get_running_loop().connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(reader), os.fdopen(read_fd, 'rb', buffering=0))
    context, certificate = tls_identity()
    connected = asyncio.get_running_loop().create_future()
    worker = None

    async def accept(source, sink):
        try:
            if worker and sink.get_extra_info('peername')[0] == worker.get('ip') and worker.get('proof'):
                password = await asyncio.wait_for(source.readexactly(48), 5)
                if not connected.done() and hmac.compare_digest(hashlib.sha256(password).hexdigest(), worker['proof']):
                    connected.set_result((source, sink))
                    return
        except (TimeoutError, OSError, asyncio.IncompleteReadError):
            pass
        sink.close()

    slot = int(os.environ['LISTENER_INDEX'])
    server = await asyncio.start_server(accept, '0.0.0.0', 9442 + slot, ssl=context)
    with urllib.request.urlopen(os.environ['ECS_CONTAINER_METADATA_URI_V4'], timeout=5) as response:
        address = json.load(response)['Networks'][0]['IPv4Addresses'][0]
    nonce = str(uuid.uuid4())
    task = os.environ['RUNNER_LABEL'] + '-job-' + nonce
    try:
        await asyncio.to_thread(api, 'start', slot=slot, nonce=nonce, listener=address, certificate=certificate,
                                services=json.loads(os.environ['SERVICE_LAYOUT']))
        deadline = time.monotonic() + 230
        while not connected.done():
            if time.monotonic() >= deadline:
                raise TimeoutError('Fargate worker did not connect')
            worker = await asyncio.to_thread(api, 'status', task=task)
            if worker.get('stopped'):
                raise RuntimeError(worker['stopped'])
            await asyncio.wait([connected], timeout=2)
        server.close()
        source, sink = connected.result()
        print('Connected to worker in', worker['arn'], flush=True)
        # The stock worker consumes the listener's job and cancellation messages verbatim.
        async def forward():
            while data := await reader.read(65536):
                sink.write(data)
                await sink.drain()
            raise ConnectionError('Listener closed its worker channel')

        sending = asyncio.create_task(forward())
        result = asyncio.create_task(source.readexactly(1))
        done, _ = await asyncio.wait([sending, result], return_when=asyncio.FIRST_COMPLETED)
        if sending in done:
            await sending
        sending.cancel()
        sink.close()
        return result.result()[0]
    finally:
        transport.close()
        server.close()
        # During dispatcher shutdown the job may still be running. Once authenticated,
        # let the executor exit on its own and EventBridge remove the job stack.
        if not connected.done() or os.environ.get('HANDOFF_ON_DISCONNECT') != 'true':
            await asyncio.to_thread(api, 'stop', task=task)


if __name__ == '__main__':
    sys.exit(asyncio.run(serve(int(sys.argv[1]))))
