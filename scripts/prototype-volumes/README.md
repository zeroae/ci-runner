# PROTOTYPE · One snapshot for a Fargate build

Throwaway experiments on `prototype/fargate-persistent-volumes`. The changes
to the service launcher and broker verifier live only on this branch.
Use the [interactive model](volume.html) to try two writers, duplicate
requests, a failed job, a snapshot error and a wait timeout. The model
simulates publication. The measurements below come from separate runs.

## Can a GitHub job save an EBS disk before its group is released?

**Yes.** On both architectures, a private GitHub job flushed its disk,
called the broker and received a durable receipt while GitHub still
reported the writer in progress and its sibling pending. A second job
read the first job's files before and after checkout v6 on a fresh disk.
Across [18 jobs in ten completed cases](e2e.csv) on 2027-01-02 UTC, seven
restores passed. All 16 saves acknowledged a repeated request and
created one snapshot each. Flush to first receipt took 3.67–5.91 s
(median 5.03 s). Thirteen snapshots published. The failed writer,
cancelled writer and second finisher in the publication race each
left the head unchanged.

### What ran

1. A private canary push schedules jobs on a unique label. The controller
   runs the [service launcher](../../functions/services.js) locally with
   the published version's patched listener. It accepts the assignment,
   checks the evaluated marker and prepares the usual job stack and
   secret. The worker checks the same service layout. ECS starts no
   container for the marker. The runner alone mounts the encrypted
   50 GiB gp3 disk.
2. The worker resumes the actual job in Fargate. Setup establishes fixed
   mappings. The fixture checks ownership, links, working directory and
   contents before and after checkout, checks the requested commit and
   writes a file containing the run ID and commit in each directory.
3. The completion hook runs `sync -f`, requests two GitHub OIDC tokens
   and [invokes Lambda](request-save.js) through the AWS CLI web identity
   provider. The temporary invocation role trusts only this branch and
   grants only invocation of this function. ECS receives the execution and disk roles. The job has no task role.
4. The [broker](volume-broker.js) reuses the [artifact verifier](../../functions/broker.js)
   for the `ci-runner-volumes` audience. Signed repository, run, attempt
   and check-run IDs identify the launch record. The broker checks the
   commit, branch, save permission, running task and attached disk. A
   conditional write claims the request. It asks EC2 for the snapshot,
   records its ID in DynamoDB and returns a receipt. A duplicate request
   must return the original receipt. The hook pauses four seconds **after**
   the first receipt to let the observer check GitHub, then retries.
5. The controller reads GitHub's final result independently. It matches
   the same runner and attempt, waits for EBS completion and advances
   the head only if the destination generation is unchanged. A waiter
   does this while the patched listener renews the next assignment.
   Only then does ECS create the new disk from that snapshot.

The two full-workspace runs and the arm64 selective run used the
predecessor's job key to look up its durable record. Later trials found
the pending record by scanning the dedicated table for the current
generation. The table represents one destination. A production launcher
will need lookup by destination and a publisher independent of any
waiting job.

### Reading the job records

Four earlier attempts were excluded while fixing runner assignment
visibility, the task entrypoint, launch token reuse and the Redis health
check interval. The CSV combines the controller's observations and the worker's `PROBE`
lines from the private GitHub job logs. It includes each complete test
case once, including the intentional failures. The `job` column gives
the launch order within a case. `base` and `published` give the generation
read and written. Blanks mean the event did not happen or was unmeasured.

- `files` lists the results of checking the previous run marker in
  declaration order. The checks before and after checkout agreed.
- `flush_to_ack_ms` measures the hook from the end of the flush to receipt.
  `claim_to_snapshot_ms` covers the broker's conditional claim and EC2
  call. The broker writes the snapshot ID before returning the receipt.
- `writer` and `sibling` give GitHub's states when the controller read
  the saved ID. `duplicate` records the broker's acknowledgement of the
  repeat request. Concurrent duplicate requests during creation and crash
  recovery remain untested.
- `discovered` gives EBS state when a waiting launcher first checked.
  `wait_ms` runs from the GitHub result check to publication, including
  polling and the conditional write. `ebs_ms` is the published snapshot's
  lifetime from start to completion, using EC2 timestamps.

### Repeat the integrated run

