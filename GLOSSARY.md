# ci-runner

Single-use self-hosted GitHub Actions runners for the private repos of the `zeroae` org.

## Language

**CI runner**:
A self-hosted runner created for one queued job. It runs that job and is then gone.
_Avoid_: agent, worker, pool member

**Capacity**:
The kind of compute a CI runner runs on: EC2 Spot, EC2 On-Demand, Fargate Spot or Fargate On-Demand.
_Avoid_: pool, warm pool (nothing is started before its job queues)

**Capacity label**:
The `runs-on` label that picks a job's capacity: `ci-spot`, `ci-ondemand`, `ci-fargate-spot` or `ci-fargate`.

**Size label**:
The `runs-on` label that picks a CI runner's vCPU count: `ci-cpu-2`, `ci-cpu-4`, `ci-cpu-8` or `ci-cpu-16`, with 4 GB of memory per vCPU. It has no default.
_Avoid_: instance type, xlarge, instance-size

**Architecture label**:
The `runs-on` label that picks a CI runner's CPU architecture: `x64` or `arm64`. It has no default.

**Shape**:
A CI runner's capacity, size and architecture together. Runners of the same shape are interchangeable.

**Label contract**:
The labels a job must carry to be served: `self-hosted`, exactly one capacity label, exactly one size label and exactly one architecture label, plus `linux` if the job wants it, the **service label** if it declares **service containers** or a **volume marker**, and a job label. Nothing else is allowed. It holds on every capacity.

**Job label**:
The `runs-on` label unique to one job: `ci-job-<run_id>-<run_attempt>-<job key>-<matrix index>`. The CI runner launched for the job registers with it, so it can take no job with another job label. The job key is written by hand, since `github.job` is empty inside `runs-on`.
_Avoid_: run label (that names a run, shared by its jobs)

**Swap**:
A CI runner taking a queued job other than the one it was launched for. GitHub gives a job only to a runner whose labels include all of the job's, and each runner carries its own job's job label, so no job that carries one can swap. A job of our shape without one gets no runner of its own but can still take another job's, so swaps end only once every such job carries its label. The webhook logs a swap as an anomaly, and repairs nothing.

**Fargate capacity**:
Fargate Spot or Fargate On-Demand, the two capacities with no Docker daemon. A job that picks one promises not to use Docker, except to declare **service containers**.
_Avoid_: Fargate pool

**Service container**:
A container a job declares under `services:`, such as a database. It runs beside the job's steps and is gone when the job ends.
_Avoid_: container job (that is `container:`, where the steps themselves run inside an image), companion task

**Persistent volume**:
A named cache of directories that a job can leave for later jobs. Each job gets a private copy and must be able to build from empty directories.
_Avoid_: workspace (the checkout can be one of the directories), artifact (belongs to one run)

**Volume marker**:
An entry under `services:` that requests a **persistent volume** on a **Fargate capacity**. A marker starts no **service container**.

**Volume key**:
The calling workflow file, executing YAML job ID and marker service ID together. On verified default branch pushes, that key selects one history per repository ID, default branch and architecture. Matrix variants on the same architecture share it.

**Volume generation**:
A saved version of a **persistent volume** made available to later jobs by the **volume publisher**.

**Volume broker**:
The private Lambda that verifies a writer's identity and requests a snapshot of its active task's own disk.

**Pending receipt**:
The **volume broker**'s acknowledgement that it recorded the snapshot ID for this job attempt and destination. The snapshot can still be incomplete and the job can still fail.

**Volume publisher**:
The scheduled Lambda that checks the exact job's final success and the completed snapshot. It publishes a **volume generation** only if the destination still has the generation the writer saw at launch, including an empty destination.

**Service job**:
A job on a **Fargate capacity** that declares **service containers**, a **volume marker** or both. On an EC2 capacity, a job with services is an ordinary job.

**Service label**:
The `runs-on` label `ci-services`, which says a job declares **service containers** or a **volume marker**. A **service job** must carry it. On an EC2 capacity the label changes nothing.

**Handoff**:
Passing a **service job** that GitHub has already assigned from the launcher to the job's own task, without GitHub seeing a change of **CI runner**.
_Avoid_: reassignment, takeover

**Patched runner**:
GitHub's runner with our patch, which can accept a **service job** in the launcher and run it in the job's own task. Each build of it is a version, which serves both architectures, and a published version never changes.
_Avoid_: custom runner, fork

**Live version**:
The version of the **patched runner** that service jobs use.
_Avoid_: current version, latest (the newest version need not be live)

**Candidate**:
The one published version of the **patched runner** under test, when there is one. Only the canary repo's service jobs use it. A version that passes its proof can go live.
_Avoid_: release candidate, beta

**Refused version**:
A published version of the **patched runner** that someone rolled back from. The weekly update never makes it live again; making it live by hand accepts it again. The mark is on that exact version, and outlasts its files.
_Avoid_: bad version, blocked version

**vCPU budget**:
The most vCPUs that the CI runners of one capacity may hold at once. A job that would go over it waits.
_Avoid_: "cap" in prose (that was the old runner count). The parameters that set the budgets are still named `*VcpuCap` (`SpotVcpuCap`, `OnDemandVcpuCap`, `FargateSpotVcpuCap`, `FargateVcpuCap`).

**Waiting line**:
The jobs that wait for room in one capacity's **vCPU budget**, in the order they came, and the launches whose machine isn't listed yet. Each has a **place** in it. A job launches only when there is room for it, for every job before it and for every such launch.
_Avoid_: queue (the SQS queue, which keeps no order), priority

**Spot reclaim**:
AWS taking back Spot capacity, EC2 or Fargate, while a job runs. The job is lost, unless it finishes inside AWS's 2-minute warning, and a lost job is reported as a reclaim on its commit.

**Artifact store**:
The stack's own place for a run's files: an S3 bucket, reached only through the stack's VPC, whose objects expire after 7 days. An artifact's key is `<repository id>/<run id>/<run attempt>/<name>`, and it is never overwritten.
_Avoid_: cache, GitHub artifacts (GitHub's own store, which this stands in for)

**Artifact broker**:
The Lambda a job invokes to use the artifact store. It checks the job's GitHub OIDC token and answers with a presigned S3 URL, or a refusal with a code: a PUT for the job's run attempt, or a GET for the newest attempt up to it that holds the name.

**Artifact role**:
The original IAM role a job of an org repo assumes through STS with its GitHub OIDC token. It may only invoke the artifact broker, and is attached to no runner.
_Avoid_: runner role, job role

**Broker invoker role**:
The IAM role used by current artifact actions and by workspace writers. It trusts the same GitHub OIDC tokens as the **artifact role**. Spec #123 grants it only invocation of the **artifact broker** and the **volume broker**. It is attached to no runner.
