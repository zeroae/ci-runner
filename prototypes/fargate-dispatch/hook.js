const fs = require('node:fs');
const net = require('node:net');
const {setTimeout: delay} = require('node:timers/promises');

async function waitForPort(port) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const ready = await new Promise(resolve => {
      const client = net.connect(Number(port), '127.0.0.1');
      client.once('connect', () => { client.destroy(); resolve(true); });
      client.once('error', () => resolve(false));
    });
    if (ready) return;
    await delay(500);
  }
  throw new Error('Service port did not become ready: ' + port);
}

async function main(input) {
  // ECS owns the lifetime of the sidecars. Host steps run directly in the worker.
  if (input.command === 'cleanup_job') return;
  if (input.command !== 'prepare_job' || input.args.container) throw new Error('Expected a host job');
  const layout = JSON.parse(process.env.SERVICE_LAYOUT);
  if (layout.length !== input.args.services.length) throw new Error('Service count changed');
  const services = input.args.services.map((service, index) => {
    const expected = layout[index];
    const mappings = service.portMappings ?? [];
    const mounts = (service.userMountVolumes ?? []).map(m =>
      m.sourceVolumePath + ':' + m.targetVolumePath + (m.readOnly ? ':ro' : ''));
    if (service.image !== expected.image || JSON.stringify(mappings) !== JSON.stringify(expected.ports) ||
        JSON.stringify(mounts) !== JSON.stringify(expected.volumes.map(v => v.replace(/:rw$/, '')))) {
      throw new Error('Worker service configuration differs from the task layout');
    }
    const ports = Object.fromEntries(mappings.map(mapping => mapping.split(':')));
    return {id: 'sidecar-' + index, network: 'task', ports};
  });
  await Promise.all(services.flatMap(service => Object.keys(service.ports).map(waitForPort)));
  fs.writeFileSync(input.responseFile, JSON.stringify({context: {services}}));
}

let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { data += chunk; });
process.stdin.on('end', () => main(JSON.parse(data)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}));
