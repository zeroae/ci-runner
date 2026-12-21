"""Check who owns cleanup when the dispatcher's pipe closes."""
import asyncio
from hashlib import sha256
from io import BytesIO
import os
from unittest import IsolatedAsyncioTestCase, mock

import dispatch


class DispatchTest(IsolatedAsyncioTestCase):
    async def disconnect(self, handoff, connected):
        # Simulate a worker connecting just after ECS returns its private IP.
        reader = asyncio.StreamReader()
        reader.feed_data(b'x' * 48)
        writer = mock.Mock()
        writer.get_extra_info.return_value = ('10.1.1.2', 10000)
        calls = []

        async def start_server(accept, *args, **kwargs):
            self.accept = accept
            return mock.Mock()

        async def invoke(api, op, **kwargs):
            calls.append(op)
            if op == 'status':
                if not connected:
                    return {'stopped': 'Launch failed'}
                asyncio.create_task(self.accept(reader, writer))
                return {'ip': '10.1.1.2', 'proof': sha256(b'x' * 48).hexdigest(), 'arn': 'worker'}

        env = dict(HANDOFF_ON_DISCONNECT=handoff, LISTENER_INDEX='1', RUNNER_LABEL='test',
                   SERVICE_LAYOUT='[]', ECS_CONTAINER_METADATA_URI_V4='metadata')
        metadata = BytesIO(b'{"Networks":[{"IPv4Addresses":["10.1.1.1"]}]}')
        source, sink = os.pipe()
        os.close(sink)
        with (mock.patch.dict(os.environ, env),
              mock.patch.object(dispatch, 'tls_identity', return_value=(None, 'cert')),
              mock.patch('urllib.request.urlopen', return_value=metadata),
              mock.patch('asyncio.start_server', start_server),
              mock.patch('asyncio.to_thread', invoke),
              self.assertRaisesRegex(ConnectionError if connected else RuntimeError,
                                     'Listener closed' if connected else 'Launch failed')):
            await asyncio.wait_for(dispatch.serve(source), 3)
        return calls

    async def test_handoff_leaves_an_authenticated_worker_running(self):
        self.assertEqual(await self.disconnect('true', True), ['start', 'status'])

    async def test_handoff_cleans_up_an_unconnected_worker(self):
        self.assertEqual(await self.disconnect('true', False), ['start', 'status', 'stop'])

    async def test_default_disconnect_stops_the_worker(self):
        self.assertEqual(await self.disconnect('false', True), ['start', 'status', 'stop'])
