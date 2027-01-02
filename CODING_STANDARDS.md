# Coding standards

Read by the reviewer. These are the judgement calls; the mechanical rules
(IAM naming, the env-var contract, identical helper copies, the template size
limit) are tests in `test/conventions.test.js` and `test/build.test.js`, and
CI runs them.

## Repo-neutral

This is a public repo. It names no repo that uses the CI runners, and nothing
of their internals: examples use generic names. The one allowed name is the
adoption variable `ZAE_CI_RUNNER`.

## Lambdas

- **No dependencies.** Each function is one CommonJS file under `functions/`,
  using only Node.js 22 built-ins and the `@aws-sdk` clients the runtime
  ships. The build inlines it into the template, so every byte counts against
  the 1 MB limit.
- **A `createHandler(deps)` factory** holds the logic and takes every side
  effect (AWS clients, `fetch`, `now`, `env`, `log`) as a dependency, so the
  tests run the real code with fakes. `exports.handler` only wires the real
  dependencies in; `@aws-sdk` is loaded there and nowhere else, so the tests
  never load it.
- **Export only what the tests or the handler use.**
- **Comments** say why, in whole lines (the build strips them, so they're
  free); a trailing comment costs template bytes.

## IAM

Grant the least the function does, scoped by the stack's tag
(`ci-runner:stack`) or its own resources, never `*` on a write action
without a condition. A new condition is checked live: some EC2 calls don't
carry the keys their docs suggest (see `docs/traps.md`).

A role a job can reach is **very restricted**: it names each action it
needs, never `*`, grants no IAM action and no `iam:PassRole`, and writes only
to the stack's own resources. Adding one changes a security control, so it
goes to the owner first. No runner carries a role: there is no task role and
no instance profile, and `test/conventions.test.js` keeps it so. The runner
container shares the instance's network, and a job can start a container that
does too through the Docker socket, so a job reaches the instance metadata
service; an instance profile would hand its credentials to any job.

Keep one role for jobs to invoke brokers. During the
[migration](docs/runbook.md#try-the-broker-invoker-role-and-roll-back) only,
allow both `ArtifactRole` and `BrokerInvokerRole` so pinned actions, queued
jobs and reruns can still use the original ARN. Both trust only GitHub OIDC
tokens for STS from repos of the org. Both grant only `lambda:InvokeFunction`.
`ArtifactRole` names the artifact broker ARN alone. `BrokerInvokerRole`
names exactly the artifact and volume broker ARNs. Neither broker has a
public endpoint. Each has its own execution role and checks a second token
for its own audience before granting access ([ADR-0005](docs/adr/0005-artifacts-go-through-a-role-a-job-can-reach.md)).
Any wider trust or grant needs owner review first. Retire `ArtifactRole` and
restore the single-role check when the migration ends.
