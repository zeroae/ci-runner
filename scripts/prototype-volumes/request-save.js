// PROTOTYPE. Fargate completion hook. The STS provider uses a private tmpfs file.
// Never put either token, a signed URL or temporary credentials on the command line.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { env } = process;

async function issue(audience) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', audience);
  const r = await fetch(url, {
    headers: { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw Error('token');
  return (await r.json()).value;
}

module.exports = async () => {
  const tmp = fs.mkdtempSync('/dev/shm/save-');
  try {
    const [sts, token] = await Promise.all([issue('sts.amazonaws.com'), issue('ci-runner-volumes')]);
    fs.writeFileSync(tmp + '/identity', sts, { mode: 0o600 });
    fs.writeFileSync(tmp + '/payload', JSON.stringify({ token }), { mode: 0o600 });
    const call = () => {
      const result = execFileSync(
        'aws',
        [
          'lambda',
          'invoke',
          '--function-name',
          env.PROOF_BROKER,
          '--payload',
          'fileb://' + tmp + '/payload',
          tmp + '/reply',
        ],
        {
          timeout: 28000,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            PATH: env.PATH,
            HOME: tmp,
            AWS_REGION: 'us-east-1',
            AWS_WEB_IDENTITY_TOKEN_FILE: tmp + '/identity',
            AWS_ROLE_ARN: env.PROOF_INVOKER,
            AWS_ROLE_SESSION_NAME: env.PROOF_BROKER,
            AWS_MAX_ATTEMPTS: '1',
          },
        }
      );
      if (JSON.parse(result).FunctionError) throw Error('invocation');
      const response = JSON.parse(fs.readFileSync(tmp + '/reply'));
      if (response.error) {
        console.log('PROBE refusal ' + response.error);
        throw Error('broker');
      }
      return response;
    };
    const ack = call();
    if (!ack.receipt || ack.duplicate) throw Error('acknowledgement');
    console.log('PROBE acknowledged ' + Date.now());
    // Give the observer a chance to independently check the writer and sibling on GitHub.
    await new Promise(resolve => setTimeout(resolve, 4000));
    const replay = call();
    if (!replay.duplicate || replay.receipt !== ack.receipt) throw Error('replay');
    console.log('PROBE duplicate ' + Date.now());
  } catch (err) {
    const code = /\(([a-zA-Z.]+)\) when calling/.exec(String(err.stderr))?.[1];
    console.log('PROBE failed ' + (code || 'invocation'));
    throw err;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
