# Runbook

The owner's procedures for the `ci-runner` stack. The layout and the
Lambdas are in [stack.md](stack.md), and the design is in
[the spec](superpowers/specs/2026-11-12-ci-runner-design.md).

Everything runs in `zeroae-code` / `us-east-1`, under the SSO profile
`zeroae-code/ZAEPowerUserAccess` (`make deploy`'s default `PROFILE`). Unlike
`AWSPowerUserAccess`, it allows `iam:UpdateAssumeRolePolicy`, which a change
to a role's trust needs. Its roles must be named `PowerUserPB*`, with the
boundary `arn:aws:iam::aws:policy/PowerUserAccess` (the stack's) or
`ZAEPowerUserBoundary`. The commands below use:

```bash
AWS="aws --profile zeroae-code/ZAEPowerUserAccess --region us-east-1"
```

You need `aws`, `gh`, `jq`, `curl` and `node`, and Docker to publish the
patched runner. For anything that touches the
runner group, your `gh` login also needs the `admin:org` scope
(`gh auth refresh -h github.com -s admin:org`).

The order the first time is: create the deploy bucket, deploy the stack,
create the App, create the runner group, then turn repos on one at a time.

## Deploy and update the stack

`make deploy` uploads the template to the **deploy bucket**,
`ci-runner-deploy-<account id>`, and deploys from there. The bucket isn't part of the stack, so
it outlives a deleted stack and exists before the first deploy. Make it once
per account, private and encrypted:

```bash
B=ci-runner-deploy-$($AWS sts get-caller-identity --query Account --output text)
$AWS s3api create-bucket --bucket "$B"
$AWS s3api put-public-access-block --bucket "$B" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
$AWS s3api put-bucket-encryption --bucket "$B" \
  --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
```

(`create-bucket` takes no `--create-bucket-configuration` in `us-east-1`; in
any other region it needs `LocationConstraint=<region>`.) Each deploy uploads
the template as `ci-runner/<md5>.template`; the objects are small and can be
deleted at any time. A stack named other than `ci-runner` uses
`<stack>-deploy-<account id>`, or pass `BUCKET=<name>`.

```bash
make deploy      # make test, make build, cloudformation deploy, then print the outputs
make outputs     # SetupUrl, WebhookUrl, AppSecretArn, LaunchTemplateId, Arm64LaunchTemplateId, SubnetIds, ...
```

The first run creates the stack `ci-runner`, and later runs update it. A run
with no changes does nothing. `make deploy` never passes parameters, so a new
stack takes the defaults (`SpotVcpuCap` 128, `OnDemandVcpuCap` 8,
`FargateSpotVcpuCap` 112, `FargateVcpuCap` 8, `WorkspaceMaxGiB` 200, `AppName`
`zeroae-ci-runner`, `RunnerGroup` `ci-runner`, `LogRetentionDays` 30,
`ExistingOidcProviderArn` empty, `CanaryRepo` empty), and an existing stack keeps whatever values
it already has. In `zeroae-code` GitHub's OIDC provider already exists, so
the first deploy that adds the image push must pass its ARN (see "Push the
image to ECR"); an empty value would try to create a second provider for the
same URL, and fail.

To change a parameter, build, then deploy with an override:

```bash
make build
$AWS cloudformation deploy --stack-name ci-runner \
  --template-file build/template.yaml --s3-bucket "$B" --s3-prefix ci-runner \
  --capabilities CAPABILITY_NAMED_IAM --no-fail-on-empty-changeset \
  --parameter-overrides SpotVcpuCap=128 OnDemandVcpuCap=8 FargateSpotVcpuCap=112 FargateVcpuCap=8
```

`SpotVcpuCap` draws on the EC2 Spot vCPU quota (`L-34B43A08`),
`OnDemandVcpuCap` on the EC2 On-Demand one (`L-1216C47A`),
`FargateSpotVcpuCap` on the Fargate Spot vCPU quota (`L-36FBB829`) and
`FargateVcpuCap` on the Fargate On-Demand one (`L-3032A538`); each covers x64
and arm64 runners together.

A budget is **soft**: two jobs checked within the same few milliseconds can both
take the last vCPUs, and without its waiting table the launcher counts only the
machines already listed (see "The waiting line" in [stack.md](stack.md)). That is how
it counted until the line: a busy hour on 2026-12-25 put 118 of 64 Spot vCPUs in
use. So keep each budget well below its quota. The EC2 Spot quota needs the most
room, since AWS goes on counting a machine that is gone (see "What the EC2 Spot
quota counts" under "Measured numbers").

An override **sticks**: every later `make deploy` keeps it. After lowering a
budget for a test, restore it explicitly, as above. To see the current values:

```bash
$AWS cloudformation describe-stacks --stack-name ci-runner \
  --query 'Stacks[0].Parameters' --output table
```

`CanaryRepo` names the repo whose service jobs try a candidate of the patched
runner (see "Publish, prove or roll back the patched runner"). Give its name
without the org, spelled as on GitHub. Empty, no repo gets a candidate, and no
proof can pass. The name must not be written in this repo, so take it from the
wizard's `.env`, and leave the parameter's value out of anything you post:

```bash
. ./.env
$AWS cloudformation deploy --stack-name ci-runner \
  --template-file build/template.yaml --s3-bucket "$B" --s3-prefix ci-runner \
  --capabilities CAPABILITY_NAMED_IAM --no-fail-on-empty-changeset \
  --parameter-overrides CanaryRepo="$CI_RUNNER_CANARY_REPO"
```

It sticks as the others do, with one exception: deploying a template that doesn't have
the parameter, such as a branch made from an older `main`, forgets it. Pass it again
with the next deploy of `main`.

Before raising a budget, check its quota still covers it (see "Measured
numbers").

The built template must stay under 1 MB, the S3 deploy's limit (`make build`
prints its size and fails at the limit).

## Proving a change live

The live stack runs whatever branch was deployed last, for every consumer
repo. Whoever deploys a branch owns the stack until they report back.
For Spec #123 also follow [Prove workspace reuse](#prove-workspace-reuse).
For the earlier empty-disk release see [Prove a private workspace](#prove-a-private-workspace).

- **One prover at a time.** Agree who holds the stack before deploying, and hold
  the patched runner's updates (see "Keep the patched runner up to date").
- **Deploy on top of the latest work.** Merge the integration branch's tip
  (or `main`) into your branch first, so your deploy carries everyone's
  changes, not an older stack.
- **Review twice.** Deploy only code that has had its `/code-review`, and
  read the CloudFormation change set before executing it: in-place updates
  only, nothing replaced or deleted. The two task definitions are the exception: any
  change to one, such as to `fargate/hook.js`, shows as a replacement and makes a new
  revision.
- **Keep shared budgets.** Consumer jobs draw on the same budgets, so prove a
  deferral on On-Demand at a low budget, not by lowering Spot. Restore every
  parameter you override from the same script, with a `trap`, so a failure
  restores it too:

  ```bash
  trap '$AWS cloudformation deploy --stack-name ci-runner \
    --template-file build/template.yaml --s3-bucket "$B" --s3-prefix ci-runner \
    --capabilities CAPABILITY_NAMED_IAM --no-fail-on-empty-changeset \
    --parameter-overrides OnDemandVcpuCap=8' EXIT
  ```

- **Compare the code, not `CodeSha256`.** The hash covers the zip's timestamp
  too, so the same code gets a new one each time CloudFormation packs it. To
  check that a function runs a build's code, get the link to its zip:

  ```bash
  $AWS lambda get-function --function-name ci-runner-launcher \
    --query Code.Location --output text
  ```

  Then compare the zip's `index.js` with the function's `ZipFile` in
  `build/template.yaml`, decoded: it is a JSON string there.
- **Image changes need `main`.** A change under `image/` reaches the runners
  only once `image.yml` publishes it from `main` (see "Image changes land on
  `main` first" in [stack.md](stack.md)); a branch deploy can't prove it.
- **Clean up** what the proof made: throwaway canary branches, runner
  registrations and tasks made by hand.

## Push the image to ECR

`image.yml` pushes the runner image, with a SOCI v2 index, to the stack's
ECR repo on every `main` build (see "The runner image in ECR" in
[stack.md](stack.md)). There is nothing to rotate: the push assumes
`PowerUserPB-ci-runner-image-push` through GitHub OIDC, and no AWS key or
GitHub token is stored anywhere. Set it up once:

1. Deploy with the account's existing GitHub provider. In `zeroae-code` it
   is owned by another stack (see [traps.md](traps.md)):

   ```bash
   OIDC=$($AWS iam list-open-id-connect-providers --output text \
     --query "OpenIDConnectProviderList[?ends_with(Arn, '/token.actions.githubusercontent.com')].Arn")
   echo "$OIDC"     # arn:aws:iam::<account id>:oidc-provider/token.actions.githubusercontent.com
   make build
   $AWS cloudformation deploy --stack-name ci-runner \
     --template-file build/template.yaml --s3-bucket "$B" --s3-prefix ci-runner \
     --capabilities CAPABILITY_NAMED_IAM --no-fail-on-empty-changeset \
     --parameter-overrides ExistingOidcProviderArn="$OIDC"
   ```

   The override sticks, so later `make deploy`s keep it. In an account with
   no provider, leave it empty and the stack creates one.
2. Give `image.yml` the stack's outputs as repo variables:

   ```bash
   out() { $AWS cloudformation describe-stacks --stack-name ci-runner \
     --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
   gh variable set ECR_IMAGE --repo zeroae/ci-runner --body "$(out ImageRepositoryUri)"
   gh variable set AWS_IMAGE_PUSH_ROLE_ARN --repo zeroae/ci-runner --body "$(out ImagePushRoleArn)"
   ```

   Until both are set, a `main` build skips the ECR push and publishes only
   to GHCR.
3. Run a `main` build (`gh workflow run image.yml --repo zeroae/ci-runner --ref main`),
   then check that `:latest` is an index with both architectures and a SOCI
   index for each:

   ```bash
   $AWS ecr batch-get-image --repository-name ci-runner --image-ids imageTag=latest \
     --accepted-media-types application/vnd.oci.image.index.v1+json \
     --query 'images[0].imageManifest' --output text \
     | jq '[.manifests[] | {artifactType, arch: .platform.architecture}]'
   ```

   It should list `amd64` and `arm64` twice each: once with no
   `artifactType` (the image) and once with
   `application/vnd.amazon.soci.index.v2+json`.

## Create the App and the runner group (the wizard)

GitHub has no API that creates an App. The stack's setup URL posts the App
manifest from your browser, and you press one button. The wizard walks you
through it:

```bash
scripts/setup-github.sh
```

Its five stages:

1. **AWS session and the stack's URLs.** It finds the stack and its
   `SetupUrl`.
2. **Create the GitHub App.** It opens the setup URL. Sign in as an owner of
   `zeroae`, leave the name and settings as they are, and press *Create
   GitHub App*. GitHub sends you back to a page that says `Stored the GitHub
   App ...`. The setup function has exchanged the code and written `app_id`,
   `app_slug`, `private_key` and `webhook_secret` into the stack's secret. The
   key never leaves AWS. The wizard then checks that the setup URL answers
   **410**: from now on it refuses every request.
3. **Install the App on one private canary repo.** It asks for the repo's name
   (it must be private) and saves it as `CI_RUNNER_CANARY_REPO` in `.env`. On
   the install page, choose *Only select repositories* and pick only that
   repo.
4. **Create the `ci-runner` runner group.** It creates the org group
   `ci-runner` with *Selected repositories* (only the canary) and public
   repositories not allowed. It asks first, with a **y/N** prompt: type `y`,
   then Enter. Enter on its own means no. If the group already exists, the
   wizard makes sure it's selected-only with public repos off, and adds the
   canary.
5. **Verify.** It checks the group's settings and repos, and checks, through
   the App's own token, that the installation covers only the canary and that
   it subscribes to `workflow_job`.

The wizard can be re-run. Each stage skips what's already done, and `.env`
remembers the canary's name.

If GitHub says the App's name is taken, deploy with another name
(`--parameter-overrides AppName=<name>`, as above), then re-run the wizard.

To create the group by hand instead (`<repo>` is the first repo it serves):

```bash
REPO_ID=$(gh api repos/zeroae/<repo> --jq .id)
jq -n --argjson r "$REPO_ID" \
  '{name:"ci-runner", visibility:"selected", selected_repository_ids:[$r], allows_public_repositories:false}' \
  | gh api -X POST orgs/zeroae/actions/runner-groups --input -
```

## Turn a repo on and off

A repo is served when all of these hold:

1. it is private, in `zeroae`;
2. the App is installed on it;
3. it is in the `ci-runner` runner group;
4. its routing variable is set (for example `ZAE_CI_RUNNER`; see the
   [README](../README.md#moving-a-private-repos-jobs-onto-it)).

**On:**

1. Install the App on the repo. In the org's settings, open *GitHub Apps*,
   then *Configure* next to the App (`zeroae-ci-runner` unless `AppName` was
   changed). Under *Repository access*, add the repo, then *Save*. Keep *Only
   select repositories*.
2. Add the repo to the runner group:

   ```bash
   GROUP_ID=$(gh api orgs/zeroae/actions/runner-groups --paginate \
     --jq '.runner_groups[] | select(.name == "ci-runner") | .id')
   REPO_ID=$(gh api repos/zeroae/<repo> --jq .id)
   gh api -X PUT orgs/zeroae/actions/runner-groups/$GROUP_ID/repositories/$REPO_ID
   gh api orgs/zeroae/actions/runner-groups/$GROUP_ID/repositories --jq '.repositories[].name'
   ```

3. Set the variable last, once the repo's workflow routes through it:

   ```bash
   gh variable set ZAE_CI_RUNNER --repo zeroae/<repo> --body 1
   ```

   A job that queued while a step above was missing never gets a runner, even
   after the step is done: the webhook acts only on a job's `queued` event,
   and that came before the repo was served. Cancel the job and re-run it.

**Off:**

- **Quick, no code change** (the rollback): unset the variable. The next run
  goes back to `ubuntu-latest`.

  ```bash
  gh variable delete ZAE_CI_RUNNER --repo zeroae/<repo>
  ```

- **For good:** also remove the repo from the group, and from the App's
  installation (*Configure*, then remove it under *Repository access*).

  ```bash
  gh api -X DELETE orgs/zeroae/actions/runner-groups/$GROUP_ID/repositories/$REPO_ID
  ```

**Who a label-contract change affects:** `make consumers` (`scripts/consumers.sh`)
prints `repo  workflow  job  runs-on` for every job, in the group's repos,
whose `runs-on` names a capacity. It reads each repo's workflows directly,
since GitHub's code search misses private repos.

## Read a lost job

When AWS reclaims a Spot instance or a Fargate Spot task, GitHub usually marks the job failed, with *The
runner has received a shutdown signal*, *lost communication with the server*,
or (seen in the live FIS test) just *Process completed with exit code 130*
on the running step. On the same commit there is a failed check run from the App, named
`ci-runner / <job name>` and titled `Spot capacity reclaimed: re-run this job`.
Its summary names the instance (or the task's id) and links the run. Re-run
the failed job. Nothing retries it automatically.
One check run per job: the notifier skips a job whose commit has it already.

GitHub does not always fail the job. On 2026-11-16 an EC2 Spot reclaim left
a job `in_progress`, its step still running, for 15 minutes after the
instance was gone, until the run was force-cancelled. While the job is stuck
like that, `gh run rerun` is refused (`This workflow is already running`)
and `gh run cancel` is accepted but ends nothing. Force-cancel the run, then
re-run its failed jobs:

```bash
gh api -X POST repos/zeroae/<repo>/actions/runs/<run id>/force-cancel
gh run rerun <run id> --failed --repo zeroae/<repo>
```

A force-cancel ends **every** job still running in the run, the healthy ones
too, so let the run's other jobs finish first. The reclaim check run's
summary gives the force-cancel command with the run's id.

AWS warns 2 minutes before it takes the machine, and a job can finish inside
that. When the job ends with `success`, the check run turns `neutral`, titled
`The job finished despite the Spot reclaim warning`: no re-run is needed (the
webhook tells the notifier; see `docs/stack.md`, "Reporting a Spot reclaim").
A `failure` check run whose job passed anyway is safe to ignore. A re-run that
passes turns the first attempt's report `neutral` too. The notifier reports
only a job the machine's CI runner was running: a CI runner that took no job
(another one served its launch job) is not reported.

To list those check runs on a commit:

```bash
gh api repos/zeroae/<repo>/commits/<sha>/check-runs \
  --jq '.check_runs[] | select(.name | startswith("ci-runner /")) | [.name, .conclusion, .output.title] | @tsv'
```

A job lost **without** that check run most likely wasn't a Spot reclaim. Look in the
notifier's log for a line `reported <instance or task id>: <repo> job <id>`
(or `already reported ...`, or `survived: ...`). A line
`ignored <id>: its runner is not running job <id> (...)` means the machine's
CI runner ran no job when the warning came. An instance from `make hand-launch`,
or a task run by hand, carries no job tags, so the notifier ignores it and logs
`ignored: <instance> is no job instance of this stack` (`... no job task
...` for a task). A line `ignored <id>: AWS had no Spot capacity for it, so its runner
never started` almost always means that the task never had a machine, so nothing was
reclaimed (the exception is below): the launcher
tries a service job again ("Read the logs", below). A task's stop code is in
`describe-tasks` (below): `SpotInterruption` is a reclaim if the task ever had a machine
(it has a `pullStartedAt`, or a container with an exit code or a
`Cannot...ContainerError`), and otherwise most likely means that there was no Spot
capacity for it. The launcher and the notifier also count a network interface that is
`ATTACHED`, which can be the only sign while images are pulled. You can't see that one
afterwards: a stopped task shows its interface as `DELETED`. The notifier looks anew at
each event, so it may miss one that is gone by then, and log `had no Spot capacity` for a
reclaim. If it also logged `reported` for the task, that line is the right one. For a
service job lost before its first step, trust the launcher's log over `had no Spot
capacity` and over `describe-tasks`, since it remembers the interface. Go by the job's
`handoff` line, since a `no_capacity` line is about an earlier attempt: a `why` that
starts with `AWS had no` is a shortage, and one that starts with `The job's task ended
before its first step: Your Spot Task was interrupted` is a reclaim. After `taken over`,
the task had a machine, so a `SpotInterruption` is a reclaim. A job that sits
*Waiting for a runner* is not lost: see [traps.md](traps.md), then the launcher's
log.

## Read the logs

Each Lambda logs to `/aws/lambda/ci-runner-<name>` (kept 30 days):

```bash
$AWS logs tail /aws/lambda/ci-runner-launcher --since 1h            # add --follow to watch
$AWS logs tail /aws/lambda/ci-runner-webhook  --since 1h
$AWS logs tail /aws/lambda/ci-runner-sweeper  --since 1h
$AWS logs tail /aws/lambda/ci-runner-notifier --since 1d
```

**The webhook** logs one JSON line per accepted job, `{"enqueued": "<repo>",
"job_id": ..., "label": ...}`, and `{"refused": "<repo>", "visibility": ...}`
for a job from any repo but a private `zeroae` one (fence 3), `{"ignored":
"<repo>", "job_id": ..., "why": ...}` for a job of our shape with no job label,
or a bad one (see "The job label" in `stack.md`), and `{"anomaly": "runner of
another job", "runner": ..., "launched_for": <job id>, "took": {...}}` if a
runner starts a job other than its own, which only a job without a job label
can make it do (`docs/traps.md`). Everything else it ignores without a log line.

**The launcher** logs one JSON line per job, carrying the job's fields plus one
of:

| Field | Meaning |
|---|---|
| `"launched": "i-..."`, `"runner"`, `"label"` | an instance is up for the job; with `"swapped": [...]`, because the machines launched for it ran other jobs (a swap, see `docs/traps.md`) |
| `"served": "i-..."` | a machine launched for the job is still up and its runner idle; the job is checked again in 5 minutes |
| `"waiting": "relaunch <n> from <time>"` | the job's runners never took it; it is relaunched no sooner than that |
| `"deferred": "20+8 of 24 spot vCPUs"` | the job's 8 vCPUs would take the capacity's 20 over its budget of 24; the job is back on the queue in 60 s. With `"kept_vcpus": 10`, 10 more are kept from it, for jobs before it in line and for launches whose machine isn't listed yet, so it can wait although its own would fit |
| `"no_line": "query: ..."` | that call to the waiting table failed, for that reason. A failed `putItem` leaves the job's place as it was, or the job without one: later jobs may overtake it, and its launch may not count. After a failed `query` it doesn't see the jobs before it or the launches under way. So while this lasts, small jobs can overtake a large one, and a burst can go over the budget. After a failed `deleteItem` the job's vCPUs stay kept until its place lapses: 4 minutes, or 15½ if its launch had begun |
| `"dropped": "completed"` (or another status) | the job no longer waits (cancelled, or taken by another runner); nothing launched |
| `"retrying": "job not readable yet"`, `"since"` | GitHub answered 404 for a job the launcher never read: it does for a second or two after it sends `queued`. The job is read again in 10 s, for up to 5 minutes from `since` |
| `"dropped": "job not found"`, `"never_readable_s": 300` | the job still read 404 that long after its first 404; nothing launched. Read the job yourself (`gh api repos/<repo>/actions/jobs/<id>`); if it is queued, cancel and re-run it |
| `"dropped": "job not found"` with no `never_readable_s` | GitHub answered 404 for a job read before (it had a launch, or was deferred or served before): the job is gone, such as a deleted run |
| `"dropped": "queued too long"`, `"queued_h"` | GitHub still had the job queued 25 hours after its first message, past GitHub's own 24-hour limit; the launcher gave up. Cancel and re-run it |
| `"dropped": "malformed message"` | a message it can't read, consumed |
| `"no_capacity": "ci-fargate-spot"`, `"reason"`, `"attempt"`, `"waited_s"` | AWS had no capacity there for a service job, for the reason ECS gave. The launcher asks again now, for the `attempt`th time, `waited_s` after the first; it goes on for up to 5 minutes. The job's `handoff` line still follows |
| `"handoff": "taken over"`, `"task"`, `"version"` | a service job runs in its own task, on that version of the patched runner; its `launched` line follows |
| `"handoff": "cancelled"` | a service job was cancelled before its task took it over; with a `task` if one was started |
| `"handoff": "failed"`, `"why"` | a service job failed before its first step, for that reason, which is also the message on the job in GitHub. It has a line for each service that failed, with a link to its log (CloudWatch console, signed in to the stack's account). With `"unreported": true`, the message may be missing there. The queue's message is consumed: re-run the job |
| `"unstopped": "..."` beside a `handoff` | the launcher could not stop the job's task, for that reason. Without a `task`, ECS never said whether it started one: look with `$AWS ecs list-tasks --cluster ci-runner --started-by <the job stack's name>`. Stop it yourself (`$AWS ecs stop-task --cluster ci-runner --task <arn>`), or the sweeper does 2 hours after its start |
| `"handoff": "not seen"`, `"why"` | the launcher ran out of time before the job's first step. Its task may still have run it: look at the job on GitHub |
| `"unassigned": "..."` | GitHub gave a service job to no runner, as behind a concurrency group, or gave its runner another job (a swap). It is tried again at the next check, 5 minutes on, from the end of the waiting line |
| `"error": "..."` | the attempt failed; the message comes back in 120 s, and after 5 failures it goes to the dead-letter queue. `no instance launched: <code>: <message>` carries EC2 Fleet's errors |

To count how the handoffs of service jobs ended, and list the ones that were lost
(`--start-time` takes up to 30 days back, as long as the log is kept):

```bash
insights() {
  id=$($AWS logs start-query --log-group-name /aws/lambda/ci-runner-launcher \
    --start-time "$(date -d '-30 days' +%s)" --end-time "$(date +%s)" \
    --query-string "$1" --query queryId --output text)
  sleep 5
  $AWS logs get-query-results --query-id "$id" --output json \
    | jq '{status, results: [.results[] | map(select(.field != "@ptr") | {(.field): .value}) | add]}'
}
insights 'filter ispresent(handoff) | stats count(*) as jobs by handoff'
insights 'filter handoff in ["failed", "not seen"] | fields @timestamp, repo, job_id, why, unreported, task | sort @timestamp desc'
```

To count the shortages of capacity: how many jobs met one, how often each asked again,
and the longest wait; and how many of them failed for it:

```bash
insights 'filter ispresent(no_capacity) | stats count_distinct(job_id) as jobs, count(*) as retries, max(waited_s) as longest_s by no_capacity, bin(1d)'
insights 'filter handoff = "failed" and why like /^AWS had no / | stats count(*) as jobs by bin(1d)'
```

A job whose first attempt was refused, and that then ended before a second one, has no
such line.

If `status` is `Running`, the counts are partial. Ask again.

For setup refusals, look for `"handoff": "failed"` and read `why`. An
unsupported ordinary service setting gives a reason starting with
`This job can't run with its services`. Filtering by that prefix misses
volume marker refusals such as an invalid `SAVE`, a second marker or a
missing workspace path. See [Troubleshoot setup](#troubleshoot-setup).

If the launcher itself crashed, there is no line, and GitHub fails the
job about 10 minutes later, as it does an `unreported` one.

To count what is waiting, and what has failed for good:

```bash
for q in JobQueueUrl JobDeadLetterQueueUrl; do
  url=$($AWS cloudformation describe-stacks --stack-name ci-runner \
    --query "Stacks[0].Outputs[?OutputKey=='$q'].OutputValue" --output text)
  echo "$q $($AWS sqs get-queue-attributes --queue-url "$url" \
    --attribute-names ApproximateNumberOfMessages --query Attributes.ApproximateNumberOfMessages --output text)"
done
```

**A Fargate task's runner** logs to `/ecs/ci-runner-runner` (kept 7 days),
one stream per task, `runner/runner/<task id>` (a service of a service job
has its own, `runner/<service id>/<task id>`): `Listening for Jobs`, then
`Running job: <name>`, or the idle exit's `ci-runner: no job within 900s,
stopping`. The launcher's `launched` line names the task's ARN; its last part
is the task id.

```bash
$AWS logs tail /ecs/ci-runner-runner --since 1h --format short
$AWS ecs list-tasks --cluster ci-runner                     # the live tasks
$AWS ecs describe-tasks --cluster ci-runner --tasks <arn> --include TAGS \
  --query 'tasks[].[lastStatus,capacityProviderName,stopCode,stoppedReason]'
```

**The sweeper** runs every 10 minutes. Its usual log lines include
`sweeper: terminated i-...` (an instance launched over 2 hours ago),
`sweeper: stopped arn:aws:ecs:...:task/ci-runner/<id>` (a task launched over
2 hours ago; its `stoppedReason` says `ci-runner sweeper`),
`sweeper: removed runner <name> (id <id>)` (an offline registration with no
instance or task),
`sweeper: out of time; registrations left for the next run: <count>`,
`sweeper: deleting job stack <name>` (a service job's stack, once its task has
stopped or if it never started), or that it skipped the registrations: `the
GitHub App is not set up yet`, or `no runner group named ci-runner yet`. If the
last deletion of a job stack failed, its line goes on `again, its last deletion
failed: <reason>` (see "Delete a job stack that won't go"). A failure on GitHub
or CloudFormation logs `sweeper: <error>`, and the run fails once the other steps
are done. For disk deletions and deferrals, see
[Check a Fargate workspace disk](#check-a-fargate-workspace-disk). An instance
or task lookup failure ends the run with Lambda's error line.

```bash
make runners     # the stack's instances that are not terminated
make sweep       # run the sweeper now; prints {"terminated": [...], "stopped": [...], "removed": [...], "deleted": [...], "reclaimed": [...]}
```

## Find an artifact

The artifact store (see "The artifact store" in [stack.md](stack.md)) keeps
each file at `<repository_id>/<run_id>/<run_attempt>/<name>` in the bucket
`ArtifactBucketName`, for 7 days. The first part is the repo's id, not its
name, so look it up first; the run id is the number in the run's URL:

```bash
BUCKET=$($AWS cloudformation describe-stacks --stack-name ci-runner \
  --query "Stacks[0].Outputs[?OutputKey=='ArtifactBucketName'].OutputValue" --output text)
REPO_ID=$(gh api repos/zeroae/<repo> --jq .id)
$AWS s3 ls "s3://$BUCKET/$REPO_ID/<run id>/" --recursive    # every attempt's files, with sizes
```

Listing and deleting work from anywhere. Reading or writing an object does
not: the bucket policy refuses `s3:GetObject` and `s3:PutObject` from outside
the stack's VPC, the owner's CLI included (`403`, an explicit deny). To read
one, presign a GET with your own credentials and fetch it from a runner,
which is inside the VPC. A task run by hand (see "Run a task by hand", with
the same `out` and `NET`) needs no runner registration for it:

```bash
URL=$($AWS s3 presign "s3://$BUCKET/$REPO_ID/<run id>/<attempt>/<name>" --expires-in 900)
$AWS ecs run-task --cluster ci-runner --task-definition "$(out TaskDefinitionArn)" \
  --capacity-provider-strategy capacityProvider=FARGATE_SPOT,weight=1 --network-configuration "$NET" \
  --overrides "$(jq -nc --arg url "$URL" '{containerOverrides: [{name: "runner",
    command: ["bash", "-c", "curl -sSf -o /tmp/a \"$URL\" && wc -c /tmp/a && sha256sum /tmp/a && file /tmp/a"],
    environment: [{name: "URL", value: $url}]}]}')" \
  --tags key=ci-runner:stack,value=ci-runner \
  --query 'tasks[0].taskArn' --output text
$AWS logs tail /ecs/ci-runner-runner --since 10m --format short   # its stream is runner/runner/<task id>
```

The URL works for 15 minutes from inside the VPC, and anyone who can
describe the task sees it in its overrides. For a file that must stay
secret, fetch it with `zeroae/actions/download-artifact` in a job of the repo
instead.

**The broker's log**, `/aws/lambda/ci-runner-artifact-broker`, has one JSON
line per request; its format, and the refusal codes, are under "The artifact
store" in [stack.md](stack.md#the-artifact-store):

```bash
$AWS logs tail /aws/lambda/ci-runner-artifact-broker --since 1h
$AWS logs filter-log-events --log-group-name /aws/lambda/ci-runner-artifact-broker \
  --start-time $(( ($(date +%s) - 86400) * 1000 )) \
  --filter-pattern '"<run id>"' --query 'events[].message' --output text   # the run's lines, last 24 h
```

- `not_found`: look for the upload's `grant` line, or its refusal, in the
  same run; a name saved in a later attempt is never visible to an earlier
  one, and files expire after 7 days.
- `exists`: another job of the attempt saved the name (a matrix needs a name
  each), or the same job ran twice.
- `bad_token` with "audience": the job asked for its token with the wrong
  audience.

**Removing the bucket.** It has `DeletionPolicy: Retain`, so deleting the
stack (or the bucket's resource) leaves it, with whatever it holds. Emptying
it needs only list and delete, so it works from outside the VPC:

```bash
$AWS s3 rm "s3://$BUCKET" --recursive
$AWS s3api delete-bucket --bucket "$BUCKET"
```

The bucket isn't versioned, so that empties it. A stack created again with
the same name and account would try to create the same bucket name and fail
while the old one remains.

## Try the broker invoker role and roll back

Follow [Proving a change live](#proving-a-change-live) in the agreed
scope. Read the two ARNs and broker name locally.

```bash
make -s outputs | awk '$1 == "ArtifactRoleArn" || $1 == "BrokerInvokerRoleArn" || $1 == "ArtifactBrokerFunctionName"'
```

Both actions at `v1` use the broker invoker role by default since
[v1.1.0](https://github.com/zeroae/actions/releases/tag/v1.1.0) (#129).
Verify the resolved revisions and both effective inputs. Keep the region
and function name at their defaults on this stack.

For a standalone artifact proof use a unique approved temporary branch
and workflow in the private canary. Replace the example branch filter.
For [workspace reuse](#prove-workspace-reuse) put just the two jobs
under `jobs` in the scoped workflow, keeping its push filters. Add
the workflow-level `env` only for the override. Use fresh runs.

| Run | What to put in the workflow below |
|---|---|
| Current defaults | Omit the top-level `env` and both `role-arn` lines. |
| Roll back | Include both `role-arn` lines and set `ARTIFACT_ROLE_ARN` to the value of `ArtifactRoleArn`. |

```yaml
on:
  push:
    branches: [prove-broker-role]
env:
  ARTIFACT_ROLE_ARN: "<paste the selected ARN here>"
jobs:
  upload:
    permissions:
      id-token: write
    runs-on: [self-hosted, ci-fargate, ci-cpu-2, x64, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-upload-${{ strategy.job-index }}"]
    outputs:
      sha256: ${{ steps.file.outputs.sha256 }}
    steps:
      - id: file
        run: |
          echo 'broker migration' > scratch.txt
          echo "sha256=$(sha256sum scratch.txt | cut -d' ' -f1)" >> "$GITHUB_OUTPUT"
      - uses: zeroae/actions/upload-artifact@v1
        with:
          name: scratch.txt
          path: scratch.txt
          role-arn: ${{ env.ARTIFACT_ROLE_ARN }}
  download:
    permissions:
      id-token: write
    needs: upload
    runs-on: [self-hosted, ci-fargate, ci-cpu-2, x64, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-download-${{ strategy.job-index }}"]
    steps:
      - uses: zeroae/actions/download-artifact@v1
        with:
          name: scratch.txt
          role-arn: ${{ env.ARTIFACT_ROLE_ARN }}
      - env:
          EXPECTED: ${{ needs.upload.outputs.sha256 }}
        run: printf '%s  scratch.txt\n' "$EXPECTED" | sha256sum --check
```

For each run, privately record the run and attempt, both action
revisions, effective role, upload and downstream download grants,
and checksum result. Match both STS assumptions to the jobs and step
times in CloudTrail. The broker grant alone does not identify the
invoking role. If a transfer fails, preserve the failure evidence and
still check the rollback route. For every proof using the original ARN,
even a failed one, record the **initial run's UTC creation time** privately
(GitHub run `created_at`, including the run ID and attempt). Hand it to
the #130 owner to recheck the 30-day cutoff. Rerunning an attempt keeps
the original start of that window. Delete only verified proof objects by
exact key when authorized, otherwise track their seven-day expiry.
Remove any standalone proof branch and workflow you created. Report
gaps to the coordinator without private names, links or credentials.

## Proposed broker role migration

[The original compatibility proof](https://github.com/zeroae/ci-runner/pull/137)
covered `v1.0.0` defaults (artifact role), opt-in and rollback.
[#129](https://github.com/zeroae/ci-runner/issues/129) shipped both new
defaults. Immutable older pins still select their original code. See
[upgrading both actions](https://github.com/zeroae/actions/blob/v1.1.0/README.md#upgrading-both-actions)
for explicit and inherited overrides and custom stacks.

Spec #123 extends only `BrokerInvokerRole` to the volume broker. Keep
`ArtifactRole` artifact-only. Preserve both outputs, broker name and
trust. During the overlap, an artifact caller can roll back with the
original ARN on both actions. Workspace saves need the new role.

**Retirement is separate** (#130). Check version and commit pins,
reusable workflows, explicit ARNs, dormant callers, queued and active
jobs and old sessions. Account for the
[30-day rerun window](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)
from the last affected initial run. A quiet log interval is insufficient.
Unresolved coverage or timing blocks retirement. Removing the old role
and output needs its own owner-approved rollout. The
[shared role decision](adr/0000-004-shared-broker-invoker-role.md)
remains Proposed.

## Diagnose a missing volume save

Start with the **writer**, then repeat for the reader. In a private
Bash session set `REPO` to `owner/repo` and `JOB_ID` to the numeric
workflow job ID from GitHub. Use [the stack's AWS command](#runbook).
Keep tracing off. Derive the check-run ID separately from the job's
`check_run_url`. Reruns and matrix jobs need their own lookup.

The first two log queries match the workflow job. Launcher skips and
the other three queries also require the full
[attempt key](stack.md#saving-and-publishing-a-workspace).
The server filter narrows the search. `jq` checks exact equality and
prints only event time (epoch ms), component, outcome, reason code and
published generation. Keep the keys, receipts, URLs and raw events private.

```bash
set -euo pipefail
REPO_ID=$(gh api "repos/$REPO" --jq .id)
JOB=$(gh api "repos/$REPO/actions/jobs/$JOB_ID")
ATTEMPT=$(jq -er --arg repo "$REPO_ID" --arg id "$JOB_ID" '
  select((.id | tostring) == $id)
  | [.run_id, .run_attempt, (.check_run_url | split("/") | last)]
  | [$repo] + map(tostring)
  | select(all(.[]; test("^[1-9][0-9]*$")))
  | "attempt/" + join("/")' <<<"$JOB")
jq '{status, conclusion}' <<<"$JOB"
SINCE=$(( ($(date +%s) - 86400) * 1000 ))
for group in webhook launcher volume-broker volume-publisher sweeper; do
  case "$group" in
    webhook|launcher) key=$JOB_ID ;;
    *) key=$ATTEMPT ;;
  esac
  $AWS logs filter-log-events --log-group-name "/aws/lambda/ci-runner-$group" \
    --start-time "$SINCE" --filter-pattern "\"$key\"" --output json |
    jq -r --arg group "$group" --arg job "$JOB_ID" --arg attempt "$ATTEMPT" '
      .events[] | .timestamp as $time
      | (.message | capture("(?<body>\\{.*\\})\\s*$").body | fromjson?)
      | if $group == "webhook" or $group == "launcher" then
          select((.job_id | tostring) == $job)
          | select(.enqueued or .handoff)
          | ([if .enqueued then "enqueued" else .handoff end,
              if .volumeCleanupPending then "cleanup_pending" else "-" end, "-"],
             (select(.attempt == $attempt and
               (.volumeSaveSkipped | IN("history_unavailable", "selection_exhausted", "snapshot_unverified")))
              | ["skipped", .volumeSaveSkipped, "-"]))
        else
          select(.attempt == $attempt)
          | [.state // "refused", .refused // .reason // "-", .generation // "-"]
        end
      | [$time, $group] + . | @tsv'
done | sort -n
```

Increase the one-day window to cover delayed cleanup. Allow for log
delivery and retention. Missing logs alone prove nothing. For a launcher
failure check the setup message privately. For an opted-out reader expect
no broker invocation. A launcher skip appears alongside the handoff
only for a verified writer. Setup warns and installs no completion hook.
Missing cleanup, a failed
[path check](persistent-volumes.md#checkout-and-secrets) or a failed
flush also skips the call. Check the job's workspace warning.
A refusal before token and ID verification has no
attempt key and cannot be attributed from these logs.

| Outcome | Meaning and next check |
|---|---|
| Launcher `skipped history_unavailable` | The launcher could not verify the history or apply a recorded restore. Check catalog availability and the selected generation. The attempt row may be absent. |
| Launcher `skipped selection_exhausted` | Selection failed again after a fresh lookup. Check for concurrent publication, expiry or reader contention. |
| Launcher `skipped snapshot_unverified` | Check snapshot availability, completion, encryption, size and storage tier. A confirmed missing snapshot permits a cold save. |
| Broker `pending` | The snapshot ID and pending membership were committed before acknowledgement. Replays can log the same receipt. A hook timeout may still leave one. |
| Broker `skipped paused` | [New saves are paused](#pause-and-resume-workspace-saves). The hook warns of a refusal. This request made no claim. Check for an earlier invocation still in flight. |
| Broker `skipped quota` | The repository already has 100 histories reserved or retained. An existing history can still be replaced. |
| Broker `refused` | Check `ineligible`, `job`, `workspace` or `superseded` against the binding. For `uncertain` or `unavailable` look for recovery. Never create a second snapshot by hand. |
| Publisher `retry` | Check job, claim and snapshot evidence again. Recovery runs every minute for up to 30 minutes from the claim. |
| Publisher `abandoned` | `job_unsuccessful`, `snapshot_error`, `superseded` or `expired`. A restore can supersede a cold save by refreshing the same generation. |
| Publisher `published` | A generation won. Verify the current history separately in case it has since expired or been replaced. |
| Sweeper `deferred` or `cleanup_failed` | Ownership was uncertain or cleanup failed. Check the five tags, source and reader protection, then the next scheduled sweep. |
| Sweeper `retired` or `cleared` | Retirement finished or a stale attempt without a snapshot was cleared. Verify actual absence separately. Disk and reader cleanup also have [text logs](#check-a-fargate-workspace-disk). |

For current evidence, read the base table consistently. The attempt's
`generation` is what the launcher observed. The history holds the
published number. Keep the full rows local. These reads are separate
observations and can straddle a transaction.

```bash
volume_row() {
  $AWS dynamodb get-item --table-name ci-runner-volumes --consistent-read \
    --key "$(jq -nc --arg pk "$1" '{pk:{S:$pk}}')" --output json |
    jq -c '.Item // {}'
}
ROW=$(volume_row "$ATTEMPT")
jq '{state:.state.S, eligible:.eligible.BOOL, save:.save.BOOL,
     observed:.generation.N, restored:(.source.M.snapshot.S != null)}' <<<"$ROW"
DEST=$(jq -r '.destination.S // empty' <<<"$ROW")
if [[ -n $DEST ]]; then
  volume_row "pending/$DEST" | jq --arg a "$ATTEMPT" \
    '{pending: ((.attempts.SS // []) | index($a) != null)}'
  volume_row "$DEST" | jq --argjson row "$ROW" \
    '{generation:.generation.N, expiresAt:.expiresAt.N,
      matchesWriter:(.snapshot.S != null and .snapshot.S == $row.snapshot.S),
      matchesSource:(.snapshot.S != null and .snapshot.S == $row.source.M.snapshot.S)}'
fi
```

An absent row can mean incomplete launch evidence or completed cleanup.
For a cold reader compare both attempts' repository ID, default branch,
caller file, YAML job ID, marker ID and architecture. Check expiry and
snapshot availability at selection. A reader can start before publication.
If the history looks expired, check `readers/<snapshot id>` privately for
a later `expiresAt` matching the destination and generation. A confirmed
restore can be recorded there before the next sweep.
If bytes vanish during checkout, check [checkout inputs and the remote](persistent-volumes.md#checkout-and-secrets).

## Publish, prove or roll back the patched runner

The **patched runner** is GitHub's runner with our patch, for service jobs
(see "The patched runner" in [stack.md](stack.md)). Its versions sit in the
stack's bucket `RunnerBucketName`. The object `live` names the one in use, and
`candidate` the one under test, which only the canary repo's service jobs use.
None of this deploys the stack. Publishing needs Docker, for the .NET SDK, and
works from an x64 or an arm64 machine: either builds a version for both.

**`make runner-test` and `make runner-publish` test only the architecture of the machine
they run on.** A pull request tests both, each on a machine of its own, and so does the
weekly update, but only for a version that isn't published yet.

**GitHub sets a deadline.** It stops giving jobs to a runner 63 days after a
newer version is available, or sooner for a critical security fix. The weekly
update keeps ahead of it, so the commands from "Publish" on are for when you want
to do a step yourself.

### Keep the patched runner up to date

Every Monday the workflow `patched-runner.yml` takes GitHub's newest release,
applies our patch, tests, publishes, proves it with the canary repo's service job on
`x64` and `arm64`, and puts it live. A change under `patched-runner/` that reaches `main` starts the
same. If any step fails, the live version stays, the run is red, and an issue opens
(see "When the update opens an issue"). If the newest version is already live,
nothing happens. If it is refused, the update skips it, and the issue opens too.

**Set it up once.** After a deploy that has the role's rights on the runner bucket,
set the repo variable it reads (`out` is in "Push the image to ECR"):

```bash
gh variable set RUNNER_BUCKET --repo zeroae/ci-runner --body "$(out RunnerBucketName)"
```

It also needs what a proof needs, listed below.

**Start an update by hand**, for example the same day as a critical security fix:

```bash
make runner-update                     # to GitHub's newest release
make runner-update RELEASE=2.339.1     # to that release, an older one too
gh run list --workflow patched-runner.yml --branch main --limit 3
```

Only `main` can run it. An update that starts while another runs waits for it. To
try a failed one again, start a new update. "Re-run failed jobs" goes on with the
version of the old run. If its proof failed, it fails again, since that version is no
longer the candidate. If only going live failed, the version goes live with the proof
it has, unless a newer GitHub release is live by then (below). A version that was
published but not proved is proved again without a new build. After an update to an older
release, the next weekly one goes back to the newest.

**Running a run's jobs again never touches the issue**, however it ends, since the jobs
that aren't run again keep their old results. Its log says `this run was run again`. To
bring the issue up to date, start a new update: `make runner-update`. Do the same if only
the `report` job failed.

**A run whose patch is not `main`'s any more stops by itself**, for example an old run
that is started again. It looks when it starts and again just before it puts a version
live, and compares only the files that decide a version (`listener.patch`, `start.py`,
`hook.js`, `save.js` and `build.sh`), so any other merge doesn't stop it. Its log says `main has
newer files`, nothing goes live, and the issue stays as it is: the change to those
files started a run of its own. It looks once more before it reports, so the issue also
stays as it is if the run failed, or if its version went live before `main` changed.

**So does a run that would go back to an older GitHub release**, just before it puts
its version live. Its log says `is live, of a newer release`, and the issue stays as it
is, also if the run fails before that. A release that you named may be older.

**Hold the updates** while someone proves a branch on the live stack: an update
takes over the candidate, and its proof would run through that branch's launcher.

```bash
gh run list --workflow patched-runner.yml --branch main --limit 3     # none in progress or queued
gh workflow disable patched-runner.yml
# ... the proof, and the merge if you copied a new proof workflow (below) ...
gh workflow enable patched-runner.yml
make runner-update                     # what was missed meanwhile
```

While it is disabled, nothing starts it: not the schedule, a change on `main` or
`make runner-prove`. Pull requests that touch the patched runner aren't built.

**Before you merge a change under `patched-runner/`**, do these two, because the merge
starts an update, and its proof uses the live launcher and the canary repo's copy of the
workflow:

1. Deploy the launcher, if the change needs a newer one than the deployed one.
2. Copy `patched-runner-proof.yml` to the canary repo, if it changed (see "The proof needs,
   once").

If you didn't, the proof most likely fails and the live version stays. Do them then, and
start an update: `make runner-update`.

If you copy the workflow, hold the updates (above) from the copy until the merge. Until then
an update builds `main`'s files, which may not pass the new proof, and an issue opens for
nothing. Turn the workflow on just before you merge, so that the merge starts the update.

**GitHub turns the schedule off after 60 days without activity in a public repo.**
`gh workflow list --all` then shows `disabled_inactivity`. Turn it on again, and
catch up:

```bash
gh workflow enable patched-runner.yml
make runner-update
```

`image.yml` has a schedule too, and is turned off the same way.

### When the update opens an issue

"The patched runner is not updated" is open for as long as that is true. Service
jobs go on with the live version until the date in the issue. Each failed update
rewrites its text, so keep notes in comments. It closes by itself: don't close it by
hand, or the next failure opens another. If a good run leaves it open, its log says why,
such as that the run was run again: the next update that finds all well closes it. After
an update to an older release that you named, an open issue stays open, with the new live
version and its date.

The issue names the step. Its link leads to the run, whose log says why:

| Step | What to do |
|---|---|
| finding the release | GitHub didn't answer, or its release has no commit yet, or lacks an archive or its checksum, and the log says for which architecture. Start again: `make runner-update`. If a release was named, check its number: `gh release list --repo actions/runner` |
| reading the published versions | the workflow can't read the bucket. Check the repo variables `RUNNER_BUCKET` and `AWS_IMAGE_PUSH_ROLE_ARN` (`gh variable list`), and that the stack with the role's rights is deployed (`make deploy`). If the log says that the run's files could not be compared with `main`'s, GitHub didn't answer. Then `make runner-update` |
| applying the patch | GitHub changed the code that we patch. Mend the patch (below) |
| testing | the run shows which architecture failed, `test (x64, …)` or `test (arm64, …)`, and its log which test. `make runner-test RELEASE=<release>` runs them again, for your machine's architecture only. If a test of GitHub's that has nothing to do with our patch failed, it may be one that fails now and then under load, such as `CanceledBackgroundStepDoesNotAffectJobResult`: `make runner-update`. If GitHub changed what we patch, mend the patch (below) |
| building | `make runner-build RELEASE=<release>` shows the same error. If the patch no longer compiles, mend it (below) |
| publishing | an upload or the candidate pointer failed. `make runner-update` goes on from there, and replaces half an upload |
| proving | the canary repo's service job failed on `x64` or on `arm64`, never got a runner, or didn't finish in 20 minutes: `make canary-runs` lists the run, which has a job for each. Or that repo's copy of the workflow is an old one, and the log says so. See "A failed proof" below. If the log says that the job could not be cancelled, it may still run: cancel it in the canary repo |
| going live | `make runner-versions` shows which version is live. If the new one isn't, someone refused it meanwhile, or changed the live version, or GitHub didn't answer: `make runner-update`. If it is, the job was lost just after it: `make runner-live VERSION=<version>` adds its line to the record if that is missing, and `make runner-update` closes the issue |

A step that was cancelled or ran out of time has nothing to mend:
`make runner-update`. If the issue says that the candidate was not cleared, end the
test: `make runner-candidate-clear`.

**A red run that opened no issue.** Its `report` log says why. A run that was run again,
that has older files of ours than `main`, or that is for an older release than the live
one says nothing of how things are now: `make runner-update` does. If the run's version
is live, only what comes after failed, and the log says what is left to do:

- the `live` job is red, but `make runner-versions` shows its version as live: the job
  was lost just after it moved the pointer. `make runner-live VERSION=<version>` adds its
  line to the record if that is missing.
- `the candidate was not cleared`: `make runner-candidate-clear`. The next update
  clears it too, if it still names a version that is live or refused by then.
- `the old versions were not removed`: `make runner-clean`. If it says that the record
  does not end with the live version, add the missing line first:
  `make runner-live VERSION=<the live version>`. A version is live as soon as the
  pointer names it, so a record that couldn't be written is a warning, not a failure.

**Mend the patch.** Get the patched source of that release, edit it, and write the
patch back:

```bash
patched-runner/build.sh source <release>     # leaves build/patched-runner/src, also if the patch doesn't apply
# If it doesn't apply, apply what fits. Each .rej file holds what didn't: put that in by hand, then delete the file
git -C build/patched-runner/src apply --reject "$PWD/patched-runner/listener.patch"
# ... edit build/patched-runner/src ...
git -C build/patched-runner/src add -N .
git -C build/patched-runner/src diff -- src/Runner.Listener src/Runner.Worker src/Test > patched-runner/listener.patch
make runner-test RELEASE=<release>
```

Open a pull request with it. Its merge starts an update.

**A failed proof.** The version is published, so the next update only proves it
again. Find out which of these it is:

- **The patch needs a newer launcher** than the deployed one. Deploy it (see "Deploy
  and update the stack"), then `make runner-update`.
- **The proof itself couldn't run**: its log says `PROOF_APP_ID is not set`, or that
  GitHub answered 401, 403, 404 or 422 (the canary repo's copy of the proof workflow
  is an old one), or that `no job ran on arm64`, which is an old copy too: copy it
  again. So is one with `the run passed, but its proof job on arm64 ended as` something else
  than a success: ours fails with any of its jobs. Check what the proof needs, at the end
  of "Publish by hand". Meanwhile, prove the version by hand as described there, and
  make it live.
- **A job never got a runner**: the log and the issue both say so, and the log names the
  architecture if it was only one. If the log also says that the other job failed, start
  with that one: "The job ran, and failed", below. A job without a runner can be the
  version's fault or not. The launcher's log says which (see "Read the logs"), in the
  lines of the canary repo's job at the time of the proof:
  - `deferred`: the job waited for `ci-fargate`'s vCPU budget, for example behind a larger
    job, or the proof's `arm64` job behind its `x64` one, if there was room for only one
    of them. That is no fault of the version. Once the capacity is free: `make runner-update`.
  - `error`: with `the patched runner stopped before it held the job`, the version's
    runner crashed, which is most likely the patch: mend it. Any other message names what
    the launcher could not do.
  - `unassigned`: the runner came up, and GitHub gave it no job, or another one. Try once
    more: `make runner-update`. If it happens again, suspect the version.
- **The job failed before its first step.** The proof's log says only `the proof job
  ended as failure`. The job in the canary repo has no steps, and its message is the
  `why` of the launcher's `"handoff": "failed"` line (see "Read the logs"):
  - `AWS had no ci-fargate capacity for this job`: no fault of the version. Try again
    later: `make runner-update`.
  - `the patched runner stopped while it held the job`: most likely the patch: mend it.
    Nothing is left to tell GitHub, so only the launcher's line has this message
    (`"unreported": true`), and GitHub fails the job about 10 minutes later.
  - `the patched runner stopped before it held the job` or `the patched runner did not take
    the job GitHub gave it`: most likely the patch too: mend it. The first is never on the
    job's page, and the second may be missing there (`"unreported": true`). GitHub then
    fails a job that is still in progress about 10 minutes later.
  - `the runner exited with code ...`: the version's runner failed inside the task, so
    suspect the patch. Read the task's log.
  - a service that failed to start: read the reason, and its log if the message links to
    one. The proof's Postgres is the same for every version, so try once more first.
  - any other message says what went wrong, such as the AWS account's own vCPU limit.
- **The job ran, and failed.** Read its log in the canary repo, and the launcher's
  (see "Read the logs"). If it says that the repo has no secret `POSTGRES_PASSWORD`,
  set it, as at the end of "Publish by hand". If the fault is in the patch, mend it.
  If it passes when tried again, start an update.

**A refused version.** Someone rolled back from the version that GitHub's newest
release makes, so the update skips it, and the live one grows old. Fix what was
wrong with it: a change to the patch makes a new version, which is not refused. A
newer GitHub release does too. If nothing was wrong after all, accept it:

```bash
make runner-live VERSION=<version>           # removes the mark; "removed" in make runner-versions: publish it first
make runner-update                           # finds it live, and closes the issue
```

**The date.** If the issue calls it an estimate, GitHub had given none. Ask again,
for the GitHub release of the live version (`gh` needs `admin:org`):

```bash
make runner-versions                                                         # which is live
gh api /orgs/zeroae/actions/runners/deprecations/2.339.1 --jq .runtime_deprecates_at    # empty: no date yet
gh release list --repo actions/runner --exclude-pre-releases                 # else 63 days from the first newer one
```

**When the date is near** and the newest release still can't go live, win time, in
this order:

1. If the version is published and only its proof can't run, prove it by hand and
   make it live ("Publish by hand").
2. Update to a release between the live one and the newest, if our patch still
   applies to it: `make runner-update RELEASE=<release>`. It lasts longer than the
   live one. The issue stays open and gives the new date, and the next weekly update
   tries the newest again.
3. If the newest is refused for a fault that is smaller than having no service jobs,
   accept it.
4. Once the date has passed, service jobs no longer start. Ordinary services
   also run on `ci-spot` or `ci-ondemand`, which do not use the patched runner.
   Remove any volume marker and check that the checkout fits on the EC2
   root disk before changing the capacity label.

### Publish by hand

Build, test and publish a version, in about 7 minutes. Nobody uses it yet. The tests
cover only your machine's architecture, and no update tests the other one later: an update
tests only a version that isn't published yet. One that is, it only proves, and then puts
live, maybe before you do. So **before you publish**, the tests must have passed on the
other architecture too, for the same files and the same GitHub release: by
`make runner-test RELEASE=<release>` on a machine of that one, or by the checks of the pull
request, which run them on both. Or publish nothing by hand, and let `make runner-update`
do it all:

```bash
make runner-publish                    # GitHub's newest release; ends with "published: <version>"
make runner-publish RELEASE=2.339.1    # that release
make runner-versions                   # every published version, oldest first; one says "live"
```

A version is named `<release>-<hash>`, for example `2.339.1-0123456789ab`: the
hash covers the patch and every other file in `patched-runner/` that decides
what the version holds, so any change to them makes a new name. A published
version is never overwritten: publishing it again is refused, by the script
and by the bucket's policy.

**Trace a version, or build it again.** Each one keeps the GitHub release it was
built from, with its commit and the checksum of each architecture's archive. `build.sh` takes that record
and builds from exactly the same. Check out the commit of this repo that made the
hash first; `build.sh version` shows it:

```bash
RUNNERS=$($AWS cloudformation describe-stacks --stack-name ci-runner \
  --query "Stacks[0].Outputs[?OutputKey=='RunnerBucketName'].OutputValue" --output text)
RECORD=$($AWS s3 cp "s3://$RUNNERS/versions/<version>/release.json" -)
patched-runner/build.sh version "$RECORD"
patched-runner/build.sh build "$RECORD"
```

`this record is from before versions had an arm64 archive` means that you are on a newer
commit than the one that made the version: check that one out.

If the patch no longer applies, or a test fails, nothing is published and the
live version stays. "Mend the patch" above says how to go on.

**Prove it**, with a real service job in the canary repo on each architecture, which queries
a Postgres.
This uses the live stack, so agree who holds it first (see "Proving a change live").
An update that starts between steps 1 and 2 takes the candidate over, and this proof
then fails; do both again:

1. Make it the candidate. From then on every service job of the canary repo runs
   on it, and no other repo's:

   ```bash
   make runner-candidate VERSION=<version>
   ```

2. Start the proof, which waits up to 20 minutes for both jobs:

   ```bash
   make runner-prove VERSION=<version>
   gh run list --workflow patched-runner.yml --event workflow_dispatch --limit 1
   gh run watch <run id> --exit-status
   ```

   Its log ends with `proof passed`, or with the reason and `proof failed`. It
   doesn't link to the job, since this repo's logs are public: `make canary-runs`
   lists the canary repo's runs. If you cancel the run here, it cancels both jobs in the
   canary repo too. Without the GitHub App for the proof ("Create the proof's App",
   below), it fails with `PROOF_APP_ID is not set`. Start the run by hand
   instead, and look at how it ends. It must have passed on `x64` and on `arm64`:

   ```bash
   . ./.env
   gh workflow run patched-runner-proof.yml --repo "zeroae/$CI_RUNNER_CANARY_REPO" -f version=<version>
   make canary-runs
   ```

3. If it passed, and the tests did on both architectures (above), make it live. The next
   service job of every repo uses it; a job that has started keeps its version to its end:

   ```bash
   make runner-live VERSION=<version>
   ```

4. Passed or not, end the test:

   ```bash
   make runner-candidate-clear
   ```

**The proof needs, once:**

- the stack's parameter `CanaryRepo` (see "Deploy and update the stack"). Without
  it the job runs on the live version, and fails for that.
- the workflow [`patched-runner-proof.yml`](../patched-runner/patched-runner-proof.yml)
  in the canary repo, in `.github/workflows/` on `main`. Copy it again when it
  changes here, before that change is merged, since the merge starts an update, which can
  come to a proof. A copy from before there was an `arm64` job fails the proof, and GitHub
  refuses one that lacks an input the proof sends. Any other old copy can pass and prove
  less than this one, and nothing says so.
- the canary repo's secret `POSTGRES_PASSWORD`, for the job's database. It is a throwaway:
  each job has a new database, which is gone with the job, and nothing else uses the
  password. Any one line will do, and it can be changed at any time. This sets a random one
  and doesn't show it:

  ```bash
  . ./.env
  openssl rand -hex 24 | gh secret set POSTGRES_PASSWORD --repo "zeroae/$CI_RUNNER_CANARY_REPO"
  ```

- the GitHub App for the proof, and the environment `runner-proof` that holds its key
  (below).

**Create the proof's App**, once. It needs an owner of `zeroae` in a browser, and works as
the first App's setup does: GitHub's page comes filled in, and the owner presses one
button. Run this, do what it says, and run it again until it says `done`:

```bash
make runner-proof-app
```

It needs an AWS session, a `gh` that is signed in as an admin of this repo, and the
canary repo's name in `.env`. It never prints the App's key or that name.

1. The first run makes the temporary stack `ci-runner-proof-app`, in about a minute, and
   prints a link. The owner opens it, and GitHub shows *Create GitHub App for zeroae*, with
   the name `zeroae-ci-runner-proof`. They press the button within 15 minutes of opening
   the link. If GitHub says that the name is taken, any other will do that doesn't name the
   canary repo.
2. The page then says `Stored the GitHub App ...`, with a link to install it. There the
   owner chooses `zeroae`, *Only select repositories*, and the canary repo alone. GitHub
   shows what the App may do: read and write Actions, read metadata, and read the org's
   self-hosted runners.
3. The next run checks that the App is in the canary repo and nowhere else, with those
   rights alone. It makes the environment, which admits only `main`, puts the App's id and
   key and the canary repo's name there, and deletes the stack with its secret.

The link works until the App is stored, however long that takes, and then answers every
request with `already set up`. Until then the stack costs its secret, $0.40 a month. To
give up, delete the stack and its secret with this, and delete the App on GitHub by hand
if it was created:

```bash
make runner-proof-app-clear
```

- **The page says `already set up`**: the App is stored, for example when the page was
  loaded again. Run `make runner-proof-app` again: it prints the link to install the App,
  or goes on if that is done.
- **The page after the button says anything else than `Stored` or `already set up`**, for
  example because more than 15 minutes had passed: GitHub has the App, and nobody has its
  key. The owner deletes it, under *Developer settings*, *GitHub Apps*, the App,
  *Advanced*, and opens the link again.
- **The key is lost or leaked, or the App was deleted**: the owner deletes the App in the
  same place, if it is still there. Then remove what is left, and create both again:

  ```bash
  make runner-proof-app-clear
  gh api -X DELETE repos/zeroae/ci-runner/environments/runner-proof    # 404: there is none
  make runner-proof-app
  ```

**A patch that needs a newer launcher fails its proof until that launcher is
deployed**, because the job goes through the live one. The version stays off
meanwhile. Deploy, then prove it again: it needs no new build.

**Roll back** to any published version, at once. The next service job uses it,
with no launcher restart:

```bash
make runner-versions
make runner-live VERSION=<version>
```

On a version made without [#92](https://github.com/zeroae/ci-runner/pull/92), from `main`
before 2026-12-25 or from a branch that lacks it, a job whose
services set `env:`, `options:`, `command:`, `entrypoint:` or `volumes:` fails before its
first step, and so does the proof.

A version from before there was an `arm64` archive serves `x64` service jobs as ever. On
one, an `arm64` service job fails before its first step, with a message that names the
version and says not to change the workflow. So such a version fails its proof. Those
jobs can be re-run once a version with
`arm64` is live.

With the Spec #123 launcher, a rollback to the [#121 build](stack.md#private-workspace-disks)
`2.339.1-9ef516219aa2` keeps explicit `SAVE: 'false'` jobs running on
fresh private disks. That build cannot restore or save. Markers that
omit `SAVE` or request a save fail before the first step. Other v1 builds
have no compatibility path. Keep the matching task archives available
for outstanding launches. A pointer change affects new launches only.
Follow [workspace recovery](#clean-up-and-roll-back-workspace-reuse)
for outstanding v2 work. Re-run a job that needs reuse once a compatible
v2 version is live. The launcher never substitutes ordinary task storage.

Going back marks the version you leave as **refused**: the weekly update never makes
it live again. The mark is on that exact version, so a new GitHub release or a change
to our patch, which makes a new version, is not refused. Any other move refuses
nothing. It is going back when the version you name is:

- of an older GitHub release than the live one, whichever was published first;
- of the same release, and was published earlier;
- of the same release, and was live before.

The first move forward after a rollback refuses nothing: back to the version you left, or
on to one of the same release that was published later. A second one is judged as above:
if it goes to a version of the same release that was live before and isn't refused
itself, it refuses the one it leaves.

The command prints `refused: <version>` when it marks one, and `make runner-versions`
shows the marks. If the version you left is not marked and must not come back, the next
update can still put it live: hold the updates (above) until it is fixed.

**Accept a refused version again** by making it live by hand, with the same
`make runner-live`: that removes its mark. If `make runner-versions` says
`removed`, its files are gone, so publish it again first.

**Read the record** of what went live, oldest first:

```bash
make runner-record
# 2026-12-24T10:11:12Z 2.340.0-0123456789ab replaced=2.339.1-ba9876543210 by=person helped=yes
```

`by` says whether a person or the weekly update made it live. `helped=no`
means that the update did it and that our own files hadn't changed since the
version it replaced: a GitHub release that went through untouched. The version that was live
before the record began has no line of its own; the first line names it under
`replaced`.

**Remove old versions**, those published more than 90 days ago, and uploads
that stopped halfway that long ago. The update does this each time it puts a version
live. By hand:

```bash
make runner-clean
```

It never removes the live version, the one that was live before it, or the
candidate. If it can't tell which those are, it removes nothing and says so.
When it says that the record does not end with the live version, that version went
live and its entry couldn't be written. The next change of version adds it, and so does
`make runner-live VERSION=<the live version>`. Before
the first change of version there is no record yet, so there is nothing to
clean by. A refused mark stays when its version is removed. Don't make a
version older than 90 days live, or the candidate, while a clean-up runs.

If an upload stops halfway, the next `make runner-publish` refuses and prints
the command that removes the half; the update removes it itself. The bucket has `DeletionPolicy: Retain`, so
deleting the stack leaves it; empty and delete it as under "Find an artifact".

## Prove a private workspace

This is the **Spec #121 empty-disk procedure**. Its change set, temporary
branch and disposable disk apply only to that proof. For Spec #123 use
[Prove workspace reuse](#prove-workspace-reuse) instead.

### Before deploying

Follow [Proving a change live](#proving-a-change-live). Get a review of
the **combined deployable changes** on the current integration tip and
verify checks on both architectures for the same runner files and upstream
release. Separately obtain the milestone coordinator's turn and scope,
including the rollback, candidate, private branch and disposable disk.
Have later changes reviewed again before merge.

Record the stack revision, template and parameters privately for rollback.
Check the account, region and configured private canary. Record the live
version, candidate and update workflow state. If another candidate or
update is active, resolve ownership first. [Hold updates](#keep-the-patched-runner-up-to-date)
and check again for queued or running updates. Leave all four vCPU budgets
and `CanaryRepo` unchanged.

Run `make test` and `make build`. Use the [deploy bucket](#deploy-and-update-the-stack)
and create a change set for inspection. `make deploy` would execute it
immediately.

```bash
$AWS cloudformation deploy --stack-name ci-runner \
  --template-file build/template.yaml --s3-bucket "$B" --s3-prefix ci-runner \
  --capabilities CAPABILITY_NAMED_IAM --no-execute-changeset
```

Inspect all pages of `describe-change-set` for the returned change set ARN,
then repeat with `--include-property-values` for that same ARN. Keep the
property values private. Compare the before and after values with the
captured baseline and the reviewed build. From a stack with both artifact
roles, expect the following workspace changes only.

| Resource | Check before and after deployment |
|---|---|
| Add `WorkspaceVolumeRole` | Trust `ecs.amazonaws.com` for this source account only. Check the volume policy and boundary in [the disk lifecycle](stack.md#private-workspace-disks). |
| Update `LauncherRole`, `LauncherFunction` in place | Pass the volume role only to ECS, the execution role only to `ecs-tasks.amazonaws.com`. Check `VOLUME_ROLE_ARN` and `WORKSPACE_MAX_GIB` against the role and new `WorkspaceMaxGiB` parameter (default 200). |
| Update `SweeperRole`, `SweeperFunction` in place | Allow `DescribeVolumes` and restrict `DeleteVolume` to account and region volumes with all three [ownership conditions](#check-a-fargate-workspace-disk). Verify that root disks and other stacks are excluded by policy. |

Investigate every conditional replacement before execution. During the
[workspace proof](persistent-volume-proof.md#deployment-checks), the basic
view predicted a change to the sweeper permission's `SourceArn` through
the schedule's ARN. Check the cause of each prediction against the actual
resource IDs, role ARNs, schedule target and permission. Confirm the same
identities again after the update, before starting any proof jobs.

Stop on unresolved predictions, replacements, removals or unrelated changes. Keep both
[artifact roles and outputs](#try-the-broker-invoker-role-and-roll-back)
and the broker unchanged. Execute only the reviewed change set by its ID.
Wait for the stack update, compare both deployed functions' `index.js`
with the build, and verify the live permissions and parameters.

### Exercise the deployed handoff

1. [Publish by hand](#publish-by-hand) only within scope. Recheck the
   release and `patched-runner/build.sh version <release>`. Reuse an
   identical complete published version if available. Make it the candidate
   and keep `live` unchanged. With updates held, dispatch the existing
   private `patched-runner-proof.yml` directly as described there. Require
   both architecture jobs to pass. Skip the promotion step.
2. On a temporary branch of that private repo, run the
   [marker alone](../README.md#a-private-workspace-on-fargate) and
   [mixed job](persistent-volumes.md#use-the-default-size-alongside-a-service)
   on each combination of `ci-fargate` / `ci-fargate-spot` and `x64` / `arm64`.
   Replace the examples’ manual trigger with a push limited to the
   temporary branch. Use the usual job labels, `ci-services`, `SAVE: 'false'` and only
   `contents: read`. Rerun all eight cases after the first run finishes.
   Keep the default 50 GiB in one example and request more in the other.
   Start observing as the jobs queue. A disk can disappear before the
   launcher's logs arrive.
3. Before checkout verify the working directory equals the physical
   `GITHUB_WORKSPACE`, a runner-owned, writable, empty mount distinct from
   its parent and `RUNNER_TEMP`. Verify `CI_RUNNER_VERSION`, `runner.arch`
   and `uname -m`. Check that `ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT` is unset
   without printing the environment. Check checkout v6 fetched `GITHUB_SHA`.
   Leave a test file on the workspace and check isolation in both directions
   with the sidecar. On repeat require an empty directory and a different disk ID.
4. Match each GitHub job ID with the webhook's `enqueued` and the queue
   launcher's `taken over` [log lines](#read-the-logs). Check the candidate
   version and task ARN. While it runs, compare the task's actual
   `capacityProviderName`, definition's CPU architecture, absence of a task
   role and runner-only workspace mount. Match the EBS attachment's `volumeId`
   to the volume in EC2. Check size, encryption, gp3, no snapshot and the three
   ownership tags. Confirm normal termination, deletion by ECS and final
   disappearance for each disk. Check [scheduled recovery](#check-a-fargate-workspace-disk)
   separately.

### Troubleshoot setup

| Symptom | Action |
|---|---|
| Missing `ci-services`, duplicate marker, unsupported field, `SAVE` or `SIZE` refusal | Follow the [workflow guide](persistent-volumes.md#if-setup-fails). A marker refusal by the launcher precedes the job stack. Share the field name alone. |
| Launcher does not support the marker | Check the selected build and deployed launcher. Spec #123 sets `CI_WORKSPACE_VERSION=1` only for `2.339.1-9ef516219aa2`, and `2` for every other build. The workflow cannot choose it. |
| Patched runner needs explicit `SAVE: 'false'` | The job selected the #121 build. Use that setting for an empty workspace or wait for v2 to use a history. |
| Patched runner did not report the expected workspace | Check the version the launcher selected and the repository path. An older listener omits the path. With both components old, the launcher can try to pull the marker image. |
| Repository name reserved under `_work` | The runner can clear its housekeeping directories before job steps. [Remove the marker or rename the repository](persistent-volumes.md#if-setup-fails). |
| Workspace setup failed before takeover | On a marked job, check runner exit 78 against the task definition, EBS attachment and runner startup error. Check the mount, ownership and versions. Fresh mounts must be empty. For restores check filesystem size. For unsafe or unreadable paths, correct the writer and change the marker service ID to start a fresh history. `SAVE: 'false'` still restores. |
| Runner with a restored workspace did not start in time | Check ECS placement, disk provisioning and runner startup. The launcher reports a separate service timeout if services are still waiting for health checks. |
| Missing `id-token: write` or incompatible save support | Grant eligible writers the permission or use `SAVE: 'false'`. Check the v2 listener reports OIDC availability and both task archives include `save.js`. |
| `SIZE` cannot shrink a saved workspace | Omit it to inherit size, request growth up to the ceiling or change the marker ID to start cold. |
| Marker or workspace differs from the task | Check the worker's archive version, service order and injected environment variable names. The hook checks evaluated settings and the physical path before steps. Keep values private. |
| Volume creation or deletion denied | Check the role trust, boundary, pass-role conditions and the failing operation in CloudTrail. Keep the infrastructure role through deprovisioning. |

Exit 78 from a sidecar or an unmarked runner has no special meaning here.
For marked jobs the runner keeps the assignment out of the task log.
Setup errors still reach that log. Keep local `_diag` files, any debug
uploads and unmasked service logs private.

### Roll back and hand off

On failure stop new proof launches and cancel only outstanding proof runs.
Remove the marker from any workflow that must fall back to task storage.
On either outcome, verify the candidate is still yours, run
`make runner-candidate-clear` and verify the original live pointer.
Already accepted jobs keep their version. **Do not promote by hand.**

Check every attempt through `STOPPED`, disk disappearance and scheduled
job stack and registration cleanup. Remove the temporary branch. If the
stack must go back, first drain **all** workspace launches, including
retries and deprovisioning. Keep the infrastructure role and sweeper
until disk cleanup finishes. Review a reverse change set against the
saved baseline with the coordinator. Removing the new role requires
explicit rollback scope. Preserve both artifact roles and outputs.
Verify deployed code, parameters and budgets again.

Restore the prior update workflow state in coordination with the owner.
Report the deployed revision, versions, settings restored, cleanup and
any unresolved work before handing back the turn. In the
[proof record](persistent-volume-proof.md), distinguish live results
from local tests. Omit private names, links, credentials, job contents
and raw output.

## Prove workspace reuse

The [Spec #123 canary](persistent-volume-proof.md#workspace-reuse-on-default-branch-pushes)
verified reuse on both architectures with the v2 candidate while #121
stayed live. See the [cleanup record](persistent-volume-proof.md#first-scheduled-sweep).
**Every proof requires combined review and its
own scoped coordinator turn.** Neither this procedure nor a previous
proof grants access. The earlier [private disk proof](#prove-a-private-workspace)
and [prototype](persistent-volume-proof.md#earlier-prototype-results)
covered different paths.

### Agree the scope and capture rollback state

1. Follow [Proving a change live](#proving-a-change-live). Merge the latest
   integration tip. Obtain combined council review of **all** deployable
   changes, including the IAM changes, before any live work. Resolve
   findings and record the exact reviewed revision. Recheck any changed
   deployable inputs before deployment. Review subsequent changes again
   before merge.
2. Obtain the milestone coordinator's exclusive turn and explicit scope
   for the stack, update hold, publication and candidate, existing runner
   proof, canary paths and pushes, checks, cleanup, recovery on interruption
   and rollback. Agree who can pause and resume saves across **all** repos
   and who will verify delayed cleanup. Require scope to prove 50 GiB to
   51 GiB growth on both architectures and read the actual disk requests.
   Stop before deployment if that scope is missing or the deployed
   `WorkspaceMaxGiB` is below 51. Do not raise the ceiling for this proof.
   No consumer edits, action releases, promotion, role retirement or new
   proof infrastructure.
3. In a restricted record capture account, region, stack ID, status,
   deployed revision and actual template, parameters, outputs, role
   identities, policies, boundaries, schedule targets and permissions.
   Save the previous built code or compare it with the deployed functions.
   Record the update workflow state, live and candidate versions, release
   records and archive checksums. Check capacity, queued work and active
   deployments. Stop for unresolved drift or another owner.
4. [Hold updates](#keep-the-patched-runner-up-to-date) and recheck for
   active or queued updates. Require an empty candidate slot before
   the trial. Arrange recovery even if interrupted. Keep all four vCPU
   budgets, `WorkspaceMaxGiB`, provider and `CanaryRepo` unchanged.
   Check that `live` names the #121 build `2.339.1-9ef516219aa2` with its
   launcher and both task archives, or a compatible v2 build. Verify
   unexpected versions before proceeding. With #121 live, queued jobs,
   reruns and new arrivals using explicit `SAVE: 'false'` get fresh private
   disks throughout deployment and after candidate cleanup, even if
   promotion is delayed. Only the canary uses the v2 candidate. A launch
   already under way keeps its selected build through capacity retries.
   Check the version in the launcher's handoff log against
   `CI_RUNNER_VERSION` in the task definition for each proof job.
   Do not switch consumers to prove this.
5. Confirm native tests on **both** architectures for the exact release
   and version inputs before publishing. Check the existing canary proof
   workflow matches the reviewed copy. An incompatible copy needs separate
   scope. Run `make test` and `make build` on the reviewed revision and
   follow the [local checkout check](persistent-volume-proof.md#workspace-reuse-on-default-branch-pushes).

### Scope the two pushes

Only within the live turn, confirm the configured private canary's
numeric ID and read its actual `default_branch` from GitHub. Record
its current tip, protections, rulesets, required reviews, checks, merge
method and other workflows a push could trigger. Preserve unrelated work.
Use a clean checkout and a fresh random suffix. Reserve **only** these
previously absent paths, recording their exact names privately.

- `.github/workflows/workspace-<suffix>.yml` holds both versions of the
  workflow and the two artifact jobs.
- `.workspace-<suffix>/input` is a small tracked test file, different in
  each push. Use a separate unused ignored directory
  `.product-<suffix>/` in the task for the product. Commit no build output.

Verify no collision, prior history for the keys, unrelated changes in
the diff or unintended side effects. Agree the two changes and a cleanup
commit through the same normal approvals, using reviewed merges if
required. Recheck branch identity, tip and paths before each change.
Reconcile intervening work on the current tip or stop for new scope.
Never bypass protections, force-push, reset the branch, switch its
identity or overwrite another edit. A dispatch, PR run or push to a
different branch cannot demonstrate eligibility. If this scope is
unavailable, stop before deployment.

### Inspect and deploy the combined change

Use [the deploy bucket](#deploy-and-update-the-stack) and the command
with `--no-execute-changeset` in [Before deploying](#before-deploying).
Do not run `make deploy` for this inspection. Compare the reviewed
**built** template with the captured one. Inspect every page of the
same change set by ARN, both ordinary and `--include-property-values`
views, privately. Relative to the built template at `565089e` with #121
and #122, expect nine resources added, eight modified and none removed.

| Action | Logical resources and properties |
|---|---|
| Add parameter | `VolumeSaves` defaults to `enabled`. Only `VolumeBrokerFunction` receives `VOLUME_SAVES`. Preserve all existing parameters. |
| Add catalog | `VolumeTable` with `pk` and keys-only `by-state` index |
| Add private broker | `VolumeBrokerFunction`, `VolumeBrokerRole`, `VolumeBrokerLogGroup` |
| Add publisher | `VolumePublisherFunction`, `VolumePublisherRole`, `VolumePublisherLogGroup`, `VolumePublisherSchedule` and `VolumePublisherPermission` |
| Update code in place | `WebhookFunction` adds volume evidence to queue messages. `ArtifactBrokerFunction` uses shared token verification, canonical download keys and exact string operations. |
| Update code comment only | `NotifierFunction` loses a 42-byte clock drift comment during bundling. Require [the exact difference](persistent-volume-proof.md#first-review-checks) and unchanged executable code, environment, IAM, rules and invoke permissions. |
| Update code and environment in place | `LauncherFunction` and `SweeperFunction`, also the sweeper description |
| Update inline policies in place | `LauncherRole`, `SweeperRole`, `BrokerInvokerRole` |
| Update output description only | `BrokerInvokerRoleArn` retains its value. No other output changes. |

Resolve indirect predictions against actual physical IDs, unchanged
references, role ARNs, queue mapping, targets and permissions, including
the [previous schedule case](persistent-volume-proof.md#deployment-checks).
Stop on any unexplained change, replacement, removal, expanded trust or
unrelated update. Execute only the reviewed change set by ARN. Wait for
`UPDATE_COMPLETE`. Reconcile a failed update or automatic rollback before
continuing. Compare all eight functions' deployed `index.js` bytes with
their decoded `ZipFile` values as in [Proving a change live](#proving-a-change-live).
Check environment values and actual identities, including the unchanged
artifact broker role, against the build. Verify the table and index are
active, the one-minute publisher and ten-minute sweeper schedules enabled,
and targets, invoke permissions, logs and queue mapping correct. Record
this deployed state privately as the recovery baseline. Confirm
`VolumeSaves` and `VOLUME_SAVES` are both `enabled` before the writer proof.
An existing pause needs [separate review to resume](#pause-and-resume-workspace-saves).

**Check actual permissions before running jobs.** Compare deployed trust,
inline and attached policies, boundaries, Lambda resource policies and
absence of broker URLs with the [workspace grants](stack.md#workspace-permissions)
and [artifact grants](stack.md#the-artifact-store). Check both provider
and subject conditions, both role outputs and `ArtifactBrokerFunctionName`.
Verify the launcher's two service-specific pass-role grants, the ECS
volume role and tag conditions on snapshot creation, tagging and deletion.
On `VolumeTable` check that the launcher can get `readers/*` and the
publisher can condition-check those keys. Neither grant lets the
publisher change reader protection.
Confirm the two invocation roles have no storage, IAM, pass-role or
wildcard access. Neither attaches to a runner.

Use approved policy simulation against the actual ARNs where available.
For `lambda:InvokeFunction` require the following decisions, accounting
for the boundary and any resource policies. Do not grant extra rights to
run a check. Stop for unresolved permissions.

| Job role | Artifact broker | Volume broker | Publisher and other functions |
|---|---|---|---|
| `ArtifactRole` | Allow | Deny | Deny |
| `BrokerInvokerRole` | Allow | Allow | Deny |

### Observe both architectures

1. Follow [Publish by hand](#publish-by-hand) for the approved release.
   Recheck the version hash and complete immutable archives, including
   both patched assemblies and `handoff/{start.py,hook.js,save.js}` in
   each task archive. Reuse an identical complete version if present.
   Set only `candidate`. With updates held, dispatch the existing private
   `patched-runner-proof.yml` directly. Require both native jobs to pass
   with this version. Skip the promotion step.
2. Adapt [Try two builds](persistent-volumes.md#try-two-builds) to the
   approved branch and paths. Filter on the actual default branch and
   the unique workflow path. Check the tracked input on each checkout.
   Include [artifact jobs](#try-the-broker-invoker-role-and-roll-back)
   using defaults on push one and explicit original ARN on push two.
   Keep OIDC permission job-local. Require both cross-job checksums and
   verify role use independently. Check the writer hook's separate STS
   assumption of `BrokerInvokerRole` too.
3. Start private observation before pushing. On **each** architecture
   and push match the webhook enqueue, queue mapping and launcher's
   `taken over` to the exact workflow job, check run, runner, attempt,
   candidate and task. Verify default branch push and SHA. Check
   `CI_RUNNER_VERSION`, `runner.arch` and `uname -m` in the task, actual
   capacity provider, CPU architecture and runner-only task definition
   without a task role. Check the real writable, runner-owned mount
   and disabled diagnostic stdout. Match each attached `workspace` ID
   to an encrypted gp3 disk, size, three ownership tags and deletion on
   termination. Capture evidence during launch, before disks disappear.
   For each task record three independent measurements privately.
   - Check `managedEBSVolume.sizeInGiB` in the matching `RunTask` request,
     for example in an approved CloudTrail record. Keep raw overrides private.
   - Read the attached volume's `Size` with EC2 `DescribeVolumes`.
   - In the job use Python's `s = os.statvfs(os.environ["GITHUB_WORKSPACE"])`.
     Record mounted capacity (`s.f_blocks * s.f_frsize`) separately from
     available space (`s.f_bavail * s.f_frsize`). Require a writable mount
     with available space and capacity at least the requested bytes minus
     the larger of 128 MiB and 1/256 of the request.

   Stop on missing evidence, disagreement or insufficient capacity. Do
   not infer filesystem growth from the request or the device size.
4. **Push one.** Omit `SIZE` and require a 50 GiB request and disk for
   each writer. Both marker-only jobs must start cold, without a source
   snapshot or prior publication. Verify private checkout v6 fetched
   the writer SHA and the ignored product's exact bytes. Follow each
   [attempt](#diagnose-a-missing-volume-save) independently. Prepare
   consistent reads as soon as the job and check IDs are known. Observe
   `pending` with a claim and snapshot ID and membership in
   `pending/<destination>`, then independently read the same GitHub job
   still `in_progress` on its runner. Record ordered observations and
   the hook acknowledgement privately. Use bounded polling within API
   limits. A late log or final row cannot prove this ordering. If missed,
   report the gap and seek scope for a fresh trial. Never inject a pause.
5. **Gate the second push separately for both writers.** Verify final
   `completed/success` for the exact jobs on those runners through GitHub.
   Independently describe each snapshot in EC2. Require `completed`,
   encrypted, owned, unarchived, correct size, source disk and all
   [five tags](stack.md#workspace-permissions) matching the claim.
   Require the scheduled publisher's `published` result and a consistent
   history read matching that snapshot and generation, with the attempt
   resolved and removed from pending. Expect two distinct histories and
   snapshots. Stop on a warning, missing evidence or conflicting writer.
6. **Push two.** Use the same caller file, YAML job ID and marker ID.
   Pin `WRITER_SHA` to the recorded commit if intervening pushes changed
   the preceding tip. Set `SIZE: '51'` alongside `SAVE: 'false'` on both
   readers. Verify no OIDC permission or save hook, a 51 GiB request
   and a new 51 GiB disk seeded from its own architecture's publication.
   Require strictly greater mounted capacity than the corresponding
   writer on **each** architecture. Stop if either filesystem did not
   grow. Compare the writer's bytes and commit before checkout,
   then the same bytes, updated tracked input and new SHA after private
   checkout v6. Change the private product. Confirm no new claim or
   snapshot, no pending entry and unchanged published snapshot and
   generation. A refreshed expiry is expected.

### Pause and resume workspace saves

**`VolumeSaves=paused` stops new claims only.** It cannot roll back an
unsafe restore path. In that case stop proof traffic and keep updates
held. Once proof jobs drain, prevent further use of a faulty candidate
through the [authorized candidate cleanup](#clean-up-and-roll-back-workspace-reuse).
Escalate to the coordinator for separately reviewed in-place recovery
that preserves resources, counters and permissions.

Pause new claims if the rollout must stop, including an interruption
after push one. Stay within the agreed recovery turn.
Stop new proof pushes and reruns, keep updates held and leave `live`
alone. Reconcile any interrupted stack operation by ID against the
recorded deployment before proceeding. Never deploy `565089e` over
Spec #123. It would remove the catalog, including its generation counters,
and the services that reconcile saves and clean up snapshots.

**Inspect first.** Confirm the deployed stack has the reviewed
[broker switch](stack.md#pausing-new-saves). Check the account, region,
stack ID, code, settings and resource identities against the recovery
baseline. Stop on drift. If already paused, verify the effective setting
and continue with the drain. Otherwise, in a private Bash session set
`STACK_ID` to the captured stack ARN and use [the stack's AWS command](#runbook).
[Create a change set](https://docs.aws.amazon.com/cli/latest/reference/cloudformation/create-change-set.html)
using the deployed template and every other parameter's previous value.
These commands do **not** execute it.

```bash
set -euo pipefail
MODE=paused
PARAMS=$($AWS cloudformation describe-stacks --stack-name "$STACK_ID" --output json |
  jq -ce --arg mode "$MODE" '
    .Stacks[0].Parameters
    | select(any(.[]; .ParameterKey == "VolumeSaves" and .ParameterValue != $mode))
    | map(if .ParameterKey == "VolumeSaves" then {ParameterKey, ParameterValue:$mode}
          else {ParameterKey, UsePreviousValue:true} end)')
CHANGE=$($AWS cloudformation create-change-set --stack-name "$STACK_ID" \
  --change-set-name "volume-saves-$MODE-$(date -u +%Y%m%d%H%M%S)" \
  --change-set-type UPDATE --use-previous-template --parameters "$PARAMS" \
  --capabilities CAPABILITY_NAMED_IAM --query Id --output text)
$AWS cloudformation wait change-set-create-complete --change-set-name "$CHANGE"
$AWS cloudformation describe-change-set --change-set-name "$CHANGE" --output json
$AWS cloudformation describe-change-set --change-set-name "$CHANGE" --include-property-values --output json
```

Review all pages of [both views](https://docs.aws.amazon.com/cli/latest/reference/cloudformation/describe-change-set.html)
of this ARN. Require only an in-place `Modify` of `VolumeBrokerFunction`
changing `Environment.Variables.VOLUME_SAVES`. Trace indirect predictions
as in the [combined inspection](#inspect-and-deploy-the-combined-change).
Stop for any removal, replacement, unresolved prediction or other effective
change, including code, IAM grants or trust. Keep the catalog and index,
both schedules and targets, queues, roles, outputs and budgets intact.

**Execute separately** only after review and authorization of that ARN.

```bash
$AWS cloudformation execute-change-set --change-set-name "$CHANGE"
$AWS cloudformation wait stack-update-complete --stack-name "$STACK_ID"
$AWS lambda get-function-configuration --function-name ci-runner-volume-broker \
  --query '[State,LastUpdateStatus,Environment.Variables.VOLUME_SAVES,Timeout]'
```

Require `UPDATE_COMPLETE`, the requested stack parameter, and Lambda
`Active`, `Successful`, the same mode and 20 s timeout. Recheck identities
and code against the baseline. [During an update](https://docs.aws.amazon.com/lambda/latest/dg/functions-states.html)
invocations can use the previous configuration. On failure or a lost
reply check actual state before retrying. Never assume saves stopped.

**Drain.** Allow at least a full broker timeout after the verified pause
for old invocations. Account for delayed writes and lost replies. Leave
service jobs and readers running. An eligible writer reaching the paused
broker without a claim should warn and log `skipped paused` without a new
claim, reservation or snapshot. Existing claims can still publish.
Discover unfinished work across the stack with a paginated base-table
read. Keep the keys private.

```bash
OPEN=$($AWS dynamodb scan --table-name ci-runner-volumes --consistent-read \
  --projection-expression 'pk, #s' --filter-expression '#s IN (:c, :p)' \
  --expression-attribute-names '{"#s":"state"}' \
  --expression-attribute-values '{":c":{"S":"claiming"},":p":{"S":"pending"}}' \
  --output json | jq -ce '.Items | map(.pk.S)')
jq length <<<"$OPEN"
```

Repeat after a publisher cycle and reconcile each known
[attempt](#diagnose-a-missing-volume-save) consistently, including late
claims. A scan alone cannot establish the drain. Require no unresolved
`claiming` or `pending` rows, pending memberships or outstanding claims
on quota. The one-minute publisher allows 30 minutes from the claim for
uncertain evidence. Check publication or abandonment against GitHub and
EC2. Compare histories, counters, snapshots and reader guards before and
after the pause. Account for normal publication, restores and scheduled
retirement. Verify that service jobs continue and both artifact roles
retain their invocation paths. Investigate unexplained changes or stuck
work with the coordinator. Keep saves paused and the ten-minute sweeper
running. Never replay a hook by hand.

**Resume** only when the coordinator confirms the cause is resolved
and the drain is complete. Finish [scoped cleanup](#clean-up-and-roll-back-workspace-reuse)
and assign follow-up for any scheduled expiry. Check that queued or
active writers may safely save when their hooks run. Repeat the inspection
with `MODE=enabled` and review the new ARN before separate execution and
verification. Skipped saves do not retry automatically. Check the next
authorized writer for one receipt and one conditional publication, then
a fresh restore. Verify both
[artifact paths](#try-the-broker-invoker-role-and-roll-back) and service
jobs. If a check needs new proof work, obtain scope first and record the
gap. Never start a runner update or promote a candidate for recovery.

### Clean up and roll back workspace reuse

On **either outcome**, stop new proof work. For an interruption or failed
rollout, [pause new saves in place](#pause-and-resume-workspace-saves).
If interrupted after push one, **do not send push two**. Reconcile the
recorded paths, commit and actual default branch tip even if the push
reply was lost. Find all runs for that workflow and SHA, including reruns
and both matrix jobs. Cancel only owned outstanding runs if necessary.
Inventory every attempt, capacity retry, queued or stopping task and
delayed delivery. Do not purge shared queues. Recheck the current default
branch and file contents against the recorded blobs.
Remove only the two owned files in a forward cleanup commit on the latest
tip through the same approvals. If interrupted after push one, remove
both files together, without restoring the writer workflow in an
intermediate push. Stop on conflicts and hand off the exact remaining
diff privately. Verify absence, unrelated work intact and branch identity
unchanged. Remove only owned temporary review branches.

- Verify every proof task reached `STOPPED`, including the native and
  artifact jobs. Check [disk disappearance](#check-a-fargate-workspace-disk),
  ECS deletion evidence and scheduled cleanup. Confirm job stacks gone,
  task definitions inactive, job secrets absent by metadata and runner
  registrations removed. Never read secret values. Check exact artifact
  keys and any remaining retention.
- Keep the publisher and sweeper running. Resolve every claiming or
  pending attempt. Reconcile all snapshot IDs and claim tags, including
  lost replies, against the proof attempts. Allow the sweeper to clear
  stale attempts after the launch and task grace period (over 2 h 20 min
  from the runner timestamp). Readers must be gone before retirement.
- Track each proof-only destination separately by architecture, signed
  attempt, generation, snapshot, claim and `expiresAt` (epoch ms). Check
  each writer after push one. A cancelled run can still have a successful
  job. Leave published copies to expire seven days after the last restore
  or publication, then verify scheduled retirement. If earlier cleanup is
  required, agree explicit scope **before** the trial. Only for a newly created,
  exclusively owned proof history, a reviewed conditional transaction
  may shorten its `expiresAt` to the current epoch milliseconds. Match
  the exact snapshot, generation and recorded expiry, check the published
  writer and absence of readers, retirement, pending members and unresolved
  quota claims atomically. Stop on any change or uncertain ownership.
  Leave retirement to the sweeper. Never delete a live snapshot, remove
  protection or edit a shared quota set by hand.
- Verify EC2 absence and retirement independently. Check the catalog
  for no proof attempt, pending membership, reader, retirement claim,
  snapshot pointer or quota reservation. A history's generation-only
  counter **must remain** to fence delayed writers. Preserve unrelated
  entries. Track any outstanding resources, deadlines and follow-up
  owner explicitly until verified. A delete request alone is insufficient.

Once proof jobs drain, check the candidate is still yours, clear it with
`make runner-candidate-clear` and verify the prior candidate state and
unchanged `live`. Never overwrite someone else's candidate. Published
versions stay immutable. Keep updates held while an unsafe restore path
is unresolved. Once safe, restore the previous update workflow state and
any temporary settings with the coordinator. Do not start an update or
promote by hand. Normal promotion requires a compatible deployed stack,
review and the standard proof process.

Keep the ECS infrastructure role through deprovisioning. Verify both
artifact ARNs, trust, broker invocation boundaries and unchanged schedules.
If saves were paused, leave them paused for the coordinator or follow the
[separate resume procedure](#pause-and-resume-workspace-saves). Exclude
this switch from automatic restoration of temporary settings.

Privately hand back the deployed revision, versions, original and final
settings, checks, any gaps and exact recovery state to the coordinator.
Record sanitized outcomes [here](persistent-volume-proof.md).
Never publish private names, identifiers, links, credentials, raw
assignments, logs or build output.

## Check a Fargate workspace disk

ECS normally deletes the disk when the task stops. Keep the ECS volume
infrastructure role in place through deprovisioning. A disk can stay
[`deleting` for several minutes](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DeleteVolume.html).
The [sweeper](stack.md#the-sweeper) checks for abandoned disks every 10 minutes,
even after the job stack is gone.

1. List this stack's workspace disks. EC2 runner root disks also carry the stack
   tag. Check for exactly one of each ownership tag, including the runner
   name. A second spelling with different capitalization also disqualifies
   the disk.

   ```bash
   $AWS ec2 describe-volumes --filters Name=tag:ci-runner:stack,Values=ci-runner \
     Name=tag:ci-runner:purpose,Values=workspace --output json |
     jq '[.Volumes[] | {Id: .VolumeId, State, Created: .CreateTime,
          Attachments: (.Attachments | if type == "array" then length else null end),
          Owner: [.Tags[] | select(.Key | ascii_downcase |
            IN("ci-runner:stack", "ci-runner:purpose", "ci-runner:runner"))]}]'
   ```

2. Check the runner tag `ci-runner-<UTC stamp>-<job id>`. The stamp must be
   a valid UTC `YYYYmmddHHMMSS` no later than the disk's EC2 `CreateTime`.
   The ID must be a positive safe integer (at most 9007199254740991)
   with no leading zeros. Set `RUNNER` to that tag and check all attempts,
   including those already told to stop. The task tag must match `RUNNER`
   and `startedBy` must match `FAMILY`.

   ```bash
   FAMILY="ci-runner-job-${RUNNER#ci-runner-}"
   for status in RUNNING STOPPED; do
     $AWS ecs list-tasks --cluster ci-runner --family "$FAMILY" --desired-status "$status" \
       --query taskArns --output json | jq -r '.[]' | while read -r arn; do
       $AWS ecs describe-tasks --cluster ci-runner --tasks "$arn" --include TAGS \
         --query "{Missing:failures[].arn,Tasks:tasks[].{Launch:startedBy,Runner:tags[?key=='ci-runner:runner'].value,Desired:desiredStatus,Last:lastStatus}}"
     done
   done
   $AWS logs tail /aws/lambda/ci-runner-sweeper --since 1h --format short
   ```

3. Look for the disk ID in the log. `deferred` gives the reason. Wait until
   more than 20 minutes have passed since `CreateTime`, the disk is
   `available` with zero attachments, and every matching task has reached
   `lastStatus=STOPPED` or no attempt is listed. A stop request alone
   leaves a task running or deprovisioning.
   Any live task in the cluster with a missing, malformed or ambiguous runner
   tag or a conflicting `startedBy` defers all disk deletions.
   An incomplete ECS task list or description fails the sweep before disk
   or job stack deletion. For uncertain ownership or an incomplete lookup,
   leave the disk alone and check the launch tags and ECS lookup errors.
   Never retag a disk to make it eligible.
4. `deleting workspace disk` and `reclaimed` mean EC2 accepted the request.
   `already gone` means another deletion won the race. For `not deleted`
   or `DescribeVolumes failed`, use the error code, time and disk ID where
   available to check CloudTrail. For an authorization error, check the deployed
   `SweeperRole` and the three tag conditions on `ec2:DeleteVolume`. Each
   sweep checks ownership and task state again before retrying.

**Scheduled recovery proof.** Only within the [agreed scope](#prove-a-private-workspace),
create one dedicated blank, encrypted 1 GiB gp3 disk with the three ownership
tags at creation and a unique test tag. Use a synthetic UTC stamp from
before any real launch and a fresh random ID meeting the rules above.
Confirm there is no matching registration, job, stack, task or disk.
Save one request with a unique client token and reuse it unchanged if
the response is uncertain. Keep the disk detached.
Track only that disk ID. Observe `deferred: launch window` on a normal
scheduled sweep, then the deletion after 20 minutes. Confirm the sweeper
role in CloudTrail and the disk's disappearance. Never trigger a manual
sweep for this test. If it remains, report it and investigate before
handoff. Use the automated tests for live or stopping task deferrals
and ambiguous ownership.

## Delete a job stack that won't go

Each service job has a CloudFormation stack, `ci-runner-job-<stamp>-<job id>`,
with its secret and its task definition (see "A service job" in
[stack.md](stack.md)). The sweeper deletes it within 10 minutes of its task's stop, but
no sooner than 20 to 30 minutes after it was made, whether a task started or not. A
stack that stays costs its secret, $0.40 a month, and holds up nothing else.

1. List the job stacks that are left, and put the name of the one to look at in
   `S`:

   ```bash
   $AWS cloudformation describe-stacks --output table --query \
     "Stacks[?starts_with(StackName, 'ci-runner-job-')].[StackName,StackStatus,CreationTime,StackStatusReason]"
   S=ci-runner-job-<stamp>-<job id>
   ```

2. Find out why it stays:

   - **`DELETE_FAILED`.** The sweeper tries again every 10 minutes. This names the
     resource that didn't go, and why:

     ```bash
     $AWS cloudformation describe-stack-events --stack-name "$S" --output text --query \
       "StackEvents[?ResourceStatus=='DELETE_FAILED'].[Timestamp,LogicalResourceId,ResourceStatusReason]"
     ```

     `not authorized` means the sweeper's role lacks a permission. Add it to
     `SweeperRole` in `template.yaml` and deploy, and the next run deletes the
     stack.
   - **`CREATE_COMPLETE` or `CREATE_FAILED`, and older than 30 minutes.** Its task
     still runs, or the sweeper fails. Look for the task; the sweeper stops it 2
     hours after its launch. If there is none, read the sweeper's log.

     ```bash
     $AWS ecs list-tasks --cluster ci-runner --started-by "$S"
     $AWS logs tail /aws/lambda/ci-runner-sweeper --since 1h
     ```

3. To delete it by hand, first make sure that `list-tasks` above shows no task:
   a task that is still starting can't start without its secret.

   ```bash
   $AWS cloudformation delete-stack --stack-name "$S"
   $AWS cloudformation wait stack-delete-complete --stack-name "$S"
   ```

   If one resource still blocks it, leave that one out, with its logical name from
   step 2, and delete it by its own name, which is the stack's:

   ```bash
   $AWS cloudformation delete-stack --stack-name "$S" --retain-resources Secret          # or TaskDefinition
   $AWS secretsmanager delete-secret --secret-id "$S" --force-delete-without-recovery    # if it was Secret
   $AWS ecs deregister-task-definition --task-definition "$S:1" >/dev/null               # if it was TaskDefinition
   ```

   `--retain-resources` works only on a stack that is `DELETE_FAILED`.

## Re-register the App

The setup URL refuses everything once the secret holds a key. Re-registering
(a lost or leaked key, a new App) means emptying the secret **on purpose**.
Until a new App is stored, the webhook answers 503, the launcher fails every
job (the jobs wait, then reach the dead-letter queue), and the sweeper skips
registrations. So unset each repo's variable first if jobs should keep running
on GitHub-hosted runners in the meantime.

1. Delete the old App on GitHub: in the org's settings, open *Developer
   settings*, *GitHub Apps*, the App, then *Advanced* and *Delete GitHub App*.
   This also frees its name. To keep the old App, deploy with another `AppName`
   instead.
2. Replace the secret's value with a fresh `state_key` and nothing else. The
   setup function signs its `state` with that key, so `{}` is not enough:

   ```bash
   ARN=$($AWS cloudformation describe-stacks --stack-name ci-runner \
     --query "Stacks[0].Outputs[?OutputKey=='AppSecretArn'].OutputValue" --output text)
   $AWS secretsmanager put-secret-value --secret-id "$ARN" \
     --secret-string "{\"state_key\":\"$(openssl rand -hex 32)\"}"
   ```

3. Check that the setup URL serves the page again (`200`, not `410`):

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' "$(make -s outputs | awk '$1=="SetupUrl"{print $2}')"
   ```

4. Re-run `scripts/setup-github.sh`. It creates the App, installs it on the
   canary, and keeps the existing runner group. Then install the App on every
   other repo it served before (see "Turn a repo on and off"), and set their
   variables again.
5. Restart the webhook and the launcher. A warm webhook keeps the old App's
   webhook secret, and a warm launcher keeps the old key, until Lambda replaces
   its execution environment. Any configuration change replaces it, so change
   each one's description (the template's text comes back on the next deploy
   that changes the function). This step hasn't been tried live yet:

   ```bash
   for fn in webhook launcher; do
     $AWS lambda update-function-configuration --function-name ci-runner-$fn \
       --description "restarted $(date -u +%FT%TZ) after re-registering the App" >/dev/null
   done
   ```

## Run a task by hand

To test the Fargate path without the launcher (the idle exit, say), mint a
JIT config as `scripts/hand-launch.sh` does and run one task of the stack's
task definition. Its labels should match no queued job, so nothing takes it;
`IDLE_SECONDS` in the override shortens its idle exit, for this task only:

```bash
out() { $AWS cloudformation describe-stacks --stack-name ci-runner \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
GROUP_ID=$(gh api orgs/zeroae/actions/runner-groups --paginate \
  --jq '.runner_groups[] | select(.name == "ci-runner") | .id')
NAME=ci-runner-hand-$(date -u +%Y%m%d%H%M%S)
JIT=$(gh api -X POST orgs/zeroae/actions/runners/generate-jitconfig -f name="$NAME" \
  -F runner_group_id="$GROUP_ID" -f work_folder=_work \
  -f 'labels[]=self-hosted' -f 'labels[]=hand-test' --jq .encoded_jit_config)
NET=$(jq -nc --arg sg "$(out SecurityGroupId)" --arg s "$(out SubnetIds)" \
  '{awsvpcConfiguration: {subnets: ($s | split(",")), securityGroups: [$sg], assignPublicIp: "ENABLED"}}')
$AWS ecs run-task --cluster ci-runner --task-definition "$(out TaskDefinitionArn)" \
  --capacity-provider-strategy capacityProvider=FARGATE_SPOT,weight=1 --network-configuration "$NET" \
  --overrides "$(jq -nc --arg jit "$JIT" '{containerOverrides: [{name: "runner",
    command: ["./run.sh", "--jitconfig", $jit], environment: [{name: "IDLE_SECONDS", value: "120"}]}]}')" \
  --tags key=ci-runner:stack,value=ci-runner key=ci-runner:runner,value="$NAME" \
  --query 'tasks[0].taskArn' --output text
```

The task stops about 2 minutes after `Listening for Jobs`. Its registration
stays, offline, until the sweeper removes it. A hand-run task that never
stops is stopped by the sweeper 2 hours after launch, as any task in the
cluster is.

## Measured numbers

Measured on the canary repo when the stack first went live (2026-11-12).
Re-measure after any change to the image, the cloud-config or the instance
types.

- **Boot time:** about 100 s from queued to started, so a job is worth
  moving when it runs well over 2 minutes. The first job after a deploy took
  about 3½ minutes, while the stack's functions were still cold. A hand
  launch (`make hand-launch`) took about 97 s to pick up its job.
- **Fargate Spot against EC2 Spot** (the #28 spike, 2026-11-14, with
  `scripts/prototype-fargate-spike.sh` on the `prototype/fargate-spot`
  branch). One job, `cargo build --locked -p ruff` (ruff 0.17.5, debug,
  cold: no cache), at 4 vCPU / 16 GB / 50 GB, the Fargate task running the
  ECR image with its SOCI v2 index and `./run.sh --jitconfig` as its command.
  The EC2 runners were hand-launched (`hand-launch.sh`, the launcher's
  templates and fleet) because other repos' jobs held the stack's Spot budget
  at the time:

  | | Fargate x64 | EC2 x64 | Fargate arm64 | EC2 arm64 |
  |---|---|---|---|---|
  | CPU | Xeon 8259CL (Cascade Lake) | `m6a.xlarge` (EPYC 7R13) | Graviton3 | `m8g.xlarge` (Graviton4) |
  | Queued to started | **27 s** | 102 s | **30 s** | 92 s |
  | `RunTask` to `pullStartedAt` (provisioning) | 19.3 s | | 20.6 s | |
  | `pullStartedAt` to `pullStoppedAt` (820 MB image) | 2.8 s | | 2.6 s | |
  | Task started to `Listening for Jobs` | 4 s | | 4 s | |
  | Build step | 248 s | 171 s | 168 s | 115 s |
  | Queued to completed | 316 s | 306 s | 227 s | 230 s |
  | Billed time | 321 s | ~316 s | 234 s | ~234 s |
  | Price per hour | $0.0879 | $0.0700 + $0.0055 EBS | $0.0710 | $0.0926 + $0.0055 EBS |
  | Cost per job | $0.0078 | $0.0066 | $0.0046 | $0.0064 |

  A first run (ripgrep, a 22 s build) gave Fargate 22 s and 57 s queued to
  started: in the 57 s, the arm64 runner was listening 33 s before GitHub
  gave it the job. The pull takes about 3 s, so SOCI lazy-loads; the
  provisioning before it (13 to 21 s) is the bulk of a Fargate start. A
  task reaches `STOPPED` 24 to 29 s after its job completes, and is billed
  until then. Fargate's CPUs are
  older than the EC2 families' (one x64 task got a Sapphire Rapids 8488C, the
  other a Cascade Lake), so the same build ran about 45% longer on both
  architectures. Inside 3 of the 4 tasks, `nproc` said 8 and `free` 30 GB:
  the task's limits aren't what a job that sizes itself by `nproc` sees.
  Fargate prices: 4 vCPU and 16 GB at the Fargate Spot rates, plus 30 GB of
  ephemeral storage over the free 20 GB; EC2: the Spot price of that type and
  AZ at launch, plus 50 GB of gp3. An EC2 instance's end is estimated at 15 s
  after its job, since a self-shutdown leaves no timestamp.

- **A Rust test and mutation-test matrix** (a consumer repo, 2026-11-14):
  one `test` job and eight `cargo mutants` jobs, Docker-free, the same commit
  on each shape, every run green with identical mutation results. Times are
  queued to started / the main step, in seconds; the whole run is first job
  queued to last job done:

  | | Fargate Spot `ci-cpu-8` | EC2 Spot `ci-cpu-8` | Fargate Spot `ci-cpu-2` | EC2 Spot `ci-cpu-4` |
  |---|---|---|---|---|
  | Fargate Spot budget | 24 | | 48 | |
  | Queued to started | 22–495 (mostly budget waits) | ~344 (244 a budget wait, then ~100 boot) | 29–61 | ~100 |
  | `test` step | 248 (no cache) | 156 | 150 | 164 |
  | Heaviest mutants step | 267 | 192 | 544 | 240 |
  | Light mutants steps | 32–38 | 29–34 | 52–76 | 36–40 |
  | Whole run | 786 | 550 | 606 | **355** |

  Fargate starts a job sooner, but its slower CPUs lose more than that on
  CPU-bound steps; `ci-cpu-8` didn't speed the mutants up even on EC2 (they
  are mostly serial). At 24 vCPUs, the Fargate Spot budget ran the 9-job
  `ci-cpu-8` matrix in waves, which is why its default rose to 48 then (112 since
  2026-12-25, below). The first
  Fargate run built without a cache because the task set `CARGO_BUILD_JOBS`
  (see [traps.md](traps.md)); the `ci-cpu-2` run hit EC2's cache.

- **The Spot budgets** (2026-12-25): 128 EC2 Spot and 112 Fargate Spot vCPUs,
  up from 64 and 72 on the live stack (the defaults were 24 and 48). They are
  sized for 8 pull requests at once. Each brings 18 EC2 Spot jobs of 2, 4 and 8
  vCPUs (74 in all, and about 290 vCPU-minutes of work), some of which start only
  when others are done, and at most 14 Fargate Spot vCPUs at a time. 100
  simulated runs of that load through the launcher's budget check and waiting
  line, all 8 pull requests at the same moment, gave:

  | EC2 Spot budget | Most vCPUs held | Queued to started: 95% within, longest |
  |---|---|---|
  | 64 | 64 | 29 min, 33 min |
  | **128** | 128 | 12 min, 15 min |
  | 160 | 160 | 9 min, 11 min |
  | 192 | 192 | 6 min, 8 min |
  | 256 | 256 | 5 min, 6 min |

  The wait is that of the size that waits longest, and includes about 90 s of
  boot. Without the line, 128 gave up to 272 vCPUs held, 19 min and 23 min. The
  simulation counts each launch from the moment it starts, so with the line it
  never goes over a budget; the launcher still can by a job or two. At 112, every
  Fargate Spot job started within a minute. The EC2 Spot quota of 256
  (`L-34B43A08`) is too small for every job of that load to start within 5 minutes.
  That takes a budget of about 300, at which AWS would count up to 436 vCPUs in the
  same runs (see the next item), and so a quota of about 500 with some room for
  other projects. For 95% of the jobs, it takes a budget of 256 (a count of
  up to 378) and a quota of about 450.
- **What the EC2 Spot quota counts** (2026-12-25): the vCPUs of open Spot requests,
  and a request stays open for a while after its machine has terminated: until 81 s
  after its job ended in the median, and 137 s at most, over 184 requests. At one
  moment the runners held 128 vCPUs and the open requests 198; 66 of the 70 between
  them belonged to terminated machines. Over 4 busy hours at a budget of 64, before
  the waiting line, the requests reached 174: 110 over the budget, its overshoot
  included. A budget of 160 lasted 5 minutes: a backlog of waiting jobs launched at
  once, the requests reached 256, and five launches failed with
  `MaxSpotInstanceCountExceeded` (all five jobs launched 4 minutes later). At 128
  with the line, the simulated burst of 8 pull requests brings the count to about
  212 at most, which leaves about 40 vCPUs for other projects. To add up the open
  requests' vCPUs:

  ```bash
  $AWS ec2 describe-spot-instance-requests --filters Name=state,Values=open,active \
    --query 'SpotInstanceRequests[].LaunchSpecification.InstanceType' --output json \
    | jq '[.[] | split(".")[1] | {large: 2, xlarge: 4, "2xlarge": 8, "4xlarge": 16}[.]] | add'
  ```
- **What the budgets can cost** (prices of 2026-12-25): at most about $8.20 an
  hour with all four full, against $4.95 at 64 and 72 Spot vCPUs. That is $4.65
  for EC2 Spot, $2.50 for Fargate Spot, $0.53 for EC2 On-Demand and $0.50 for
  Fargate On-Demand, all in `ci-cpu-2` runners at the dearest price found: a Spot
  `m8g.large` at $0.0622 in one of the stack's zones, an x64 Fargate Spot task at
  $0.0364, an On-Demand `m8a.large` at $0.1217 and an x64 Fargate task at $0.1165,
  each with a public address ($0.005) and a disk ($0.0055 on EC2, $0.0033 on
  Fargate). A burst over a budget costs more while it lasts: $0.36 an hour for
  each 10 vCPUs of EC2 Spot. The runners are paid by the second, so a larger
  budget changes the bill per hour and hardly the bill per job.
- **vCPU quotas** in `us-east-1`, read 2026-12-25. Each budget draws on one
  quota, shared with every other workload in the account:

  | Quota | Code | Value | AWS default | Budget default | Account peak, 14 days |
  |---|---|---|---|---|---|
  | EC2 Spot (All Standard Spot Instance Requests) | `L-34B43A08` | 256 | 5 | 128 | 256 |
  | EC2 On-Demand (Running On-Demand Standard instances) | `L-1216C47A` | 384 | 5 | 8 | 20 |
  | Fargate Spot vCPU resource count | `L-36FBB829` | 140 | 6 | 112 | 78 |
  | Fargate On-Demand vCPU resource count | `L-3032A538` | 140 | 6 | 8 | 24 |

  All four cover the default budgets, so no increase was requested. The peak is
  the `AWS/Usage` `ResourceCount` maximum (for EC2 Spot, the failed launches of
  2026-12-25 above), and it includes this stack's own runners. Check the quota, and the peak, before
  raising a budget:

  ```bash
  $AWS service-quotas get-service-quota --service-code ec2 --quota-code L-34B43A08      # EC2 Spot
  $AWS service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A      # EC2 On-Demand
  $AWS service-quotas get-service-quota --service-code fargate --quota-code L-36FBB829  # Fargate Spot
  $AWS service-quotas get-service-quota --service-code fargate --quota-code L-3032A538  # Fargate On-Demand
  $AWS cloudwatch get-metric-statistics --namespace AWS/Usage --metric-name ResourceCount \
    --dimensions Name=Service,Value=Fargate Name=Type,Value=Resource Name=Resource,Value=vCPU \
      Name=Class,Value=Standard/Spot \
    --start-time "$(date -u -d '-14 days' +%FT%TZ)" --end-time "$(date -u +%FT%TZ)" \
    --period 86400 --statistics Maximum --query 'max(Datapoints[].Maximum)'
  ```

  For the other three peaks, use `Service` `EC2` and `Class`
  `Standard/OnDemand` as fits.

  A Fargate quota at its AWS default of 6 vCPUs is below its budget: with
  the default budgets, a job then fails to launch instead of waiting (see
  [traps.md](traps.md)).

- **Template size:** about 142,000 bytes (2026-12-26), 14% of the S3 deploy's 1 MB limit. It's
  already over the 51,200 bytes a template can be sent inline, so it deploys
  only through the deploy bucket.

## Traps

A symptom to look up (a job that waits, a failed deploy or push, a task that
won't stop): see [traps.md](traps.md).
