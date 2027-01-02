# PROTOTYPE · One snapshot for a Fargate build

Throwaway experiments on `prototype/fargate-persistent-volumes`. No changes
to the launcher, runner patch, shared stack, artifact role or live runner.
Use the [interactive model](volume.html) to try two writers, duplicate
requests, a failed job, a snapshot error and a wait timeout. The model
simulates publication. The measurements below come from separate runs.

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
real EBS disk in this experiment. Only the model exercises races.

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

### Fargate timing probe

**Live timings outstanding.** The default command validates eight ECS
input pairs against the local AWS SDK. The live command costs money
and uses the existing ci-runner cluster, networking, image, log group and
execution role in us-east-1. It runs one standalone 2-vCPU task at a time,
outside the launcher's waiting line. Check capacity first. See the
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
requests a snapshot while the task is alive, stops the task and times
completion at two-second resolution. It measures both restores from the
same cold snapshot. The live timing probe uses a shell checkout of public
source, separate from the GitHub hook experiment.

Repeat each architecture for a range. Compare launch and build times plus
the portion of the snapshot wait that actually delays the next job.
`rebuilt_bytes` sums files modified during compilation. It does not measure
EBS changed blocks, storage charges or snapshot size.

On exit the controller requests removal of its task definitions and
snapshots and waits for ECS to remove the disks before retiring any role
it created. Logs follow the existing retention policy. If interrupted,
use the printed `volume-proof-…` identifier to reconcile tasks by
`startedBy`, task families by prefix, disks and snapshots by tag, and the
temporary `PowerUserPB-` role by name. Keep the role until ECS finishes
detaching and deleting its volumes.
