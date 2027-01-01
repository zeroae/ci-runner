# Fargate jobs request a persistent volume through a service marker

Status: Proposed

A build can reuse a whole checkout and its build outputs even though each CI runner lives for one job. The entry with `image: zeroae/volume:v1` under `services:` asks the launcher for storage and starts no container. Even a job with only this marker uses the [service job handoff](0002-002-patched-runner-accepts-service-jobs.md) because the launcher needs the evaluated paths before it starts the task.

[ECS allows one new EBS volume per task](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ebs-volumes.html). The directories on the marker share that volume and travel together in one snapshot. Restoring the snapshot into a fresh volume gives concurrent jobs private copies, so one build can clean its checkout without deleting another's files.

A persistent volume is a cache. A job must work from empty directories on its first run, after expiry or if a snapshot is lost. `WAIT_FOR_SNAPSHOT` governs freshness. A job that needs a particular output from an earlier job in the same run should use the [artifact store](0005-artifacts-go-through-a-role-a-job-can-reach.md).

## Considered options

- A shared filesystem would let one job see another's writes. Two builds checking out different commits would need separate directories or exclusive access.
- A workflow step could restore an archive, but the build would wait for the whole workspace to transfer before using any of it.

## Consequences

The marker applies to `ci-fargate` and `ci-fargate-spot` on both `x64` and `arm64`. EC2 jobs pass service images to Docker, so workflows must omit the marker on EC2. A job that needs the newest snapshot must wait if it is still being created.

Only the exact image name `zeroae/volume:v1` is reserved on Fargate. Other services still [run as sidecars](0002-001-services-run-as-sidecars-on-fargate.md) and their ordinary named volumes still last one job.

See also [which jobs can inherit a volume](0000-002-persistent-volume-inheritance.md).
