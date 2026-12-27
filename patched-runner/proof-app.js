#!/usr/bin/env node
'use strict';
// Creates the GitHub App that lets the weekly update start the canary repo's proof
// job, and puts its key in this repo's GitHub environment, which only `main` may use.
//
//   proof-app.js          run it, do what it says in the browser, and run it again
//   proof-app.js clear    give up: delete the temporary stack, and the key if it has one
//
// Only an owner of the org can create and install an App, so each run goes as far as
// it can, says what the owner does next, and ends. A temporary stack
// (proof-app.yaml) serves the page that creates the App, and holds the App's key until
// this script has moved it. The script then deletes that stack.
//
// Exit status: 0 done, or it waits for the owner; 1 a failure. Nothing it prints holds
// the key or names the canary repo, but an error of `aws` can name the account. The key
// goes from one command's output to another's input, and never to a file or a command
// line.
//
// Environment: CI_RUNNER_CANARY_REPO, the canary repo's name without the org. PROFILE
// and REGION for `aws`. `gh` must be signed in as an admin of this repo.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { build } = require('../scripts/build-template.js');
const { ORG, Failure, reason, createGitHub, fetchInTime } = require('./github.js');

const STACK = 'ci-runner-proof-app';
const SECRET = `${STACK}/github-app`;
const APP_NAME = 'zeroae-ci-runner-proof';
const ENVIRONMENT = `repos/${ORG}/ci-runner/environments/runner-proof`;
const SETTINGS = ['PROOF_APP_ID', 'PROOF_APP_PRIVATE_KEY', 'PROOF_CANARY_REPO'];
// What proof-app.yaml asks for, and what GitHub adds.
const RIGHTS = { actions: 'write', metadata: 'read', organization_self_hosted_runners: 'read' };
const ORG_SETTINGS = `https://github.com/organizations/${ORG}/settings`;

