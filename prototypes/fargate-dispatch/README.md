# Prototype — one webhook, queue and launcher for both Fargate paths

The prototype packages the repository's webhook and launcher with a service adapter. It deploys an isolated copy of the two functions and SQS queue. Both job types use the same URL, signature verification, job label contract, capacity budget and GitHub App installation. The shared stack stays unchanged. The service path needs no additional Lambda function, API Gateway or Step Functions.

## Select a job path

Use the existing Fargate labels. Add `ci-services` for a host job with services. GitHub sends the resolved service layout only after assignment, so the webhook needs this explicit signal.

```yaml
jobs:
  classic:
    runs-on: [self-hosted, ci-runner-dispatch-example, ci-fargate, ci-cpu-2, x64, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-classic-0"]
    steps:
      - run: echo "Standard runner"
  service:
    runs-on: [self-hosted, ci-runner-dispatch-example, ci-fargate, ci-cpu-2, x64, ci-services, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-service-0"]
    services:
      web:
        image: public.ecr.aws/nginx/nginx:stable-alpine
        ports: ['80:80']
    steps:
      - run: curl -fsS http://127.0.0.1/
```

Replace `ci-runner-dispatch-example` with the disposable stack name on **both** jobs. That extra label isolates the test from the live webhook. The canary accepts only x64 Fargate On-Demand jobs from one trusted private repository. Both labels remain on the JIT registration. Follow ADR 0004 for the unique job label, including `${{ strategy.job-index }}` in a matrix.

## Execution

1. The webhook Function URL receives a signed repository delivery. The standard webhook checks the signature, private organization ownership, shape and unique job label. The canary adapter checks the repository and stack label. It supplies the configured installation ID because repository webhooks lack the App delivery's installation field. The webhook returns 202 for a matching queued job only after SQS accepts it.
2. SQS invokes the launcher with one message at a time per invocation. It reads the job through the existing App, checks for a live runner and available vCPUs, then requests one ephemeral JIT configuration in the existing runner group.
3. Classic jobs start the ordinary runner task with that JIT configuration. Service jobs run the patched listener in the launcher. It acquires the RunService assignment and starts the native job dispatcher. The dispatcher renews the job immediately, then every minute. Only after the first renewal does it write the assignment, evaluated service layout and a readiness marker in Lambda's temporary directory. It never starts a worker in Lambda.
4. The launcher creates a disposable CloudFormation stack for the task definition and an empty secret. It writes the compressed assignment and ephemeral configuration to Secrets Manager. Before calling ECS it checks that the listener is still active and GitHub still assigns this job to the expected runner. Only the executor receives the bootstrap. If the listener receives a cancellation before release, it reports the cancellation to GitHub itself.
5. When ECS accepts the task, the launcher signals the listener to release its broker session. The job renewal loop continues independently. The task opens a fresh broker session, removes the assignment file, renews the job and starts the stock worker. The worker and services share loopback and named volumes.
6. The launcher reads the GitHub job every three seconds. A started step on the matching runner confirms takeover because the dispatcher requires a successful renewal before starting the worker. Lambda then stops its renewal loop and exits. Cancellation and lease renewal for the rest of the job belong to the task. EventBridge routes task stops to the launcher for cleanup. Both job paths still get the ordinary delayed SQS check.

## Live evidence

### Keeping the assignment alive during startup

On 2026-12-22 UTC the 12-minute delay passed on the first attempt. Lambda renewed the job 13 times, including the initial renewal. The first lock would have expired before the task started. The launcher took 775.5 seconds of the 900 seconds configured for this probe.

| UTC | Observation |
| --- | --- |
| 15:55:10 | The first renewal granted a lock through 16:05:10. |
| 16:07:10 | The last renewal in Lambda extended the lock through 16:17:10. |
| 16:07:26 | ECS accepted the task. |
| 16:07:55 | The executor renewed the job. |
| 16:07:59 | The launcher observed a started step and exited. |
| 16:08:02 | The job passed, including both reads through nginx and the Redis check. |

After the cancellation fix, the six-minute delay also passed on the first attempt. The executor renewed the job 398 seconds after assignment and completed the same checks. Lambda ran for 406.9 seconds under the default 450-second timeout.

While the launcher held one job for 12 minutes, a second workflow ran a classic job alongside two service jobs. All three passed with 47 seconds of overlap between the test steps. The two service launcher invocations each took about 52 seconds and finished while the workers were running.

### Running past the Lambda timeout

The shared launcher returned after 48.6 seconds. Its five-minute SQS check found the job in progress and returned in 513 ms. At 908 seconds into the long step, ECS still showed the original executor and both sidecars running. GitHub recorded exactly 930 seconds for the step. The task ID still matched, nginx served both files and Redis returned PONG. All three containers exited with code zero.

### Cancellation

