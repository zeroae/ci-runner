# The stack: layout and conventions

One CloudFormation stack, `ci-runner`, in `zeroae-code` / `us-east-1`.
`make help` lists the targets. The owner's procedures are in
[runbook.md](runbook.md), and the traps in [traps.md](traps.md).

```
template.yaml               source template (valid YAML, with inline markers)
functions/<name>.js         one Lambda each: one CommonJS file, no npm deps. cloud-config.js,
                            services.js and unpack.js are the launcher's, bundled into it
test/<name>.test.js         node --test tests, run against functions/<name>.js
scripts/build-template.js   template.yaml -> build/template.yaml (git-ignored)
fargate/hook.js             the container hook of ordinary Fargate jobs, built into their task definitions
patched-runner/             GitHub's runner with our patch, for service jobs: the patch, the
                            task's start script and hook, their tests, build, publish, proof and
                            weekly update
```

## Adding a Lambda

1. Write `functions/<name>.js`. It must be self-contained: only `node:*`
   built-ins, plus `@aws-sdk/*` (shipped with the `nodejs22.x` runtime)
   required lazily inside `exports.handler`, never at the top of the file.
   The one exception is a local `require('./<other>.js')` on one line, which
   the build bundles in (the launcher bundles `cloud-config.js` and
   `services.js` this way). If
   the file sets `module.exports = {...}`, export the handler with
   `module.exports.handler = ...`, not `exports.handler`.
2. Put the logic behind a `createHandler(deps)` factory that takes its
   adapters (AWS clients, `fetch`, clock) and returns the handler. Tests
   import the file and call `createHandler` with fakes. `exports.handler`
   builds the real adapters once and delegates. `functions/setup.js` is the
   example.
3. In `template.yaml`, give it:
   - `Code: ZipFile: |` whose only line is `//@inline functions/<name>.js`,
     indented as block content. The build replaces the pair with one line,
     `ZipFile: "<the file as a JSON string>"` (YAML reads a JSON string as the
     same text). That saves the block's indentation on every line. It also drops
     the file's whole-line `//` comments, but not inside template literals.
     `Handler: index.handler`, `Runtime: nodejs22.x`.
   - a `AWS::Logs::LogGroup` `/aws/lambda/${AWS::StackName}-<name>`, wired in
     through `LoggingConfig`;
   - its own role `PowerUserPB-${AWS::StackName}-<name>`, with
     `PermissionsBoundary: arn:aws:iam::aws:policy/PowerUserAccess` and an
     inline policy of the same name granting only what that function needs.
     The one exception: a role that passes a role (`iam:PassRole`) takes the
     account's `ZAEPowerUserBoundary` instead, since `PowerUserAccess`
     allows no `iam:PassRole` (see the launcher's boundary in "Launching for
     queued jobs"). `test/conventions.test.js` checks both.
4. A Function URL with `AuthType: NONE` needs two permissions:
   `lambda:InvokeFunctionUrl` (`FunctionUrlAuthType: NONE`) and
   `lambda:InvokeFunction` (`InvokedViaFunctionUrl: true`).

## Commands

- `make test`: `node --test test/*.test.js`.
- `make build`: writes `build/template.yaml` and prints its size against the
  **1 MB** (1,048,576-byte) limit, the largest template CloudFormation accepts
  from S3. The build fails at or over it, and `test/build.test.js` checks it
  too. The build drops whole-line `//` comments from the inlined code and
  whole-line `#` comments from the template (outside block scalars), so
  comment the source freely.
- `make deploy`: test, build, then `cloudformation deploy` with
  `CAPABILITY_NAMED_IAM` and `--s3-bucket $(BUCKET) --s3-prefix $(STACK)`, then
  print the outputs. It uploads the template to the deploy bucket and deploys
  from there, since a template sent inline must be under 51,200 bytes. It
  creates the stack the first time and updates it after. The bucket is made
  outside the stack, once per account (see "Deploy and update the stack" in
  the runbook); `BUCKET` defaults to `$(STACK)-deploy-<account id>`, looked up
  with `sts get-caller-identity`. Override `STACK`, `PROFILE`, `REGION`,
  `BUCKET` on the command line if needed.
- `make validate`: build, upload the template to the deploy bucket as
  `$(STACK)/validate.yaml`, and validate it from there.

## The setup function

`GET` on the `SetupUrl` output serves a page that auto-POSTs the App manifest
to GitHub. GitHub redirects back with `code` and `state`; setup exchanges the
code and writes `app_id`, `app_slug`, `private_key`, `webhook_secret` into the
`${StackName}/github-app` secret. Once the secret holds `private_key`, every
call answers 410.

`state` is `<expiry>.<nonce>.<HMAC>`, keyed by the `state_key` the secret is
created with, valid for 15 minutes, and must match a `Secure; HttpOnly;
SameSite=Lax` cookie set by the `GET`, so a code is only accepted in the
browser that started the flow. Nothing is stored for it.

The proof's App (see "Proving a version") is created by the same function, in a
temporary stack of its own, `patched-runner/proof-app.yaml`. There `APP_PERMISSIONS`
gives the App's rights, and the manifest then has no webhook and no events.
`test/template.test.js` keeps the two stacks' setup the same otherwise.

## The network and the launch template

The stack has its own VPC (`10.77.0.0/16`): three public subnets in the
region's first three AZs (`MapPublicIpOnLaunch`), one route table with a
default route to an internet gateway, no NAT, no flow logs, and one S3
gateway endpoint (see "The artifact store"). The security group
`RunnerSecurityGroup` has no inbound rules.

`RunnerLaunchTemplate` (x64) and `Arm64RunnerLaunchTemplate` (arm64) hold
everything a CI runner instance shares, and differ only in the image: the AL2023
image for the architecture through `resolve:ssm:` (resolved at each launch:
`al2023-ami-kernel-default-x86_64` or `al2023-ami-kernel-default-arm64`), 50 GB encrypted gp3
deleted on termination, IMDSv2 required with hop limit 1, shutdown behaviour
`terminate`, the tag `ci-runner:stack=<stack>` on instance and volume. It has
**no instance profile, no instance type and no user-data**.

A launch is an EC2 Fleet of type `instant` for one instance, from the job's
architecture's launch template: overrides for `m8i`/`m8a`/`m7i`/`m6i`/`m6a`/`m7a` (x64) or
`m7g`/`m6g`/`m8g` (arm64) at the job's size (`.large`, `.xlarge`, `.2xlarge` or
`.4xlarge` for 2, 4, 8 or 16 vCPUs) in each of the three subnets, Spot
`capacity-optimized` for `ci-spot`. Every family is offered at every size in
all three of the stack's AZs (`use1-az1`, `use1-az2`, `use1-az4`; checked
2026-11-13 with `aws ec2 describe-instance-type-offerings --location-type
availability-zone`), so no family/AZ pair is left out. Check again before
adding a family or moving the subnets. `CreateFleet` can't override user-data, so
each launch first adds a launch template version (source `$Default`, only
`UserData`), launches from it, and deletes that version again. The outputs
`LaunchTemplateId`, `Arm64LaunchTemplateId`, `SubnetIds` and `SecurityGroupId`
are what a launch needs.

## The instance's user-data

`functions/cloud-config.js` exports `renderCloudConfig({ jitConfig,
idleSeconds = 900 })`, which returns the `#cloud-config` document. It has no
`require()`, so the launcher can bundle it.
`test/cloud-config.test.js` covers it. On the instance:

1. `bootcmd` creates `docker` with gid 123 before the `docker` package does.
2. `write_files` puts the JIT config in `/etc/ci-runner/jitconfig` (`0600`)
   and the start script in `/usr/local/sbin/ci-runner`.
3. `runcmd` starts Docker and runs the start script, which pulls
   `ghcr.io/zeroae/ci-runner:latest`, copies the image's `/home/runner` (the
   runner itself) onto the host, and runs the image with the host's socket,
   `/tmp` and `/home/runner` mounted at the same paths (the host's `/tmp` is
   Amazon Linux's tmpfs, so a root-disk directory is bind-mounted over it first), as
   `./run.sh --jitconfig`. A job's `docker run -v` goes to the host's daemon,
   so its source must be a host path; sharing those two gives a job the same
   paths as a GitHub-hosted runner.
   If the container's log has no `Running job` line after `idleSeconds`, the
   script stops the container. When the container exits, the script's `EXIT`
   trap runs `shutdown -h now`, which terminates the instance.

A runner stopped by the idle exit stays registered, offline, until the
sweeper (or GitHub, for ephemeral runners) removes it.

## Launching one by hand

`make hand-launch` (`scripts/hand-launch.sh`) mints an org JIT config for the
`ci-runner` group with labels `self-hosted`, `CAPACITY`, `SIZE` and `ARCH`
(all required; none has a default) through the owner's `gh`, which needs
`admin:org`. It then renders the user-data and launches one instance of that
shape as above, with the launcher's fleet options: Spot `capacity-optimized`
for `CAPACITY=ci-spot`, On-Demand `lowest-price` for `ci-ondemand`. It is
tagged with its shape (`make hand-launch CAPACITY=ci-spot SIZE=ci-cpu-8
ARCH=x64` launches an x64 Spot `.2xlarge`; `ARCH=arm64` a Graviton from the
arm64 launch template). It refuses `ci-fargate-spot` and `ci-fargate`, which
run a task, not an instance: the runbook's "Run a task by hand" does that.
It prints the instance id. `IDLE_SECONDS=120` shortens the
idle exit for a test. `make runners` lists the stack's instances that are not
terminated.

## The sweeper

`functions/sweeper.js` runs every 10 minutes (an EventBridge rule). Each run:

1. Reads the secret. Once it holds `private_key`, it signs an App JWT
   (RS256, `iss` = `app_id`), gets the org installation's token, and lists the
   runners in the `ci-runner` group. Before the App exists it skips this.
2. Describes the instances tagged `ci-runner:stack=<stack>`, and terminates
   those `pending`, `running`, `stopping` or `stopped` and launched over
   **2 hours** ago.
3. Lists the cluster's tasks whose desired status is `RUNNING` (not yet told
   to stop), with their tags, and stops (`StopTask`) those created over
   **2 hours** ago. Every task in the stack's cluster counts, a hand-run one
   too.
4. Removes each runner in the group that is `offline`, not busy, and has no
   instance or task (see below). One that GitHub refuses to remove is logged, and
   doesn't keep the others; one already gone (`404`) is no failure.
5. Deletes each **job stack** (see "A service job") that is over **20 minutes**
   old and has no task, or whose task has stopped. A task told to stop counts
   until it is `STOPPED`, so for this step the sweeper also lists the tasks whose
   desired status is `STOPPED`. The 20 minutes are longer than the launcher can
   run (900 s), so no launch is still about to start the task: a job that waits for
   capacity may have no task for 5 minutes, or only ones that have stopped. Only this
   deletes job stacks. A job's stack and secret go up to 10 minutes after its task
   has stopped, but no sooner than 20 to 30 minutes after they were made. So those of
   a short job last up to about 10 minutes longer than when the launcher's limit was
   450 s and this one 10 minutes.
6. Reclaims abandoned **workspace disks**. ECS normally deletes each disk
   when its task ends. The sweeper lists all pages of volumes tagged
   `ci-runner:stack=<stack>` and `ci-runner:purpose=workspace` before looking up
   tasks. It checks both tags again and requires a unique `ci-runner:runner`
   of the form `<stack>-<UTC YYYYmmddHHMMSS>-<job id>` minted by the time
   EC2 created the disk. The ID must be a positive safe integer with no
   leading zeros. The disk must be over **20 minutes** old,
   `available` and have no attachments. This also covers a failed launch
   whose job stack is already gone.
