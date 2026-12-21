# Prototype — one Fargate worker task per Actions job

Can one dispatcher run two GitHub Actions jobs concurrently, then shut down while each job keeps running with its own sidecars? This experiment separates three responsibilities in the upstream runner.

| Responsibility | While connected | After an experimental handoff |
| --- | --- | --- |
| Accept a job and evaluate its services | One of two registered listeners in one dispatcher task | New work needs a listener again |
| Renew the assigned job and report completion | Listener renews, worker reports | Worker does both using its own RunService client |
| Receive GitHub cancellation | Listener forwards it to the worker | No active receiver |

The worker never receives the listener's registration credentials. A handoff transfers responsibility for one job. The runner session stays with the dispatcher.

## Live results, December 21, 2026

### Two concurrent jobs and a stopped dispatcher

The matrix passed. Both jobs started on a single dispatcher task with two registrations. Each job had its own executor, port 80 and a volume named `shared`. Both listeners handed off at 06:40:37 UTC and the dispatcher reached ECS `STOPPED` at 06:41:12. Neither job restarted.

| Worker | Concurrent step, UTC | Result after handoff |
| --- | --- | --- |
| nginx stable | 06:40:17–06:43:47 | Retrieved its own files on loopback. EventBridge triggered stack deletion while the second worker was running. |
| nginx mainline and Redis | 06:40:19–06:55:49 | Renewed 16 times, retrieved its own files and received `PONG`. GitHub reported success at 06:55:51. |

The last lease issued to the mainline listener expired at 06:50:33. The job ran more than five minutes past that deadline. Later dispatchers could process other jobs while it ran. Replacing a registration using the same name did not free its capacity. GitHub showed both registrations busy and held a third job in the queue until a slot became available.

### Cancellation is incomplete after handoff

A separate worker started a 300-second sleep at 06:49:41. We stopped its dispatcher and requested cancellation at 06:51:16. The worker successfully renewed four more times, including at 06:54:34. The step finished with success at 06:54:41. GitHub recorded the job as cancelled at 06:54:43. We scaled the dispatcher service back to one at 06:52:04 because the queued job had already sent its webhook before the shutdown. The replacement dispatcher started that job on the released registration at 06:54:44.

The queued job passed another detached 210-second check. Its worker returned the Actions success code 100. The executor translated this to 0 for ECS, which also reported 0 for nginx.

**A cancelled workflow can still produce side effects in this mode.** The worker and ECS exit codes describe local execution. GitHub owns the workflow conclusion. Keep the listener connected when cancellation matters.

### Shutdown behavior

Two early shutdowns exposed separate hazards. The first transport called `StopTask` during cleanup even though the worker had renewed the lease. The next run kept the tasks alive, but `run.sh` interrupted the transport with exit code 130. The listener treated that as a worker crash and explicitly reported both jobs as failed. The workers then lost their leases.

In handoff mode, `Runner.Listener` runs as the dispatcher container's main process. On shutdown it stops renewing and closes its local transport without reporting a final job result. The worker's own RunService client is responsible for completion. EventBridge handles cleanup after the worker task stops.

### Earlier connected runs at `8de10e0`

The long job ran for 16 minutes 43 seconds. A single shell step ran for 930 seconds, from 05:47:47 to 06:03:17 UTC. CloudWatch recorded zero Lambda invocations during that step. The dispatcher renewed the GitHub job lease once a minute, including at 06:02:36 UTC. After the sleep, the job fetched files written by shell and JavaScript steps through nginx and received `PONG` from Redis on loopback.

The first shell step walked its process ancestry and found `Runner.Worker` in the executor. It also checked for a fresh workspace and the absence of NFS mounts. ECS reported the same private IPv4 address for the executor and both sidecars. The only declared task volume was the named nginx volume.

One listener handled all four jobs sequentially. The two matrix jobs completed in 48 and 49 seconds, including worker startup. One requested nginx stable, the other nginx mainline and Redis. Each started without the previous job’s workspace marker. For the fourth job, the listener sent a cancellation message during a five-minute sleep and the remote worker logged receipt in the same second. GitHub reported cancellation and ECS stopped all four tasks with the reason `Actions job cleanup`.

## Execution