| Request timing | Result |
| --- | --- |
| Before launch | The first probe left GitHub waiting five minutes and SQS holding a failed record. After the listener started reporting explicit cancellations, GitHub finalized the repeat probe in one second with zero steps. The launcher dropped the completed job without launching a task or requesting a retry. |
| While ECS reported `PROVISIONING` | The executor reconnected and GitHub cancelled setup 26 seconds after the request. No workflow step ran. |
| After takeover | The running sleep step stopped within 14 seconds and container cleanup succeeded. |

### Earlier runs without renewal in Lambda

On 2026-12-22 UTC a single isolated deployment served one mixed workflow on Linux x64 Fargate. GitHub recorded three HTTP 202 responses in 80–160 ms. All three jobs passed and their test steps overlapped for 65 seconds.

| Job | Verified in the running task |
| --- | --- |
| Classic | The standard runner was the only application container. No service hook or bootstrap was present. |
| Stable nginx | Shell and JavaScript steps wrote the task ID to a shared volume. nginx served both files over loopback on port 80. |
| Mainline nginx and Redis | A separate task used the same port and volume name. Both files contained its own task ID. Redis returned PONG. |

- **Cancellation.** A separate service job reached a 300-second sleep. GitHub marked the step cancelled 14 seconds after the request. Container cleanup succeeded and no runner registrations remained.
- **Capacity and retries.** During an earlier run, the launcher deferred all three jobs at the shared eight-vCPU budget. SQS delivered them again a minute later and the launcher started all three. Delayed checks for completed jobs dropped those messages without another launch.
- **Cleanup.** The launcher recorded one task launch per queued job across the initial 11 deliveries. EventBridge triggered deletion of all eight service job stacks before teardown. The dead-letter queue was empty.
- **Test correction.** Earlier service probes failed an assertion that expected a JSON boolean in the runner file. The canary now normalizes the field name and value and still requires the ephemeral flag to be true.

In a separate run of `./queue.sh long` at `e0e1613`, the shared launcher returned in 17.34 seconds, before the executor started. The five-minute SQS check saw the job in progress and returned in 257 ms. ECS still showed the original task at 907 seconds into the step. GitHub recorded exactly 930 seconds from 04:51:35 to 05:07:05 UTC on 2026-12-22. The job then verified the saved task ID, read both files through nginx and received Redis PONG. All three containers exited with code zero.

### Baseline without renewal during startup

In a separate canary on 2026-12-22 UTC, the launcher held the first assignment for 360 seconds before creating the job stack and calling ECS. During that interval GitHub showed the job in progress and the runner offline. The job reached setup 401 seconds after assignment. GitHub cancelled setup within one second, before any workflow step ran. Nobody requested cancellation. GitHub marked the attempt cancelled and sent no second queued event for it.

The executor logs show that GitHub accepted the first renewal at 05:28:18 UTC, granting a lock until 05:38:18. The runner reported cancellation three seconds later. The initial assignment carried no usable lock deadline. The ten-minute renewal interval does not establish the original expiry time.

Manually rerunning that workflow created a new job, job label and runner. It passed in 45 seconds, including the nginx and Redis checks. The workflow steps ran once across the two attempts. Both delayed SQS checks saw completed jobs and launched no replacements.

With a 720-second delay, GitHub marked the job failed for lost runner communication exactly 600 seconds after assignment. ECS had no task running. A second launcher invocation had already seen the job in progress and skipped it. The original invocation continued and launched a task after the failure.

| UTC on 2026-12-22 | Observation |
| --- | --- |
| 10:47:35 | GitHub marked the assigned job in progress. |
| 10:57:35 | GitHub failed the job with zero steps. The runner registration was gone when checked 18 seconds later. |
| 10:59:47 | ECS accepted the late launch. |
| 11:00:17 | The task entered RUNNING. |
| 11:00:25 | GitHub refused session creation because the registration was gone. The executor exited with code 1 before renewing the lease or starting a worker. |

GitHub sent no replacement queued event for the failed attempt. Rerunning the failed job with `gh run rerun "$RUN_ID" -R "$CANARY_REPO" --failed` created a fresh registration. The second attempt passed in 63 seconds, including both services. Only that attempt executed workflow steps. The observed 600 seconds measures GitHub's lost-communication failure in this run. The assignment itself did not specify an expiry time.

Each attempt launched one task. Both five-minute checks dropped the completed jobs. EventBridge triggered deletion of both job stacks, and the dead-letter queue was empty. A check of the job status just before `RunTask` could have avoided the late launch in this test. Recovery would still require a new GitHub attempt.

The local `ExpiredInitialRunServiceLease` test covers explicit rejection. It uses the pinned runner's dispatcher and a mock RunService that returns job-not-found on the first renewal. The dispatcher made one request, returned `Abandoned` and never started the worker. The test makes no claim about when GitHub expires or requeues a job.

To repeat the local test, apply `listener.patch` to a clean checkout of actions/runner v2.338.2. In its `src` directory, use the .NET SDK version from `bundle.sh` and set `rid` to the host runtime identifier, such as `linux-arm64`.

