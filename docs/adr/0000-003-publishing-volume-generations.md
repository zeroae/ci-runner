# The first job to publish a volume generation wins

Status: Proposed

Two jobs can build from the same [persistent volume](0000-001-volume-marker-and-ebs-snapshots.md) at once. Each works on its own copy, so a late save could overwrite another build's changes. A job may publish only if the generation at its [destination](0000-002-persistent-volume-inheritance.md) is still the one it saw at launch.

For example, two jobs restore generation 42. Once one publishes generation 43, the other discards its snapshot and keeps its job result. The same rule applies when the destination was empty, including the first two builds of a branch that both inherited a snapshot from the default branch. Neither can update the default branch's copy.

## Saving and waiting

The marker's `env.SAVE` defaults to `true`. Only a successful job with permission to publish may save. A failed or cancelled job, or one lost to a Spot reclaim, never advances the generation. With `SAVE: false` a job can still change its private copy, and those changes end with the job.

[EBS cannot restore a pending snapshot](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-describing-snapshots.html#ebs-snapshot-states). The marker's `env.WAIT_FOR_SNAPSHOT` determines what the launcher does before starting a task.

- With `false` (the default), use the latest available generation under the inheritance rules, or start empty.
- With `true`, wait up to five minutes for a pending snapshot, or less if the [launcher's remaining budget](../stack.md#a-service-job) requires it. If the snapshot is still pending at the deadline, fail setup and explain which wait expired.

Authors who want consecutive builds to pick up one another's changes can put them in the same GitHub concurrency group and request the wait. Waiting alone leaves builds free to run in parallel.

## Retention

Each volume keeps one published generation, which remains available while a replacement is pending. The [sweeper](../stack.md#the-sweeper) removes expired snapshots and orphaned volumes. The marker's `env.RETENTION_DAYS` defaults to seven days of inactivity.
