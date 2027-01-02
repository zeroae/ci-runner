# Fargate jobs request a persistent volume through a service marker

Status: Proposed

A build can reuse a whole checkout and its build outputs even though each CI runner lives for one job. The entry with `image: zeroae/volume:v1` under `services:` asks the launcher for storage and starts no container. Even a job with only this marker uses the [service job handoff](0002-002-patched-runner-accepts-service-jobs.md) because the launcher needs the evaluated paths before it starts the task.

[ECS allows one new EBS volume per task](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ebs-volumes.html). The directories on the marker share that volume and travel together in one snapshot. Restoring the snapshot into a fresh volume gives concurrent jobs private copies, so one build can clean its checkout without deleting another's files.

A persistent volume is a cache. A job must work from empty directories on its first run, after expiry or if a snapshot is lost. `WAIT_FOR_SNAPSHOT` governs freshness. A job that needs a particular output from an earlier job in the same run should use the [artifact store](0005-artifacts-go-through-a-role-a-job-can-reach.md).

## Which directories persist

With only `image: zeroae/volume:v1`, a marker requests the whole checkout. This is equivalent to a single mapping, `workspace:${{ github.workspace }}`. An explicit `volumes:` list replaces that default. For example, this job keeps the checkout and the Cargo registry together.

```yaml
services:
  persistent:
    image: zeroae/volume:v1
    volumes:
      - workspace:${{ github.workspace }}
      - registry:/home/runner/.cargo/registry
```

The name on the left identifies a directory in the volume. The path on the right is where the runner makes it available. Moving `registry` to another destination preserves its contents. Adding a new name starts an empty directory. Dropping a mapping leaves the directory in the snapshot, so omitting a mapping cannot hide files from a job allowed to restore the volume. A fresh volume key starts a separate history.

Mappings must be writable and their destinations must be disjoint. Allow the following directories and their descendants.

- `${{ github.workspace }}`
- `/home/runner/.cache`
- `/home/runner/.npm`
- `/home/runner/.cargo/registry`
- `/home/runner/.cargo/git`

The runner's home contains its credentials. Even the whole `.cargo` directory would carry a previous job's [vCPU setting](../stack.md#the-fargate-capacities) into the next build. Keep runner internals, system directories and `/mnt/services` outside the allowed paths.

The runner makes the mappings available at job setup. If a step removes a link, the runner leaves the path as the step left it. A later step that recreates the directory writes to the task's temporary disk.

Keep the workspace itself a real directory. In the [private checkout prototype](../persistent-volume-proof.md#private-github-checkout-results), linking the entire workspace broke checkout v6 authentication. Mounting storage at the workspace's parent worked with a second mapping on the same disk. [Standalone Fargate tasks](../persistent-volume-proof.md#is-an-incremental-build-faster-after-waiting-for-ebs) restored the checkout and a sibling directory on both architectures. The launcher and runner still need to exercise the mappings together on Fargate.

The workflow author controls checkout. A workflow that keeps the [whole workspace](../persistent-volumes.md#try-two-builds) should set `clean: false` and `persist-credentials: false` on `actions/checkout`. The runner leaves the action's inputs alone. If only a build directory persists, [check out beside it](../persistent-volumes.md#keep-only-a-build-directory). A fresh checkout can remove a link inside its destination even with cleaning disabled.

## Size

The marker's `env.SIZE` applies to all directories together. Omit it to keep the restored volume's size, or get 50 GiB on a cold start. The stack sets a maximum, initially 200 GiB. [ECS can grow a volume on restore](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_TaskManagedEBSVolumeConfiguration.html). If the job requests a smaller size than the snapshot requires, fail setup and suggest a fresh key.

## Considered options

- A shared filesystem would let one job see another's writes. Two builds checking out different commits would need separate directories or exclusive access.
- A workflow step could restore an archive, but the build would wait for the whole workspace to transfer before using any of it.

## Consequences

The marker applies to `ci-fargate` and `ci-fargate-spot` on both `x64` and `arm64`. EC2 jobs pass service images to Docker, so workflows must omit the marker on EC2.

Only the exact image name `zeroae/volume:v1` is reserved on Fargate. The runner alone gets the persistent volume. [ECS mount points](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_MountPoint.html) select a whole volume, so giving a service access to one directory this way would expose the others too. There is no service sharing option in v1.

Other services still [run as sidecars](0002-001-services-run-as-sidecars-on-fargate.md). If the marker maps a directory named `data` and two services name a volume `data`, the services share an ordinary volume that lasts one job. The steps see that ordinary volume at `/mnt/services/data` and the persistent directory at the path given on the marker.

See [which jobs can inherit a volume](0000-002-persistent-volume-inheritance.md), [how jobs publish a generation](0000-003-publishing-volume-generations.md) and [when a job needs OIDC permission](0000-004-shared-broker-invoker-role.md).
