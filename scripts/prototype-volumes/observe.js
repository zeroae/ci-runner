// PROTOTYPE. Fixed paths in a disposable runner. Never print a token or assignment.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const env = process.env;
const op = process.argv[2];
const root = env.GITHUB_WORKSPACE;
const mount = env.PROOF_MOUNT || '/volume';
const marker = JSON.parse(fs.readFileSync('/tmp/held/services')).services[0];
const save = marker.env?.SAVE !== 'false';
const proof = !!env.PROOF_BROKER;
const content = proof ? env.GITHUB_RUN_ID + '-' + env.GITHUB_SHA : 'scratch';
const issuer = 'https://token.actions.githubusercontent.com';
function record(data) {
  fs.writeFileSync('/tmp/' + op + '.tmp', JSON.stringify({ ...data, at: Date.now() }));
  fs.renameSync('/tmp/' + op + '.tmp', '/tmp/' + op + '.json');
}
async function token(audience, keys) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', audience);
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw Error('OIDC request failed');
  const [h, p, s] = (await response.json()).value.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  const key = keys.find(k => k.kid === header.kid);
  if (header.alg !== 'RS256' || !key || !crypto.verify('RSA-SHA256', Buffer.from(h + '.' + p),
    crypto.createPublicKey({ key, format: 'jwk' }), Buffer.from(s, 'base64url'))) throw Error('signature');
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  if (claims.iss !== issuer || claims.aud !== audience || claims.repository_visibility !== 'private' ||
      !(claims.exp > Date.now() / 1000) || claims.nbf > Date.now() / 1000) throw Error('claims');
  return ['repository_id', 'run_id', 'run_attempt', 'check_run_id'].map(k => String(claims[k]));
}
async function main() {
  const links = (marker.volumes?.length ? marker.volumes : ['workspace:' + root]).map(v => v.split(':'));
  const directories = links.map(([,dir]) => dir);
  if (op === 'setup') {
    const oidc = !!(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
    const allowed = [root, root + '/target', '/home/runner/.cargo/registry', '/home/runner/.cache/build','/home/runner/.cache/extra'];
    const valid = root && links.every(([key, dir, extra]) => /^[a-z]+$/.test(key) && !extra &&
      allowed.includes(dir) && !directories.some(other => dir.startsWith(other + '/'))) &&
      new Set(directories).size === directories.length;
    record({ oidc, save, valid });
    if (!valid || (save && !oidc)) process.exit(1);
    for (const [key, dir] of links) {
      if (dir === root && mount !== '/volume') continue; // checkout needs a real directory
      const backing = mount + '/@saved/' + key;
      fs.mkdirSync(backing, {recursive:true});
      fs.mkdirSync(dir, {recursive:true});
      fs.rmdirSync(dir); // Must be empty.
      fs.symlinkSync(backing, dir);
    }
  } else if (op === 'before' || op === 'after') {
    const present = directories.map(d => fs.existsSync(d + '/.proof/previous') &&
      fs.readFileSync(d + '/.proof/previous','utf8') === content);
    if (proof) {
      const expected = {1:[false],2:[true,false],3:[true,true,false]}[env.PROOF_LAYOUT] ||
        directories.map(() => env.PROOF_RESTORED === 'yes');
      console.log('PROBE ' + op + ' ' + present.join(',') + ' ' + Date.now());
      if (JSON.stringify(present) !== JSON.stringify(expected) || process.cwd() !== root) process.exit(1);
    }
    if (directories.length === 3 && (!fs.existsSync('/mnt/services/registry/sidecar') ||
        fs.existsSync(directories[1]+'/sidecar'))) process.exit(1);
    const linked = directories.map(d => fs.lstatSync(d).isSymbolicLink());
    const layout = directories.every((d,i) => linked[i] === (d !== root || mount === '/volume'));
    const writable = directories.every(d => fs.statSync(d).uid === process.getuid());
    const matches = op === 'after' && execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root + (directories.includes(root) ? '' : '/src')
    }).toString().trim() === env.GITHUB_SHA;
    if (op === 'after') for (const dir of directories) {
      fs.mkdirSync(dir + '/.proof', {recursive:true});
      fs.writeFileSync(dir + '/.proof/previous', content);
    }
    record({ present, linked, writable, matches, moved:directories.includes('/home/runner/.cache/build') });
    if (!layout || !writable || (op === 'after' && !matches)) process.exit(1);
  } else if (op === 'save') {
    const setup = JSON.parse(fs.readFileSync('/tmp/setup.json'));
    if (!save || !setup.valid || !setup.oidc) return record({ skipped:true });
    execFileSync('sync', ['-f', mount]);
    if (proof) {
      console.log('PROBE flushed ' + Date.now());
      return require('./request-save.js')();
    }
    const {keys} = await (await fetch(issuer + '/.well-known/jwks', {signal:AbortSignal.timeout(7000)})).json();
    const sts = await token('sts.amazonaws.com', keys);
    const volume = await token('ci-runner-volumes', keys);
    record({ same: JSON.stringify(sts) === JSON.stringify(volume), ids: volume });
    // Wait for a snapshot acknowledgement before GitHub can release the group.
    while (!fs.existsSync('/tmp/ack')) await new Promise(r => setTimeout(r, 100));
  }
}
main().catch(() => { record({ failed: true }); process.exitCode = 1; });
