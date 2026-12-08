const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');

async function api(op, params) {
  const body = JSON.stringify({ op, ...params });
  const mac = crypto.createHmac('sha256', fs.readFileSync('/tmp/dispatch-key')).update(body).digest('hex');
  const r = await fetch(process.env.DISPATCH_URL + '/task', {
    method: 'POST', body, headers: { 'content-type': 'application/json', 'x-probe-signature': mac },
    signal: AbortSignal.timeout(25000),
  });
  if (!r.ok) throw new Error('Task API ' + op + ' failed: ' + r.status + ' ' + await r.text());
  return r.json();
}

async function prepare(input) {
  if (input.args.container?.image !== process.env.CI_RUNNER_EXECUTION_IMAGE) {
    throw new Error('The prototype requires the configured executor image');
  }
  const keyDir = fs.mkdtempSync('/tmp/ci-executor-');
  const nonce = crypto.randomUUID();
  const key = path.join(keyDir, 'client');
  execFileSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const services = input.args.services.map(s => {
    if (s.registry || s.createOptions || s.entryPoint || s.entryPointArgs?.length ||
        Object.keys(s.environmentVariables ?? {}).length) throw new Error('Unsupported canary service configuration');
    return { image: s.image, ports: s.portMappings ?? [], mounts: s.userMountVolumes ?? [] };
  });
  let task;
  try {
    ({ task } = await api('start', { nonce, publicKey: fs.readFileSync(key + '.pub', 'utf8').trim(), services }));
    console.log('Provisioning execution stack ' + task + ' for ' + services.map(s => s.image).join(', '));
    const publicPath = '/home/runner/_work/' + nonce + '.host.pub';
    for (let i = 0; i < 150; ++i) {
      const status = await api('status', { task });
      if (status.stopped) throw new Error('Task stopped during startup: ' + status.stopped);
      if (status.ip && fs.existsSync(publicPath)) {
        const hostKey = fs.readFileSync(publicPath, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
        if (!/^ssh-ed25519 [A-Za-z0-9+/=]+$/.test(hostKey)) throw new Error('Invalid executor host public key');
        fs.writeFileSync(path.join(keyDir, 'hosts'), '[srv]:2222 ' + hostKey + '\n');
        console.log('Ready execution task ' + status.arn);
        const state = { task, ip: status.ip, keyDir };
        fs.writeFileSync(input.responseFile, JSON.stringify({
          isAlpine: false, state,
          context: { container: { id: 'executor', network: 'task' },
            services: services.map((s, i) => ({ id: 'sidecar-' + i, network: 'task', ports: Object.fromEntries(s.ports.map(p => p.split(':').reverse())) })) },
        }));
        return;
      }
      await delay(2000);
    }
    throw new Error('Executor startup timed out');
  } catch (error) {
    if (task) await api('stop', { task });
    fs.rmSync(keyDir, { recursive: true, force: true });
    throw error;
  }
}

async function run(input) {
  const { keyDir, ip } = input.state;
  const child = spawn('/usr/bin/ssh', ['-T', '-p', '2222', '-o', 'BatchMode=yes',
    '-o', 'HostKeyAlias=[srv]:2222', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectionAttempts=5', '-o', 'ConnectTimeout=5', '-o', 'IdentitiesOnly=yes',
    '-o', 'UserKnownHostsFile=' + path.join(keyDir, 'hosts'),
    '-i', path.join(keyDir, 'client'), 'runner@' + ip, 'step'], { stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.on('error', e => { if (e.code !== 'EPIPE') throw e; });
  child.stdin.write(JSON.stringify(input.args) + '\n');
  process.on('SIGINT', () => child.stdin.end());
  process.on('SIGTERM', () => child.stdin.end());
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 130 : 1)));
  });
  if (code) throw new Error('Execution task step exited ' + code);
}

async function main(input) {
  if (input.command === 'prepare_job') return prepare(input);
  if (input.command === 'run_script_step') return run(input);
  if (input.command === 'cleanup_job') {
    if (input.state?.task) {
      await api('stop', { task: input.state.task });
      fs.rmSync(input.state.keyDir, { recursive: true, force: true });
    }
    return;
  }
  throw new Error('Unsupported hook command: ' + input.command);
}
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { data += chunk; });
process.stdin.on('end', () => main(JSON.parse(data)).catch(e => { console.error(e.message); process.exitCode = 1; }));
