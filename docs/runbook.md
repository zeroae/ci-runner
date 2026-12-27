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
`FargateSpotVcpuCap` 112, `FargateVcpuCap` 8, `AppName`
`zeroae-ci-runner`, `RunnerGroup` `ci-runner`, `LogRetentionDays` 30,
`ExistingOidcProviderArn` empty), and an existing stack keeps whatever values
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

Before raising a budget, check its quota still covers it (see "Measured
numbers").

The built template must stay under 1 MB, the S3 deploy's limit (`make build`
prints its size and fails at the limit).

## Proving a change live

The live stack runs whatever branch was deployed last, for every consumer
repo. Whoever deploys a branch owns the stack until they report back.

- **One prover at a time.** Agree who holds the stack before deploying.
- **Deploy on top of the latest work.** Merge the integration branch's tip
  (or `main`) into your branch first, so your deploy carries everyone's
  changes, not an older stack.
- **Review twice.** Deploy only code that has had its `/code-review`, and
  read the CloudFormation change set before executing it: in-place updates
  only, nothing replaced or deleted.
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

A job lost **without** that check run wasn't a Spot reclaim. Look in the
notifier's log for a line `reported <instance or task id>: <repo> job <id>`
(or `already reported ...`, or `survived: ...`). A line
`ignored <id>: its runner is not running job <id> (...)` means the machine's
CI runner ran no job when the warning came. An instance from `make hand-launch`,
or a task run by hand, carries no job tags, so the notifier ignores it and logs
`ignored: <instance> is no job instance of this stack` (`... no job task
...` for a task). A line `ignored <id>: AWS had no Spot capacity for it, so its runner
never started` means the task never had a machine, so nothing was reclaimed: the launcher
tries a service job again ("Read the logs", below). A task's stop code is in
`describe-tasks` (below): `SpotInterruption` is a reclaim if the task ever had a machine
(it has a `pullStartedAt`, or a container with an exit code or a
`Cannot...ContainerError`), and otherwise means that
there was no Spot capacity for it. A job that sits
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

If `status` is `Running`, the counts are partial: ask again. A job refused for a
setting that isn't supported is `failed` too, and its `why` starts with `This job
can't run with its services`. If the launcher itself crashed, there is no line,
and GitHub fails the job about 10 minutes later, as it does an `unreported` one.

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

**The sweeper** runs every 10 minutes and logs only what it did:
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
are done; one on EC2 or ECS mostly ends the run at once, with Lambda's error line.

```bash
make runners     # the stack's instances that are not terminated
make sweep       # run the sweeper now; prints {"terminated": [...], "stopped": [...], "removed": [...], "deleted": [...]}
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

## Publish or roll back the patched runner

The **patched runner** is GitHub's runner with our patch, for service jobs
(see "The patched runner" in [stack.md](stack.md)). Its versions sit in the
stack's bucket `RunnerBucketName`, and the object `live` names the one in use.
Publishing and rolling back never deploy the stack. Both need Docker, for the
.NET SDK, and work from an x64 or an arm64 machine.

**GitHub sets a deadline.** It stops giving jobs to a runner 63 days after a
newer version is available, or sooner for a critical security fix. Publish an
update before then: nothing does it for you yet.

**Publish:**

1. To move to a newer GitHub release, put its version, commit and x64 SHA-256
   in `patched-runner/release.env` (the file says where each comes from;
   `gh release list -R actions/runner -L 3` shows the newest).
2. Build, test, publish and make it live, in about 6 minutes:

   ```bash
   make runner-publish
   make runner-versions     # every published version, oldest first; one says "live"
   ```

A version is named `<release>-<hash>`, for example `2.339.1-0123456789ab`: the
hash covers the patch and every other file in `patched-runner/` that decides
what the version holds, so any change to them makes a new name. A published
version is never overwritten: publishing it again is refused, by the script
and by the bucket's policy.

If the patch no longer applies, or a test fails, nothing is published and the
live version stays. To mend the patch, run `patched-runner/build.sh source`,
which leaves the patched source in `build/patched-runner/src` (apply it by
hand there if it doesn't apply), edit it, then write it back:

```bash
git -C build/patched-runner/src add -N .
git -C build/patched-runner/src diff -- src/Runner.Listener src/Test > patched-runner/listener.patch
```

**Roll back** to any published version, at once:

```bash
make runner-versions
make runner-live VERSION=<version>
```

A running copy of the launcher keeps the version it fetched at its first
service job; new copies take the live one. To make every service job use it from
now on, replace the running copies. Any configuration change does that, and the
next deploy that changes the function brings its description back:

```bash
$AWS lambda update-function-configuration --function-name ci-runner-launcher \
  --description "restarted $(date -u +%FT%TZ) for another patched runner" >/dev/null
```

If an upload stops halfway, the next `make runner-publish` refuses and prints
the command that removes the half. The bucket has `DeletionPolicy: Retain`, so
deleting the stack leaves it; empty and delete it as under "Find an artifact".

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

- **Template size:** about 139,000 bytes (2026-12-25), 13% of the S3 deploy's 1 MB limit. It's
  already over the 51,200 bytes a template can be sent inline, so it deploys
  only through the deploy bucket.

## Traps

A symptom to look up (a job that waits, a failed deploy or push, a task that
won't stop): see [traps.md](traps.md).
