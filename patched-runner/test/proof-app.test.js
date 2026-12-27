'use strict';
// proof-app.js against a fake `aws`, `gh` and GitHub, each run of it as a person would
// make it: again and again, with what the owner does in the browser in between.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createProofApp } = require('../proof-app.js');

const CANARY = 'the-canary';
const URL_ = 'https://abc.lambda-url.us-east-1.on.aws/';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' });
const APP = { app_id: 42, app_slug: 'another-name', private_key: PEM, webhook_secret: null };
const RIGHTS = { actions: 'write', metadata: 'read', organization_self_hosted_runners: 'read' };
const ENVIRONMENT = 'repos/zeroae/ci-runner/environments/runner-proof';

// `fails` names a command that fails once it is reached, by a pattern.
function world() {
  const w = {
    stack: undefined, secret: undefined, installations: [], repos: [CANARY], environment: undefined,
    calls: [], out: [], err: [], fails: undefined, canary: CANARY,
  };
  const aws = {
    'cloudformation describe-stacks': () => JSON.stringify(w.stack ? [w.stack] : []),
    'cloudformation deploy': () => {
      w.stack = { StackName: 'ci-runner-proof-app', StackStatus: 'CREATE_COMPLETE', Outputs: [{ OutputKey: 'SetupUrl', OutputValue: URL_ }] };
      w.secret = { state_key: 'k' };
      return '';
    },
    'cloudformation delete-stack': () => { w.stack = undefined; return ''; },
    'cloudformation wait': (args) => { if (args[2] === 'stack-create-complete') w.stack.StackStatus = 'CREATE_COMPLETE'; return ''; },
    'secretsmanager get-secret-value': () => JSON.stringify({ SecretString: JSON.stringify(w.secret) }),
    'secretsmanager delete-secret': (args) => { assert.ok(args.includes('--force-delete-without-recovery')); w.secret = undefined; return ''; },
  };
  const gh = (args, input) => {
    const e = w.environment;
    if (args[1] === 'delete') {
      assert.deepEqual(args, ['variable', 'delete', 'PROOF_APP_ID', '--repo', 'zeroae/ci-runner', '--env', 'runner-proof']);
      delete e.variables.PROOF_APP_ID;
      return '';
    }
    if (args[0] !== 'api') {
      const [kind, verb, name, ...rest] = args;
      assert.deepEqual([verb, ...rest], ['set', '--repo', 'zeroae/ci-runner', '--env', 'runner-proof']);
      assert.deepEqual(e.admits, [{ type: 'branch', name: 'main' }], 'only main may use what goes in');
      e[`${kind}s`][name] = input;
      return '';
    }
    const [method, path] = args[1] === '-X' ? [args[2], args[3]] : ['GET', args[1]];
    const answer = {
      'GET repos/zeroae/ci-runner/environments': () => ({ environments: e ? [{ name: 'runner-proof' }] : [] }),
      [`PUT ${ENVIRONMENT}`]: () => {
        assert.deepEqual(JSON.parse(input), { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
        w.environment ||= { admits: [], variables: {}, secrets: {} };
        return {};
      },
      [`GET ${ENVIRONMENT}/deployment-branch-policies`]: () => ({ branch_policies: e.admits }),
      [`POST ${ENVIRONMENT}/deployment-branch-policies`]: () => { e.admits.push(JSON.parse(input)); return {}; },
      [`GET ${ENVIRONMENT}/variables`]: () => ({ variables: Object.keys(e.variables).map((name) => ({ name })) }),
      [`GET ${ENVIRONMENT}/secrets`]: () => ({ secrets: Object.keys(e.secrets).map((name) => ({ name })) }),
    }[`${method} ${path}`];
    return JSON.stringify(answer());
  };
  const run = (command, args, input) => {
    const line = `${command} ${args.join(' ')}`;
    w.calls.push(line);
    if (w.fails && w.fails.test(line)) throw new Error(`failed: ${PEM} ${CANARY}`);
    return command === 'aws' ? aws[args.slice(0, 2).join(' ')](args) : gh(args, input);
  };
  const fetch = async (url, { method, headers }) => {
    const call = `${method} ${url.replace('https://api.github.com', '')}`;
    const res = (status, json) => ({ ok: status < 300, status, json: async () => json });
    if (headers.authorization !== 'Bearer t') {
      const [head, body, signature] = headers.authorization.replace('Bearer ', '').split('.');
      if (!crypto.verify('sha256', Buffer.from(`${head}.${body}`), publicKey, Buffer.from(signature, 'base64url'))) return res(401, {});
      if (call === 'GET /app/installations') return res(200, w.installations);
      if (call === 'GET /orgs/zeroae/installation') return res(200, { id: 7 });
      if (call === 'POST /app/installations/7/access_tokens') return res(201, { token: 't' });
    } else if (call === 'GET /installation/repositories') return res(200, { repositories: w.repos.map((name) => ({ name })) });
    return res(404, { message: `Not Found ${CANARY}` });
  };
  w.install = (more) => { w.installations = [{ id: 7, account: { login: 'zeroae' }, repository_selection: 'selected', permissions: RIGHTS, events: [], suspended_at: null, ...more }]; };
  // One run: its status and what it said. Nothing it says or passes on a command line is secret.
  w.go = async (command = 'advance') => {
    for (const list of [w.calls, w.out, w.err]) list.length = 0;
    const status = await createProofApp({
      run, fetch, env: { CI_RUNNER_CANARY_REPO: w.canary }, now: Date.now, template: () => 'built.yaml',
      print: (l) => w.out.push(l), explain: (l) => w.err.push(l),
    })[command]();
    const said = [...w.out, ...w.err].join('\n');
    for (const text of [said, ...w.calls]) assert.doesNotMatch(text, /PRIVATE KEY|the-canary/);
    return { status, said };
  };
  return w;
}

test('the owner creates and installs the App, and the next run moves its key and leaves nothing behind', async () => {
  const w = world();
  const first = await w.go();
  assert.equal(first.status, 0);
  assert.ok(first.said.includes(URL_) && first.said.includes('https://github.com/apps/zeroae-ci-runner-proof/installations/new'), first.said);
  assert.match(first.said, /says "already set up", the App is stored/);
  assert.equal(w.environment, undefined);

  // Nothing has happened: the same link, and the stack is not touched.
  assert.ok((await w.go()).said.includes(URL_));
  assert.ok(!w.calls.some((c) => /deploy|delete/.test(c)));

  w.secret = APP;
  const created = await w.go();
  assert.equal(created.status, 0);
  assert.match(created.said, /not installed yet/);
  // The owner may have had to choose another name.
  assert.ok(created.said.includes('https://github.com/apps/another-name/installations/new'), created.said);
  assert.equal(w.environment, undefined);

  w.install();
  const last = await w.go();
  assert.deepEqual([last.status, last.said], [0, 'done: the environment runner-proof has the App 42, and the temporary stack is gone']);
  assert.deepEqual(w.environment, {
    admits: [{ name: 'main', type: 'branch' }],
    variables: { PROOF_APP_ID: '42' },
    secrets: { PROOF_APP_PRIVATE_KEY: PEM, PROOF_CANARY_REPO: CANARY },
  });
  assert.deepEqual([w.stack, w.secret], [undefined, undefined]);

  assert.match((await w.go()).said, /^done/);
  assert.ok(!w.calls.some((c) => /deploy|delete/.test(c)));
});

test('an App that is elsewhere, or may do anything else, gets no key moved', async () => {
  const cases = [
    [{ repository_selection: 'all' }, [CANARY], /in the canary repo and in no other/],
    [{}, [CANARY, 'other'], /in no other/],
    [{}, ['other'], /in no other/],
    [{}, [], /in no other/],
    [{ permissions: { ...RIGHTS, contents: 'read' } }, [CANARY], /something else/],
    [{ permissions: { ...RIGHTS, actions: 'read' } }, [CANARY], /something else/],
    [{ events: ['push'] }, [CANARY], /something else/],
    [{ suspended_at: '2026-12-26T00:00:00Z' }, [CANARY], /suspended/],
    [{ account: { login: 'someone' } }, [CANARY], /outside zeroae/],
  ];
  for (const [installation, repos, why] of cases) {
    const w = world();
    await w.go();
    w.secret = APP;
    w.install(installation);
    w.repos = repos;
    const r = await w.go();
    assert.equal(r.status, 1);
    assert.match(r.said, why);
    assert.deepEqual([w.environment, w.secret], [undefined, APP]);
  }
});

test('an environment that admits more than main gets no key', async () => {
  for (const more of [{ type: 'branch', name: '*' }, { type: 'tag', name: 'main' }]) {
    const w = world();
    await w.go();
    w.secret = APP;
    w.install();
    w.environment = { admits: [more], variables: {}, secrets: {} };
    const r = await w.go();
    assert.equal(r.status, 1);
    assert.match(r.said, /admits something else than main/);
    assert.deepEqual([w.environment.secrets, w.secret], [{}, APP]);
  }
});

test('a run that stops halfway keeps the key until it is moved, and the next one goes on', async () => {
  for (const fails of [/PROOF_APP_PRIVATE_KEY/, /PROOF_CANARY_REPO/, /delete-secret/, /delete-stack/, /wait/]) {
    const w = world();
    await w.go();
    w.secret = APP;
    w.install();
    w.fails = fails;
    const r = await w.go();
    assert.equal(r.status, 1, String(fails));
    if (/PROOF/.test(String(fails))) assert.equal(w.secret, APP);
    w.fails = undefined;
    assert.match((await w.go()).said, /^done/, String(fails));
    assert.deepEqual(Object.keys(w.environment.secrets).sort(), ['PROOF_APP_PRIVATE_KEY', 'PROOF_CANARY_REPO']);
    assert.deepEqual([w.stack, w.secret], [undefined, undefined], String(fails));
  }
});

test('the id goes in last, so that a stopped run never leaves an old one beside the new key', async () => {
  for (const [variables, secrets] of [[{ PROOF_APP_ID: '9' }, {}], [{}, { PROOF_APP_PRIVATE_KEY: 'old', PROOF_CANARY_REPO: CANARY }]]) {
    for (const fails of [undefined, /secret set PROOF_CANARY_REPO/, /variable set/]) {
      const w = world();
      w.environment = { admits: [{ type: 'branch', name: 'main' }], variables: { ...variables }, secrets: { ...secrets } };
      await w.go();
      w.secret = APP;
      w.install();
      w.fails = fails;
      assert.equal((await w.go()).status, fails ? 1 : 0);
      if (fails) assert.deepEqual([w.secret, w.environment.variables], [APP, {}]);
      w.fails = undefined;
      assert.match((await w.go()).said, /^done/);
      assert.deepEqual([w.environment.variables, w.environment.secrets], [{ PROOF_APP_ID: '42' }, { PROOF_APP_PRIVATE_KEY: PEM, PROOF_CANARY_REPO: CANARY }]);
    }
  }
});

test('the canary repo\'s name may be spelled in another case, and goes in as GitHub writes it', async () => {
  const w = world();
  w.canary = 'The-Canary';
  await w.go();
  w.secret = APP;
  w.install();
  assert.match((await w.go()).said, /^done/);
  assert.equal(w.environment.secrets.PROOF_CANARY_REPO, CANARY);
});

test('an App that was deleted on GitHub is said to be gone, and clear removes the stack and its secret', async () => {
  const w = world();
  await w.go();
  w.secret = { ...APP, private_key: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) };
  const r = await w.go();
  assert.equal(r.status, 1);
  assert.match(r.said, /answered 401.*make runner-proof-app-clear/);
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await w.go('clear')).status, 0);
    assert.deepEqual([w.stack, w.secret], [undefined, undefined]);
  }
  assert.ok((await w.go()).said.includes(URL_), 'and it starts again');
});

test('a clear that stopped before the stack was gone is said to need another', async () => {
  const w = world();
  await w.go();
  w.fails = /delete-stack/;
  assert.equal((await w.go('clear')).status, 1);
  w.fails = /get-secret-value/;
  assert.match((await w.go()).said, /make runner-proof-app-clear/);
  w.fails = undefined;
  assert.match((await w.go('clear')).said, /delete it too, unless/);
  assert.equal(w.stack, undefined);
});

test('a run after one that was stopped while the stack was made waits for it', async () => {
  const w = world();
  await w.go();
  w.stack.StackStatus = 'CREATE_IN_PROGRESS';
  assert.ok((await w.go()).said.includes(URL_));
});

test('without the canary repo\'s name, or with a stack that is not whole, nothing is made', async () => {
  const none = world();
  none.canary = '';
  assert.deepEqual([(await none.go()).status, none.calls], [1, []]);
  const w = world();
  w.stack = { StackStatus: 'ROLLBACK_COMPLETE' };
  const r = await w.go();
  assert.equal(r.status, 1);
  assert.match(r.said, /ROLLBACK_COMPLETE.*make runner-proof-app-clear/);
});
