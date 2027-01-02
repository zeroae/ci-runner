# Prove persistent volumes on Fargate

**A ready snapshot saved time. Waiting for a new one cost more than
rebuilding this project.** The [throwaway prototype](https://github.com/zeroae/ci-runner/tree/a3514cca7186f5beba259ed8cd7696e789d90259/scripts/prototype-volumes)
on `prototype/fargate-persistent-volumes` ran real GitHub jobs on local
Linux arm64 Docker runners and a separate [EBS benchmark](#is-an-incremental-build-faster-after-waiting-for-ebs)
on Fargate. The [workflow guide](persistent-volumes.md) describes the
proposed contract. The shared stack is unchanged.

Keep prototype code on a separate branch. Use a private scratch repository,
disposable files and isolated storage. Follow the [live proof procedure](runbook.md#proving-a-change-live)
for any shared-stack work. Record the prototype revision, runner and action
versions, workload, observations and a verdict for each question. Leave
out tokens, assignments, private repository names and build contents.

## Can a job reuse a checkout and selected directories?

### Private GitHub checkout results

**Yes, when the workspace is a real directory.** On patched runner
`2.339.1-0824243c8bda`, a symlink at `GITHUB_WORKSPACE` broke private
checkout. Git exited 128 during fetch. Checkout v6
[scopes authentication to the expected Git directory](https://github.com/actions/checkout/blob/d23441a48e516b6c34aea4fa41551a30e30af803/src/git-auth-helper.ts#L370-L379),
but Git was using the physical path. The earlier local experiment below
used a remote that required no authentication.

Mounting a Docker volume at `/home/runner/_work/<repo>` let the workspace
remain a real directory. Other mappings used links to sibling directories
on that volume. With a fresh private copy for each job, the second checkout
kept both the workspace and registry files. The following cases also passed.

- The marker alone selected the whole workspace. With explicit mappings
  the patched listener and worker agreed on `${{ github.workspace }}`.
- The `src` and `target` layout kept the build files with cleaning enabled.
- On a rerun, a moved registry kept its file, a new name started empty and
  a sidecar using an ordinary volume named `registry` saw only its own file.
- The setup hook refused a system directory and overlapping paths before
  any build step.

**Keep the real checkout path and setup-only mappings.** A parent mount
can also save extra files beside the checkout. Settle how to handle those,
repository renames, changing the workspace mapping and restored symlinks
before adopting this layout. The fixed paths, in-memory tar copies and
Docker sidecar belong only to the experiment.

### Local checkout results

On Linux arm64 with Git 2.43.0 and Node 24.24.0, the
[checkout v6 action](https://github.com/actions/checkout/tree/d23441a48e516b6c34aea4fa41551a30e30af803)
checked out the requested commit in each case. The backing directory was
on local disk. Each row describes a symlink visible before checkout.

| Link | Checkout path | `clean` | Result |
|---|---|---|---|
| Whole workspace, initially empty | Workspace | `false` | Link survived. Left a file in an ignored directory. |
| Same workspace, next commit | Workspace | `false` | Link and ignored file survived. |
| Same workspace, third commit | Workspace | `true` | Link survived. Checkout deleted the ignored file. |
| Only `target`, fresh workspace | Workspace | `false` | Checkout removed the link. Its backing file survived. |
| Only `target`, two fresh workspaces | `src` | `true` | Both links survived. The guide's check printed `empty`, then `restored`. |

To repeat, use a disposable local Git repository and home directory.
Redirect the action's repository URL to the local repository with Git's
`url.<base>.insteadOf`. Run the pinned action's `dist/index.js` main and
post entry points with `persist-credentials: false` and a placeholder token.
For the first three rows use `ln -s "$storage" "$GITHUB_WORKSPACE"`, ignore
`.volume-example/` in Git, change one tracked file per commit and run the
[before and after checks](persistent-volumes.md#try-two-builds). For each
remaining row create a fresh workspace with no `.git`, link only
`"$GITHUB_WORKSPACE/target"` to a directory containing `example.o`, then
check the link and file separately. Without a usable `.git`, checkout can
[clear the directory independently of `clean`](https://github.com/actions/checkout/blob/d23441a48e516b6c34aea4fa41551a30e30af803/src/git-directory-helper.ts#L20-L32).
For the last row run the [directory check](persistent-volumes.md#keep-only-a-build-directory)
from `src`. Repeat with a new workspace linked to the same storage.

### Still to prove on Fargate

The standalone tasks restored both directories from one disk. The
remaining checks exercise GitHub jobs through the launcher.

- Repeat the guide's two builds and the `src`/`target` case on a fresh task
  each time. Check the actual commit, file ownership, working directory,
  writes through each link and restored bytes on both architectures.
- Compare the launcher's and worker's evaluations of `${{ github.workspace }}`
  in `services.*.volumes`. Restore the checkout and a second directory from
  one snapshot. Move one mapping, then add a new name. Verify the old files
  follow their name and the new directory starts empty.
- Try a marker alone and beside a service using the same directory name.
  Confirm the service gets only its ordinary job volume. Exercise invalid
  paths and overlapping destinations before any build step runs.

## Can the completion hook register a pending save in time?

**Yes for a local acknowledgement.** GitHub ran the completion hook after
checkout cleanup. It flushed writes, obtained signed tokens for both
`sts.amazonaws.com` and `ci-runner-volumes` and waited for the controller.
The signed repository, run, attempt and `check_run_id` matched the API
job for this runner, including both matrix jobs and their rerun. During
the first implicit workspace save, GitHub still reported the writer in
progress and its sibling pending in the same concurrency group.

Failed and cancelled jobs also obtained valid tokens. **Keep the
independent GitHub success check.** Without `id-token: write`, the writer
failed setup and `SAVE: 'false'` ran successfully. The controller held
the copy in memory. The Fargate probe requested real snapshots from a
separate controller. The hook still needs to exercise STS exchange and
receive a durable acknowledgement from the volume broker.

### Still to prove with a broker

Record the order of the last write, flush, snapshot request, durable
acknowledgement, GitHub completion and next job's restore decision in the
same concurrency group. The next launcher must be able to see the save
even if EBS is still working. Check duplicate requests, a failed job and
cancellation. No failed attempt may publish or advance the generation.
Verify missing OIDC permission fails setup only for a permitted writer
with saving enabled. Repeat with `SAVE: 'false'` and no permission.

## Is an incremental build faster after waiting for EBS?

**Keep `WAIT_FOR_SNAPSHOT` off by default.** For an unchanged build,
a ready snapshot saved 4.9 s on arm64 and 16.6 s on x64 compared with
using no volume. Even the fastest save took 35.8 s. Wait when freshness
matters or when the build time saved exceeds the *remaining* wait.

We repeated the [local Zstandard 1.5.7 build](https://github.com/zeroae/ci-runner/blob/3f66cd87e5ec53cc99183adb810863b7b766b90e/scripts/prototype-volumes/local.csv)
on 20 standalone Fargate On-Demand tasks in us-east-1 on 2027-01-02 UTC.
Each task used 2 vCPUs and 8 GiB. The EBS cases used a new encrypted
50 GiB gp3 volume mounted at the workspace's parent. Within each trial,
the unchanged and edited tasks restored separate copies of the first save.
All eight restores recovered the registry marker beside the checkout.
Fresh builds compiled 45 objects, unchanged restores compiled zero, and
each edit recompiled one. All 20 tasks produced identical compressed bytes.

| Median time, two matched trials per architecture | arm64 | x64 |
|---|---:|---:|
| No volume | 32.1 s | 46.9 s |
| Empty EBS volume | 43.9 s | 54.4 s |
| Ready snapshot, unchanged | 27.2 s | 30.3 s |
| Ready snapshot, one edit | 29.4 s | 29.8 s |
| Unchanged, waiting from first save acknowledgement (estimate) | 101.1 s | 97.0 s |

The first four rows run from ECS task creation through checkout, build,
output verification and disk flush. The estimate adds each trial's
observed wait for the first snapshot to its unchanged task time. It
assumes the next job arrives immediately. GitHub scheduling and broker
latency remain unmeasured. The actual pairs, from creating the first EBS
task through flushing the unchanged restore, took 158.0–158.6 s on arm64
and 168.4–171.3 s on x64 including controller delays and task handoff.

### Saving the disk

The controller requested a snapshot after the flush and stopped the task
as soon as EC2 acknowledged the request. Across 14 calls, `CreateSnapshot`
took 315–461 ms (median 357 ms). All snapshots completed within five
minutes. EBS reported these intervals between start and completion.

| Save | Samples | Median | Range |
|---|---:|---:|---:|
| First build | 6 | 79.4 s | 51.6–82.5 s |
| Unchanged restore | 4 | 40.8 s | 35.8–46.1 s |
| One edit | 4 | 38.4 s | 36.4–43.9 s |

The 35–37 MB tree occupied a volume with 988.5–990 MiB of written blocks
at first save. Compared with that snapshot, 16–16.5 MiB of blocks changed
on an unchanged build and 22.5–23.5 MiB with one edit. These measurements
alone cannot predict storage charges or timings for a larger build.

The first run on each architecture stopped after the cold build when a
five-minute disk cleanup check expired. Both snapshots had completed.
We included their EBS timestamps and used runs 2 and 3 for the matched
comparison. Five detached volumes still showed `deleting` after EC2
accepted deletion. Keep cleanup separate from the decision to restore.
See the [trial data](https://github.com/zeroae/ci-runner/blob/a3514cca7186f5beba259ed8cd7696e789d90259/scripts/prototype-volumes/live.csv)
and [measurement procedure](https://github.com/zeroae/ci-runner/blob/a3514cca7186f5beba259ed8cd7696e789d90259/scripts/prototype-volumes/README.md#reading-the-measurements).

### Still to prove with concurrent GitHub jobs

Run two writers from one generation and check that only one publishes.
Repeat with [concurrency and waiting](persistent-volumes.md#waiting-for-a-save).
Verify the waiting job restores the winner, a terminal snapshot failure
preserves the previous generation and an expired wait fails setup. Check
that a launch retry can finish restoring its selected snapshot after a
replacement publishes. Account for all test tasks, volumes and snapshots
and remove the disposable resources once no readers remain.

## Documentation deliverables

Ship each change with its corresponding documentation. Keep the proposal
warnings until the matching stack and runner support the examples.

- **Workflow authors** get a README entry and a [guide](persistent-volumes.md)
  with tested whole-workspace and directory examples, marker settings,
  permissions, inheritance, checkout pitfalls, waiting and cold starts.
- **Maintainers** get the [glossary](../GLOSSARY.md), decisions linked from
  the [stack lifecycle](stack.md#proposed-persistent-volumes-on-fargate),
  prototype findings and measured timings. Record which assumptions changed
  before turning the decisions into an implementation spec.
- **Operators** get the [migration and diagnostics](runbook.md#proposed-broker-role-migration)
  with verified outputs, log queries, rollout checks, rollback and cleanup
  steps. Update the IAM convention and tests at each migration stage.
- **Artifact action consumers** get release notes and updated examples for
  both actions in `zeroae/actions`, including how to migrate a pinned version
  or a `role-arn` override before the old role retires.