These commands spend money and write to the configured private canary.
Use a Linux host with Node, npm, AWS CLI, Docker, `gh` and a current
login for the stack's profile. Use the same runner build as the published
`live` version. The local launcher and the task may have different architectures. From
the repository root, with `REPO` set to the configured private canary,
run the following commands.

```bash
patched-runner/build.sh build 2.339.1
scripts/prototype-volumes/e2e.sh --live arm64 full
scripts/prototype-volumes/e2e.sh --live x64 full
```

The wrapper installs the controller's AWS SDK packages under `build/`.
The controller checks available On-Demand capacity and uses the cluster,
network, image, execution role, runner archives and log group already in
us-east-1. It bypasses the shared webhook and queue. Run one invocation
at a time on a busy cluster. The capacity check takes no reservation.

| Variant | What to check |
|---|---|
| `full` | Two serialized writers, workspace plus registry. Check for two generations. |
| `sibling` | Checkout in `src` with cleaning on. Check `target` and registry. |
| `read` | A dependent job restores the writer's files with saving off and no OIDC permission. |
| `missing` | A writer without OIDC fails setup. |
| `failure`, `cancel` | GitHub fails or cancels the job. A receipt must never advance the head. |
| `race` | Two successful writers use the same generation. One conditional update wins. |
| `layout` | Start with the marker alone, add the registry, then move it, add a new name and check an ordinary service volume with the same name. |

The controller removes its branch and registrations, stops its tasks,
deletes snapshots and removes the job stacks and [temporary broker stack](proof-stack.js).
If interrupted, reconcile the printed `vproof-…` name against the GitHub
branch, runner names, CloudFormation stacks, ECS task families, and the
`volume-proof` tag on disks and snapshots. Keep the broker stack until ECS
has stopped all the tasks and requested deletion of their detached disks.
GitHub run history and the existing log group's retention still apply.

### Limits

This fixture trusts its own workflow and paths. It has no recovery for a
crash between claiming a save, creating the snapshot and recording its ID.
The invocation role is temporary and separate from the artifact role.
The shared launcher, webhook, queue, release pointers, and artifact IAM
configuration remain unchanged. Do not deploy this branch.

## Can a private checkout survive?