1. API Gateway receives a signed `workflow_job.queued` event. Lambda checks the repository and label, sets the ECS listener service’s desired count to one, and returns. The webhook supplies routing information. GitHub supplies the service configuration later when it assigns a job.
2. One dispatcher task runs two separately registered listeners on ports 9443 and 9444. A patched `Runner.Listener` uses the runner’s template evaluator to resolve the service layout. The listener holds the GitHub registration, renews the job and handles cancellation. It starts a Python transport process in place of the local worker.
3. The transport requests a per-job CloudFormation stack through short, signed Lambda calls. The stack defines a one-use bootstrap secret and a Fargate task definition. The API starts one task with the Actions worker and the selected sidecars. The task has no IAM task role.
4. The executor connects to the dispatcher’s private IP over TLS. It trusts a fresh dispatcher certificate for this job. The dispatcher checks the assigned task IP and verifies the ECS-injected bootstrap value against a digest from the task API. The first authenticated connection carries the runner’s native job and cancellation messages. While connected, the worker returns its exit code over that connection.
5. The worker downloads actions and runs steps locally. The `prepare_job` hook verifies the independently evaluated service layout, checks TCP readiness and populates `job.services`. Named volumes appear at `/mnt/services/<name>` in the executor and at the declared paths in sidecars. ECS owns the workspace lifetime. With default settings the listener requests task and stack cleanup when the worker exits.
6. With `HANDOFF_ON_DISCONNECT=true`, the executor loads two patched assemblies. On disconnect it closes its local pipe. A worker that already received a complete RunService job can renew the lease immediately and every minute thereafter. A truncated message fails the experiment. The worker cancels on renewal failure or after 20 minutes detached. The executor enforces a 21-minute outer limit.
7. EventBridge matches stopped job tasks in the prototype cluster. Lambda uses the ECS `startedBy` UUID to delete the corresponding job stack. This covers the case where the listener is gone when the executor exits.

The earlier implementation in commit `e70a30c` ran the worker beside the listener and sent each step over SSH. Its shared EFS mount carried scripts, actions and file commands across tasks. This version keeps those files on the job task’s ephemeral storage.

## Boundaries

This is throwaway infrastructure for one trusted private repository, up to two connected jobs, one subnet and Linux x64. Use public ECR images with explicit tags, distinct same-number TCP mappings and named volumes. The proof covers host jobs with services. Private registry credentials, service environment variables, Docker options, command overrides, container actions, port remapping and DNS aliases are outside its scope. Declare only public service configuration because it becomes part of the ECS task definition.

By default, a broken worker connection ends the job. The optional handoff is a controlled shutdown experiment. It cannot distinguish a network partition from dispatcher loss. A network partition can leave the worker running while the listener reports failure. It does not transfer the GitHub session, reattach a replacement listener, or recover a job that never reached its worker.

Step Functions can [run an ECS task and wait for it to finish](https://docs.aws.amazon.com/step-functions/latest/dg/connect-ecs.html). This would cover task lifetime and cleanup. GitHub still delivers the assignment and [cancellation messages](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation) to a registered runner. This proof uses API Gateway, Lambda and ECS with EventBridge cleanup. It does not deploy Step Functions.

The 300-second runner channel timeout bounds sending a message during startup or cancellation. The 25-second Lambda timeout applies per API call. The canary sets a 30-minute job timeout. The registration token and signed artifact download URL are short-lived, so use a fresh stack for each test session.

The bundle pins the upstream runner source at v2.338.2 and ships the listener patch plus optional worker and common assemblies. NuGet reports high-severity dependency advisories for that release, including System.Text.Json and Microsoft.Bcl.Cryptography. The proof build reports NU1903 as a warning.

## Run in an isolated stack

Use Git, Docker, AWS CLI, GitHub CLI, jq, Python and the repository build tools. Configure the repository’s deployment profile and region. Set `CANARY_REPO` to a disposable private repository and `STACK` to a unique name beginning with `ci-runner-dispatch-`. The base stack supplies the subnet, ECR repository and deployment bucket. The deployment defaults to the tested image digest. Set `RUNNER_IMAGE_DIGEST` for a separately built image with the same runner release.

1. Run `node --test api.test.js`, `python3 -B -m unittest` and `./bundle.sh /tmp/dispatch.tgz` from this directory.
2. For the handoff test, run `HANDOFF_ON_DISCONNECT=true ./deploy.sh /tmp/dispatch.tgz`. Omit the environment variable to use the stock worker. Review the change set, execute it and wait for stack creation.
3. Run `./attach.sh` to seed a repository registration token and create the signed webhook. Save each branch name printed by `./queue.sh` for cleanup.
4. For handoff, run `./queue.sh handoff`. Wait until **both** matrix jobs are executing “Hold both workspaces across dispatcher shutdown”. The stable job holds for 210 seconds and mainline for 930. Scale down only this disposable dispatcher using the commands below.
5. Check the executor streams for `Worker renewed job` and `Detached worker exited`, the workflow conclusions, and the API log for `Reconciled stopped job`. A new queue webhook starts a fresh dispatcher with the same two registration names. If a job was already queued at shutdown, set the service count back to one manually. This prototype has no queue reconciler.
6. For a shorter single-worker test use `./queue.sh short`. To reproduce the cancellation gap, run `./queue.sh cancel`, scale down during “Await cancellation” and request cancellation after the dispatcher task reaches `STOPPED`. Compare the step and job conclusions. For the connected control, leave the dispatcher running. The `success` and `long` fixtures also work in connected mode.
7. Delete the saved canary branches. Run `./destroy.sh` to remove the webhook, tasks, registrations, job stacks, parent stack, task definition revisions and uploaded artifacts.

```bash
outputs=$(aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Outputs')
output() { jq -er --arg key "$1" '.[] | select(.OutputKey == $key) | .OutputValue' <<<"$outputs"; }
aws ecs update-service --cluster "$(output Cluster)" --service "$(output ListenerService)" \
  --desired-count 0 --query 'service.desiredCount'
```