// `run(command, args, input)` answers what the command printed, and throws if it failed.
function createProofApp({ run, fetch, env, now, print, explain, template }) {
  const aws = (...args) => run('aws', args);
  const gh = (args, input) => run('gh', args, input);
  const ghJson = (args, input) => JSON.parse(gh(['api', ...args], input));

  // Without a name in the question, a stack that isn't there is no error.
  const findStack = () => JSON.parse(aws('cloudformation', 'describe-stacks', '--output', 'json', '--query', `Stacks[?StackName=='${STACK}']`))[0];

  // The secret first and by itself: one that goes with its stack could be kept for a
  // while. It is no error if an earlier run deleted it already.
  function removeStack() {
    aws('secretsmanager', 'delete-secret', '--secret-id', SECRET, '--force-delete-without-recovery');
    aws('cloudformation', 'delete-stack', '--stack-name', STACK);
    aws('cloudformation', 'wait', 'stack-delete-complete', '--stack-name', STACK);
  }

  // The names in the environment, whose secrets nobody can read back.
  function settings() {
    const environments = ghJson([`repos/${ORG}/ci-runner/environments`]).environments.map((e) => e.name);
    if (!environments.includes('runner-proof')) return [];
    return ['variables', 'secrets'].flatMap((kind) => ghJson([`${ENVIRONMENT}/${kind}`])[kind].map((s) => s.name)).filter((n) => SETTINGS.includes(n)).sort();
  }
  const isSet = () => isDeepStrictEqual(settings(), [...SETTINGS].sort());

  // The App must be in the canary repo and nowhere else, with these rights and no
  // others. Answers that repo's name as GitHub writes it, or nothing while the App
  // isn't installed at all.
  async function installedIn(app) {
    const github = createGitHub({ fetch, env: { PROOF_APP_ID: app.app_id, PROOF_APP_PRIVATE_KEY: app.private_key }, now });
    const installations = await github.gh('reading where the App is installed', 'GET', '/app/installations', github.asApp())
      .catch((e) => { throw new Failure(`${reason(e)}. If the App was deleted on GitHub, run \`make runner-proof-app-clear\` and start again`); });
    if (!installations.length) return undefined;
    const [{ id, account, repository_selection: selection, permissions, events, suspended_at: suspended }] = installations;
    if (installations.length > 1 || account.login !== ORG) throw new Failure(`the App is installed outside ${ORG}: remove it there`);
    const change = `${ORG_SETTINGS}/installations/${id}`;
    if (suspended) throw new Failure(`the App is suspended: ${change}`);
    if (!isDeepStrictEqual(permissions, RIGHTS) || events.length) throw new Failure(`the App may do something else than it should: ${JSON.stringify({ permissions, events })}`);
    const token = await github.appToken(`/orgs/${ORG}`, { permissions: { actions: 'read' } });
    const { repositories = [] } = await github.gh('reading the App\'s repos', 'GET', '/installation/repositories', token);
    if (selection !== 'selected' || repositories.length !== 1 || repositories[0].name.toLowerCase() !== env.CI_RUNNER_CANARY_REPO.toLowerCase()) {
      throw new Failure(`the App must be in the canary repo and in no other. Change it here, then run this again: ${change}`);
    }
    return repositories[0].name;
  }

  // Only main's jobs may use it, and that is so before the key goes in. The id goes in
  // last, and an old one goes first, so that all three are there only once they belong
  // together: the next run would then delete the stack, and with it the key.
  function fillEnvironment(app, repo) {
    ghJson(['-X', 'PUT', ENVIRONMENT, '--input', '-'], JSON.stringify({ deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } }));
    const admits = () => ghJson([`${ENVIRONMENT}/deployment-branch-policies`]).branch_policies.map((p) => `${p.type} ${p.name}`);
    if (!admits().length) ghJson(['-X', 'POST', `${ENVIRONMENT}/deployment-branch-policies`, '--input', '-'], JSON.stringify({ name: 'main', type: 'branch' }));
    if (!isDeepStrictEqual(admits(), ['branch main'])) throw new Failure('the environment runner-proof admits something else than main: remove that in this repo\'s settings');
    const change = (kind, verb, name, value) => gh([kind, verb, name, '--repo', `${ORG}/ci-runner`, '--env', 'runner-proof'], value);
    if (settings().includes('PROOF_APP_ID')) change('variable', 'delete', 'PROOF_APP_ID');
    change('secret', 'set', 'PROOF_APP_PRIVATE_KEY', app.private_key);
    change('secret', 'set', 'PROOF_CANARY_REPO', repo);
    change('variable', 'set', 'PROOF_APP_ID', String(app.app_id));
    if (!isSet()) throw new Failure('the environment runner-proof does not have all three settings');
  }

  function askForApp(url) {
    print(`An owner of ${ORG} does this next, in one browser:
1. Open ${url}
   GitHub shows "Create GitHub App for ${ORG}", with the name filled in. Press the button
   within 15 minutes. The link itself works until it has been used.
2. It ends on a page that says "Stored the GitHub App". Open the link on that page:
   https://github.com/apps/${APP_NAME}/installations/new
   Choose ${ORG}, then "Only select repositories", then the canary repo alone, and press "Install".
Then run this again.

If the page says "already set up", the App is stored. Run this again for the link of 2.
If it says anything else after the button, GitHub has the App and nobody has its key.
Delete it, and start again at 1: ${ORG_SETTINGS}/apps/${APP_NAME}/advanced`);
  }

  async function advance() {
    if (!env.CI_RUNNER_CANARY_REPO) throw new Failure('CI_RUNNER_CANARY_REPO is not set');
    let stack = findStack();
    if (isSet()) {
      // An earlier run may have been stopped before the stack was gone.
      if (stack) removeStack();
      print('done: the environment runner-proof has the App, and there is no temporary stack');
      return;
    }
    if (!stack) {
      print('making the temporary stack, in about a minute');
      aws('cloudformation', 'deploy', '--stack-name', STACK, '--template-file', template(), '--capabilities', 'CAPABILITY_NAMED_IAM');
      stack = findStack();
    } else if (stack.StackStatus === 'CREATE_IN_PROGRESS') {
      aws('cloudformation', 'wait', 'stack-create-complete', '--stack-name', STACK);
      stack = findStack();
    }
    if (stack.StackStatus !== 'CREATE_COMPLETE') throw new Failure(`the stack ${STACK} is ${stack.StackStatus}: run \`make runner-proof-app-clear\`, then this again`);
    let answer;
    try { answer = aws('secretsmanager', 'get-secret-value', '--secret-id', SECRET, '--output', 'json'); } catch {
      throw new Failure('the secret of the temporary stack can\'t be read. If AWS says that it is gone, run `make runner-proof-app-clear` and start again');
    }
    const app = JSON.parse(JSON.parse(answer).SecretString);
    if (!app.private_key) { askForApp(stack.Outputs.find((o) => o.OutputKey === 'SetupUrl').OutputValue); return; }

    const repo = await installedIn(app);
    if (!repo) {
      print(`The App is there, and is not installed yet. An owner of ${ORG} opens
https://github.com/apps/${encodeURIComponent(app.app_slug)}/installations/new
and chooses ${ORG}, then "Only select repositories", then the canary repo alone. Then run this again.`);
      return;
    }
    fillEnvironment(app, repo);
    removeStack();
    print(`done: the environment runner-proof has the App ${app.app_id}, and the temporary stack is gone`);
  }

  function clear() {
    if (findStack()) removeStack();
    print(`The temporary stack is gone. If the App was created, delete it too, unless the environment
runner-proof has all of ${SETTINGS.join(', ')}: ${ORG_SETTINGS}/apps`);
  }

  // Each answers the exit status.
  const command = (work) => async () => {
    try {
      await work();
      return 0;
    } catch (e) {
      explain(reason(e));
      return 1;
    }
  };
  return { advance: command(advance), clear: command(clear) };
}

module.exports = { createProofApp };

if (require.main === module) {
  const { PROFILE = 'zeroae-code/ZAEPowerUserAccess', REGION = 'us-east-1' } = process.env;
  const [what = 'advance', ...more] = process.argv.slice(2);
  const proofApp = createProofApp({
    // What a command prints on its error output is shown. `args` never holds a secret.
    run(command, args, input = '') {
      const all = command === 'aws' ? ['--profile', PROFILE, '--region', REGION, ...args] : args;
      const { status, stdout } = spawnSync(command, all, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
      if (status !== 0) throw new Failure(`failed: ${command} ${args.slice(0, 3).join(' ')}`);
      return stdout;
    },
    template() {
      const file = path.join(__dirname, '..', 'build', 'proof-app.yaml');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, build(path.join(__dirname, 'proof-app.yaml')));
      return file;
    },
    fetch: fetchInTime,
    env: process.env,
    now: Date.now,
    print: console.log,
    explain: console.error,
  });
  if (Object.hasOwn(proofApp, what) && !more.length) proofApp[what]().then((status) => { process.exitCode = status; });
  else { console.error('usage: proof-app.js [clear]'); process.exitCode = 2; }
}
