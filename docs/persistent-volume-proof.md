# Prove persistent volumes on Fargate

**Before writing the implementation spec**, use a throwaway prototype to
answer the three questions below. Only the local checkout experiment has
run. The [workflow guide](persistent-volumes.md) describes the proposed
contract. No live runner, GitHub OIDC or EBS result is implied.

Keep prototype code on a separate branch. Use a private scratch repository,
disposable files and isolated storage. Follow the [live proof procedure](runbook.md#proving-a-change-live)
for any shared-stack work. Record the prototype revision, runner and action
versions, workload, observations and a verdict for each question. Leave
out tokens, assignments, private repository names and build contents.

## Can a job reuse a checkout and selected directories?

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

In a job with `id-token: write`, obtain the STS and volume broker tokens
from the completion hook after action cleanup. Check the signed repository,
run and attempt against the launch record. Compare `check_run_id` with the
check identified by the job's `check_run_url`. Repeat with a matrix and a
rerun so a sibling job or earlier attempt cannot stand in for this job.

Record the order of the last write, flush, snapshot request, durable
acknowledgement, GitHub completion and next job's restore decision in the
same concurrency group. The next launcher must be able to see the save
even if EBS is still working. Check duplicate requests, a failed job and
cancellation. No failed attempt may publish or advance the generation.
Verify missing OIDC permission fails setup only for a permitted writer
with saving enabled. Repeat with `SAVE: 'false'` and no permission.

## Is an incremental build faster after waiting for EBS?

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