```bash
dotnet msbuild dir.proj -t:GenerateConstant -p:PackageRuntime="$rid" -p:RunnerVersion=2.338.2
dotnet test Test/Test.csproj -m:1 -c Release -p:Version=2.338.2 -p:PackageRuntime="$rid" \
  -p:RuntimeIdentifiers="$rid" -p:WarningsNotAsErrors=NU1903 -r "$rid" \
  --filter FullyQualifiedName~ExpiredInitialRunServiceLease
```

## Limits

- Both functions use one deployment archive containing the patched listener. The launcher uses 1,536 MiB and defaults to a 450-second timeout for both job types. Its eight-vCPU budget is a soft limit because concurrent launches can observe the same free capacity.
- Use only a trusted private Linux x64 canary. Only the launcher reads the base stack’s GitHub App secret. As in a classic runner, the job container has its own ephemeral runner configuration. It has no task IAM role. The compressed, base64-encoded bootstrap must fit in 65,536 bytes. Only use public service settings as they appear in the task definition.
- The prototype supports host jobs, tagged public ECR images, distinct same-number TCP mappings and named volumes. It omits container actions, private registry credentials, service environment variables, command overrides, Docker options, port remapping and DNS aliases.
- The launcher stays billed through startup. It stops waiting for takeover when fewer than 20 seconds of Lambda time remain. An abrupt launcher failure or an unconfirmed handoff can still strand a job. A failed launch cannot be recovered just by retrying an SQS message if GitHub has already assigned the job. The status check before launch and the ECS call are separate operations, so cancellation can race with launch. The canary has a 30-minute job limit and a 32-minute executor timeout.
- The listener is pinned to actions/runner v2.338.2. NuGet reports high-severity advisories for dependencies including System.Text.Json and Microsoft.Bcl.Cryptography. The proof build treats NU1903 as a warning.

## Reproduce in an isolated stack

Use Git, Docker, zip, AWS CLI, GitHub CLI, Node.js, Python and jq. Follow the repository runbook for the deployment profile and region. Set `CANARY_REPO` to a disposable private repository and `STACK` to a unique name beginning with `ci-runner-dispatch-` (38 characters maximum). The base stack supplies the subnet, ECR image and deployment bucket. The existing App and runner group must serve the repository. The deployment user needs access to list organization installations and runners and manage repository hooks.

1. Run `node --test api.test.js` here and `./bundle.sh /tmp/dispatch.tgz`. The build also writes `/tmp/dispatch.tgz.zip`.
2. Run `./deploy.sh /tmp/dispatch.tgz`, review and execute the printed change set and wait for creation.
3. Run `./attach.sh` to create the signed repository hook. Save the branch printed by each queue command.
4. Run `./queue.sh mixed` for a classic job alongside two service jobs. Each nginx sidecar must serve the task ID written by shell and JavaScript steps. The mainline job also checks Redis. Use `./queue.sh success` for the service matrix alone.
5. Run `./queue.sh cancel` and cancel the workflow during the sleep. Check the actual step conclusion. Run `./queue.sh long` for a 930-second step. Compare enqueue events in `ApiLog`, launches in `LauncherLog` and job output in `Logs`.
6. Run `./queue.sh lease` to delay the first attempt by six minutes. For twelve minutes, set `LEASE_PROBE_SECONDS=720` when running `./deploy.sh` in step 2. That setting also raises the isolated launcher's timeout to 900 seconds and the queue visibility timeout to 5,400 seconds. Check successive `Launcher renewed through` deadlines in `LauncherLog`, the executor renewal in `Logs`, the `Handoff: worker started` entry and the job conclusion in GitHub. If the attempt ends without running workflow steps, use `gh run rerun "$RUN_ID" -R "$CANARY_REPO"` to exercise the same workflow without the delay. Compare job IDs, runners and steps across attempts before removing the branch.
7. To test earlier cancellations, cancel a fresh `lease` run during the launch delay and a `short` run while its ECS task is provisioning. Check the GitHub steps and ECS task counts for each run.
8. Wait for tasks to finish. Remove the saved branches and run `./destroy.sh` to delete the webhook, leftover registrations, job stacks, parent stack, task definition revisions and deployment artifacts.

## Check the mixed run

Set `RUN_ID` to the mixed workflow run ID. This prints the number of seconds all three test steps ran together and fails on a missing job, a failed job or zero overlap. The step timestamps exclude the time the runner spent waiting for assignment and starting containers.

```bash
gh api "repos/$CANARY_REPO/actions/runs/$RUN_ID/jobs" | jq -e '
[.jobs[] | select(.conclusion == "success") | .steps[]
 | select(.name == "Hold both jobs" or .name == "Verify the standard single-container runner")] as $steps
| if ($steps | length) != 3 then error("expected three successful jobs") else
    ($steps | map(.completed_at | fromdateiso8601) | min) -
    ($steps | map(.started_at | fromdateiso8601) | max)
  end
| if . > 0 then . else error("jobs did not overlap") end'
```
