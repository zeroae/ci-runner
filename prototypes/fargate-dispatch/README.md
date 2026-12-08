# Remote Fargate job execution prototype

This throwaway integration exercises ordinary GitHub host jobs that declare services. GitHub assigns the job once. A repository-scoped listener retains the assignment, renews it, receives cancellation and reports the result. Shell and JavaScript action processes run in a separate Fargate task alongside the services. The job task has no IAM task role.

## Live results, December 8, 2026

With zero listeners running, two queued matrix-job webhooks arrived in the same second. ECS started one listener. GitHub assigned both jobs to that runner in sequence, and both passed. Neither workflow job specified `container:`.

| Matrix entry | Containers in its execution task | Assertions that passed |
| --- | --- | --- |
| stable | Executor and nginx stable | Shell and JavaScript reported the same task ARN. Each wrote a file into the task volume. A later shell step fetched both through nginx on `127.0.0.1:80`. |
| mainline | Executor, nginx mainline and Redis | The same file and identity checks passed. Redis replied `PONG` on `127.0.0.1:6379`. ECS reported the same private IPv4 address for all three containers. |

GitHub measured 86 seconds for each “Initialize containers” step in this run. That includes task definition creation, Fargate startup, image pulls, SSH installation and waiting for readiness. The stack uses a shared EFS workspace for the listener and executor. The nginx volume stays inside each job task.

The same listener accepted a third job with both services. After the connectivity checks passed, GitHub cancelled the workflow during a five-minute sleep. The remote step exited 143, GitHub recorded the job as cancelled, and the cleanup hook stopped its task. ECS recorded `Actions job cleanup` for all three execution tasks. After teardown, CloudFormation reported deletion complete for the parent and every per-job stack. The cluster had zero running or pending tasks, the deploy prefix was empty, and the temporary webhook, runner registration and test branches were gone.

## Execution

1. API Gateway receives a signed `workflow_job.queued` webhook. Lambda checks the repository and prototype label and sets the ECS listener service’s desired count to one. ECS retries listener startup if the new EFS mount target is still propagating. The same listener serves successive jobs during the proof. The queued payload contains the job ID and runner labels. The service images, ports and mounts arrive later in the runner hook.
2. The listener runs the upstream Actions runner with a small patch to `Runner.Worker`. When a job omits `container:`, the patch supplies the execution image to the existing container step host. This makes the runner call the container hooks for shell and JavaScript actions. GitHub's listener, assignment and lease code stay upstream.
3. The prepare hook submits the evaluated service list to the task API. Lambda builds a CloudFormation task definition for that assignment, waits across short API invocations for stack creation, and launches one execution task with an idempotency token. The task definition uses the concrete images chosen by the workflow. The executor waits for the declared TCP ports and starts a private SSH endpoint. Its ingress security group admits only the listener.
4. The listener dispatches each step over an authenticated SSH channel. A per-job client key authenticates the listener, and the executor restricts SSH to its step-launch command. EFS carries the workspace, downloaded actions, generated scripts and GitHub environment files between the listener and executor. Service volumes are ephemeral volumes inside the execution task. The canary proves the distinction by writing a marker on each.
5. The execution hook streams stdout and stderr and propagates exit status. Closing the step channel terminates the remote process group. The cleanup hook stops the execution task and deletes its job stack. The listener stays up for subsequent jobs.

## Scope

The prototype uses one trusted private canary repository, one active job at a time, one subnet, Linux x64 and Actions runner v2.338.2. The dedicated EFS workspace persists between jobs for the life of the prototype stack. Sharing this workspace with untrusted repositories would require a separate isolation design. Worker and listener startup use the same pinned runner image release. The reproducible build reports the upstream v2.338.2 dependency advisory [GHSA-x33c-w48q-qrgc](https://github.com/advisories/GHSA-x33c-w48q-qrgc) for Microsoft.AspNetCore.WebUtilities 8.0.25. The build permits the audit warning and packages only the patched worker assembly.

The service translator accepts tagged public ECR images, distinct same-number TCP port mappings, and named volumes. Named volumes appear at `/mnt/services/<name>` in the executor and at the workflow-declared path in each sidecar. Service credentials, service environment variables, Docker options, custom entrypoints, and Docker container actions are outside this proof. The synthesized job container follows GitHub's container-job default shell. The prototype assumes simple step invocation arguments and checks TCP reachability for readiness. Sidecars share one task network namespace. Services listening on the same port would collide, and port 2222 is reserved for the step transport. The verified addressing mode is loopback on the declared port. Docker port remapping and service-name DNS are outside this proof. The repository registration token and artifact download URL are short-lived, so this stack is intended for a single test session.

## Run in an isolated stack

Use the repository's AWS SSO deployment profile and region. Set `CANARY_REPO` to a disposable private repository and `STACK` to a unique name beginning with `ci-runner-dispatch-`. The base stack supplies its subnets, ECR runner image and deploy bucket. The deployment defaults to the image digest used in the live test. For a separately built image with the same runner release, set `RUNNER_IMAGE_DIGEST`. Deployment creates a separate cluster, security groups, encrypted EFS workspace, secrets, API Gateway HTTP API, Lambda, IAM roles and log groups.

1. With Git, Docker, the AWS CLI, GitHub CLI, jq, Python and the repository build tools installed, run `./bundle.sh /tmp/dispatch.tgz` and `./deploy.sh /tmp/dispatch.tgz` from this directory. Inspect the change set, execute it and wait for stack creation. The artifact download URL is short-lived and bounded by the issuing AWS session.
2. Run `./attach.sh` to seed a repository runner registration token and create the disposable, signed GitHub webhook. Run `./queue.sh success` and save the printed branch name. The real webhook starts the listener. The stable matrix entry requests nginx. The mainline entry selects a different nginx tag and adds Redis.
3. Run `./queue.sh cancel` and save its branch name. Once GitHub marks “Await cancellation” in progress, cancel the workflow. Check the GitHub conclusions and the corresponding ECS stopped reasons.
4. Delete the specific branches created by `queue.sh`. Run `./destroy.sh`. It removes the webhook, stops tasks, removes the runner registration, deletes the per-job and parent stacks, and empties the stack's artifact prefix in the existing deploy bucket.
