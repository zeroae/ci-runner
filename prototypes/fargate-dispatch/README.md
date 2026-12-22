# Prototype — one listener handoff per Fargate service job

Can Lambda finish after launching a task while GitHub still controls the job? This experiment puts the listener, stock worker, steps and workflow-selected services in one Fargate task. Only the listener is patched. The classic deployment, runner image and GitHub App are unchanged.

## Run both deployments

Both receivers can see the same private repository's queued jobs. Select the deployment with `runs-on`. The queued webhook does not contain the resolved service layout.

```yaml
jobs:
  classic:
    runs-on: [self-hosted, ci-fargate, ci-cpu-2, x64, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-classic-0"]
    steps:
      - run: echo "Standard runner"
  service:
    runs-on: [self-hosted, ci-runner-dispatch-example, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-service-0"]
    services:
      web:
        image: public.ecr.aws/nginx/nginx:stable-alpine
        ports: ['80:80']
    steps:
      - run: curl -fsS http://127.0.0.1/
```

Replace `ci-runner-dispatch-example` with the service stack name. The service receiver accepts exactly three labels, including that name and a unique job label following ADR 0004. Use `${{ strategy.job-index }}` for the last component in a matrix. The classic receiver accepts its existing EC2 and Fargate shapes and ignores the service label. A job combining both shapes is ignored by both receivers.

## Handoff

1. API Gateway sends the signed webhook to a Lambda. After checking the signature, repository and labels, it asynchronously invokes the dispatcher Lambda with only the job ID and job label.
2. Lambda registers an ephemeral runner with those labels. The patched listener acquires the actual RunService assignment, resolves service expressions and exits through normal message and session cleanup before starting a worker.
3. Lambda creates a per-job CloudFormation stack with a task definition and an empty Secrets Manager secret. It writes the compressed job and single-use runner configuration directly to the secret, calls ECS RunTask once and returns. No task polling, Step Functions or persistent dispatcher is involved.
4. ECS injects the secret into the executor only. The executor restores the ephemeral configuration and starts the listener with a fresh connection. The listener deletes the assignment file and passes the job to its normal dispatcher. That dispatcher renews the lease, handles cancellation and starts the unmodified worker. The service hook checks the layout and waits for the declared ports.
5. Steps and sidecars use loopback and task-local named volumes. The worker reports completion to GitHub. ECS stops the sidecars when the executor exits. EventBridge triggers deletion of the job stack.

## Live evidence

On 2026-12-22 UTC the existing classic deployment and an isolated service stack served the same private repository. The mixed workflow passed on Linux x64 Fargate. The three test steps overlapped for 63 seconds.

| Job | Verified in the running task |
| --- | --- |
| Classic | The standard runner was the only application container. No service hook or bootstrap was present. |
| Stable nginx | Shell and JavaScript steps wrote the task ID to a shared volume. nginx served both files over loopback on port 80. |
| Mainline nginx and Redis | A separate task used the same port and volume name. Both files contained its own task ID. Redis returned PONG. |

Across the mixed workflow and three additional probes, five service jobs produced five dispatcher invocations and five Fargate tasks. Each invocation took 16.6–18.8 seconds and ended before the corresponding task started its steps. ECS confirmed that only the executor received the bootstrap and no task had a task role.

- **Duration.** A single step slept for 930 seconds. Afterward it verified the original task ID, read both files through nginx and pinged Redis. The job succeeded without a second Lambda invocation.
- **Cancellation while running.** GitHub marked the 300-second sleep step cancelled 13 seconds after the request. Container cleanup succeeded.
- **Cancellation during handoff.** GitHub showed the runner offline when cancellation was requested. The task reconnected 47 seconds later and the job ended as cancelled during setup. No workflow step ran. This one observation does not guarantee cancellation before the first step.

EventBridge triggered cleanup for all five stopped tasks. No ephemeral runner registration remained before teardown. The earlier local ARM64 test used a container network namespace for each service job and measured 71 seconds of overlap with the classic Fargate job.

## Limits

- Use only a trusted private Linux x64 canary. The repository registration token stays in Lambda. As in a classic runner, the job container has its own ephemeral runner configuration. It has no task IAM role. The compressed, base64-encoded bootstrap must fit in 65,536 bytes. Only use public service settings as they appear in the task definition.
- The prototype supports host jobs, tagged public ECR images, distinct same-number TCP mappings and named volumes. It omits container actions, private registry credentials, service environment variables, command overrides, Docker options, port remapping and DNS aliases.
- No listener renews the assignment between acquisition and task startup. The task must reconnect before the initial lease expires. Cancellation during this interval can race with initialization. A successful launch does not guarantee a job result. There is no durable deduplication or recovery after a failed handoff. The canary has a 30-minute job limit and a 32-minute executor timeout.
- The listener is pinned to actions/runner v2.338.2. NuGet reports high-severity advisories for dependencies including System.Text.Json and Microsoft.Bcl.Cryptography. The proof build treats NU1903 as a warning.

## Reproduce in an isolated stack

Use Git, Docker, zip, AWS CLI, GitHub CLI, Node.js, Python and jq. Follow the repository runbook for the deployment profile and region. Set `CANARY_REPO` to a disposable private repository and `STACK` to a unique name beginning with `ci-runner-dispatch-` (38 characters maximum). The base stack supplies the subnet, ECR image and deployment bucket. The mixed test also needs the classic deployment enabled for the repository.

1. Run `node --test api.test.js` here and `./bundle.sh /tmp/dispatch.tgz`. The build also writes `/tmp/dispatch.tgz.zip`.
2. Run `./deploy.sh /tmp/dispatch.tgz`, review and execute the printed change set and wait for creation.
3. Run `./attach.sh` to seed the short-lived registration token and create the signed webhook. Save the branch printed by each queue command.
4. Run `./queue.sh mixed` for a classic job alongside two service jobs. Each nginx sidecar must serve the task ID written by shell and JavaScript steps. The mainline job also checks Redis. Use `./queue.sh success` for the service matrix alone.
5. Run `./queue.sh cancel` and cancel the workflow during the sleep. Check the actual step conclusion. Run `./queue.sh long` for a 930-second step. Compare the dispatcher's handoff time in the ApiLog output with the job logs in Logs.
6. Wait for tasks to finish. Remove the saved branches and run `./destroy.sh` to delete the webhook, leftover registrations, job stacks, parent stack, task definition revisions and deployment artifacts.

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
