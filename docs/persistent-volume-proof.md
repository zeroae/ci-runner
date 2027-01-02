# Prove persistent volumes on Fargate

**Before writing the implementation spec**, finish the live Fargate and
EBS measurements. The [throwaway prototype](https://github.com/zeroae/ci-runner/tree/3f66cd87e5ec53cc99183adb810863b7b766b90e/scripts/prototype-volumes)
on `prototype/fargate-persistent-volumes` ran real GitHub jobs on local
Linux arm64 Docker runners. The [workflow guide](persistent-volumes.md)
describes the proposed contract. The shared stack is unchanged.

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
the copy in memory. STS exchange, a durable broker acknowledgement and
EBS snapshot creation remain unproven.

### Still to prove with a broker

Record the order of the last write, flush, snapshot request, durable
acknowledgement, GitHub completion and next job's restore decision in the
same concurrency group. The next launcher must be able to see the save
even if EBS is still working. Check duplicate requests, a failed job and
cancellation. No failed attempt may publish or advance the generation.
Verify missing OIDC permission fails setup only for a permitted writer
with saving enabled. Repeat with `SAVE: 'false'` and no permission.

## Is an incremental build faster after waiting for EBS?

**Unknown.** Three local trials per case built Zstandard 1.5.7 on arm64
with two CPUs and 8 GiB. Median compile times were 7.114 s without a
volume, 6.953 s on an empty volume, 0.249 s after an unchanged restore
and 0.607 s with one source edit. The unchanged build saved 6.704 s
against the empty volume before copy, launch and waiting costs. All
[twelve trials](https://github.com/zeroae/ci-runner/blob/3f66cd87e5ec53cc99183adb810863b7b766b90e/scripts/prototype-volumes/local.csv)
produced identical compressed output. Keep the workload and measure it
on both Fargate architectures. The eight ECS request pairs passed local
SDK validation. No live EBS latency has been measured.

### Still to measure on Fargate

Use the same real build, toolchain, architecture, capacity and CPU size
within each comparison. Repeat with no marker, an empty volume, a restored
unchanged tree and a restored tree with one source edit. Verify equivalent
build outputs. Repeat on x64 and arm64, keeping their results separate.

Record each trial's volume size, bytes used and changed, task launch to
first step, checkout and build durations, time to acknowledge the save,
EBS time to completion, next job's wait and total elapsed time for both
jobs. Compare the time saved building with the time spent restoring and
waiting. Report the range and sample count, including any wait timeouts.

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