7. Reconciles abandoned readers, expires published histories and reclaims
   unused snapshots and catalog entries. See [retention and cleanup](#retention-and-cleanup).
   Catalog discovery precedes task discovery. Uncertain task ownership
   defers this work. A failed catalog operation fails the sweep after
   independent cleanup has run.

The two task lists in steps 3 and 5 protect both job stacks and disks. Each capacity
attempt has the same runner name and `startedBy` (the job stack name). Any
attempt still starting, running or stopping protects every disk of that
launch. Both the stack name and its runner tag are checked against live
launches. A missing, malformed or ambiguous task runner tag, or a conflicting
`startedBy`, defers disk cleanup. A hand-run task may use
`<stack>-hand-<UTC YYYYmmddHHMMSS>` without `startedBy`.
An incomplete task list or description fails the sweep before either deletion.
If ECS describes only some tasks, the sweeper still stops the overdue ones
it could identify in the `RUNNING` list.

CloudFormation deletes a stack after the run has ended. If that fails, the stack
is `DELETE_FAILED`: the next run deletes it again, and its log line names the
stack and the reason. A stack that was never finished is deleted as any other.

A failure on GitHub (steps 1 and 4), CloudFormation (step 5) or EC2 volume
discovery or deletion (step 6) is logged and fails the run after the other
steps. The next run repeats the checks before retrying a deletion. A disk
already gone is a success. A failure in step 2 or 3, on EC2 or ECS, ends the
run there, before any registration, stack or disk is removed.

A slow GitHub mustn't take all of the run's 60 s from steps 5 and 6. So a call to GitHub
is given up after 10 s, and step 4 starts no removal later than 35 s into the run:
it logs how many registrations it leaves for the next one.

Runners, job stacks and disks are listed before tasks are (and runners before
instances), so one whose machine launches in between is still seen with it. The
run returns `{terminated, stopped, removed, deleted, reclaimed}`. The last
two list job stack names and disk IDs whose deletion was requested.

Its role allows `GetSecretValue` on the secret, `ec2:DescribeInstances`, and
`ec2:TerminateInstances` only on instances whose `aws:ResourceTag/ci-runner:stack`
is the stack's name. A `TerminateInstances` naming an untagged instance, or
another stack's, is denied. It allows `ec2:DescribeVolumes` and scopes
[`ec2:DeleteVolume`](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ec2.html)
to volumes in this account and region with this stack's tag, the workspace
purpose and a matching runner name pattern. See
[Check a Fargate workspace disk](runbook.md#check-a-fargate-workspace-disk).
On ECS it allows `ecs:ListTasks` with the
condition `ecs:cluster` = the cluster, and `ecs:DescribeTasks`/`ecs:StopTask`
only on the cluster's tasks (`task/<cluster>/*`).

For job stacks it allows `cloudformation:DeleteStack` on stacks named
`${stack}-job-*` only. CloudFormation deletes what is in a stack with the
sweeper's rights, so the role also allows, to CloudFormation alone
(`aws:CalledViaLast`), deleting the secret of that name and deregistering a task
definition. AWS can scope neither that last action nor listing the stacks
(`DescribeStacks` with no name, which also takes `ListStacks`), so both are on `*`.

### How a runner finds its instance

Whatever launches a runner (`scripts/hand-launch.sh`, the launcher) must:

- tag the instance or task `ci-runner:runner=<runner name>`, the name it gave
  `generate-jitconfig`. It may also tag `ci-runner:runner-id=<runner id>`;
  either tag matching keeps the registration.
- put a UTC `YYYYmmddHHMMSS` timestamp of the mint in the name as its own
  `-`-separated token, for example `ci-runner-20261112113000-<job id>`.
  The registration exists before its instance does, so the sweeper leaves a
  runner alone for 20 minutes after that time. A name with no stamp gets no
  grace.

Every instance not yet `terminated` counts, so a runner whose instance is
shutting down is removed on a later run. A task counts until it is told to
stop: for registrations the sweeper looks only at tasks whose desired status is
`RUNNING`, so a runner whose task the sweeper stops is removed on the next run.
(ECS itself keeps a stopped task's tags readable through `DescribeTasks`.)

## Launching for queued jobs: webhook, queue, launcher

**webhook** (`functions/webhook.js`, the `WebhookUrl` Function URL, which the
App's webhook points at), for each delivery:

1. Verifies `X-Hub-Signature-256` against the secret's `webhook_secret`
   (`401` otherwise; `503` before the App exists).
2. Ignores (`200`) any event but `workflow_job`.
3. **Fence 3:** refuses (`403`, logged) unless `repository.visibility` is
   `private` and the owner is `GITHUB_ORG`.
4. On `in_progress`, logs a runner running another job than its own (below)
   and answers.
5. On `completed`, tells the notifier when the job succeeded on a runner of
   this stack (below) and answers.
6. Ignores (`200`) actions other than `queued`, and jobs outside the label
   contract (case-insensitive): `self-hosted`, exactly one of
   `ci-spot`/`ci-ondemand`/`ci-fargate-spot`/`ci-fargate`, exactly one size label (`ci-cpu-2`, `-4`, `-8`,
   `-16`), exactly one of `x64`/`arm64`, and optionally `linux` and `ci-services`, the
   **service label**, once. None has a
   default: a missing size or architecture label, an unknown `ci-cpu-*`, or
   both `x64` and `arm64`, are outside it. A job label (below) is required on
   top, and checked once the rest passes: a job with none is ignored (`200`,
   `ignored: labels`) and logged as `{"ignored": <repo>, "job_id", "why": "no
   job label"}`. A job with two, or one that leaves
   out its run and attempt, names another run or attempt, has nothing after
   them, or is over 255 characters, is ignored (`200`, `ignored: job label`)
   and logged as `{"ignored": <repo>, "job_id", "label", "why"}`, `why` being
   `two job labels`, `job label without its run and attempt`, `job label of
   another run`, `job label of another attempt`, `job label names no job` or
   `job label over 255 characters`.
7. Enqueues `{repo, job_id, run_id, head_sha, job_name, label, vcpus, arch,
   labels, installation_id}` (`label` is the capacity label, lower case;
   `vcpus` is 2, 4, 8 or 16; `arch` is `x64` or `arm64`), plus `services: true`
   for a job with the service label, and answers `202`. A message without
   `services` is an ordinary job. For private Fargate service jobs the
   message also carries `volume` with `repository_id`, `default_branch`,
   `head_branch`, `run_attempt` and the ID from `check_run_url` as `check_run_id`. Missing
   evidence cannot authorize [workspace reuse](#private-workspace-disks).

**The job label** (ADR-0004). A job must carry one label unique to it,
`ci-job-<run_id>-<run_attempt>-<job key>-<matrix index>`, compared
case-insensitively. The webhook accepts it only when it starts with
`ci-job-<run_id>-<run_attempt>-` of the event's `workflow_job` and has
something after that. It goes into the message's `labels` with the rest, the
launcher mints the runner's JIT config with those labels, and so the runner
launched for the job can take no job with another job label. GitHub gives a
job to a runner whose labels include all of the job's, so a job without one
could take any runner of its shape: that is why the label is required, and
why a job without one, though ignored, can still swap while it waits.

A workflow writes it in `runs-on`, with the job key typed by hand: inside
`runs-on`, `github.job` evaluates to an empty string. `strategy.job-index` is
`0` in a job with no matrix. Measured on 2026-11-20 in a scratch repo, by
reading the queued jobs' labels back from the API:

```yaml
jobs:
  tests:
    runs-on: [self-hosted, ci-spot, ci-cpu-4, x64, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-tests-${{ strategy.job-index }}"]
```

A `runs-on` built by an expression (the adoption variable's fallback to a
GitHub-hosted runner) builds the label with `format`:

```yaml
    runs-on: ${{ vars.ZAE_CI_RUNNER && fromJSON(format('["self-hosted","ci-spot","ci-cpu-4","x64","ci-job-{0}-{1}-tests-{2}"]', github.run_id, github.run_attempt, strategy.job-index)) || 'ubuntu-latest' }}
```

A reusable workflow (`workflow_call`) sees only its own job keys and its own
`strategy`, so a run that calls it twice, or from a matrix, gives both calls
the same label. Give it an input the caller makes unique, and put it in the
label:

```yaml
# the called workflow
on:
  workflow_call:
    inputs:
      call: { type: string, required: true }
jobs:
  e2e:
    runs-on: ${{ fromJSON(format('["self-hosted","ci-spot","ci-cpu-4","x64","ci-job-{0}-{1}-e2e-{2}-{3}"]', github.run_id, github.run_attempt, strategy.job-index, inputs.call)) }}
# the caller
jobs:
  e2e-a:
    uses: ./.github/workflows/e2e.yml
    with: { call: e2e-a }
```

A caller with a matrix passes `${{ strategy.job-index }}` in the input too.
GitHub refuses a runner label of 257 characters or more and silently cuts a
256-character one to 255, so the runner would not carry the job's label
(measured 2026-11-20 with `generate-jitconfig`); the webhook ignores a job
label over 255 characters. A 98-character job key is
accepted and a 100-character one is a workflow file error, so with an 11-digit
run id and a 3-digit matrix index a label stays under 130 characters, plus the
input.

**Telling the notifier a job succeeded.** On `workflow_job` `completed` with
conclusion `success`, and a `runner_name` that is `${stack}-<14-digit
stamp>-<job id>` (a job on a GitHub-hosted runner, another stack's, or none is
ignored, `200`), the webhook invokes the notifier asynchronously
(`lambda:InvokeFunction` on it, env `NOTIFIER_FUNCTION`) with `{jobSucceeded:
{repo, job_id, run_id, head_sha, job_name, installation_id}}` and answers
`202`. The App's `workflow_job` subscription already delivers every action
(about 3 deliveries per job: `queued`, `in_progress`, `completed`), so nothing
about the App changes. The webhook does no GitHub call itself.

**A runner running another job** (ADR-0004). A runner can take only a job
whose labels it carries, and each carries its own job's label, so no job
with a job label can take another job's runner. A job of our shape without
one gets no runner of its own, but can still take one launched for another
job: swaps end only once every such job carries its label. On
`workflow_job` `in_progress` the
webhook still reads `runner_name`: a name that isn't `${stack}-<14-digit
stamp>-<job id>` (a hand launch, a GitHub-hosted runner, another stack), or
whose job id is the event's, is ignored (`200`, `ignored: no swap`).
Otherwise it logs `{"anomaly": "runner of another job", "runner",
"launched_for": <job id>, "took": {repo, job_id}}` and answers `200`. It
re-queues and re-tags nothing. The job the runner was launched for is not
stranded: the launcher's next check finds that runner busy while the job is
still queued, and launches it another runner at once (below). A reclaim of
the swapped machine is not reported (the notifier finds its launch job not
running on it). Until ADR-0004 the webhook repaired swaps instead (ADR-0003).

Its role allows `GetSecretValue` on the secret, `SendMessage` on the queue and
`lambda:InvokeFunction` on the notifier, and nothing on EC2 or ECS.

**The queue** `${stack}-jobs` has a 960 s visibility timeout, longer than the
launcher's 900 s, or a service job's message would be delivered again while the
launcher still holds the job. A message the launcher fails comes back after 120 s
all the same: the launcher sets that on the message itself (`RETRY_SECONDS`, with
`ChangeMessageVisibility`). Only one whose launcher crashed or ran out of time
waits the 960 s, an ordinary job's too: its next try comes 16 minutes after the last
one began. A message that
fails 5 receives goes to `${stack}-jobs-dlq` (kept 14 days). The outputs are
`JobQueueUrl` and `JobDeadLetterQueueUrl`.

The launcher sends a waiting job back to this queue itself, so it sets
`RecursiveLoop: Allow`. Under Lambda's default (`Terminate`), recursive loop
detection stops a message after about 16 rounds and it ends in the dead-letter
queue: about 15 minutes of budget deferrals, 80 of checks, or under 3 of
retries of a job GitHub can't read yet. The loop ends when GitHub no longer has
the job queued, which it cancels after 24 hours. For a job it never cancels, the
launcher gives up 25 hours after the job's first message reached the queue
(`QUEUED_BOUND_MS`, from the message's `first_seen`), logged `"dropped": "queued too long"`.

**launcher** (`functions/launcher.js`, fed one message at a time, reporting
failures per message), for each job:

1. Drops a malformed message, or one whose repo isn't in `GITHUB_ORG`, or
   whose `vcpus` or `arch` isn't served. A message with neither (enqueued
   before the size labels) gets 4 vCPUs and `x64`.
2. Signs an App JWT and gets an installation token for the job's
   installation. The token is cached until 5 minutes before it expires.
3. `GET /repos/{repo}/actions/jobs/{job_id}`: anything but `queued` is
   dropped, and the message is consumed. A `404` depends on whether the job
   was read before (#60). GitHub sends `workflow_job` `queued` before it can
   read the job, and answers `404` for a second or two (2.6 s for one job, from
   the launcher's logs, 2026-11-24), so a message whose job was never read
   (no launch, and not marked `read`) is sent to the queue again with a 10 s delay (`UNREADABLE_RETRY_SECONDS`),
   carrying `unreadable_since` (the time of its first `404`), and the original
   is consumed, so waiting doesn't count towards the dead-letter queue. Its log
   line says `"retrying": "job not readable yet"`. Once the job reads
   `queued`, it goes on as any other, and its later messages drop
   `unreadable_since`. One still `404` 5 minutes after its first
   (`UNREADABLE_BOUND_MS`) is dropped, logged `"dropped": "job not found"`
   with `never_readable_s`. A message that has had a launch was read, and
   one the launcher re-sends with no launch after a read (a budget deferral,
   or a check of a job served by another delivery's runner) carries
   `read: true`. For either, a `404` means the job is gone (a deleted run): it
   is dropped at once, `"dropped": "job not found"` with no
   `never_readable_s`. So is a `404` on the read again after a swap (below).
4. **The vCPU budget:** sums the vCPUs of the stack's instances
   (`ci-runner:stack` tag) that are `pending`, `running`, `stopping` or
   `stopped` on the job's capacity, both architectures together, from their
   shape tags (`ci-runner:capacity`, `ci-runner:vcpus`). An instance launched
   before those tags counts as 4 vCPUs, Spot if it has
   `InstanceLifecycle: spot` and On-Demand otherwise. If the job's vCPUs
   would take the sum over the capacity's budget (`SpotVcpuCap`, default 128;
   `OnDemandVcpuCap`, default 8), it sends the message to the queue again with
   a 60 s delay and consumes the original, so waiting doesn't count towards
   the dead-letter queue. Nothing is minted. A job that brings the sum exactly
   to the budget launches. A shutting-down instance no longer counts.
   A Fargate job counts the cluster's tasks instead (see "The Fargate
   capacities").

   **The waiting line** ([ADR-0006](adr/0006-waiting-jobs-launch-in-the-order-they-came.md)):
   a job launches only if the budget also has room for every job before it on
   its capacity, and for every launch whose machine isn't listed yet. The copies of
   the launcher share the line in the table `${stack}-waiting`, one item for each
   **place**: the capacity, the order (the job's `first_seen` and id), the job, its
   vCPUs, `until` (when the place lapses), and the runner's name once it launches.
   The table is read after the machines, so a machine that starts in between still
   counts.

   | The job | Its place counts for | It lasts |
   |---|---|---|
   | waits for the budget | the jobs after it | until its next check, or 240 s without one |
   | launches | every job | until the launch ends, which for a service job can take most of the launcher's 900 s; 930 s if the launcher is cut off |
   | has launched | every job, until its machine is listed | 30 s |

   A service job that waits for Fargate to have capacity ("Waiting for capacity",
   below) is launching all that time, so it holds its vCPUs of its own capacity's
   budget. It counts once: by its place while no task of its runner's name is listed,
   and otherwise by its task, until ECS shows that as `STOPPED`. Each attempt is a new
   task, but only once the one before has stopped, and all carry the same name.
   A launcher that crashes leaves its place behind, so its job's vCPUs are kept from the
   other jobs of that capacity for up to 930 s, unless its machine is listed.

   The place is deleted when the job is dropped, served or waits for a relaunch,
   when its launch fails, and when a service job ends before its task takes it over.
   A failed launch's retry takes the same place again, since `first_seen` is when the
   job's first message reached the queue. An error before the launch leaves the
   job's place as it is, if it has one yet. If GitHub doesn't register the runner, the
   job goes back to waiting in its place. An `unassigned` service job (GitHub gave its runner no job, or another one)
   goes to the end of the line (`line_from`); otherwise a few such jobs would hold up
   the rest in turn. A job larger than the whole budget takes no place, since it
   would close the capacity.

   A deferred job's log line gives the vCPUs that the line keeps from it as
   `kept_vcpus`. If a call to the table fails, the launcher logs `no_line` and goes
   on without its answer. The budget stays soft: two jobs checked within the same few
   milliseconds can both take the last vCPUs, and if SQS delivers one message twice,
   the second check can hide the first one's launch.
5. Looks up the `RunnerGroup` parameter's group id by name (cached), and
   mints a JIT config with the job's labels. The runner is named
   `${stack}-<UTC YYYYmmddHHMMSS>-<job id>`, as the sweeper requires.
6. For a Fargate job, runs one task (see "The Fargate capacities"), or, with
   `services: true`, a task made for the job (see "A service job"). Otherwise
   renders the `#cloud-config` and launches one instance as in "Launching one
   by hand": Spot `capacity-optimized` for `ci-spot`, On-Demand `lowest-price`
   for `ci-ondemand`, at the job's size, from the launch template and the
   families of the job's architecture. Tags: `ci-runner:runner`,
   `ci-runner:runner-id`, `ci-runner:label`, `ci-runner:repo`,
   `ci-runner:job-id`, `ci-runner:run-id`, `ci-runner:head-sha`,
   `ci-runner:job-name`, `ci-runner:labels` (the job's labels, comma-joined),
   and the shape: `ci-runner:capacity` (the capacity
   label), `ci-runner:vcpus` and `ci-runner:arch`; plus the launch template's
   `ci-runner:stack`. The `launched` log line carries `label`, `vcpus` and
   `arch`.
7. If no instance or task launches, it removes the registration it just
   minted and fails the message, which comes back 120 s later. A service job
   that was already accepted is failed on GitHub instead, and its message
   consumed: GitHub never queues it again.

**The check that follows (#51).** Every launch, and every check that finds the
job still queued and served, sends the job's own message again, delayed 300 s
(`RECHECK_SECONDS`), once the launch is done. A check first looks at the
machines this stack tags with the job (`ci-runner:job-id`): a `pending` or
`running` instance, or a task not yet told to stop. If one is serving the job,
the check sends its own message on and launches nothing (its log line says
`served`). A machine whose runner is busy on GitHub (`GET
/orgs/{org}/actions/runners/{ci-runner:runner-id}`) while the job is still
queued is not serving it: its runner took another job, a swap (ADR-0004). When
every machine of the job is so, the check reads the job again (the runner may
have just taken it, which drops the message) and, still queued, launches it at
once, with no gap, its log line carrying `swapped` (the machines' ids). The
next check's message remembers those ids as `swapped`, so a machine still busy
on a later check (the relaunch's runner gone, the job still held) waives the
gap only the first time. A
machine with no `ci-runner:runner-id` tag, or whose runner GitHub no longer
has (404), counts as serving. If none is serving, the job is launched as
above, but no sooner than 15
minutes after its last launch, a gap that doubles for each launch after that, up
to 60 minutes (its log line says `waiting` until then). So a job whose runners
never take it (the repo left the group, labels nothing matches) costs about one
launch an hour, not one every check. The message carries `launches` and
`launched_at` for this; one without them (the webhook's) has
had no launch and launches at once. The checks end when GitHub
no longer has the job queued, which drops the message, or 25 hours after
the job's first message (`dropped: queued too long`, see "The queue"), even
one still held behind a concurrency group: cancel and re-run it. This is why a job held
behind a concurrency group the first job holds gets a runner once the group
frees: a runner that idled out first is replaced at the next check. The sweeper
does not do this, since it has no list of queued jobs. Not yet checked live:
the behaviour is covered with fakes in `test/launcher.test.js`.

There is no de-duplication on job id beyond that check. A duplicate delivery
launches a second runner at worst, and the idle exit and the sweeper remove it.
If the job goes on waiting, each copy of its message is checked on its own, and
may relaunch on its own, until the job leaves the queue or the 25 hours pass.

`cloudformation deploy` keeps a parameter's previous value unless it's
overridden, so after lowering a budget for a test, restore it explicitly
(`--parameter-overrides SpotVcpuCap=128 OnDemandVcpuCap=8`).

The launcher's role allows `GetSecretValue`, the queue's receive, delete and
send, `PutItem`, `Query` and `DeleteItem` on the waiting table,
`ec2:DescribeInstances` (for the budgets),
`Create`/`DeleteLaunchTemplateVersions` on the two launch templates, and
`CreateFleet`/`RunInstances` pinned to the two launch templates, the three subnets
and the security group. It also allows `CreateTags` only while creating
(`ec2:CreateAction`), and `ssm:GetParameters` on the public AL2023 parameters,
which the launch template's `resolve:ssm:` image needs. For Fargate it
allows `ecs:RunTask` on the two task definitions in the stack's cluster
(`ecs:cluster`), `iam:PassRole` on the execution role only to
`ecs-tasks.amazonaws.com`, `ecs:TagResource` only while creating
(`ecs:CreateAction: RunTask`), and `ecs:ListTasks`/`ecs:DescribeTasks` on the
cluster (for the budgets). These conditions were checked on 2026-11-14
with one ordinary job on each Fargate capacity. The second `iam:PassRole`
is for [workspace disks](#private-workspace-disks).

Its permissions boundary is the account's `ZAEPowerUserBoundary`, not
`PowerUserAccess` like every other role: `RunTask` passes the task
definition's execution role, and `PowerUserAccess` allows no `iam:PassRole`
at all. `ZAEPowerUserBoundary` is `PowerUserAccess` plus `iam:PassRole` on
`PowerUserPB*` roles. The inline policy narrows that to the execution role
and the ECS volume infrastructure role, each for its own service.
`test/conventions.test.js` requires that boundary on a role that passes one,
and `PowerUserAccess` on every other. `CreateFleet`'s check on the instances, volumes and network
interfaces it creates carries no launch-template key, so those resources
are granted to `CreateFleet` without one. `RunInstances` keeps the condition.

## The Fargate capacities

`ci-fargate-spot` (Fargate Spot) and `ci-fargate` (Fargate On-Demand) run a
job in a Fargate task: no instance to boot, no host to clean up, and **no
Docker daemon** (ADR-0002-001). The template's Fargate resources:

- **`RunnerCluster`**, named after the stack, with the `FARGATE` and
  `FARGATE_SPOT` capacity providers and no default strategy.
- **`RunnerTaskDefinition`** (x64, family `${stack}-runner`) and
  **`Arm64RunnerTaskDefinition`** (arm64, `${stack}-runner-arm64`): two,
  because `RunTask` can't override the platform. They differ only in
  `CpuArchitecture`: `awsvpc`, 4 vCPU / 16 GB (each launch overrides both),
  50 GB of ephemeral storage, one essential container `runner` from
  `${ImageRepositoryUri}:latest` (ECR, lazy-loaded through its SOCI index),
  a start command that writes the hook (below) and becomes
  `/usr/local/bin/ci-runner-idle-exit`, `InitProcessEnabled`, and
  `awslogs` to `RunnerTaskLogGroup` with the stream prefix `runner`. They have
  **no task role**, so a job finds no AWS credentials: no
  `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, and the instance metadata service
  isn't reachable from Fargate. The task metadata endpoint
  (`ECS_CONTAINER_METADATA_URI_V4`) is there, and holds no credentials.
- **`RunnerExecutionRole`**, `PowerUserPB-${stack}-runner-exec`, which ECS
  uses to start a task and the job never sees: `ecr:GetAuthorizationToken`,
  the pull calls on `ImageRepository` only, writing to the log group, and
  reading the service jobs' secrets (`${stack}-job-*`).
- **`RunnerTaskLogGroup`**, `/ecs/${stack}-runner`, kept 7 days: the runner's
  output (`Listening for Jobs`, `Running job`), one stream per task
  (`runner/runner/<task id>`). GitHub's image also sets
  `ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT=1`. For jobs without a volume marker,
  the output includes the runner's diagnostic log with the whole job message.
  A service's plain `env:` values, the job's matrix values, repo variables and
  earlier jobs' outputs can be read there. In this stream each secret is
  `***`. This is accepted (#94). For a job with a volume marker, `start.py`
  unsets the flag before starting the listener so the worker's copy of the
  assignment, including marker values, stays out of the task log. Setup
  errors still reach the log. GitHub's runner still writes local `_diag`
  files and can upload them to GitHub when runner debugging is enabled.
  A service's own stream isn't masked (see "A service job").

The outputs `ClusterName`, `TaskDefinitionArn` and `Arm64TaskDefinitionArn`
are what a hand-run task needs.

**The launch.** For a Fargate job the launcher calls `RunTask` with:

- the capacity provider (`FARGATE_SPOT` or `FARGATE`), weight 1, and the
  task definition of the job's architecture;
- task-level `cpu` and `memory` for the size (`ci-cpu-8`: `8192` and
  `32768`, so 4 GB per vCPU as on EC2);
- a container override: the command `./run.sh --jitconfig <config>`, and the
  environment below. The JIT config is readable to `ecs:DescribeTasks`, the
  same exposure as an instance's user-data;
- `assignPublicIp: ENABLED` in the stack's subnets and security group. arm64
  leaves out any subnet in `use1-az3`, where Fargate has no arm64 (the
  template passes each subnet's AZ id as `SUBNET_AZ_IDS`; the stack's subnets
  are in `use1-az1`, `-az2` and `-az4` today, so nothing is left out);
- the instances' `ci-runner:*` tags, plus `ci-runner:stack`. ECS allows only
  letters, digits, spaces and `_ . : / = + - @` in a tag, so on a task
  `ci-runner:labels` is joined by spaces, not commas, and any other character
  (a job name's brackets or commas) becomes `_`.

The launch is logged as `launched: <task ARN>`. A `RunTask` that returns no
task fails the message with `no task launched: <reason>: <detail>`.

**The environment.** Inside a task, `nproc` can report the host's CPUs (8
on a 4-vCPU task in 3 of the spike's 4 tasks) and there is no cgroup
`cpu.max`, so tools that size their parallelism by it oversubscribe. The
container override sets `MAKEFLAGS=-j<n>` (which also reaches CMake's Makefile
generator) and `CI_RUNNER_VCPUS=<n>` to the task's vCPUs; the runner's
environment reaches every step. From `CI_RUNNER_VCPUS` the image's entrypoint
writes `/home/runner/.cargo/config.toml` with `[build] jobs = <n>` (an existing
file is left alone, and logged). Cargo reads `.cargo/config.toml` from every
ancestor of its working directory, so it applies to every checkout under
`/home/runner/_work`, whatever `CARGO_HOME` a job sets.

No `CARGO_*` or `CMAKE_*` variable is set, on purpose: `Swatinem/rust-cache`
hashes every variable starting `CARGO`, `CC`, `CFLAGS`, `CXX`, `CMAKE` or
`RUST` into its cache key
([`src/config.ts`](https://github.com/Swatinem/rust-cache/blob/c8037a86dde8214a8310e9f54a8fc61ab362aa31/src/config.ts#L111)),
so a `CARGO_BUILD_JOBS` (as the first version set) gave Fargate jobs their own
key, and they never hit the cache an EC2 job saved. Its hash of
`.cargo/config.toml` files looks only inside the workspace, so the home one
doesn't change the key. `IDLE_SECONDS` is passed on too, when the launcher has
it (a test).

**The idle exit.** `image/ci-runner-idle-exit` runs its arguments in their own
session, copying their output to a file, and stops them if that output has no
`Running job` line after `IDLE_SECONDS` (default 900). A stop is a TERM to every
process in the session (`pkill -s`), then a KILL after `IDLE_GRACE_SECONDS`
(default 30, as `docker stop -t 30` gives an EC2 runner). The session matters:
`run-helper.sh` and `Runner.Listener` run in their own process group, so a TERM
to `run.sh`'s group alone misses them and the task never stops (seen live).
With the whole session signalled, the runner exits at once, status 143. It passes a TERM or INT on (a `StopTask`), and exits with the
runner's status, so the essential container exits and the task stops. The
image sets no `ENTRYPOINT`, so EC2's host script, which runs `./run.sh` with
its own idle exit, is unchanged; only the task definitions use the wrapper.
`image/smoke.sh` checks it with fake runners and a 2 s timeout. For a test,
`IDLE_SECONDS` can be set per task in a container override, as in the
runbook's "Run a task by hand".

**The hook.** `fargate/hook.js` tells a job that asks for a container what to
change: add `ci-services` for `services:`, and use `ci-spot` or
`ci-ondemand` for `container:` and Docker actions. It is a
GitHub container hook: with `ACTIONS_RUNNER_CONTAINER_HOOKS` set, the runner
calls it in place of Docker, and only for a job that asks for a container. What
the runner sends, read in its source at 2.339.1 (`ContainerHookManager.cs` and its
callers; 2.339.0 is the same):

| Command | When | The hook |
|---|---|---|
| `prepare_job` | before the first step of a job with `services:` or `container:` | refuses |
| `run_container_step` | a Docker action's own step, and its `pre` and `post` | refuses |
| `run_script_step` | a step of a `container:` job; one with `if: always()` runs though the job was refused | refuses |
| `cleanup_job` | at the end of a job that had a `prepare_job` | succeeds, silently |

To refuse, it prints `::error::<message>`, which the runner puts on the job's page as
it does for a step, and exits 1, which fails the step. The runner adds two errors of
its own: the exit code, and `Executing the custom container implementation failed`.

The build puts the file into the two task definitions, as the variable
`CI_RUNNER_HOOK`, and the start command writes it to
`/home/runner/ci-runner-hook.js`. So a branch's deploy can prove a change to it,
and EC2, which runs the same image, doesn't get it. The text isn't in the command
line, where a step's `pkill -f node` would match it and stop the task's first
process. If the file can't be written, the task's log says so and the runner starts
without the hook. A `RunTask` that overrides the command, as the launcher's and
the runbook's do, keeps the hook. A service job's task has its own definition and
hook (see "Resuming it in the task").

**The budgets.** `FargateSpotVcpuCap` (default 112) and `FargateVcpuCap`
(default 8) budget the two capacities, both architectures together, as the
EC2 budgets do. The Spot defaults are sized for 8 pull requests at once (see
"The Spot budgets" in [runbook.md](runbook.md#measured-numbers)). The launcher lists the cluster's tasks not yet `STOPPED`:
those whose desired status is `RUNNING` (provisioning, pending or running),
and those told to stop (desired `STOPPED`) whose last status isn't `STOPPED`
yet, since a deprovisioning task still holds its vCPUs. It sums their
`ci-runner:vcpus` on the job's capacity (`ci-runner:capacity`). A task with no
vCPU tag counts as 4. EC2 instances and tasks never count towards each
other's budgets.

**A task's lifecycle** is an instance's: the sweeper stops it 2 hours after
launch and keeps its runner's registration while it lives, and the notifier
reports a Fargate Spot reclaim (below).

## A service job

A job on a Fargate capacity that carries `ci-services` runs in one task with its
service containers beside the runner, and reaches them on `localhost`
([ADR-0002-001](adr/0002-001-services-run-as-sidecars-on-fargate.md),
[ADR-0002-002](adr/0002-002-patched-runner-accepts-service-jobs.md)). ECS fixes a
task's containers when it starts, but GitHub gives a job's services only to the
runner that accepts the job. So the launcher accepts the job itself, with the
patched runner (below), makes a task for it, and hands the job over: the
**handoff**. On an EC2 capacity the label changes nothing.

**The service module**, `functions/services.js`, holds all of it, behind one
call. The launcher makes it after its ordinary checks and after it mints the
runner's registration:

```js
createServices({ catalog, ec2, s3, cloudformation, jobSecret, ecs, env, now, sleep, tmp })
  -> launchServiceJob({ repo, name, runnerId, jitConfig, arch, capacity, other, request, readJob, readWorkflow, queued, remaining, retrying })
  -> { handoff, why, unreported, unstopped, task, version, volumeCleanupPending, attempt, volumeSaveSkipped } | { failure, unassigned }
```

- `name`, `runnerId` and `jitConfig` are the registration; `request` is the
  ordinary `RunTask` without a task definition and a command; `readJob(ms)` reads
  the job from GitHub within that time; `remaining` gives the milliseconds the launcher has left.
- `arch` is the job's architecture, `x64` or `arm64` ("The job's architecture", below).
- `capacity` is the job's capacity label, and `other` the other Fargate one, if the
  job's vCPUs fit that one's whole budget. `retrying` is told of each new attempt after
  a lack of capacity, for the log.
- `handoff` is the answer for a job GitHub gave to this runner, whatever became of
  it: `taken over`, `cancelled`, `failed` or `not seen` (below), with `why` for the
  last two. `task` is the task's ARN, if one was started, and `version` the
  patched runner's. GitHub never queues such a job again, so the message is never
  retried; a job that failed has already been failed on GitHub, with `why` as the
  message on the job, or has `unreported: true`.
- `failure` is the reason a job was not accepted, which GitHub still has queued:
  the launcher unregisters the runner and retries the message, as for any job.
  `unassigned` marks a job GitHub gave to no runner in 180 s, one held behind a
  concurrency group, or whose runner took another job (a swap, ADR-0004): the
  launcher unregisters the runner and tries again at the next check, 5 minutes on,
  without spending one of the message's 5 receives. That other job is failed: with
  a message that asks for a job label, unless it is refused for its services.
  When the 180 s end, the patched runner is stopped before GitHub is asked for the
  last time, so that this job can't be given to it unseen: one that GitHub shows
  with the runner's id, whatever its status, is carried on with, or is a `failed`
  or `cancelled` handoff. If GitHub can't be read then, `failure` says so, and the
  message is retried.

What it does, in order:

1. Reads which version the job gets, for each service job: the one `live` names,
   or for a job of the canary repo (the parameter `CanaryRepo`) the one
   `candidate` names, if there is one. The job and its task keep that version,
   whatever the pointers say by then. A candidate that can't be read fails the
   launch, which is retried: on the live version its proof would prove nothing.
   Then it fetches the version's `launcher.tar.gz`, unless this copy of the
   launcher has it unpacked already, and removes the versions that the pointers,
   as this copy last read them, no longer name. For an `arm64` job it also looks whether
   the version has an `arm64` archive. One that can't be looked for fails the launch too.
2. Starts the patched runner in a private folder under `/tmp`, removed when the
   call ends, with an environment of `PATH`, `HOME`, `TMPDIR`, `CI_HANDOFF_DIR`,
   `CI_TASK_ARCH`, `CI_WORKSPACE_VERSION` and one .NET setting, without AWS credentials.
3. Reads the listener's report. `refusal()` passes on any error the
   listener reports or checks the evaluated services. It refuses unsupported
   or unknown service settings by name, without their values. It also keeps
   CloudFormation's `{{resolve:...}}` out of the template,
   which would be resolved with the launcher's rights, so nothing a job declares
   may reach the template without passing it: ids, images, ports, the names of
   the variables under `env:`, `options:`, `command:`, `entrypoint:` and `volumes:`.
   GitHub takes `${{ github.token }}` in all of these, and the template would show it,
   so a job with that token in one of them is refused. The launcher finds the token in
   the assignment (`job`, below). No other secret can get there: GitHub takes the
   `secrets` context only under `env:` and `credentials:`, and drops a job's output
   that holds a secret.
   For a v2 marker handoff the launcher also verifies the assignment and selects
   any restore before it builds the stack. `queued` carries the signed
   delivery's evidence and `readWorkflow` reads the repository and run
   attempt. See [private workspace disks](#private-workspace-disks).
4. Creates the **job stack** and waits for it, about 10 s. A
   [volume marker](#private-workspace-disks) alone makes a runner-only task.
5. Writes the job's secret (below). The runner's entry holds the assignment, the
   runner's configuration, and a link to the task's archive, signed for 15 minutes.
6. Checks that GitHub still has the job in progress on this runner, then calls
   `RunTask`. A job cancelled by then gets no task. If ECS has no capacity, it does
   this step again for up to 5 minutes ("Waiting for capacity", below).
7. Looks at the task and the job every 3 s until a step has started on this
   runner. Until then the patched runner keeps renewing the job. It is told to
   release its session once ECS has a machine for the task, and, if a service has a
   health check, when they are
   all healthy (below). A task that ends first (a wrong image name) fails the job
   with ECS's reason, and names each service that failed ("Why a
   service job didn't start", below). For a service that can't be started,
   ECS quotes the settings, so the message names those it sets and keeps only the
   system's error, such as `permission denied`. In any other reason or error that ECS or
   CloudFormation gives, `withoutValues()` puts the setting's name, as
   `[command of cache]`, in place of a declared `command`, `entrypoint`, `options` or
   `volumes` value that it quotes. A `CannotPullContainerError` stays whole, on
   purpose: it quotes the image alone, which may hold the same word. A value that may
   be a word of AWS's own, such as `a` or `start`, is only replaced in quotes, in
   brackets or after a colon. A task told to stop but still running, as in a Spot
   reclaim's 2-minute warning, has not ended.
8. Stops the task (`StopTask`) of a job that failed or was cancelled before its
   first step: its services, or its wait for them, would go on. If it can't, the
   job's log line says why in `unstopped`, and the sweeper stops the task 2 hours
   after its start.

**The job's architecture.** The launcher and its patched runner are `x64`, and the task has
the job's own. `ARCHES` in `functions/services.js` holds what differs: ECS's name for it,
and the task's archive, `task.tar.gz` or `task-arm64.tar.gz`. The patched runner is told
it in `CI_TASK_ARCH`, for a service's `env:` that reads `runner.arch`. The images aren't
chosen here: ECS takes from each the version for the task's architecture, and the
launcher never asks a registry. All else is one path, so both architectures share a
capacity's budget and waiting line, and the wait for capacity.

- **A version with no `arm64` archive**, as after a rollback to one made before there was
  any, still runs `x64` jobs. An `arm64` one is accepted and then failed, with a message
  that says not to change the workflow. The launcher looks for the archive with a `HEAD`,
  which its `s3:GetObject` and `s3:ListBucket` cover, before the job is accepted, so a
  look that fails costs only a retry.
- **An image with no `arm64` version**, as measured in
  [#95](https://github.com/zeroae/ci-runner/issues/95#issuecomment-8057867665):

  | The image | What ECS shows | The message |
  |---|---|---|
  | published for a list of architectures without `arm64` | `does not contain descriptor matching platform` as the task's reason, with neither the image nor the container: the kind `platform` in `KINDS` | names the image if the job has one service or a container shows the reason, else lists every service. An `imageDigest` clears none: ECS shows one of this image too, that of its list (seen live on 2026-12-27) |
  | built for `x64` only, with no list | the service ends with exit code 255, which any program may; its log says `exec format error`, and the launcher may not read that | gives the exit code, and says that the image may have no `arm64` version (`exitOf()`), unless ECS gives a reason or had shown the service as healthy. Nor is it said of code 0, or of 137 and 143, a signal's: that program ran, or ECS stopped it |

  The second fails the job only if the service has a health check. Else the job starts
  without its service. On `x64` no message speaks of `arm64`, and AWS's words stay as they are.

**Waiting for capacity.** Fargate, Spot above all, may have no capacity for a while.
GitHub never queues an accepted job again, so the launcher waits it out.

- `lackOf()` and `kindOf()` tell a lack of capacity from every other reason. ECS says it in one of two
  ways: `RunTask` answers `Capacity is unavailable at this time`, or ECS stops the
  task before it ever had a machine, for that reason or as `SpotInterruption`, which
  [AWS gives](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/spot-interruption-errors.html)
  for no Spot capacity as well as for a reclaim. The task may also say only
  `Task failed to start`, and one of its containers the reason. Any other reason fails the job at
  once: a wrong image, or one the launcher doesn't know, as ECS gave it. The account's own vCPU limit does
  too, and the message says that it is the account's.
- A new attempt starts 15 s after the last one ended, and none later than 5 minutes
  after the first. One made by then may still get its capacity until 60 s after its
  own start. After that the job fails with a message that names the
  capacity, says how often and for how long it was asked for, and names `other` if there
  is one. If something else ended the wait, such as throttling or the launcher's time,
  the message adds what went wrong last. The launcher never moves a job itself.
- **Never two tasks.** Each attempt has a client token of its own, `<stamp>-<job
  id>-<n>`; ECS answers a token it knows with what it did the first time, a refusal
  too. After a timeout, a 5xx, a `ConflictException` or a request that was cut off, there may be a
  task, so the launcher sends the same request with the same token, until ECS says.
  Throttling is a clear no: the request is sent again the same way, but not later than 5
  minutes after the first one. Only a repeat after an uncertain answer may be, since it is no
  new attempt. If ECS never says, the job
  fails, and the launcher looks for the task by its `startedBy`, the job stack's name,
  and stops it, or logs in `unstopped` that it found none. The client for this has
  the SDK's own retries off: they keep the token, but their last answer could
  hide that an earlier one was lost.
- A new attempt waits until `DescribeTasks` shows the earlier task as `STOPPED`, which
  ECS documents as its end. In `DEPROVISIONING` its network is still taken down. While ECS can't be read, there is no
  new attempt.
- Before each attempt the job is read from GitHub again. The secret is written once, for
  all attempts: its link is signed for 15 minutes, as long as the launcher can run, so its
  time can't run out while the launcher waits for a task. The link also ends with the
  temporary credentials that sign it. The SDK takes those from the launcher's environment,
  which nothing is known to change during a run, so signing it again later would not make
  it last longer.
- A read of the job that fails costs only time: there is no new attempt without a good one,
  but the launcher goes on reading until the 5 minutes end. Before the first attempt, 10
  failed reads fail the job.
- `hadMachine()` tells when ECS has a machine: the task's network interface is
  `ATTACHED`, `pullStartedAt` is set, the task is
  `ACTIVATING` or `RUNNING`, or one of its containers has run, or could not be pulled,
  created or started. While Fargate pulls the images, only the interface tells: it shows
  `pullStartedAt` and `connectivity` once the pull is over (seen live on 2026-12-27, for a
  pull that took over a minute). AWS lists the interface's states but doesn't define them. Any other reason of a container doesn't say it, nor does `PENDING`
  alone. The notifier has a copy. Only then may the patched runner release its session, so until then GitHub
  can tell it of a cancellation, which ends the wait at once.
- All attempts share one job stack and one version of the patched runner.

**The launcher's 900 s**, the most Lambda allows, for a service job:

| Part | Allowed for |
|---|---|
| The job stack and the secret | 30 s (about 10 s usual) |
| From the first attempt to the last | 300 s |
| The last attempt gets its capacity | 60 s |
| Its services become healthy | 360 s |
| Failing the job and stopping its task | 65 s |
| **Total** | 815 s |

Nothing holds the job stack to its 30 s: the launcher waits for it until 90 s before its
own end, and then fails the job. What it takes beyond them comes off the 85 s to spare,
then off the services' time, and at worst off the wait for capacity.

The other 85 s are for reading which version the job gets, and fetching it if this copy
of the launcher doesn't have it, 30 s at most for each read; for GitHub to hand the job
over, which takes seconds; and for an uncertain answer to the last attempt, 60 s at most.
A hand-over at its worst takes 210 s (180 s until the launcher stops waiting, and 30 s
more if GitHub then shows the job as given). After that and the longest wait for capacity,
the services have about 4 minutes. Those reads are three at most, and take up to 90 s
of them if each is as slow as it may be. Each wait ends in time to leave the last 65 s, in
which every call is cut off after 5 s, and those for the waiting line, the launcher's last,
after 3 s. The tests hang each part in turn, and at least 5 s are left.

**Health checks.** `healthOf()` reads a service's `options:`, and `refusal()` passes on
what it can't do. `wordsOf()` splits the string as EC2 does, where GitHub's runner
hands it to .NET in one string of arguments: checked on 2026-12-25 against .NET
8.0.428 on Linux, with the same words for 4,017 strings, most of them random. A
service with a `--health-cmd` gets an ECS `HealthCheck`, with Docker's defaults
written out because ECS's differ, and the runner's container `DependsOn` it being
`HEALTHY`. Until then the runner doesn't start, so nothing in the task can report a
service that never gets there. The launcher does, from what `DescribeTasks` shows:

- A service that is `UNHEALTHY` before the job's first step fails the job. ECS does
  nothing about one, and starts the runner if it recovers.
- A service that stops while the runner waits makes ECS end the task, with only
  `Task failed to start`. By then every container is shown as stopped, and nothing
  says which was first. A service that ECS stops may end with any exit code, so an
  error points to none. Only one that was healthy and ended by a signal (137 or 143)
  is ruled out; the message names the service that is left, or says "one of the
  services" if several are, each with its exit code.
- One that isn't healthy 6 minutes after ECS had a machine for the task fails the job
  too, or 65 s before the launcher's time runs out, if that is sooner ("The launcher's
  900 s", above).
  ECS sets no limit here, because `startTimeout` is left unset: the most AWS documents
  for it, 120 s, would cut a start period of 300 s short. Pulling the images counts
  towards the 6 minutes.

While the services become healthy the patched runner keeps its session open, because
GitHub sends a cancellation only to an open session, and the task's runner opens its
own only after that. ECS shows a service's health up to 10 s late (seen on
2026-12-25), so a runner's container that is `RUNNING` also counts as all healthy. If
the task's runner still finds the session taken, it tries again 30 s later.

**Why a service job didn't start.** `failureOf()` tells how one service failed, from its
container in `DescribeTasks`, and `endOf()` why the task ended. `KINDS` is the one place
that tells AWS's reasons apart by their words. The message begins with what happened to
the job. Each service that ran and failed then has a line, which ends with a link to its
log stream, made of the region, the log group and the stream only.

- A service whose image can't be pulled, or that can't be started, never ran, so it gets
  no link.
- Fargate gives the reason of a failed pull for the task alone (seen live on 2026-12-27).
  `withPullReason()` finds the service by the image that the reason names, in full or by its
  repository, among those without an `imageDigest`, which ECS shows of an image that was
  pulled. For an image without the task's architecture ECS shows one too, that of its list,
  so there any service's image may be it. If only the repository is named and several have
  it, or the reason names none, so that it may be about the runner's own, the message says
  "maybe" and lists the services.
  An image with no `arm64` version is never the runner's, which is published for both
  architectures, so there the message has no "maybe" ("The job's architecture", above).
  AWS tells of only one image: if another service's has no `imageDigest` either, the
  message says that other images may be wrong too, unless it lists them all already. ECS
  may just not have come to it.
  ECS tries the pull again for over a minute before it stops the task for a wrong tag.
- One without a health check that exits is left out, since it may be a one-off that
  prepares files. If ECS gives a reason, such as `OutOfMemoryError`, it is told of, with
  a word that this by itself doesn't fail the job.
- A reason about the whole task, a lack of capacity or the account's limit, is told once
  and blames no service, though ECS may give it for a container.
- If something else ended the task, such as a wrong image, a service with a health check
  that exited with an error is told of too, "maybe only because the task ended".

`messageOf()` keeps a message within 4,096 characters, where GitHub's worker cuts one off
because a longer one can't become an annotation (`_maxIssueMessageLength` in
actions/runner 2.339.1). The patched runner reports through the listener, which cuts
nothing, and GitHub documents 64 KB for an annotation, so this is the strictest limit
known. AWS's reasons lose their middle first. If names are so long that even then the
links don't fit, the message says instead where the logs are.

**Command and entry point.** `wordsOf()` splits `command:` too. `entrypoint:` stays one
word, because GitHub's runner passes it as `--entrypoint "<value>"`. ECS then
drops the image's default command, as Docker does (seen on 2026-12-25).

**Ordinary service volumes.** `volumeOf()` reads each. A named volume is a volume of the task with no
host path: new for each task and gone with it. The runner's container has them all
at `/mnt/services/<name>`, writable. Seen on Fargate on 2026-12-25, before any container
starts, whichever container mounts the volume first:

| The service's image | The volume's top directory | Files in it |
|---|---|---|
| declares the path with `VOLUME` | owner and mode of the image's directory: Redis `999:1000` 755, Postgres `70:70` 1777, Solr `8983:0` 770 | the image's |
| doesn't, even if it has files there | `0:0` 755 | none |

So a service of another user, or a step, often couldn't write there. A job with volumes
has one more container for that, `0-volumes`: it runs `chmod a+rwx` on the volumes' top
directories, but for one that an image keeps closed to other users (such as Solr's 770:
some programs insist on it), and ends, before the services that mount them start (`DependsOn`
`SUCCESS`). It has the runner's image, which the task pulls anyway, runs as root in
its container, as many services do, and gets no secret and no `env:` value. A service's
id can't start with a digit, so none can have its name. It isn't in `SERVICE_LAYOUT`, and
no health is expected of it. A service may close its volume again, as Postgres does,
which insists on mode 700. ECS takes 10 containers in a task, so `refusal()` lets a job
have 9 services, or 8 if one has volumes.

If it fails, the launcher fails the job as soon as `DescribeTasks` shows it: ECS never
starts the services that wait for it, but was seen on 2026-12-25 to keep the task
for a minute, until another service that ran on had ended. If GitHub can't be read then,
the job is failed when the launcher's time to watch ends, not left as `not seen`.

**A cancelled job** is reported to GitHub by whichever runner has the session: the
patched runner until it releases the session in step 7, the task's own after. If the patched runner reported
it just as the task started, the task's runner finds the job gone and exits.

**The job stack** is `${stack}-job-<stamp>-<job id>`: the runner's name with
`-job` after the main stack's. Its secret and its task definition's family have
the same name, and the task's `startedBy` too. Its tags are five of the task's, as
`STACK_TAGS` lists them: `ci-runner:stack`, `ci-runner:runner`, `ci-runner:repo`,
`ci-runner:job-id` and `ci-runner:run-id`. A stack and its task have the same
`ci-runner:runner`, which no other launch has.

- `Secret` is created empty and written after, so nothing secret is in the
  template, which anyone who can read the stack can read. It is a JSON object with
  one entry for the runner, `runner`, and one for each value under a sidecar's
  `env:`, `<service id>.<variable>`. Each container's `Secrets` name its own
  entries only (`<secret's ARN>:<entry>::`), so ECS gives a service neither
  another's values nor the runner's entry. That entry holds the assignment, so
  the job's secrets and its `env:` definitions too: whoever may read it reads them
  all. The launcher writes a value nowhere else but in the patched runner's
  private folder. Without a volume marker, the runner logs the assignment
  with plain values visible and secrets masked as `***` (see `RunnerTaskLogGroup`).
  What a service itself prints goes to its own log stream, unmasked.
  The whole secret holds at most 65,536 bytes; a job over that is failed with a
  message that says how much of it is `env:`. So is one whose template is over the
  51,200 bytes a call may carry, or whose task definition is over ECS's 65,536. The
  second comes first with many variables: measured on 2026-12-25, ECS counts 262
  bytes for one with a name of 20 characters, so a task has room for about 240.
- `TaskDefinition` has the runner's container, `runner`, and one container per
  actual service, named after its id, with `0-volumes` before them if one has volumes (above).
  `runner` is essential and the services are not: a
  service that stops doesn't stop the job, and the task ends with the runner.
  Everything logs to the Fargate runners' log group, a service in the stream
  `runner/<service id>/<task id>`. Only `runner` has `CI_RUNNER_VERSION`, the patched
  runner's version, which every step inherits. A service gets `GITHUB_ACTIONS=true`, and
  `CI=true` unless its `env:` sets `CI`, as GitHub's runner does on EC2.
- A stack that fails is left as it is (`OnFailure: DO_NOTHING`): only the sweeper
  deletes job stacks.

**The task** has the tags, size, network, ephemeral storage and environment
of an ordinary one. A workspace disk is extra. The budgets, the sweeper
and the reclaim report find the task the same way.
Its `runner` container's first process is a short script (`START`) that caps
cargo's jobs through the image's wrapper, downloads and unpacks the task's archive over
the image's own runner, and turns into `start.py`. The secret is only ever in that
process's environment, and `start.py` drops it, so a step finds it in no process.
That is why the wrapper doesn't stay around, and why the task has no init process,
as an ordinary one has: either would keep the secret where a step can read it.

Measured live on 2026-12-24, on `ci-fargate-spot` with 2 vCPUs: 48 to 77 s from
queued to the first step in 4 service jobs, against 24 to 30 s in 3 ordinary ones.
In those service jobs a step found neither the secret nor the signed link in any
process's environment or command line.

**Permissions.** The launcher may read the runner bucket, and list it: without that
S3 answers *access denied*, not *not found*, for a candidate that isn't there. It may
create and read stacks named `${stack}-job-*`; have CloudFormation, and only it
(`aws:CalledViaLast`), create the secret and register the task definition of that name;
write that secret, but not read it; run that task definition in the stack's cluster; and
stop the cluster's tasks (`ecs:StopTask`), by the same grant as the sweeper's. It may delete
none of them. Only the execution role reads the secrets.

**Its log** has one line per accepted job, `{repo, job_id, handoff, why,
unreported, unstopped, task, version}`. A failure to finish catalog
cleanup adds `volumeCleanupPending: true`. If a verified writer must
start cold without save authority, the line also carries the numeric
IDs in `attempt` and a [fixed reason in `volumeSaveSkipped`](runbook.md#diagnose-a-missing-volume-save).
Explicit readers and ineligible jobs omit both fields.

| `handoff` | Meaning |
|---|---|
| `taken over` | a step started in the task |
| `cancelled` | GitHub ended the job as cancelled before the launcher saw a step start |
| `failed` | lost before its first step, for the reason in `why`. With `unreported`, the reason may not be on the job in GitHub, which fails one still in progress about 10 minutes later. |
| `not seen` | no step had started 65 s before the launcher's time ran out. The job is left to its task, which can take it over for about 10 minutes more |

The ordinary `launched` line follows `taken over` and `not seen`. The runbook's
"Read the logs" has the query that counts them.

Each new attempt after a lack of capacity has a line of its own, `{repo, job_id,
no_capacity, reason, attempt, waited_s}`: the capacity's label, ECS's reason (without
the values of the services' settings), the number of the attempt that starts now, and
the seconds since the first. It has no `handoff`, so a job still has one line with that.
The runbook has the query that counts the shortages.

## Reporting a Spot reclaim: the notifier

`functions/notifier.js` runs on two rules:

- `${stack}-notifier`: every **EC2 Spot Instance Interruption Warning** in
  the region (an event pattern can't match on tags);
- `${stack}-notifier-tasks`: every **ECS Task State Change** of the stack's
  cluster with `stopCode: SpotInterruption`. A reclaimed task's changes all
  carry it, from the warning (desired `STOPPED`, still `RUNNING`, about 2
  minutes before the stop) to `STOPPED`. The notifier reads the tags with
  `DescribeTasks`, which still returns them after the stop: measured live on
  2026-11-14, a task's tags stayed readable from `StopTask` through
  `STOPPED` and minutes after, while `ListTagsForResource` refused the task
  (`The specified task is stopped`) from the moment it was told to stop.
  So every change can be read, and the check-run lookup keeps it to one
  report per job (aws-emulator, unlike AWS, drops the tags at the stop).

For each event it:

1. Describes the instance, or the task (`DescribeTasks` with its tags; the
   event carries none), and ignores it (logged) unless it carries
   `ci-runner:stack=<stack>`, `ci-runner:head-sha`, `ci-runner:job-id` and a
   `ci-runner:repo` in `GITHUB_ORG`: the launcher's tags. An instance from
   `make hand-launch` or a task run by hand has no job tags and is ignored,
   as is a task whose tags are gone. A task that never had a machine (`hadMachine()`, as in
   the launcher) is ignored too:
   ECS stops one with the same `SpotInterruption` when it has no Spot capacity for it
   ("Waiting for capacity", above).
2. Signs an App JWT, finds the repo's installation
   (`GET /repos/{repo}/installation`) and gets its token.
3. Reads the job from GitHub (`GET /repos/{repo}/actions/jobs/{job_id}`), the
   job the tags name: the one the machine was launched for, the only one its
   runner can take (ADR-0004). It **reports only a job the machine's CI
   runner is running**: `status` `in_progress` and `runner_name` equal to the
   machine's `ci-runner:runner` tag. Otherwise it logs `ignored <id>: its runner
   is not running job <id> (...)` and posts nothing: the job is `queued`, or
   `completed`, or another CI runner runs it. The usual case is an idle CI
   runner: its job was cancelled, or another launch's runner for the same job
   (a relaunch, #51) took it.
4. Takes the job's real name from that job, falling back to the tag: a tag is
   cut at 256 characters, and a task's has `_` for brackets and commas. The
   webhook's word (step 8) carries GitHub's name too, so the two meet.
5. Skips the job if the commit already has its reclaim check run (same name,
   `external_id` the job id, the title below or the survived title), so a task's
   later changes and a repeated event report nothing more.
6. Creates a check run on the head sha: name `ci-runner / <job name>` (or
   `job <id>` with no name), `completed`, conclusion `failure`, title
   `Spot capacity reclaimed: re-run this job`, a summary naming the job and
   the instance or task, linking the run, and telling a person to re-run a
   failed job or, for a job GitHub keeps in progress, to force-cancel the run
   first (its command, with the run's id, and the warning that it ends every
   job still running in the run; see "Read a lost job" in `docs/runbook.md`), and
   `details_url` the job's page. The title must not change: steps 5 and 8 find
   a report by it.
   An EC2 reclaim and a Fargate one give the same check run, but for the
   summary's machine.
7. Reads the job once more after posting: a job that finished with `success`
   while this ran is cleared as in step 8.
8. **Clears a report the job survived.** AWS warns 2 minutes before it takes
   the machine, and a job can finish inside that. A job that finishes with
   `success` was not lost, so its reclaim check run changes to `neutral`,
   titled `The job finished despite the Spot reclaim warning`, and the notifier
   logs `survived: <repo> <job name>`. Three paths clear a report:
   - **the webhook's word** (above): the notifier gets the token (the event
     carries the installation id), lists the commit's check runs named `ci-runner
     / <job name>`, and clears each reclaim `failure` whose `details_url` is
     under the job's run. That takes in the report of an earlier attempt of the
     job: a re-run's job has a new id, but the same run. With none to clear it
     logs `nothing to clear` and changes nothing;
   - **a retry or a later change** of a reclaim event that finds its own
     standing `failure` (step 5) for a job that has since finished with
     `success`;
   - **step 7**, for the word that came before the report existed.

   A job that ends with any other conclusion keeps the `failure`. If the
   webhook's invoke of the notifier fails, the delivery fails (`502`): redeliver
   it from the App's advanced settings, or the retry and later-change paths
   clear the report.

A GitHub failure fails the invocation, and EventBridge's async invoke retries
it. Two events handled at the same moment can still report twice.

The launcher, notifier, sweeper and `volume-github.js` each carry a copy of
`appJwt()` and `gh()`, because bundling a shared module costs more template
bytes than the copies. `patched-runner/github.js` also shares the API URL,
`b64u()` and `appJwt()`. `test/conventions.test.js` checks all copies.

Its role allows `GetSecretValue` on the secret, `ec2:DescribeInstances`, and
`ecs:DescribeTasks` only on the cluster's tasks.

## The runner image in ECR

Fargate lazy-loads an image only from private ECR, through a SOCI index
(ADR-0002), so `image.yml` pushes the image to the stack's own ECR repo as
well as to GHCR. EC2 runners keep pulling `ghcr.io/zeroae/ci-runner:latest`:
an instance has no instance profile, so it can't pull from private ECR.

- **`ImageRepository`**, named after the stack (`ci-runner`). Its lifecycle
  rule keeps the last 4 **tagged** images. Each build tags one image index,
  under `:latest` and `:<date>-<sha>`, so that's the last 4 builds. The
  index's children (each architecture's image manifest and SOCI index) are
  untagged, and no rule touches them: an untagged rule could expire the
  children of an index still in use. `EmptyOnDelete` lets a stack delete
  remove it, images and all.
- **`GitHubOidcProvider`**, GitHub's OIDC provider, created only when the
  `ExistingOidcProviderArn` parameter is empty (the `CreateProvider`
  condition; the pattern is zeroae/foresight's `github-deploy-zae`). An
  account holds one provider per URL, so in an account that already has one,
  pass its ARN instead.
- **`ImagePushRole`**, `PowerUserPB-${stack}-image-push`, trusted only for
  `sts:AssumeRoleWithWebIdentity` from that provider with `aud`
  `sts.amazonaws.com` and `sub` exactly
  `repo:zeroae@11018406/ci-runner@1455021495:ref:refs/heads/main`. The repo
  uses GitHub's immutable subject, so the `sub` names the owner and repo by id
  (`gh api repos/zeroae/ci-runner/actions/oidc/customization/sub` shows the
  prefix); the name-only form `repo:zeroae/ci-runner:...` never matches. Any other branch, a pull
  request, a tag or another repo carries a different `sub`, and can't assume
  it. It allows `ecr:GetAuthorizationToken` (which has no resource-level
  permissions) and, on the repo only, the layer upload calls, `PutImage`,
  `BatchGetImage` and `GetDownloadUrlForLayer`.

The outputs `ImageRepositoryUri` and `ImagePushRoleArn` are the repo
variables `ECR_IMAGE` and `AWS_IMAGE_PUSH_ROLE_ARN` that `image.yml` reads.
`patched-runner.yml` assumes the same role, for the runner bucket (see "The weekly
update" under "The patched runner"), and reads the output `RunnerBucketName` as the
variable `RUNNER_BUCKET`.
There is nothing to rotate: the push uses a short-lived OIDC token, and no
AWS key or GitHub token is stored anywhere.

`image.yml`'s `soci` job, on every branch:

1. downloads each architecture's build as an OCI layout and merges both into
   one OCI image index, each manifest with the platform its config names;
2. runs `soci convert --standalone --all-platforms` (the `soci` CLI from
   awslabs/soci-snapshotter, release `SOCI_VERSION`, sha256-checked). It
   needs no containerd. The result is a SOCI-enabled image (SOCI index
   manifest v2): an index holding both image manifests and a SOCI index
   (`artifactType: application/vnd.amazon.soci.index.v2+json`) for each, and
   the job fails unless both are there;
3. pushes it with `skopeo copy --all --preserve-digests` to a local
   `registry:3` service and reads it back, so a branch exercises the push.

On `main`, with both variables set, it then assumes the push role and
pushes the same index to ECR under `:<date>-<sha>` and `:latest`. Without
the variables (before the stack has the repo) those two steps are skipped
and the GHCR publish is unaffected.

### Image changes land on `main` first

`image.yml` publishes, to GHCR and to ECR, only from `main`, and the push
role trusts only `main`, so a change under `image/` reaches no runner until
it is on `main`. Make an `image/` change its own commit, and land it on
`main` before anything that needs it live. An integration branch that
carries such commits (cherry-picked to `main`, then merged back) lands with
a merge commit: a rebase would re-resolve every one of those conflicts.

## The patched runner

`patched-runner/` builds GitHub's runner with a patch of ours, so that a job
can be accepted in one place and run in a task that starts later
([ADR-0002-002](adr/0002-002-patched-runner-accepts-service-jobs.md)). The
launcher uses it for service jobs (see "A service job"). The runbook's "Publish,
prove or roll back the patched runner" has the commands.

- **`listener.patch`** changes the listener (`Handoff.cs`, `Runner.cs` and
  `JobDispatcher.cs`) and the worker (`Worker.cs`). For workspace protocol
  v2 the worker suppresses its assignment trace and uses a generic error
  if it cannot read the assignment. `HandoffL0.cs` and `WorkerL0.cs` run
  inside GitHub's suite.
- **`start.py`**, **`hook.js`** and **`save.js`** run in the task (below).
- **`build.sh`** makes a version, of GitHub's newest full release or of one it is
  given. It asks GitHub for the release's commit and the SHA-256 of its x64 and arm64
  archives, and checks them all. A machine of either architecture builds both. It also says whether `main` has newer ones of the files that decide
  a version. **`publish.sh`** publishes a version, which moves no pointer,
  and moves the pointers.
- **`prove.js`** proves a version, **`update.js`** decides what the weekly
  update does, and **`report.js`** what the issue about a failed one says (all
  below). **`github.js`** holds their calls to GitHub.
- **`.github/workflows/patched-runner.yml`** runs the update on `main`. On a pull
  request that touches `patched-runner/` or the workflow, it runs the scripts'
  tests and GitHub's suite, and builds, all on a native machine of each architecture. For the other files it watches (the
  Makefile, the S3 emulator's), it runs only the scripts' tests, so a GitHub
  release that our patch doesn't fit can't fail them.

**A version** serves both architectures: an archive for the launcher, which is `x64`,
one for the task on each architecture, and a record of the release they all come from.
The launcher has its own because the listener runs without the worker and is a quarter
of the size. Each architecture has its own listener, built for it. Everything in the archives
is GitHub's own build, but for our `Runner.Listener.dll`, `Runner.Worker.dll` and `handoff/`:

| Object in `RunnerBucketName` | Holds |
|---|---|
| `versions/<version>/launcher.tar.gz` (33 MB) | `bin/`: what the listener loads, 75 MB unpacked |
| `versions/<version>/task.tar.gz` (142 MB) | for a task on `x64`: the patched listener and worker, the rest of GitHub's archive and `handoff/{start.py,hook.js,save.js}` |
| `versions/<version>/task-arm64.tar.gz` (92 MB) | the same for a task on `arm64`. The versions made before service jobs could use `arm64` have none; they are published all the same, and serve `x64` |
| `versions/<version>/release.json` | the GitHub release it was built from: `{release, commit, sha256: {x64, arm64}}`, the last of GitHub's archives. `build.sh` takes this JSON in place of a release, and then builds from exactly that. It refuses a record whose `sha256` is one string: that version has no `arm64` archive, and only the commit that made it builds it again. The versions made before the weekly update have none |
| `live` | the live version's name and a newline, such as `2.339.1-0123456789ab`. Its metadata holds what the record says of it (below) |
| `candidate` | the same for the version under test. There is no such object when nothing is |
| `refused/<version>` | nothing: the mark itself says that someone rolled back from this version. `publish.sh live` writes it when a person goes to an older GitHub release or, of the same release, to a version published earlier or live before. The first move forward after a rollback writes none; a second one, to a version of the same release that was live before and isn't refused itself, marks the version it leaves |
| `record/<number>` | one entry per time a version went live, from `000001`. JSON: `{version, replaced, at, by}`, where `by` is `person` or `update`, and `replaced` is `none` for a first version. An entry that can't be written is a warning, since the version is live by then. The next change of version adds it from the pointer's metadata, and until then no old version is removed |

`launcher.tar.gz` goes up last, so a version that has it is whole, and any other is an
upload that stopped halfway: it can be neither live nor the candidate.

**Its name** is `<release>-<hash>`. The hash covers our own files that decide what
it holds (`listener.patch`, `start.py`, `hook.js`, `save.js` and `build.sh`) and nothing of
GitHub's, so two versions with the same hash differ only by the GitHub release.

`functions/unpack.js` unpacks `launcher.tar.gz` in a Lambda, whose image has no
`tar` or `gzip`. Downloading and unpacking it takes a new copy at 1,536 MiB
about 1.5 s (ten copies, 2026-12-24: 1.5 to 1.9 s) and 410 MB of memory.

**Proving a version.** `patched-runner/prove.js <version>` starts the canary
repo's proof job, waits for the run it started, and ends with status 0 and the
line `proof passed`, or with status 1 and the line `proof failed`; the reason goes
to the error output. It moves no pointer: make the version the candidate first.

That run has a job for each architecture, and both must pass. Both must finish within 20
minutes of the start, their wait for a runner included; otherwise the run is cancelled,
with both jobs, and the proof has failed. If GitHub still has one of them `queued` by
then, the reason is that it never got a runner, and names its architecture if the other
job did get one. The workflow hands that on (`runner=none`), so that the update's
issue says that the version need not be at fault: the job may have waited for the
capacity. It isn't handed on if the other job failed, since that may be the version's
fault. A version whose runner can't take a job leaves it `queued` too.

**The two jobs share the budget** of `ci-fargate` (`FargateVcpuCap`, 8 vCPUs) and its one
waiting line. Each takes 2 vCPUs, so they run at the same time if 4 are free. If only 2
are, the second waits until the first one's task has stopped. A job has 10 minutes once it
has a runner, and the one that waited has what is left of the 20.

**An old copy of the workflow**, which knows only `x64`, would pass by itself. So after a
run that passed, `prove.js` reads its jobs, and fails the proof unless one with the label
`x64` succeeded and one with `arm64`. If there is none, it says to copy the workflow again. If
there is one that was skipped or failed, which a run can pass with, it says how that one
ended. The App may read this already. Nothing tells an old copy that has both jobs and differs in something else.

`prove.js cancel` is the second step of the workflow's `prove` job, and runs unless the
proof passed. It cancels the run that the proof left, with both jobs: this run was
cancelled, or GitHub's answer to the start got lost. GitHub signals only a step's own process, and gives it 10
seconds, so the proof can't do this itself. The proof saves its run's id under
`RUNNER_TEMP`, and sends along this run's id and attempt, which the proof workflow shows
in its run's name. `cancel` finds the run by either, waits 60 s for the ordinary
cancellation, and then cancels by force. It takes less than 4 of the 5 minutes that
GitHub gives a cancelled job, and leaves the jobs of other runs alone.

Since this repo's logs are public, `prove.js` prints no link, no
name of the canary repo, and nothing that GitHub answers but the status.

The proof job, one for each architecture, is the workflow
[`patched-runner-proof.yml`](../patched-runner/patched-runner-proof.yml), which the
canary repo holds a copy of on its `main`. It is a service job on `ci-fargate`, so
that a Spot reclaim can't fail it. It passes only if:

- `CI_RUNNER_VERSION` is the version under test;
- `runner.arch` and `uname -m` are both of the job's own architecture;
- its service, a Postgres with a health check, takes a connection as soon as the steps
  start. Nothing tries again, so a job that didn't wait for its services can fail;
- the password from the canary repo's secret `POSTGRES_PASSWORD`, which the service got
  through `env:`, is taken for a query, and a wrong one is refused. The step connects to
  the task's own address, because the image asks for no password on `localhost`.

Without the secret, Postgres would stop before any step ran, and the job would only say
that a service stopped. So the service then gets a stand-in for the password, and a step
says that the secret is missing. The proof runs through the live launcher, on purpose: a
patch that needs a newer launcher fails until that launcher is deployed.

The workflow `patched-runner.yml` runs it, in an update or by hand, from the GitHub
environment `runner-proof`, which admits only `main`. The environment holds a
GitHub App's id and key (`PROOF_APP_ID`, `PROOF_APP_PRIVATE_KEY`) and the canary
repo's name (`PROOF_CANARY_REPO`). The App may only read and write Actions, in the
canary repo alone, and read the org's self-hosted runners, for the date below.
`patched-runner/proof-app.js` creates it with the owner, fills the environment, and
leaves no other copy of its key (see "Create the proof's App" in the runbook). This
repo's own token can't start a job in another repo, and the `ci-runner` App would need
that right in every repo it serves.

**The weekly update.** `patched-runner.yml` runs it on `main`: each Monday, when a
change under `patched-runner/` reaches `main`, and by hand. Each step is a job of
its own, so a job's result says which step failed, and only the jobs that need a
credential hold it:

| Job | Does | Credential |
|---|---|---|
| `find` | finds the release, and names the version it makes with our files | none |
| `decide` | stops the run if `main` has newer files of ours. Else looks at the bucket: the version is live or refused (nothing more happens, but a candidate that still names it is cleared), published but not live (it is proved again), or new | publishing role |
| `patch` | applies the patch | none |
| `test` | the scripts' tests, and GitHub's suite with ours in it, on a native machine of each architecture. It passes only if both do. Like `patch` and `build`, it is skipped for a version that is published already, by hand too | none |
| `build` | builds the version, for both architectures | none |
| `publish` | uploads it, unless an earlier run did, and makes it the candidate | publishing role |
| `prove` | runs `prove.js`, and `prove.js cancel` unless that passed | the proof's App |
| `live` | puts it live, only after a passed proof, and only if `main` still has the same files of ours and no newer GitHub release is live, unless a person named this one | publishing role |
| `tidy` | clears the candidate, whatever became of the update, and removes old versions if a new one went live. If it fails, the update stands | publishing role |
| `current` | unless all is well, and after a named release went live: reads which version is live now | publishing role |
| `deadline` | asks GitHub when that version stops getting jobs | the proof's App |
| `report` | opens, changes or closes the issue (below) | this workflow's token, which may write issues |

`update.js` makes the decisions, one command per job, and its header lists them.
Its tests run the jobs in order on fakes, and on the real `publish.sh` with
aws-emulator. The runs on `main` take turns, in one concurrency group: there is one
candidate. `image.yml` is a workflow of its own, so neither can stop the other.

**An older commit's run puts no older patch live.** A run can be started again, or two
changes can take their turns in the wrong order. So `decide` and `live` compare the
files that decide a version's hash with those at `main`'s head, and nothing else, since
another merge changes no version. If they differ, the run stops without a failure:
nothing goes live, `tidy` clears its candidate, and the issue stays as it is. The change
to those files has a run of its own. `report` compares them too (below). What the run
published before `main` moved stays, and nobody uses it.

**An old run puts no older GitHub release live.** "Re-run failed jobs" can run only the
`live` of an old run, with its old proof, after a later run put a newer release live. So
`live` compares the two releases first, and stops the run in the same way. A release that
a person named may be older.

The publishing role is `ImagePushRole` (see "The runner image in ECR"). On the
runner bucket it may list, read the pointers and the record, write versions,
pointers and record entries, and delete versions and the candidate. It can't delete
the live pointer, and can't write or remove a refused mark. It doesn't trust a job
in an environment, whose OIDC token has another `sub`, so `prove` and `deadline` can't
publish and the other jobs can't reach the App's key.

**The issue.** `report` runs whatever became of the other jobs, and reads only
their results and outputs, whether the run is run again, and whether `main` has newer
files of ours. There is one issue, open while the patched runner is not up to date:

- It opens, with `needs-triage`, when a step fails, crashes, runs out of time or is
  cancelled, and when GitHub's newest release makes a refused version. A later
  failure rewrites it. It closes when a run puts a version of GitHub's newest release
  live, or finds it live.
- From a run's second attempt on (`GITHUB_RUN_ATTEMPT`), the issue stays as it is however
  the run ended. GitHub lets a run's failed jobs be run again for 30 days, and the other
  jobs keep their first results, which may no longer hold: someone may have rolled back
  since, or a later run may have opened the issue. The first attempt reported, and an
  update started afresh says how things are now.
- When `main` has newer files of ours by then, the issue stays as it is however the run
  ended, also if a person named its release: the change to those files has a run of its
  own, which reports. If that can't be told, the run is reported as any other.
- An update to a release that someone named, and that is older than GitHub's newest,
  says nothing of the newest when it finds that version live or refused. The issue then
  stays as it is, as it does after a proof by hand and after a run that stopped because
  a newer release is live. When that older version goes live,
  an open issue stays open and gives the new live version and its date; none is opened.
- A run that fails, or finds its version refused, leaves the issue as it is when its own
  version or a newer release is live, unless a person named its release. So a run that
  loses its `live` after the pointer moved opens nothing: it is red, and its version is
  live. A newer release can be live when someone put it there during the run, or when
  GitHub withdrew it since.
- When GitHub's list of releases can't be read, nobody knows whether a release that
  someone named is the newest. A refused version is still reported then, and no issue is
  closed. The next weekly run that finds all well closes it.
- A `tidy` that fails after a version went live opens nothing and doesn't keep the
  issue open: the patched runner is up to date, the run is red, and the next update
  that puts a version live cleans up again. So does a record entry that couldn't be
  written, since the clean-up then refuses to run. After a failed update, the issue says
  that the candidate was left.
- The update finds its issue by a mark in the text and by the author,
  `github-actions[bot]`, since anyone can open an issue here.
- The date is GitHub's own (`runtime_deprecates_at` of
  `GET /orgs/{org}/actions/runners/deprecations/{version}`). GitHub gives it late,
  and in the workflow only the App may ask, so without it the date is an estimate: 63
  days from the first newer release. GitHub's documentation asks for admin access, but
  reading self-hosted runners is enough for an App: on 2026-12-27 it was told that 2.339.1
  has no date yet. GitHub's date for 2.330.0 was 63 days after 2.331.0, and the one for
  2.335.1 was 66 days after 2.336.0.
- GitHub hides a secret in a log but not in an issue. So the text is made only from
  the words in `report.js` and from versions and dates that match a pattern.

**Holding a job.** Run `<root>/bin/Runner.Listener run --jitconfig <config>`
with `CI_HANDOFF_DIR` naming an empty folder, and with
`DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1` where there is no ICU, as in Lambda.
The runner's root is the folder that holds `bin/`: it writes `.runner`,
`.credentials` and `.credentials_rsaparams` there, so each job needs its own
root. `CI_TASK_ARCH`, `x64` or `arm64`, tells it the architecture of the job's task, for
`runner.arch` (below). It never starts a worker. The two sides talk through files in the folder:

| File | Written by | Meaning |
|---|---|---|
| `ready` | runner | the job is accepted and renewed once; `services` and `job` can be read |
| `services` | runner | JSON: `{container, services: [{id, image, ports, settings, env, options, entrypoint, command, volumes, workspace, workspaceVersion, oidc}], error, assignment}`. Only a marker adds workspace fields and assignment evidence. The values can be secret |
| `job` | runner | the assignment, for the task. It holds the job's secrets; the launcher reads the GitHub token in it (`variables`, `system.github.token`) |
| `renewed` | runner | the time the assignment now lasts until, ISO 8601 in UTC; rewritten every minute |
| `release` | launcher | the task's runner is about to start: close the GitHub session, keep renewing |
| `failed` | launcher | give up: report the job failed with this file's text |
| `done` | launcher | the task has taken over: stop renewing and exit |
| `stopped` | runner | the job is no longer held here |

Write `failed` under another name and rename it, so the runner never reads
half a message; the runner writes its own files that way.

In `services`, GitHub's evaluator has run, with the contexts the worker gives
it. A service's `env:` may read `runner` and `github.workspace`, so the patch fills
them in as the task's runner will: `/home/runner` and `/opt/hostedtoolcache` are
written into `Handoff.cs`, and must follow `START` and the image. A missing value
would evaluate to an empty string without an error.

`runner.arch` is the one that the launcher must give, since its own architecture can
differ from the task's: with `CI_TASK_ARCH=arm64` it is `ARM64`, with `x64` it is `X64`.
Without the variable, or with an empty one, it is the architecture of the listener
itself. Any other value, `ARM64` too, is an `error` in `services` that names it, whether
or not the job reads `runner.arch`. A version from before the variable ignores it. The
launcher always sets it.

`container` says whether the job declares `container:`. `ports` are as
declared (`6379:6379` or `6379`). `env` is an object of strings, `volumes` a list,
and `options`, `entrypoint` and `command` are the strings the job gives, not split.
Each of these five is there only if the service sets it, so a launcher that
doesn't know one still runs the jobs without it, and refuses the others by name.
`settings` names what is set but not given: `credentials`. A version from before
`env:` was supported names all six there, and the launcher refuses those by name
too. So the launcher and the patched runner can be deployed or rolled back one
without the other. What a mix does with `command:`, `entrypoint:` and
`volumes:`:

| Launcher | Patched runner | A job that sets one of them |
|---|---|---|
| from before they were supported | any | fails before its task starts, with the setting's name |
| this one | from before `env:` was supported | fails before its task starts, with the setting's name |
| this one | from after that, but before they were supported | `volumes:` work. `command:` and `entrypoint:` fail in the task with GitHub's `The key 'command' is not allowed`, unless GitHub has switched them on. The hook doesn't compare the three. |

A service whose image is empty is left out, as GitHub does. If the
services don't evaluate, `error` is GitHub's message, with the job's
secrets masked. The launcher decides which ordinary service settings
it supports.

**Workspace protocol during rollout.** Before starting the listener the
launcher sets `CI_WORKSPACE_VERSION` from the immutable build selected
for this job. That build supplies both the listener and the task archive
for the job's architecture. Capacity retries keep both. A new launch
reads the pointers again, including after candidate cleanup or rollback.
The marker image stays `zeroae/volume:v1` with either protocol.

- Only `2.339.1-9ef516219aa2` ([Spec #121](persistent-volume-proof.md#private-workspace-with-saving-disabled))
  gets protocol 1. A marker must set `SAVE: 'false'`. The listener reports
  the evaluated `github.workspace` without `workspaceVersion`, `oidc` or
  `assignment`. The launcher rejects conflicting fields. It gives the task
  a fresh encrypted disk and skips the volume catalog entirely.
- Every other build gets protocol 2. A marker requires `workspaceVersion: 2`
  and the expected path. The listener reports assignment fields separately
  from the full job and, unless saving was explicitly disabled, an `oidc`
  boolean from the system connection. A save request requires that boolean.
  A restore-only v2 archive can handle an explicit reader. The marked task's
  start command refuses a save instruction if `handoff/save.js` is absent.

Missing evidence never switches protocols. An incompatible marker fails
before steps. Ordinary service jobs need no workspace evidence.

GitHub sends a cancellation to the open session. Until `release` that is this
runner's, which then reports the job cancelled; after it, the task's. A
renewal that fails is tried again until 5 minutes past the assignment's end.

**Resuming it in the task.** Unpack `task.tar.gz` and run `handoff/start.py`,
with two variables:

- `WORKER_BOOTSTRAP`, the runner's entry of the job's secret: base64 of gzip of a JSON object with
  `job` (the file's text) and `.runner`, `.credentials` and
  `.credentials_rsaparams` (each file's base64). A marked job adds
  `workspace` with the checkout path and marker settings. Protocol 2 adds
  the version, restore flag, size and rename data on restore, and the save decision.
  Only a writer gets the attempt key, role ARN, region and stack in `save`.
  An unverified request gets `false` and an explicit reader omits `save`. The
  script removes it from the environment, so no step inherits it. Make the
  script the container's entry point: a wrapper that starts it would keep the
  secret in its own environment, which a step can read in `/proc`.
- `SERVICE_LAYOUT`, the services the task was built from,
  `[{id, image, ports, env, options, command, entrypoint, volumes}]`, each as the job
  declares it, and the last four only if it does. It is in the template, so `env` lists the
  variables' names only.

The start script puts the files back, then becomes the runner, whose exit
status is the task's. It sets `ACTIONS_SERVICE_CONTAINER_COMMAND`, without which
GitHub's worker refuses `command:` and `entrypoint:` unless GitHub has switched on
`actions_service_container_command` for the job.

Before the first step the worker runs `hook.js` in place
of Docker. It fails the job unless the services the worker evaluated have the
same images, ports, names under `env:`, `options:`, `command:`, `entrypoint:` and
`volumes:`, in the same order of services, as `SERVICE_LAYOUT`; of these, its message
holds only images, ports and the names under `env:`. The worker gives it the command split at every
space, so only its words are compared. Otherwise it tells
the worker their ports, so `job.services.<id>.ports['6379']` works for both forms.
It doesn't wait for a port to answer.

**The bucket**, `RunnerBucket` (`${stack}-runners-<account id>`): SSE-S3, all
public access blocked, no expiry, `DeletionPolicy: Retain`. Its policy refuses
a write under `versions/` that carries no `If-None-Match`, so nobody can
overwrite a published file.

**Refused versions and the record.** `publish.sh` alone writes both; the
runbook says what they mean to the owner.

- Its exit status is for scripts: 0 is done or yes, 3 is no, and anything else
  is a failure that answers nothing. So `publish.sh refused <version>` ends
  with 3 only when it has looked and found no mark, and
  `publish.sh live --update <version>` ends with 3 only when the version is
  refused. Call the script itself, not `make`, which turns every failure into 2.
- The update needs no right to write under `refused/`: only a person's
  rollback writes a mark, and only a person's `live` removes one.
- `live` replaces only the pointer it read (`If-Match`), so two changes at once
  can't undo each other unseen. It writes the pointer first and the entry
  second. The pointer's metadata holds the entry, so if the second write fails,
  the command only warns, and the next `live` adds the missing entry.
- A version needed help (`helped=yes`) if a person made it live, or if its hash
  isn't the hash of the version it replaced: our own files changed.
- `publish --update <folder>` is for the update: it replaces an upload that stopped
  halfway, where a person is told to look first.
- `clean` works from one listing of the bucket, so a candidate that isn't there
  is told apart from one that can't be read. It takes the version live before
  from the record's last entry, and removes nothing unless that entry is for
  the live version.

## Private workspace disks

This is the Spec #123 implementation. See [proof status](persistent-volume-proof.md)
and [rollout order](runbook.md#prove-workspace-reuse). Both Fargate
capacities and architectures use the [service job handoff](#a-service-job).

1. Before creating a job stack, `refusal()` validates one exact evaluated
   marker `zeroae/volume:v1`, its workspace path and its settings.
   Both protocols reject repository names `_temp`, `_actions`, `_update`
   and `_PipelineMapping`. The runner owns these paths under `_work`
   and can clear them before steps run.
   With protocol 2, `SAVE` accepts `'true'` (default) or `'false'`. `SIZE` is
   whole GiB from 1 to `WorkspaceMaxGiB` (initial ceiling 200).
   The token and template checks apply to both protocols. The #121 build
   requires explicit `SAVE: 'false'` and skips ahead to step 5. It uses
   the same runner-only mount, size limits, startup and cleanup checks
   for fresh disks, with no history, reader or save hook.
2. The launcher matches the listener's report to the signed webhook
   evidence and the GitHub App's view of the private repository, caller
   run attempt and assigned job. Allow up to 30 s for assignment lag.
   Check numeric IDs, runner name and ID, job, check run, SHA and push
   `after`, full ref in both assignment and event payload, default branch
   and caller workflow ref. Only a verified default branch push can use
   history. Other triggers and incomplete evidence, including old messages,
   cannot read or save. An ineligible job can run cold if the catalog
   is unavailable for its optional binding. A conflicting binding or
   a lost assignment still ends the handoff. Missing
   OIDC permission fails an eligible writer before the stack is created.
3. `VolumeTable` (`<stack>-volumes`) is separate from the waiting line.
   `history/<repository id>/<hash>` hashes the default branch ref,
   architecture, caller workflow path, executing YAML job ID and marker
   ID together. The launcher reads the history consistently. If a snapshot
   appears expired, it checks the reader record for a confirmed restore,
   applies any outstanding refresh and rereads the history. This also
   catches a sweep that applied the refresh and removed the reader record
   between reads. A failed lookup or replay gives a cold disk without
   save authority. An absent or
   expired publication or a confirmed missing snapshot permits a cold
   writer. The attempt keeps the observed generation, including absence,
   independently of the source.
4. Select only an owned, completed, encrypted, unarchived snapshot of
   the recorded size. One transaction checks the publication and expiry,
   records the launch and adds its runner to `readers/<snapshot id>`
   unless retirement has started. Retry confirmed transaction conflicts
   twice within the launch budget. A changed publication allows one
   reselection. Exhausted selection or uncertain snapshot evidence gives
   a cold build without a save hook or broker authority, even with a
   valid token. A pending save never delays launch or hides a publication.
5. `SERVICE_LAYOUT` keeps the entire declaration in order, including the
   marker with its variable names. Its values travel in the runner's
   bootstrap secret. Only real services count for ports, individual
   secret entries, container limits, dependencies and health checks.
   A marker alone produces no `DependsOn` or volume helper.
6. The job stack declares `workspace` with `ConfiguredAtLaunch`. Only
   `runner` mounts it, directly at `/home/runner/_work/<repo>/<repo>`.
   Ordinary volumes get separate ECS names (`service-0`, `service-1`, …).
   Even a service volume called `workspace` stays at
   `/mnt/services/workspace` in the runner. The helper sees only ordinary
   volumes.
7. `RunTask` requests a fresh encrypted gp3 disk with
   `deleteOnTermination: true`, stack, purpose and runner tags, and
   on restore the snapshot ID and `filesystemType: xfs`. Default to
   50 GiB cold or inherit the restored size. A job can request growth
   up to the ceiling. Shrinkage fails setup. The launcher checks assignment
   again and, for a cataloged attempt, binds the returned task conditionally
   by runner, state, revision and previous task. Capacity retries keep the
   selection. An uncertain response reuses the client token. After a launch
   failure, a confirmed missing snapshot permits a retry cold with the same
   observed generation.
8. `start.py` checks the real writable mount, runner ownership and mode
   `0700`. A fresh mount must be empty. On restore it checks filesystem
   size with `statvfs`, allowing the larger of 128 MiB or 1/256 of the
   requested bytes for overhead. See the [mounted capacity measurements](persistent-volume-proof.md#measured-workspace-growth)
   on x64 and arm64.
   It rejects special files, unreadable directories, linked Git metadata
   and unsafe links before use. On repository rename it can rewrite the
   previous default HTTPS origin without following config includes.
   Custom remotes stay untouched. A workspace setup error exits 78.
   Configuration, assignment,
   temporary files and siblings stay outside the checkout.
9. Startup suppresses diagnostic stdout. `hook.js` compares the evaluated
   marker and physical path to `handoff/workspace.json`. With protocol 2,
   startup also sets the worker's v2 flag. The hook compares device and
   inode and checks the completion hook and OIDC availability for writers.
   A marker keeps an empty port slot.
   Confirmed takeover refreshes the selected generation's expiry before
   releasing the reader. A confirmed end of launch also releases it.
   An uncertain task can leave protection for the sweeper.
10. ECS detaches and deletes the disk on termination. The
    [sweeper](#the-sweeper) checks detached disks independently of the
    job stack and snapshots.

**Who manages the disk.** The launcher receives `WORKSPACE_MAX_GIB` and
`VOLUME_ROLE_ARN`. It can pass `WorkspaceVolumeRole` only to
`ecs.amazonaws.com`. That service can assume the role for this account
(`aws:SourceAccount`) with `AmazonECSInfrastructureRolePolicyForVolumes`
and the `PowerUserAccess` boundary. The existing execution role is still
passed only to `ecs-tasks.amazonaws.com`. Neither role is available to
the job. See the [rollout checks](runbook.md#prove-workspace-reuse).

## Saving and publishing a workspace

The attempt key is `attempt/<repository id>/<run id>/<run attempt>/<check run id>`.
The launch row binds this key to the workflow job, eligibility, save
intent, destination, source, runner and current task. The job label and
display name grant no access. Any step with OIDC permission can ask
for a token. The token proves identity and cannot establish completion.

1. Only a verified writer runs `handoff/save.js` via
   `ACTIONS_RUNNER_HOOK_JOB_COMPLETED`. After action posts and
   `cleanup_job` it checks the cleanup marker and original mount, then
   runs the startup path check via `start.py --check-workspace` in an
   isolated Python process with an empty environment. Exit 78 reports
   rejected contents. Other check failures report that verification
   failed, with a separate warning on timeout or interruption. All skip
   the save. Otherwise the hook flushes with `sync -f`, requests
   two OIDC tokens and invokes the broker.
   One **30 s** deadline covers these operations, including STS and the
   CLI call. The CLI uses a private temporary home in `/dev/shm` removed
   on exit. Tokens go through files, outside the checkout and arguments.
   A skipped or failed save warns without changing the job result.
2. STS takes the `sts.amazonaws.com` token for `BrokerInvokerRole`.
   The private `<stack>-volume-broker` Lambda accepts only `{token}`
   for `<stack>-volumes`. Both brokers use `oidc.js` to check GitHub's
   signature, issuer, lifetime, their own audience, numeric org ID and
   private visibility. The signed attempt selects the row consistently.
   The broker checks event, ref, SHA and save authority. For a new claim
   it independently checks GitHub still shows this job in progress on
   this runner and ECS still shows the bound task running. Its one attached
   workspace must match the encrypted in-use EC2 disk and launch tags.
   Ownership keys must match exactly. A duplicate in any case disqualifies
   the task or disk.
3. A transaction moves the active binding to `claiming` and reserves
   quota. Only the claimant calls `CreateSnapshot`, once, with the five
   ownership tags below. A transaction stores its ID, marks the attempt
   `pending` and adds the attempt to `pending/<history key>`. Only then
   can the hook receive the claim ID as a pending receipt and return
   before normal GitHub completion. Replays while pending return the
   same receipt. A missing response never authorizes blind creation.
   Recovery can adopt one uniquely matching owned snapshot after reading
   all pages. A page missing `Snapshots` leaves the claim unresolved.
   A timeout can leave a durable receipt.
4. Every minute EventBridge invokes `<stack>-volume-publisher`.
   The `by-state` index discovers `claiming` and `pending` keys. The
   publisher rereads each attempt consistently, recovers interrupted
   claims and checks the repository, exact run, job, check run, runner
   and final GitHub success independently. Both Lambdas use App tokens
   restricted to the repository and Actions read. The publisher checks
   ownership, source disk, tags, encryption, size and completed,
   unarchived state. Neither the notifier nor a successor drives this.
5. Publication atomically compares the destination generation (or
   absence), advances it, resolves the attempt and removes its pending
   membership and quota claim. A competing winner keeps the publication.
   A writer that started cold on expiry records the old snapshot and
   observation time. Its transaction also requires that snapshot and
   checks that neither the history nor the reader record has a deadline
   past that time. A confirmed restore can therefore supersede a cold
   save without changing the generation.
   Failed or cancelled jobs and terminal snapshot errors cannot publish.
   Incomplete evidence, including a lost job or a slow snapshot, gets up
   to 30 minutes from the claim, then the publisher abandons it. A repeated
   delivery or lost transaction reply cannot advance the generation twice.

### Pausing new saves

`VolumeSaves` defaults to `enabled`. It sets only the volume broker's
`VOLUME_SAVES`. After token and launch eligibility checks, only that exact
value lets an `active` attempt request a new claim. With `paused` or a
missing setting the broker logs `skipped` with reason `paused` and returns
`{error: "paused"}` without reserving quota, changing the binding or
creating a snapshot. The existing completion hook warns and the job
keeps its result. There is no backlog of skipped saves to replay.

The [in-place recovery](runbook.md#pause-and-resume-workspace-saves)
applies across the stack. Requests already running can finish. A signed
retry for `claiming` can still recover a uniquely owned snapshot, and
`pending` returns the same receipt. Publication, reader protection,
seven-day expiry and cleanup continue normally. The parameter changes
neither writer setup nor the restore path, runner selection or artifact
permissions.

### Workspace permissions

The [two job roles](#the-artifact-store) have invocation rights only.
The following grants apply to the stack's own catalog and resources.
For full conditions see [the built-template tests](../test/template.test.js).

| Execution role | Workspace access |
|---|---|
| `LauncherRole` | Describe snapshots. Get history, attempt and readers, put attempt, condition-check history, update readers and refresh history expiry (attributes limited to `pk`, `generation`, `snapshot`, `expiresAt`). Pass the ECS roles as described above. |
| `VolumeBrokerRole` | Read the App secret, get attempt and quota, transactionally update attempt, pending and quota. Describe only stack-tagged tasks in the runner cluster. EC2 volume and snapshot describe calls require `Resource: "*"`. Create a snapshot from this account and region's workspace disk with stack, purpose and runner tags. Require exactly `ci-runner:stack`, `ci-runner:purpose`, `ci-runner:runner`, `ci-runner:attempt` and `ci-runner:claim` on creation. Tag only during `CreateSnapshot`. No publication or deletion. |
| `VolumePublisherRole` | Read the App secret, query the table and index for the two unfinished states, get attempt and history, condition-check history and readers and transactionally update attempt, pending, history and quota. Describe snapshots only on EC2. Only its schedule gets the invoke permission. |
| `SweeperRole` | Scan projected cleanup fields, update readers, condition-check attempts, histories and readers. Transactionally update history and quota and delete attempt, pending, quota and reader rows. Describe snapshots. Delete only regional snapshots with this account as owner and all five tag conditions. |

The two new Lambda roles trust Lambda, have the `PowerUserAccess`
boundary and write their own log groups. Neither broker has a public
endpoint. The volume broker has no S3 grant and the artifact broker
has no catalog or disk grant.

### Retention and cleanup

The broker reserves a place in `quota/<repository id>` in the
transaction that claims a save, before asking EC2 for a snapshot.
Claims for the same destination share one of the 100 places. At capacity
the job gets a warning and can finish. The publisher removes a claim
when it publishes or abandons the attempt. The publisher or sweeper can
give the place back only when the destination has neither a publication
nor another claim.

A publication and a confirmed worker takeover after restore each set the
source history's expiry to seven days later. The launcher retries a
transient refresh or reader release twice within its remaining budget.
If it cannot confirm the refresh, it tries to record the destination,
generation and latest requested expiry on `readers/<snapshot id>` while
it still holds the reader. This record counts immediately, even before
the next sweep. The launcher and sweeper replay only the original
deadline while it is in the future and the same snapshot and generation
still need it. A conditional update prevents shortening a later expiry
or reviving a cleared publication. A reader alone cannot prove success.
If an outage prevents both writes, the reader still protects the snapshot
during launch, but there is no durable evidence to extend retention.

Before releasing a stale reader, the sweeper checks any recorded
refresh. Even if the scan missed the history, a conditional update can
apply the deadline or confirm that a newer refresh or replacement won.
An ambiguous cancellation, a transaction conflict or a failed check
keeps that reader protected. The sweep processes other snapshots before
reporting the failure.

A pending replacement leaves the previous snapshot readable until it
expires. The sweeper checks expiry, generation and snapshot again and
requires an empty reader set. It clears
the publication and advances the counter. Keep the counter even after the
last snapshot is gone. Otherwise a delayed writer could match a second
empty history or another generation 1.

The sweeper checks the snapshot's source disk ID, encryption, account
and all five ownership tags. It claims retirement in one transaction
that checks the terminal attempt, the unpublished snapshot and absence
of readers. It keeps the claim across a failed delete. A later sweep can
finish the same deletion. An interrupted launch keeps its reader through
the launch window and maximum task lifetime. After two hours plus the
20-minute grace period, the sweeper checks running and stopping tasks
and looks up the launch by `startedBy` again before releasing it.

See [diagnostics by attempt](runbook.md#diagnose-a-missing-volume-save)
and [cleanup and rollback](runbook.md#clean-up-and-roll-back-workspace-reuse).

## Proposed persistent volumes on Fargate

The four planning ADRs stay **Proposed**. The remaining
[workflow options](persistent-volumes.md#proposed-workspace-reuse) cover
[mappings](adr/0000-001-volume-marker-and-ebs-snapshots.md) (#124),
[inheritance and explicit keys](adr/0000-002-persistent-volume-inheritance.md)
(#125–126), [waiting and retention controls](adr/0000-003-publishing-volume-generations.md)
(#127–128). The [shared role decision](adr/0000-004-shared-broker-invoker-role.md)
awaits the separate retirement in #130.

## The artifact store

A job of a private org repo, on a CI runner, saves a file to the stack's
artifact store, and a later job of the same run fetches it
([ADR-0005](adr/0005-artifacts-go-through-a-role-a-job-can-reach.md)); the
README shows the `zeroae/actions` upload and download actions that use it.
Nothing of ours is reachable from the internet for it:
the only public step is AWS STS.

1. The job requests a GitHub OIDC token for `sts.amazonaws.com` and trades
   it with `sts:AssumeRoleWithWebIdentity` for the artifact role or the
   broker invoker role.
2. With those credentials it invokes the artifact broker, passing a second
   token whose audience is `<stack>-artifacts`.
3. The broker answers with a presigned URL, and the job moves the bytes
   straight to S3 through the VPC's S3 gateway endpoint.

The template's resources:

- **`ArtifactRole`**, `PowerUserPB-${stack}-artifact`, and **`BrokerInvokerRole`**,
  `PowerUserPB-${stack}-broker-invoker`, are trusted only for
  `sts:AssumeRoleWithWebIdentity` from GitHub's provider (`GitHubOidcProvider`,
  or `ExistingOidcProviderArn`), with `aud` `sts.amazonaws.com` and `sub`
  `StringLike` `repo:<GitHubOrg>/*` or `repo:<GitHubOrg>@<GitHubOrgId>/*`
  (GitHub's two subject formats). Each has the `PowerUserAccess` boundary,
  a one-hour session limit and only `lambda:InvokeFunction`.
  `ArtifactRole` names only `ArtifactBrokerFunction`. `BrokerInvokerRole`
  names exactly `ArtifactBrokerFunction` and `VolumeBrokerFunction` in
  Spec #123. Neither can invoke the publisher. No runner carries either role.
  The [temporary overlap](../CODING_STANDARDS.md#iam)
  keeps pinned actions, queued jobs and reruns working during migration.
- **`ArtifactBrokerFunction`**, `${stack}-artifact-broker`
  (`functions/broker.js`), with no Function URL and no resource policy.
  Either role's identity policy lets the job invoke it. Its execution role,
  `PowerUserPB-${stack}-artifact-broker`, allows `s3:PutObject` and
  `s3:GetObject` on the bucket's objects (a presigned URL carries its signer's
  rights) and `s3:ListBucket` on the bucket, and writes its log group.
- **`ArtifactBucket`**, `${stack}-artifacts-<account id>`: SSE-S3, all
  public access blocked, `BucketOwnerEnforced`, and a lifecycle rule that
  expires objects 7 days after upload. `DeletionPolicy: Retain`, since
  CloudFormation can't delete a non-empty bucket. Its policy denies
  `s3:GetObject` and `s3:PutObject` to everyone unless `aws:SourceVpce` is
  the stack's endpoint, so a presigned URL pasted into a log is useless
  outside the VPC. That also refuses the owner's CLI.
- **`S3GatewayEndpoint`**, a gateway endpoint for `com.amazonaws.<region>.s3`
  on the stack's route table, so every CI runner, EC2 or Fargate, reaches S3
  through it. Its policy is the default full access: ECR layer pulls
  (S3-backed) and any job's own S3 use go through it too, and a narrower
  policy would break them. Adding the endpoint drops the VPC's open S3
  connections at that moment, so deploy it while the stack is idle. S3 then
  sees those requests from the endpoint, not the runner's public IP, so a
  bucket policy keyed on `aws:SourceIp` no longer matches them.
- **`GitHubOrgId`**, a parameter beside `GitHubOrg`: the org's numeric id
  (`gh api orgs/<org> --jq .id`).

Run `make outputs` to find the values for both
[`upload-artifact`](https://github.com/zeroae/actions/blob/v1.1.0/upload-artifact/action.yml)
and [`download-artifact`](https://github.com/zeroae/actions/blob/v1.1.0/download-artifact/action.yml).

| Stack output | Input on both actions |
|---|---|
| `ArtifactRoleArn` | `role-arn` for rollback. Both actions at v1.0.0 default to this ARN on the live `ci-runner` stack. |
| `BrokerInvokerRoleArn` | `role-arn` default for both actions at v1.1.0 and the moving v1 tag (#129). |
| `ArtifactBrokerFunctionName` | `function-name` for either role. Both actions default to `ci-runner-artifact-broker`. |

Give both jobs `id-token: write`. On this stack omit `role-arn` for
the current defaults. For rollback explicitly supply the original
`ArtifactRoleArn` on both actions. Keep the file,
artifact name and broker the same. Follow the
[runbook example](runbook.md#try-the-broker-invoker-role-and-roll-back)
and record the role choice, run ID, attempt and checksum result for each run.
`ArtifactBucketName` lets an operator [find an artifact](runbook.md#find-an-artifact).

The stack name must be lowercase and at most 36 characters. The bucket name
`${stack}-artifacts-<account id>` must be lowercase and caps it at 40 (S3's
63), and the role `PowerUserPB-${stack}-artifact-broker` caps it at 36
(IAM's 64).

**The broker's contract** is the payload of a direct `Invoke`:

- An upload `{op: "upload", token, name, size}` returns `{url, headers, key,
  expires_at}`. The key is `<repository_id>/<run_id>/<run_attempt>/<name>`,
  all from the token's claims, never the request: ids, so a renamed repo
  keeps its keys and can't collide with another's. The URL is a presigned
  PUT that expires in 15 minutes, signed over `Content-Length` (fixed to
  `size`) and `If-None-Match: *`, the two `headers` the caller sends with
  it. S3's conditional write refuses a PUT to an existing key with `412`.
- A download `{op: "download", token, name}` returns `{url, key, attempt,
  expires_at}`: a presigned GET that expires in 15 minutes, for
  `<repository_id>/<run_id>/<attempt>/<name>`, where `attempt` is the highest
  attempt at or below the token's `run_attempt` that holds the name. So a
  re-run ("Re-run failed jobs") gets what an earlier attempt's passing jobs
  saved, a re-run that saved its own copy gets that copy, and no attempt
  sees a later attempt's. The broker lists the run's keys
  (`<repository_id>/<run_id>/`) once and picks from them, however many
  attempts the run has had. Checked live on 2026-12-21 from a private
  scratch repo: a job on an EC2 Spot runner saved a zipped directory, a later
  job on a Fargate Spot runner fetched it and its checksums matched, and a
  missing name got `not_found`. After that job failed on purpose, "Re-run
  failed jobs" ran it alone in attempt 2, and it fetched attempt 1's copy
  (`"attempt": 1` in its grant, `"run_attempt": "2"`).
- A refusal returns `{error, message}` and no URL:

  | `error` | When |
  |---|---|
  | `bad_request` | `op` is neither `upload` nor `download` |
  | `bad_token` | not an RS256 JWT, a key GitHub doesn't publish, a bad signature, an issuer other than `https://token.actions.githubusercontent.com`, an audience other than `<stack>-artifacts` (`sts.amazonaws.com` included), expired or not yet valid past a 60 s skew, or no numeric `repository_id`, `run_id` and `run_attempt` |
  | `wrong_org` | `repository_owner_id` is not `GitHubOrgId` |
  | `public_repo` | `repository_visibility` is not `private` |
  | `bad_name` | not 1 to 128 characters of `[A-Za-z0-9._-]`, or starts with `.` |
  | `too_large` | upload only: `size` missing, not a whole number of bytes, or over 5 GiB (the single-PUT limit; there is no multipart) |
  | `exists` | upload only: the run attempt already holds that name |
  | `not_found` | download only: no attempt from 1 to the caller's own holds that name |

  The checks run in that order; a download skips `too_large` and `exists`.
- A failure to fetch GitHub's keys is a Lambda function error
  (`FunctionError` on the invoke), not `{error, message}`; a caller should
  print its payload.

Checked live on 2026-12-21 from a private scratch repo, on an EC2 Spot and a
Fargate Spot runner: the README's earlier hand-copied recipe (since replaced
by `zeroae/actions`) saved its file, a second upload of the name got
`exists`, of two URLs signed for one name before either upload the second
PUT got `412`, and a URL used from outside the VPC got `403` (an explicit
deny in the bucket policy).

Checked live again on 2026-12-21 through `zeroae/actions` `@v1`, on EC2 Spot:
a directory and a single file were uploaded and downloaded intact, a second
upload of a name was refused with `exists`, and after "Re-run failed jobs" the
re-run download job (attempt 2) fetched both artifacts from attempt 1.

GitHub's keys (`https://token.actions.githubusercontent.com/.well-known/jwks`)
are fetched once per Lambda instance and kept; a token naming a `kid` not
among them fetches them once more, then is refused.

The existence check lists the bucket with the key as prefix rather than
heading the object: a `HeadObject` needs `s3:GetObject`, which the bucket
policy refuses outside the VPC, and the broker runs outside it.

**The broker's log**, `/aws/lambda/${stack}-artifact-broker`, has one JSON
line per request. A grant is `{"grant": "upload", repository_id, repository,
run_id, run_attempt, name, size}` or `{"grant": "download", ..., name,
attempt}` (`attempt` is the one chosen, `run_attempt` the caller's). A
refusal is `{"refused": <code>, ..., "why": <message>}`. A `bad_request`
line, and any refusal before the org check (all but the missing-ids
`bad_token`), carry no `repository_id`, `repository`, `run_id` or
`run_attempt`.

The presigning uses `@aws-sdk/s3-request-presigner`, which the `nodejs22.x`
runtime ships (3.1105.0 in `public.ecr.aws/lambda/nodejs:22` of 2026-12-18,
found under `/var/runtime/node_modules/@aws-sdk`, which is on the runtime's
`NODE_PATH`). The S3 client sets `requestChecksumCalculation:
WHEN_REQUIRED`: by default it signs a CRC32 of the empty body into the URL,
which the real upload would not match.
