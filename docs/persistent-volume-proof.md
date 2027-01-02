# Fargate workspace proof record

## Workspace reuse on default branch pushes

**Spec #123, local checks only, 2027-01-02.** The second review fixes
await combined re-review, checks on the exact reviewed revision and a
separate, scoped coordinator handoff.
No deployment, candidate change or private canary run is recorded for
this proof. The earlier empty-disk and prototype results below cover
different paths.

### Second review checks

- With shared fakes, a writer starting after the old expiry but before
  the next sweep inherited the recorded restore's 100 GiB snapshot.
  A cold writer that saw expiry before confirmation lost publication
  when a restore refreshed either record. The DynamoDB emulator checked
  both records at commit and allowed a genuinely expired replacement.
  Repeated sweeps reclaimed the losing snapshots and stale readers.
- A refresh or replacement after the scan left the winner intact.
  A transaction conflict or missing cancellation reason kept the
  affected reader protected while another stale reader was released.
- Ran the [log query](runbook.md#diagnose-a-missing-volume-save) locally
  with launcher events and simulated CLI responses. It showed all three
  skip reasons on matching attempts and excluded unrelated attempts,
  unknown reasons and private values. Opt-outs and ineligible jobs
  produced no launcher skip.
- The completion hook distinguished rejected contents from a failed
  check and a missing interpreter. The local version inputs give
  `2.339.1-78e1b4b7a4cf`. With simulated upstream inputs, both task
  archives included the changed hook. Checkout v6.1.0 passed again
  with simulated capacity. Native checks on the final reviewed revision
  and actual filesystem growth on both architectures remain pending.
- The built resource changes against `565089e` and the decoded notifier
  comparison match the first review checks below. The launcher now reads
  reader records and the publisher can check them in a transaction.
  The two job roles matched `c32887d`.

### First review checks

At `48e7d2a` on Linux arm64 with Node 22.24.0, AWS emulator 1.0.1632
and `REQUIRE_AWS_EMULATOR=1`, the following checks passed without skips.

| Check | Local result |
|---|---|
| `make test` | 1,372 tests, including #121 and #123 handoffs, cold builds without save authority, transaction conflicts, recovery of a confirmed restore before reader cleanup and agreement between completion and startup on unsafe paths. |
| `make build` | 340,236 bytes. Against a clean build of `565089e`, nine resources added, eight modified, none removed, one parameter added and one output description changed. See [expected changes](runbook.md#inspect-and-deploy-the-combined-change). |
| `node --test test/notifier.test.js` | 63 tests passed. |
| `node --test test/webhook.test.js` | 41 tests passed. |
| `node --test patched-runner/test/*.test.js` | 178 script tests. With simulated upstream inputs, both task archives contained the checked scripts and the version hash covered them. The local inputs predict `2.339.1-f8cc301d2627` for that release. Native builds and tests for this revision remain pending. |
| `node --test test/volume-checkout.js` | Passed with checkout v6.1.0 and a local Git remote. The test controlled the mounted capacity seen by startup. A reader inherited 50 GiB. A 51 GiB request passed with 51 GiB and failed with exit 78 at 50 GiB. Actual EBS and filesystem growth remain unverified. |

The built `NotifierFunction` matched `565089e` byte for byte after
removing exactly ` // GitHub allows for clock drift this way` (including
the leading space) from the baseline. Moving that comment onto its own
line in all five copies of `appJwt` lets the bundler strip it. Executable
code and environment were unchanged. The notifier role, log group, both
event rules and both invoke permissions were identical. The webhook's
role, configuration and notification path also matched. Its only code
change added volume evidence to the queue message.

| Decoded notifier `ZipFile` | Bytes | SHA-256 |
|---|---:|---|
| `565089e` | 7,407 | `81daceba5636d5ab1c996052821545bf8ce36b554b69322c83d022e666166da1` |
| `48e7d2a` | 7,365 | `99d3ed6de95775a5f4f42676d2114f83657423c6d8f043f519bbb51c4978b300` |

### Earlier automated evidence at `d1499ed`

| Check on Linux arm64 | Result |
|---|---|
| `REQUIRE_AWS_EMULATOR=1 make test` | 1,351 passed, none skipped. Includes ordinary jobs, artifact broker, waiting line, notifier and built-template IAM checks. |
| `make build` | 321,230 bytes. Compared with the built template at `565089e`, nine resources added, seven modified, none removed and one output description changed. |
| `make runner-test RELEASE=2.339.1` with the emulator required | 178 script tests and 1,204 native arm64 tests passed, none skipped. |
| `make runner-build RELEASE=2.339.1` | Built `2.339.1-aef1ae95ac8f` locally. Both task archives contain the listener, worker, `start.py`, `hook.js` and `save.js`. Building x64 here does not establish native x64 test results. |
| `node --test test/volume-checkout.js` | Passed with checkout v6.1.0 and a local Git remote. Use the [CI pin and directory](../.github/workflows/test.yml) to repeat. |

The [checkout test](../test/volume-checkout.js) sends a signed test
delivery through the webhook and launcher with simulated assignment,
GitHub and storage. It runs the packaged startup and hooks, broker,
publisher and sweeper against shared fakes. It observes the receipt
while the job is in progress, then requires success and snapshot
completion. Two readers after a repository rename recover ignored
bytes, fetch the new commit and change their private copies without
changing the published generation. At this revision the test requested
larger disks but measured the host's temporary filesystem.

| Other automated cases | Tests |
|---|---|
| Assignment lag, ineligible events and older messages, identity and matrix scope, cancellation, lost replies, capacity retries, missing snapshots, shrink refusal, path and version checks | [Launch](../test/volume-launch.test.js), [restore](../test/volume-restore.test.js), [startup](../patched-runner/test/start.test.js) |
| Missing permission, cleanup, failed flush, interruption, timeout, failed posts, quota race, signed token and attachment refusals, replay and interrupted creation | [Completion](../test/volume-completion.test.js), [broker](../test/volume-broker.test.js) |
| Either completion order, failed and cancelled writers, lost jobs, interrupted writes, competing initial and replacement publications, duplicate processing, expiry and deletion races, active readers, ambiguity and lost deletion replies | [Publisher](../test/volume-publisher.test.js), [sweeper](../test/volume-sweep.test.js), [DynamoDB expressions on the emulator](../test/volume-table.test.js) |

### Local checks of the examples and queries

- Extracted both workflow blocks and checked them with actionlint 1.7.9
  configured for the custom labels. Ran the shell steps for both matrix
  labels using the [job](../test/volume-job.js) and [worker](../test/volume-worker.js)
  adapters, two local commits and the same checkout pin. Both cold writers
  produced the ignored bytes. After simulated publication, both readers
  verified them before and after checkout, checked the new commit and
  changed only their copy. The two destinations differed.
- Checked both [artifact variants](runbook.md#try-the-broker-invoker-role-and-roll-back)
  standalone and combined with the corresponding workspace workflow.
  The checksum commands accepted matching bytes and rejected changed
  bytes. The moving `v1` and released `v1.1.0` resolved to `ffab49a` in
  `zeroae/actions`. No artifact transfer or role assumption ran here.
- Ran the [attempt queries](runbook.md#diagnose-a-missing-volume-save)
  with simulated CLI responses. Used handler events with Lambda-style
  prefixes for enqueue, takeover, pending, quota skip, workspace refusal,
  retry, publication, cancellation, abandonment, retirement, clearing,
  deferred cleanup and failed deletion.
  Similar IDs, unbound refusals, non-JSON lines and receipt values stayed
  out of the output. Tested the catalog projections with pending,
  published, reader and missing rows. Live log delivery and filtering
  remain to be checked.

### Earlier local recovery check

The [pause for new claims](runbook.md#pause-and-resume-workspace-saves)
was tested locally on Linux arm64 on 2027-01-02. Compared with the
build at `296a21e`, the only changes were the `VolumeSaves` parameter
and the volume broker's code and environment. Against `565089e` the
resource and output changes at `d1499ed` still apply, plus that one parameter.
The recovery build was 321,569 bytes. With the emulator required,
`make test` passed 1,354 tests and `make runner-test RELEASE=2.339.1`
passed 178 script and 1,204 native arm64 tests without skips. The local
checkout test also passed.

- The [completion hook](../test/volume-completion.test.js) warned for a
  writer paused after launch. The broker logged `skipped paused` and left
  the catalog and snapshots untouched.
- The [first-push interruption test](../test/volume-sweep.test.js) replayed
  a pending receipt and recovered a lost snapshot reply on the other
  architecture while paused. One writer published. The cancelled writer's
  snapshot was reclaimed. A later job restored the winner without saving.
  On resume a new writer advanced that history once. Expiry and repeated
  sweeps left only its generation counter.
- During a capacity retry, a pause blocked a late writer while an earlier
  claim published. A sweep preserved the reader's selected snapshot until
  takeover or cancellation.
- Ran the inspection and execution blocks separately with simulated CLI
  responses in both directions. Other parameters kept their previous
  values. The drain query against emulated DynamoDB found just the two
  unfinished attempts among five, then zero after they were removed.
  No shared change set was created or executed.

### Required live evidence

Follow [Prove workspace reuse](runbook.md#prove-workspace-reuse). Record
the reviewed and deployed revisions, native checks on both architectures,
change set and code comparison, actual policy decisions, candidate and
original and final runner versions. Fill this table from independent
observations only.

| Observation through the shared webhook, queue and deployed functions | x64 | arm64 |
|---|---|---|
| Existing patched runner proof and cold marker-only writer on candidate | Pending | Pending |
| Durable pending receipt while the same job is still in progress | Pending | Pending |
| Final GitHub success, completed encrypted snapshot and publication before push two | Pending | Pending |
| 50 GiB writer to 51 GiB reader, verified requests, attached device sizes and measured growth in mounted capacity | Pending | Pending |
| Fresh disk from that snapshot, restored bytes before and after private checkout v6, new commit, no OIDC or save, unchanged publication | Pending | Pending |

Both artifact role routes and checksums, scoped canary reversion, resource
inventory, cleanup, settings restoration and coordinator handoff remain
pending. Record counts, outcomes, retained counters and unresolved gaps.
If interrupted, record the effective save mode, drain and recovery outcome
and follow-up for each proof history. Keep the original role proof's
initial UTC time in the private #130 handoff.
Keep private evidence and raw output out of this record.

---

## Private workspace with saving disabled

**Shared-stack proof, 2027-01-02.** The reviewed build at `24638c1` ran
on the shared stack with patched runner `2.339.1-9ef516219aa2` as the
private canary's candidate. The existing runner proof passed on x64 and
arm64. The [README](../README.md#a-private-workspace-on-fargate) and
[workflow guide](persistent-volumes.md) require workspace support in
both the deployed launcher and the live patched runner.

### Deployment checks

The combined deployable changes passed review before the coordinator
granted the live turn. With updates held, we compared the unexecuted
change set to the deployed baseline at `f8d506d` and the reviewed build.
Only the [five expected resources](runbook.md#prove-a-private-workspace)
changed, with `WorkspaceMaxGiB` set to 200.

The basic change set predicted a conditional replacement of the sweeper
permission through the schedule's ARN. The detailed view of the same
change set showed no change to the schedule, its permission or either
function's role ARN. We traced the predictions to references between
resources with unchanged names. We verified the physical IDs, role ARNs,
schedule, target and permission before and after execution. None changed.

Both deployed functions' `index.js` files matched the build. The ECS
volume role trusted ECS for this account only. We checked the permissions
boundaries, the launcher's two service-specific pass-role grants and
the sweeper's three ownership conditions. The four vCPU budgets, artifact
roles, broker and stack outputs stayed unchanged.

### Private jobs

With `SAVE: 'false'`, `contents: read` and no OIDC permission, the
temporary workflow ran eight jobs, then repeated them on the same commit.

| Fargate capacity | Architecture | Marker alone, 100 GiB requested | With a service, default 50 GiB |
|---|---|---|---|
| On-Demand | x64 | 2 passed | 2 passed |
| On-Demand | arm64 | 2 passed | 2 passed |
| Spot | x64 | 2 passed | 2 passed |
| Spot | arm64 | 2 passed | 2 passed |

For all 16 jobs we matched the webhook enqueue and queue launcher's
handoff to the job, task and candidate version. We checked the actual
capacity provider, task definition architecture, runner architecture
and machine architecture. Only the runner mounted the workspace.
The tasks had no task role.

Before checkout, each job verified that its working directory was an
empty, writable mount owned by the runner with mode `0700`, on a different
device from its parent, temporary directory and home. Checkout v6 fetched
the requested private commit. Each repeat started empty despite a file
left by the first run. The mixed jobs shared a separate ordinary volume
with the web server. It served a file on that volume and returned HTTP
404 for the file in the private checkout.

### Cleanup and handoff

The ECS attachments matched 16 distinct encrypted gp3 disks in EC2, with
the expected sizes and ownership tags and no source snapshot. All had
deletion on termination enabled. Every runner exited successfully, every
task reached `STOPPED`, and each disk disappeared. CloudTrail attributed
all 16 deletions to the ECS volume role.

We left one separate blank, encrypted 1 GiB gp3 disk detached. We checked
for a naming collision and applied the three ownership tags and a unique
test tag at creation. For each of three scheduled sweeps, we subtracted
the disk's EC2 creation time from the sweeper log timestamp and truncated
the result to whole seconds. The sweeper deferred the disk at 41 seconds and
10 minutes 42 seconds, then requested deletion at 20 minutes 46 seconds.
CloudTrail confirmed that the sweeper role requested deletion. EC2
confirmed the disk was gone. No manual sweep ran.

For all 17 disks, we recorded when we had verified deletion.
We did not retain individual CloudTrail event timestamps.

After the two native proof jobs and 16 workspace jobs, we cleared the
candidate, removed the temporary branch and restored the update workflow.
The live pointer stayed unchanged. Scheduled cleanup finished with all
18 job stacks, job secrets and runner registrations gone. We rechecked
the deployment and returned the stack to the coordinator with the reviewed
launcher and sweeper in place. The immutable runner version remains
published. Promotion through the normal merge-triggered update is a
separate [rollout step](runbook.md#keep-the-patched-runner-up-to-date).

### Local and automated checks

The two documented workflows passed actionlint and the webhook and
launcher tests with fake GitHub and AWS adapters. On Linux arm64,
isolated Docker tests ran startup, the hook, checkout v6 against a local
Git remote and the file isolation checks. A stand-in listener observed
the diagnostic stdout flag unset for marked jobs and preserved otherwise.

Automated tests covered setup refusals, incompatible versions, exit 78
for missing or occupied mounts and layout mismatches, capacity retries,
cancellation and cleanup deferrals for active or stopping tasks,
incomplete lookups and ambiguous ownership. Policy tests covered
exclusion of root disks and other stacks. We did not induce these
failures or attempt to delete protected resources on the shared stack.

---

## Earlier prototype results

The experiments below predate the shared implementation. The
[prototype](https://github.com/zeroae/ci-runner/blob/1a593d7db0f516204fe00b4124b3d433a613c787/scripts/prototype-volumes/README.md)
on `prototype/fargate-persistent-volumes` used a local launcher and a
temporary AWS broker. On arm64 and x64 a private job saved its workspace
and registry together. Its successor restored both on a fresh task.
These runs bypassed the shared webhook and queue. They mounted the
workspace parent for a full checkout. The current implementation mounts
the checkout itself. Spec #121 always started empty.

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
file checks before and after checkout on the same ignored path. For each
remaining row create a fresh workspace with no `.git`, link only
`"$GITHUB_WORKSPACE/target"` to a directory containing `example.o`, then
check the link and file separately. Without a usable `.git`, checkout can
[clear the directory independently of `clean`](https://github.com/actions/checkout/blob/d23441a48e516b6c34aea4fa41551a30e30af803/src/git-directory-helper.ts#L20-L32).
For the last row run the [directory check](persistent-volumes.md#keep-only-a-build-directory)
from `src`. Repeat with a new workspace linked to the same storage.

### GitHub jobs on Fargate

The service launcher ran locally with patched runner
`2.339.1-0824243c8bda`. It accepted real GitHub assignments, evaluated
the marker, created a job stack, handed the assignment to the worker and
renewed it through startup. Each On-Demand task had 2 vCPUs, 8 GiB and
a new encrypted 50 GiB gp3 disk. The marker added no container. The
listener and worker agreed on the expanded `${{ github.workspace }}`.
The checks compared the working directory, ownership, link types and
saved files before and after private checkout v6. After checkout the
worker also verified the requested commit.

- On both architectures, mounting the workspace parent kept the checkout
  and a registry. Mounting separately kept `target` and the registry while
  checkout cleaned `src`.
- On arm64 the marker alone kept the workspace. Adding a registry gave
  the next job an empty registry and the previous workspace. Moving the
  registry from `.cargo/registry` to `.cache/build` kept its file. A new
  name started empty. A Redis sidecar's ordinary volume named `registry`
  and the saved directory could not see each other's test files.

## Can the completion hook register a pending save in time?

**Yes.** The hook ran after checkout cleanup. It flushed the disk, used
one GitHub OIDC token with STS to assume a temporary invocation role, and
sent another token for `ci-runner-volumes` to Lambda. The broker verified
the signature, audience, private repository, owner, branch and commit.
The signed repository, run, attempt and check-run IDs selected the
launcher's record. That record and ECS determined the disk. No job
received a task role or supplied a volume ID.

The broker claimed the attempt, called `CreateSnapshot` and wrote its
snapshot ID to DynamoDB before returning. The controller independently
read this record while GitHub still showed the writer in progress and
its sibling pending. The hook paused four seconds after acknowledgement
to allow observation, then repeated the request. Every retry returned
the same receipt. The second job checked the pending record while the
listener held its assignment.

Across the [18 job records](https://github.com/zeroae/ci-runner/blob/1a593d7db0f516204fe00b4124b3d433a613c787/scripts/prototype-volumes/e2e.csv)
from 2027-01-02 UTC, 16 jobs requested saves. From flush to the first
receipt took 3.67–5.91 s (median 5.03 s) including OIDC, STS, the AWS CLI,
Lambda and DynamoDB. The observation pause and retry came afterward.

| Whole workspace | Flush to receipt | First snapshot | State at next lookup | Wait to publication |
|---|---:|---:|---|---:|
| arm64 | 4.80 s | 70.51 s | Completed | 0.06 s |
| x64 | 5.91 s | 90.93 s | Pending | 17.63 s |

The wait starts after checking GitHub's final result. Time spent waiting
for GitHub to schedule the next job can overlap EBS work. Both full
workspace trials and the arm64 selective trial looked up the prior job's
key. Later trials used a consistent scan of the destination's dedicated
table. A reader without OIDC and with `SAVE: 'false'` found a pending
snapshot, waited 51.49 s, restored both files and left generation 1
unchanged. A writer missing OIDC failed setup before checkout.

### Which saves can publish?

**Require independent GitHub success, EBS completion and a conditional
generation update.** Failed and cancelled jobs each received a valid
receipt. Neither published. In the x64 concurrency test both jobs
built from generation 0 and succeeded. Both snapshots completed. The
first conditional update won and DynamoDB rejected the second, leaving
the winner at generation 1. With serialization and waiting, both whole-workspace
pairs advanced from 0 to 1 to 2.

The local controller checked the GitHub runner ID and job attempt
again before publishing. Its table, fixture paths, explicit canary label
and branch-only invocation role are specific to the experiment. The
shared webhook, queue, launcher deployment and artifact role migration
were outside the proof.

Four earlier attempts exposed problems in the harness. The listener
could accept a job before the GitHub API showed its runner ID. The
container entrypoint needed to preserve Bash's `-c` argument. ECS launch
tokens needed to be unique across runs, and the Redis health check
needed a five-second minimum interval. The results above include the
completed cases after those fixes. Across all attempts we stopped 21
tasks and removed 18 snapshots and 36 temporary stacks.

## Is an incremental build faster after waiting for EBS?

**Keep `WAIT_FOR_SNAPSHOT` off by default.** For an unchanged build,
a ready snapshot saved 4.9 s on arm64 and 16.6 s on x64 compared with
using no volume. Even the fastest save in this benchmark took 35.8 s.
Wait when freshness matters or when the build time saved exceeds the
*remaining* wait.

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
assumes the next job arrives immediately. This benchmark excludes GitHub
scheduling and [broker latency](#can-the-completion-hook-register-a-pending-save-in-time).
The actual pairs, from creating the first EBS task through flushing
the unchanged restore, took 158.0–158.6 s on arm64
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

### Scope of the prototype

The [current checks](#workspace-reuse-on-default-branch-pushes) cover
independent publication, recovery, reader protection and races locally.
The prototype's timing, injected delays, fixed mappings and controller
are outside the shared proof. Directory mappings, inheritance, explicit
keys, waiting and retention controls remain [proposals](persistent-volumes.md#proposed-workspace-reuse)
under #124–128. All four planning ADRs remain Proposed. The
[artifact defaults](runbook.md#proposed-broker-role-migration) shipped
under #129. Retirement is separate under #130.
