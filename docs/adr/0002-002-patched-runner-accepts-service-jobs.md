# A patched GitHub runner accepts a service job before its task exists

Status: Accepted

ECS fixes a task's containers when it starts, but GitHub sends a job's evaluated `services:` only to the runner that accepts the job. So for a service job, the launcher runs GitHub's runner with a patch of ours: it accepts the job, reads its services and keeps the job alive while the task starts, then the same runner carries on inside the task. We take on a patch to GitHub's internals because GitHub's own evaluation then covers every expression, secrets and earlier jobs' outputs included.

Only a job that carries the `ci-services` label goes through the patched runner, because GitHub's queued event says nothing about services. The label is temporary: it goes away, and every Fargate job goes through the patched runner, once two GitHub runner releases in a row have reached service jobs with no manual fix and service jobs have run for a month without one lost to the handoff.

## Considered Options

- **Every Fargate job through the patched runner from the start**: no label, but a fault in the patch would stop every Fargate job, not only those with services.
- **The stock runner, with the launcher reading the workflow file first**: no patch and no handoff. But we would evaluate expressions ourselves, secrets and computed values would not work, and the GitHub App would need to read every repo's contents.

## Consequences

GitHub stops giving jobs to a runner 63 days after a newer version is available, or sooner for a critical security fix, so the weekly image build also patches, tests and publishes the patched runner to S3, where the launcher fetches the live version, so an update or a rollback needs no stack deploy. A version goes live only after a real service job in the canary repo passes on it. When the patch no longer applies, or that job fails, ordinary runners still update, service jobs stay on the last good version, and the build opens an issue. Once a job is accepted, GitHub does not queue it again: if the handoff fails, the job fails and must be re-run.
