# A patched GitHub runner accepts a service job before its task exists

Status: Proposed

ECS fixes a task's containers when it starts, but GitHub sends a job's evaluated `services:` only to the runner that accepts the job. So for a service job, the launcher runs GitHub's runner with a patch of ours: it accepts the job, reads its services and keeps the job alive while the task starts, then the same runner carries on inside the task. We take on a patch to GitHub's internals because GitHub's own evaluation then covers every expression, secrets and earlier jobs' outputs included.

## Considered Options

- **The stock runner, with the launcher reading the workflow file first**: no patch and no handoff. But we would evaluate expressions ourselves, secrets and computed values would not work, and the GitHub App would need to read every repo's contents.

## Consequences

GitHub stops giving jobs to a runner 63 days after a newer version is available, or sooner for a critical security fix, so the patch must keep up with GitHub's releases. Once a job is accepted, GitHub does not queue it again: if the handoff fails, the job fails and must be re-run.
