# Prototype — a Lambda listener and one Fargate task per Actions job

Can the GitHub Actions listener restart in another Lambda invocation while a Fargate worker keeps running, and then cancel the right worker? This isolated experiment uses an ordinary host job with workflow-selected service containers. It requires a patched Actions runner.

## Execution

1. API Gateway invokes a Lambda that checks the webhook signature, repository and label. A queued workflow job starts a Standard Step Functions execution. Its numeric ID names a demand slot and deduplicates webhook deliveries. GitHub may assign a different eligible job to that slot.
2. The first dispatcher Lambda configures a uniquely named repository runner in temporary storage and starts the patched listener. The listener resolves the service layout from the actual assignment, including matrix expressions. Only the validated public layout enters the CloudFormation template.
3. Lambda creates a disposable job stack with a task definition and an empty Secrets Manager secret. It writes the compressed assignment directly to that secret and launches one Fargate task. The ECS execution role injects the assignment into the executor. The executor removes the variable and re-execs before starting the worker. This requires no task role, EFS, inbound connection from the dispatcher or separate dispatcher task.
4. The worker runs the steps locally and renews the job lease once a minute. Each service shares loopback and the declared named volumes with the worker. The worker reports the job result directly to GitHub.
5. When ECS reports the task running, the listener stops renewing the lease and stays connected for another 60 seconds to catch early cancellations. Step Functions then passes only the slot, assigned job UUID, task ARN and completion flag to the next invocation. Each replacement registers the same runner name with a slot-specific label, opens a fresh GitHub connection, marks itself busy and checks task status for up to two minutes. The worker does not receive runner registration credentials.
6. On a cancellation matching the assigned job UUID, Lambda requests ECS task shutdown. The executor translates SIGTERM into the native worker cancellation message. An EventBridge rule invokes cleanup when the task stops, using the ECS `startedBy` UUID to delete the job stack.

## Live results

The canary ran in an isolated AWS stack on 2026-12-21. The long job started before the final change to the initial listener lifetime. Its worker stayed on the same task through the dispatcher updates. The final build ran the matrix and all three cancellation probes.

| Probe | What happened |
| --- | --- |
| Two concurrent matrix jobs | Both used port 80. Each nginx sidecar served its own task ID from files written by shell and JavaScript steps. The mainline job also received a Redis PONG. |
| One 930-second step | The worker renewed its lease 16 times across nine listener invocations. The step and both service checks passed. |
| Cancellation on the first connection | The running step ended as cancelled about 14 seconds after the request. |
| Cancellation on the second connection | The running step ended as cancelled about 15 seconds after the request. |
| Cancellation while GitHub showed the runner offline | The third listener received the message on reconnect. The worker received it about five seconds after the request and the step ended as cancelled about 18 seconds after the request. |

Two concurrent jobs were assigned to each other's webhook slots. This is why the dispatcher uses the real assignment to select the services and match cancellation. In an earlier build a replacement listener could claim a new job with no worker to run it. Two executions failed during that experiment. Replacements now advertise only their own label and start in the runner's busy, single-job state.

Closing the first connection immediately after startup also missed two early cancellations. GitHub marked both workflows cancelled even though their 300-second sleep steps ran to completion. The 60-second overlap with the worker and a final cancellation check after closing the listener reduced this risk in the probes. They cannot guarantee delivery across a disconnect.

## Boundaries

This is throwaway infrastructure for one trusted private canary repository on Linux x64. It uses public ECR images with explicit tags, distinct same-number TCP port mappings and named volumes. It supports host jobs with services. Private registry credentials, service environment variables, Docker options, command overrides, container actions, port remapping and DNS aliases are outside the proof. Use only public service configuration because it appears in the task definition.

- **Cancellation is best effort.** A control invocation stays active for most of the job. Each replacement runs the runner configuration command again with the same name. Startup takes several seconds, and a new connection does not guarantee delivery. Stopping the whole ECS task can also stop services during post-job cleanup. Do not rely on this prototype for workflows with consequential side effects.
- **Cost scales with job duration.** Each running job normally occupies one Lambda invocation and polls ECS once per second. Step Functions coordinates replacement. It does not turn GitHub cancellation into a webhook. The state machine's success describes supervision, not the GitHub job conclusion.
- **The assignment is sensitive.** The first invocation temporarily writes the job in a private directory, then compresses and base64-encodes it for Secrets Manager. The encoded assignment must fit in 65,536 bytes. Only the executor receives this value. The listener's registration token is a separate secret. The dispatcher zip includes the .NET runtime and patched listener. The worker tarball includes the worker patch and service hook.
- **Startup and teardown have limits.** The initial listener has a four-minute deadline for assignment and startup. Failed launches, missed webhooks and controller failures have no general queue reconciliation. The workflow and worker have 30-minute limits. The dispatcher Lambda has a 450-second timeout and the state machine has a 40-minute timeout. Registrations are removed during teardown. Use a fresh registration token and signed artifact URL for each test session.
- The bundle pins the upstream runner at v2.338.2. NuGet reports high-severity dependency advisories for that release, including System.Text.Json and Microsoft.Bcl.Cryptography. The proof build treats NU1903 as a warning.

## Run in an isolated stack

Use Git, Docker, zip, AWS CLI, GitHub CLI, Node.js, Python and jq. Set the deployment profile and region from the repository runbook, `CANARY_REPO` to a disposable private repository, and `STACK` to a unique name beginning with `ci-runner-dispatch-` (38 characters maximum). The base stack supplies the subnet, ECR repository and deployment bucket. The deployment defaults to the tested image digest.

1. Run `node --test api.test.js` and `./bundle.sh /tmp/dispatch.tgz`. The latter also writes `/tmp/dispatch.tgz.zip`.
2. Run `./deploy.sh /tmp/dispatch.tgz`, review and execute the printed change set, then wait for stack creation.
3. Run `./attach.sh` to seed the registration token and create the signed webhook. Save each branch name printed by `./queue.sh` for cleanup.
4. Run `./queue.sh success` to vary the nginx tag and add Redis in one matrix entry. Use `./queue.sh long` to hold one step for 930 seconds. Check the `ApiLog` and `Logs` stack outputs for successive listener invocations and worker renewals.
5. Run `./queue.sh cancel`. Cancel the workflow when “Await cancellation” is running and the second listener is ready. To test a restart gap, wait until GitHub shows the runner offline during a subsequent rollover. Check the step conclusion, worker logs and ECS stop reason in addition to the workflow conclusion.
6. Wait for executions and tasks to finish. Delete the saved canary branches and run `./destroy.sh` to remove the webhook, registrations, child stacks, parent stack, task definition revisions and deployment artifacts.

## Previous designs

Commit `6061e41` kept two listeners on one Fargate dispatcher and let the workers take over lease renewal after shutdown. Without a replacement listener, a cancelled workflow continued executing its sleep step. Commit `8de10e0` kept a listener connected throughout execution and forwarded the native job channel over TLS. Commit `e70a30c` ran the worker beside the listener and used SSH and EFS for steps. These remain available as experimental controls.
