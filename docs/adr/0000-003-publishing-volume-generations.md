# The first job to publish a volume generation wins

Status: Proposed

Two jobs can build from the same [persistent volume](0000-001-volume-marker-and-ebs-snapshots.md) at once. Each works on its own copy, so a late save could overwrite another build's changes. A job may publish only if the generation at its [destination](0000-002-persistent-volume-inheritance.md) is still the one it saw at launch.

For example, two jobs restore generation 42. Once one publishes generation 43, the other discards its snapshot and keeps its job result. The same rule applies when the destination was empty, including the first two builds of a branch that both inherited a snapshot from the default branch. Neither can update the default branch's copy.

In the [concurrent writer proof](../persistent-volume-proof.md#which-saves-can-publish), both GitHub jobs succeeded and both snapshots completed. DynamoDB accepted one conditional update and refused the other. Failed and cancelled writers also obtained valid receipts, which is why the publisher must independently verify the final GitHub result.

## Saving and waiting

The marker's `env.SAVE` defaults to `true`. Only a successful job with permission to publish may save. A failed or cancelled job, or one lost to a Spot reclaim, never advances the generation. With `SAVE: false` a job can still change its private copy, and those changes end with the job. A job that requests a save and is eligible to publish [requires `id-token: write` at setup](0000-004-shared-broker-invoker-role.md).

[EBS cannot restore a pending snapshot](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-describing-snapshots.html#ebs-snapshot-states). The marker's `env.WAIT_FOR_SNAPSHOT` determines what the launcher does before starting a task.

- With `false` (the default), use the latest available generation under the inheritance rules, or start empty.
- With `true`, wait up to five minutes for a pending snapshot, or less if the [launcher's remaining budget](../stack.md#a-service-job) requires it. A pending save for the job's own branch takes precedence over a completed snapshot from the default branch. If the snapshot is still pending at the deadline, fail setup and explain which wait expired.

If requesting or creating a snapshot fails, report a warning and leave the build result and the published generation intact. A waiting job that sees a terminal error stops waiting, reports the failure and uses the previous available generation under the inheritance rules, or starts empty. An invalid marker or missing required permission is a setup error.

Authors who want consecutive builds to pick up one another's changes can put them in the same GitHub concurrency group and request the wait. Waiting alone leaves builds free to run in parallel. We default to using a ready generation because even a small change can take longer to save than to rebuild. In the [Fargate prototype](../persistent-volume-proof.md#saving-the-disk), EC2 acknowledged the request in under half a second, but EBS took 36–46 seconds to finish a subsequent save.

## Retention

Each volume keeps one published generation, which remains available while a replacement is pending. The marker's `env.RETENTION_DAYS` defaults to seven days of inactivity. The stack sets a maximum, initially 30 days.

A successful restore or publication resets the inactivity clock on the volume used. For example, if a pull request restores the default branch's volume and publishes its own, the restore counts for the default branch and the save counts for the pull request. Only publication can change the retention period. A job that only reads can keep a frequently used volume alive without changing how long it lasts after its last use.

The stack initially allows 100 retained volumes per repository. At the limit, evict the least recently used inactive volume. If every volume is active, let the new job run, skip saving a new volume and warn about the quota. A launch keeps its selected snapshot through capacity retries until restoration finishes or the launch ends. A replacement can become the published generation in the meantime, but cleanup must wait for the existing readers. The [sweeper](../stack.md#the-sweeper) removes expired snapshots and orphaned volumes.
