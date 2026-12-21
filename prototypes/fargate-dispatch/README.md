# Prototype — one Fargate worker task per Actions job

Can an ordinary host job use workflow-selected services, including matrix expressions, while keeping the Actions workspace local to one disposable Fargate task? This experiment also checks whether the dispatcher can keep a job running across the 900-second Lambda limit.

## Live results, December 21, 2026

The long job ran for 16 minutes 43 seconds. A single shell step ran for 930 seconds, from 05:47:47 to 06:03:17 UTC. CloudWatch recorded zero Lambda invocations during that step. The dispatcher renewed the GitHub job lease once a minute, including at 06:02:36 UTC. After the sleep, the job fetched files written by shell and JavaScript steps through nginx and received `PONG` from Redis on loopback.

The first shell step walked its process ancestry and found `Runner.Worker` in the executor. It also checked for a fresh workspace and the absence of NFS mounts. ECS reported the same private IPv4 address for the executor and both sidecars. The only declared task volume was the named nginx volume.

One listener handled all four jobs sequentially. The two matrix jobs completed in 48 and 49 seconds, including worker startup. One requested nginx stable, the other nginx mainline and Redis. Each started without the previous job’s workspace marker. For the fourth job, the listener sent a cancellation message during a five-minute sleep and the remote worker logged receipt in the same second. GitHub reported cancellation and ECS stopped all four tasks with the reason `Actions job cleanup`.

## Execution

1. API Gateway receives a signed `workflow_job.queued` event. Lambda checks the repository and label, sets the ECS listener service’s desired count to one, and returns. The webhook supplies routing information. GitHub supplies the service configuration later when it assigns a job.
2. A patched `Runner.Listener` uses the runner’s template evaluator to resolve the service layout. The listener holds the GitHub registration, renews the job and handles cancellation. It starts a Python transport process in place of the local worker.
3. The transport requests a per-job CloudFormation stack through short, signed Lambda calls. The stack defines a one-use bootstrap secret and a Fargate task definition. The API starts one task with the stock `Runner.Worker` image and the selected sidecars. The task has no IAM task role.
4. The executor connects to the dispatcher’s private IP over TLS. It trusts a fresh dispatcher certificate for this job. The dispatcher checks the assigned task IP and verifies the ECS-injected bootstrap value against a digest from the task API. The first authenticated connection carries the runner’s native job and cancellation messages. The worker returns its exit code over that connection.
5. The worker downloads actions and runs steps locally. The `prepare_job` hook verifies the independently evaluated service layout, checks TCP readiness and populates `job.services`. Named volumes appear at `/mnt/services/<name>` in the executor and at the declared paths in sidecars. ECS owns the workspace lifetime and the listener requests task and stack cleanup when the worker exits.

The earlier implementation in commit `e70a30c` ran the worker beside the listener and sent each step over SSH. Its shared EFS mount carried scripts, actions and file commands across tasks. This version keeps those files on the job task’s ephemeral storage.

## Boundaries

This is throwaway infrastructure for one trusted private repository, one active job, one subnet and Linux x64. Use public ECR images with explicit tags, distinct same-number TCP mappings and named volumes. The proof covers host jobs with services. Private registry credentials, service environment variables, Docker options, command overrides, container actions, port remapping and DNS aliases are outside its scope. Declare only public service configuration because it becomes part of the ECS task definition.

The listener must stay alive throughout execution. A broken worker connection ends the job. There is no recovery of a running job after dispatcher failure. The 300-second runner channel timeout bounds sending a message during startup or cancellation. The 25-second Lambda timeout applies per API call. The canary sets a 30-minute job timeout. The registration token and signed artifact download URL are short-lived, so use a fresh stack for each test session.

The bundle pins the upstream runner source at v2.338.2 and ships the patched listener assembly. NuGet reports high-severity dependency advisories for that release, including System.Text.Json and Microsoft.Bcl.Cryptography. The proof build reports NU1903 as a warning.

## Run in an isolated stack

Use Git, Docker, AWS CLI, GitHub CLI, jq, Python and the repository build tools. Configure the repository’s deployment profile and region. Set `CANARY_REPO` to a disposable private repository and `STACK` to a unique name beginning with `ci-runner-dispatch-`. The base stack supplies the subnet, ECR repository and deployment bucket. The deployment defaults to the tested image digest. Set `RUNNER_IMAGE_DIGEST` for a separately built image with the same runner release.

1. From this directory run `./bundle.sh /tmp/dispatch.tgz` and `./deploy.sh /tmp/dispatch.tgz`. Review the change set, execute it and wait for stack creation.
2. Run `./attach.sh` to seed a repository runner registration token and create the signed webhook.
3. Save each branch name printed by `./queue.sh long`, `./queue.sh success` and `./queue.sh cancel`. Wait for each run to finish before queuing the next. The long run sleeps for 930 seconds before checking both services. The matrix varies the nginx tag and adds Redis for one entry. Cancel the final workflow when “Await cancellation” starts.
4. Check workflow conclusions and ECS stop reasons. Delete the saved branches. Run `./destroy.sh` to remove the webhook, tasks, registration, job stacks, parent stack, task definition revisions and uploaded artifacts.