**Yes, with a real workspace directory.** The first private checkout failed
with exit 128 when `GITHUB_WORKSPACE` was a symlink. Checkout v6 adds an
[includeIf rule scoped to the configured Git directory](https://github.com/actions/checkout/blob/d23441a48e516b6c34aea4fa41551a30e30af803/src/git-auth-helper.ts#L370-L379).
Git used the physical directory. Its fetch could not authenticate. The
earlier local Git remote needed no credentials and missed this problem.

Mount the job's copy at `/home/runner/_work/<repo>` for a whole workspace.
Leave `<repo>/<repo>` as a real directory. Link the additional mappings
to sibling directories on that disk. For selective persistence, mount the
disk separately and keep the checkout beside a saved directory. Provide
the mappings once at setup. The runner never repairs links a step removes.

| Real GitHub job on a fresh local Docker runner | Observation |
|---|---|
| `implicit` | Marker alone. The second job read the first job's file before and after checkout. |
| `full` | Explicit `${{ github.workspace }}` and registry. Both survived in two matrix jobs and their rerun. The listener and worker agreed on the paths. |
| `sibling` | Checkout in `src`, cleaning enabled. The second job read files in both `target` and the registry. |
| `move` | On rerun, moving `registry` from `.cargo/registry` to `.cache/build` kept its file. A renamed key started empty. A separate Docker sidecar using an ordinary volume named `registry` saw only its own file. |
| `invalid`, `overlap` | A destination of `/etc` and overlapping workspace paths failed setup before any workflow step. |
| `read`, `missing` | Without OIDC, `SAVE: 'false'` ran and skipped saving. The writer failed setup. |
| `symlink` | Negative control for private checkout authentication. |

The proof knows only its fixed paths and uses a trusted fixture. The
workspace has a fixed name. A production design still needs to handle
repository renames, switching between layouts and moving the workspace
mapping itself. A parent mount also captures arbitrary siblings written
by a job. Keep runner internals off that disk, handle unexpected entries
and validate restored paths before using them.

## Does the completion hook run early enough?

**Yes for requesting tokens and acknowledging a local save.** The
[runner's job-completed hook](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/run-scripts)
ran after checkout cleanup. It flushed the disk, obtained tokens for
`sts.amazonaws.com` and `ci-runner-volumes`, checked GitHub signatures and
audiences, and waited for an acknowledgement. Repository ID, run ID,
attempt and check-run ID matched the GitHub API job assigned to this
runner, including distinct matrix jobs and a rerun. The first `implicit`
job was still in progress and its sibling pending during the request.

**Both the failing and cancelled jobs also obtained valid tokens.** A
snapshot request alone cannot authorize publication. Wait for GitHub's
final success for that attempt and EBS completion, then conditionally
advance the destination generation. The controller discarded the failing
and cancelled copies.

The listener and worker run as separate processes inside one disposable
container. The controller copies the mounted tree into memory while
the hook waits. It starts another container only after the job has ended.
There is no STS exchange, deployed broker, durable pending record or
real EBS disk in this experiment. The integrated run above also tests concurrent publication.

### Repeat the GitHub experiment

From the repository root, use a **private disposable repository** where
your `gh` login can write workflows, rerun jobs and register runners.
Use Docker with the ci-runner image for the host architecture. The default
image is `ghcr.io/zeroae/ci-runner:latest`. Set `IMAGE` for another build.
The probe creates an orphan branch with a single push workflow, uses
a unique runner label and removes the branch, runners and Docker volumes.
The workflow run remains in GitHub’s history.

```bash
export REPO=owner/private-scratch-repository
version=$(patched-runner/build.sh build 2.339.1)
python3 scripts/prototype-volumes/github.py "$version" full
```

Substitute a case from the table, `failure` or `cancel` for `full`.
The negative cases intentionally produce failed or cancelled jobs in
the scratch repository. If interrupted, use the printed `volume-probe-`
label to find this run's branch, registrations, containers and volumes.

## How much build time is available to offset waiting?

The workload checks out [Zstandard 1.5.7](https://github.com/facebook/zstd/tree/f8745da6ff1ad1e7bab384bd1f9d742439278e99),
builds its CLI with two workers, then compresses and round-trips a file.
Each unchanged or edited build gets a fresh copy of the cold build.
The edit adds one function to a C source file. All twelve local trials
produced the same compressed bytes. The saved tree was about 35 MB.

| Docker on Linux arm64, 2 CPUs, 8 GiB | Median compile | Range, 3 trials | Objects rebuilt |
|---|---:|---:|---:|
| No volume | 7.114 s | 7.044–7.156 s | 45 |
| Empty volume | 6.953 s | 6.947–6.997 s | 45 |
| Restored, unchanged | 0.249 s | 0.240–0.260 s | 0 |
| Restored, one edit | 0.607 s | 0.404–0.857 s | 1 |

Run `scripts/prototype-volumes/local.sh` for one four-build comparison.
The [compile times](local.csv) exclude the copy, launch, checkout and snapshot wait. These
numbers do not predict Fargate performance. The observed runner image
ID was `6e3b0117b5ed` and the patched runner was `2.339.1-0824243c8bda`.

## Does waiting pay for this build on Fargate?

**Only if most of the wait has already elapsed.** Open the
[timing comparison](timings.html) and move the slider to see when
reuse starts saving time. The [20 task records](live.csv)
are from 2027-01-02 UTC in us-east-1. Standalone Linux Fargate 1.4.0
On-Demand tasks used 2 vCPUs, 8 GiB and runner image digest
`sha256:2f3dd5b6fc26b665378f0fe2d40b462aac60ce794d8f94e6c8a17163ffa8cd36`.
Each EBS task got a new encrypted 50 GiB gp3 disk with ext4 mounted at
`/home/runner/_work/zstd`. Both restores used the same cold snapshot
within each trial. All eight restores recovered a separate registry
marker. All 20 builds passed the round trip and had identical compressed
output. Fresh builds compiled 45 objects, unchanged restores compiled
none and each edit recompiled one.

| Median from ECS creation through flush, matched trials 2 and 3 | arm64 | x64 |
|---|---:|---:|
| No volume | 32.1 s | 46.9 s |
| Empty EBS disk | 43.9 s | 54.4 s |
| Ready snapshot, unchanged | 27.2 s | 30.3 s |
| Ready snapshot, one edit | 29.4 s | 29.8 s |
| Unchanged, arriving at first snapshot acknowledgement (model) | 101.1 s | 97.0 s |

For the last row add each cold save's observed wait to the corresponding
unchanged restore. A job arriving later only pays the remaining wait.
The measured elapsed time from creating the cold task through the next
unchanged task's flush was 158.0–158.6 s on arm64 and 168.4–171.3 s on
x64. Those pairs include the probe's CloudWatch delay, stop and relaunch
overhead. The probe used a shell checkout of public source. GitHub
scheduling, OIDC and broker publication were outside this experiment.

### How long did saving take?

All 14 `CreateSnapshot` requests returned in 315–461 ms (median 357 ms).
All completed within five minutes. The table uses the EBS service's
[completion and start timestamps](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_Snapshot.html).

| Save | Count | Median to completion | Range | Changed blocks vs cold |
|---|---:|---:|---:|---:|
| First | 6 | 79.4 s | 51.6–82.5 s | — |
| Unchanged restore | 4 | 40.8 s | 35.8–46.1 s | 16–16.5 MiB |
| One edit | 4 | 38.4 s | 36.4–43.9 s | 22.5–23.5 MiB |

The checkout and registry occupied 35–37 MB. The first snapshot covered
988.5–990 MiB of written blocks across the volume. We counted
[changed blocks](https://docs.aws.amazon.com/ebs/latest/APIReference/API_ListChangedBlocks.html)
relative to the cold snapshot and multiplied by the reported block size.
Neither figure gives the incremental bill.

### Reading the measurements

- `launch_ms` ends at the shell script's first timestamp. `until_flush_ms`
  starts at ECS task creation and includes launch, checkout, compilation,
  verification and `sync -f`. `cold_to_warm_ms` covers the measured pair
  described above. Times for individual tasks exclude their next save.
- `ack_ms` measures the controller's EC2 call. `ebs_ms` measures EBS
  completion. `observed_wait_ms` runs from acknowledgement until the
  controller sees completion, polling about every two seconds.
- The first run on each architecture ended after the cold task when a
  five-minute disk cleanup check expired. Both snapshots had completed.
  We recovered task timings from ECS and CloudWatch and snapshot timings
  from EC2. The two missing polling intervals are blank. We retained
  these runs for the snapshot range and excluded them from matched pairs.
- Five detached disks remained visible as `deleting` after ECS stopped
  the tasks. CloudTrail confirmed EC2 accepted all five deletions.
  We verified all 20 tasks stopped and removed the temporary roles and
  snapshots. The revised probe separates cleanup from snapshot timing.

### Repeat the Fargate timing probe

The default command validates eight ECS input pairs against the local AWS
SDK. The live command costs money and uses the existing ci-runner cluster,
networking, image, log group and execution role in us-east-1. Each command
runs one standalone 2-vCPU task at a time outside the launcher's waiting
line. Check capacity first. See the
[runbook](../../docs/runbook.md#proving-a-change-live) for shared-stack work.

```bash
uv run scripts/prototype-volumes/fargate.py
uv run scripts/prototype-volumes/fargate.py --live --arch arm64
uv run scripts/prototype-volumes/fargate.py --live --arch x64
```

The profile defaults to `zeroae-code/ZAEPowerUserAccess`. Use
`EBS_ROLE_ARN` to supply an existing [ECS infrastructure role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/infrastructure_IAM_role.html).
Otherwise the live command attempts to create a temporary role for ECS
with the AWS managed volume policy and the stack's permissions boundary.
No job gets a task role. The controller polls CloudWatch for the flush,
requests a snapshot while the task is alive and stops the task as soon
as EC2 acknowledges the request. For block comparisons, the controller
needs `ebs:ListChangedBlocks`. Each trial reports its own timings.
Use ECS task creation timestamps and the unchanged build's `flush_done`
to calculate the interval across both tasks.

On exit the controller requests removal of its task definitions and
snapshots. It retires its temporary role once tasks reach `STOPPED` and
any remaining disks have detached and entered deletion. Logs follow the
existing retention policy. If interrupted, use the printed `volume-proof-…`
identifier to reconcile tasks by `startedBy`, task families by prefix,
disks and snapshots by tag, and the temporary `PowerUserPB-` role by
name. Keep the role through ECS deprovisioning.
