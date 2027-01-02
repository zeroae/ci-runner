# A private workspace on Fargate

A **volume marker** gives the runner a private, writable checkout on a
fresh encrypted gp3 disk. The [README example](../README.md#a-private-workspace-on-fargate)
requests 100 GiB for one job. On a verified default branch push, the
disk can start with the last published workspace, including `.git`,
untracked files and ignored build products.

**Rollout status.** Reuse needs the deployed Spec #123 stack and a
matching v2 patched runner. The [shared-stack canary](persistent-volume-proof.md#workspace-reuse-on-default-branch-pushes)
verified reuse on x64 and arm64 with the v2 candidate. The
[#121 build](stack.md#private-workspace-disks) stayed live during the
proof. It requires explicit `SAVE: 'false'` and always starts empty,
including after a rollback. Wait until the [normal update after merge](runbook.md#keep-the-patched-runner-up-to-date)
puts v2 live before requesting a save or relying on a restore.

- On `ci-fargate` or `ci-fargate-spot`, choose `x64` or `arm64` and include
  `ci-services` with the [required labels](../README.md#moving-a-private-repos-jobs-onto-it).
  Put one marker anywhere under `services:`. Only the exact evaluated
  image `zeroae/volume:v1` requests storage. It starts no container.
- The marker alone requests a save. Setting `SAVE: 'true'` in its `env` does the same.
  An eligible writer needs `id-token: write` or setup fails before the
  build. Set `SAVE: 'false'` to read without that permission. Changes to
  this copy disappear with the task. Private checkout needs `contents: read`.
- Both reading and saving require a verified `push` to the private
  repository's default branch. Other branches, tags, pull requests
  (including `pull_request_target`), schedules, manual dispatches and
  unverifiable events get empty storage and cannot save. An unverified
  save request warns. Losing the assignment itself can fail setup.
- Only `$GITHUB_WORKSPACE` goes on this disk. Its parent, `$RUNNER_TEMP`,
  the rest of the runner's home and service data stay separate.
  ECS deletes each task's disk. A published snapshot seeds a new disk.
  Always support a cold build. Use [artifacts](../README.md#saving-and-fetching-a-file-the-artifact-store)
  for outputs another job in this run must receive.

On EC2 or GitHub-hosted runners, omit the marker. If the
[repository switch](../README.md#moving-a-private-repos-jobs-onto-it)
routes a job to Fargate when enabled and to GitHub-hosted runners otherwise,
use `image: ${{ vars.ZAE_CI_RUNNER && 'zeroae/volume:v1' || '' }}` on
the marker. GitHub skips a service with an
[empty image](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idservicesservice_idimage).

## Use the default size alongside a service

This workflow gives the runner 50 GiB. The web server has an ordinary
[service volume](../README.md#services-on-fargate) named `workspace`.
It can serve a file written through `/mnt/services/workspace` and cannot
serve the file in the checkout. Try **Run workflow** twice on the same
branch. Both checks should pass both times.

```yaml
name: Check separate disks
on: workflow_dispatch
jobs:
  test:
    runs-on: [self-hosted, ci-fargate-spot, ci-cpu-2, arm64, ci-services, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-test-${{ strategy.job-index }}"]
    timeout-minutes: 15
    permissions:
      contents: read
    services:
      web:
        image: public.ecr.aws/nginx/nginx:stable-alpine
        ports: ['80:80']
        volumes: ['workspace:/usr/share/nginx/html']
        options: >-
          --health-cmd "touch /usr/share/nginx/html/ready && wget -q -O /dev/null http://127.0.0.1/ready"
          --health-interval 5s --health-timeout 5s --health-retries 10
      disk:
        image: zeroae/volume:v1
        env:
          SAVE: 'false'
    steps:
      - name: Check the empty workspace before checkout
        run: |
          contents=$(ls -A)
          test -z "$contents"
          test -f /mnt/services/workspace/ready
      - uses: actions/checkout@v6
      - name: Only the file on the service volume is served
        env:
          PORT: ${{ job.services.web.ports['80'] }}
        run: |
          url="http://127.0.0.1:$PORT"
          echo shared > /mnt/services/workspace/message
          private=$(mktemp private-XXXXXXXX)
          test "$(curl -fsS "$url/message")" = shared
          test "$(curl -sS -o /dev/null -w '%{http_code}' "$url/$private")" = 404
```

## Reuse a checkout

A history belongs to a repository ID, default branch and architecture.
Its **volume key** combines the calling workflow file, the executing
job's YAML ID and the marker's service ID, even in reusable workflows.
A repository rename keeps the ID. Matrix variants with the same
architecture share a history. Display names, job labels, vCPU counts,
capacity and disk sizes do not separate them.

Omit `env.SIZE` for 50 GiB on a cold start or the published size on
restore. Use decimal digits without leading zeros, from `'1'` to
`WorkspaceMaxGiB` (initially `'200'`). Allow for filesystem overhead.
You can request a larger disk on restore. Setup fails if the mounted
filesystem is too small. The canary [measured 1 GiB of filesystem growth](persistent-volume-proof.md#measured-workspace-growth)
on both architectures when restoring a 50 GiB snapshot to a 51 GiB disk.
A smaller request or an inherited size over the ceiling also fails
setup. Change the marker ID to start a fresh history. The old one
still counts until it expires.

### Try two builds

Use a private scratch repository enabled for ci-runner **after rollout**.
Use a fresh workflow file and an unused output directory. These examples
assume `main` is the actual default branch. Substitute yours and adjust
`paths` to match the file in both versions. A push changing just that
file is enough. Use the repository's normal approval process.

**First push.** Add `.github/workflows/workspace-example.yml`. Each
architecture should start empty and leave a small ignored build product
identifying the architecture and commit.

```yaml
name: Check workspace reuse
on:
  push:
    branches: [main]
    paths: [.github/workflows/workspace-example.yml]
jobs:
  build:
    strategy:
      fail-fast: false
      matrix:
        arch: [x64, arm64]
    runs-on: [self-hosted, ci-fargate, ci-cpu-2, "${{ matrix.arch }}", ci-services, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-build-${{ strategy.job-index }}"]
    timeout-minutes: 15
    permissions:
      contents: read
      id-token: write
    services:
      disk:
        image: zeroae/volume:v1
    steps:
      - name: Expect a cold start
        run: |
          contents=$(ls -A)
          test -z "$contents"
      - uses: actions/checkout@v6
        with:
          clean: false
          persist-credentials: false
      - name: Build an ignored file
        run: |
          test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
          mkdir .volume-example
          mkdir -p .git/info
          printf '\n/.volume-example/\n' >> .git/info/exclude
          printf '%s %s\n' "$RUNNER_ARCH" "$GITHUB_SHA" > .volume-example/product
          git check-ignore -q .volume-example/product
```

**Wait for both publications.** After action cleanup, the runner has
30 seconds to [check the workspace](#checkout-and-secrets), flush the
disk and ask the volume broker for a **pending receipt**. A timeout or
refusal warns without changing the build result. Even a failed or
cancelled job can get a receipt. The publisher checks final GitHub success
and snapshot completion independently. Its 30-minute wall-clock limit
starts when the broker claims the save. Even a healthy snapshot can take
too long. The publisher then abandons that save and leaves any previous
publication in place until replacement or expiry. Have the operator
[confirm publication](runbook.md#diagnose-a-missing-volume-save) for
both attempts before the second push. A green job alone is insufficient.

**Second push.** Replace the contents of that same file. Keep `build`
and `disk`. For adjacent pushes `github.event.before` is the writer's
commit. If other changes landed meanwhile, set `WRITER_SHA` to the
writer's full commit ID instead. Neither reader has OIDC permission.

```yaml
name: Check workspace reuse
on:
  push:
    branches: [main]
    paths: [.github/workflows/workspace-example.yml]
jobs:
  build:
    strategy:
      fail-fast: false
      matrix:
        arch: [x64, arm64]
    runs-on: [self-hosted, ci-fargate, ci-cpu-2, "${{ matrix.arch }}", ci-services, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-build-${{ strategy.job-index }}"]
    timeout-minutes: 15
    permissions:
      contents: read
    env:
      WRITER_SHA: ${{ github.event.before }}
    services:
      disk:
        image: zeroae/volume:v1
        env:
          SAVE: 'false'
    steps:
      - name: Check the writer's commit and bytes before checkout
        run: |
          test -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}"
          test -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}"
          test -z "${ACTIONS_RUNNER_HOOK_JOB_COMPLETED:-}"
          test "$(git rev-parse HEAD)" = "$WRITER_SHA"
          printf '%s %s\n' "$RUNNER_ARCH" "$WRITER_SHA" | cmp -s - .volume-example/product
      - uses: actions/checkout@v6
        with:
          clean: false
          persist-credentials: false
      - name: Check the new commit and the same bytes, then change this copy
        run: |
          test "$WRITER_SHA" != "$GITHUB_SHA"
          test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
          printf '%s %s\n' "$RUNNER_ARCH" "$WRITER_SHA" | cmp -s - .volume-example/product
          echo private > .volume-example/product
```

These checks deliberately fail on a cache miss. In a normal workflow,
rebuild missing or stale products. A job never waits for a pending save.
It takes the last usable publication or starts empty, including after
expiry or a missing snapshot. If the launcher cannot verify the history
or snapshot, or repeatedly loses a race to select it, the job can build
cold but cannot save. If multiple writers start from the same generation
(or an empty history), only the first valid publication wins.

One published generation lasts seven days after publication or the last
successful restore, including a reader's. If your job starts empty at
expiry and another job confirms a restore before your save publishes,
the restored generation wins. At 100 histories per repository
the broker skips a new history with a warning. Replacements can still save.

### Checkout and secrets

For [checkout v6](https://github.com/actions/checkout/blob/v6/action.yml)
we recommend `clean: false` to keep ignored and untracked files and
`persist-credentials: false` to avoid leaving Git credentials available.
The workflow controls both inputs. Cleaning can explain a file present
only before checkout. Even with cleaning disabled, checkout can
[recreate the contents](https://github.com/actions/checkout/blob/v6/src/git-directory-helper.ts)
if the existing repository is unusable or its remote differs. Invalidate
stale files when sources, dependencies or toolchains change.

**Never write secrets to the workspace**, even temporarily. Treat the
whole disk as readable by subsequent matching jobs. Keep credentials and
temporary material in `$RUNNER_TEMP`. Trust every step of a writer with
its OIDC permission and every future reader with the saved contents.

**Keep the workspace safe to restore.** For example,
`python3 -m venv .venv` can leave an absolute link to the interpreter.
Use `python3 -m venv "$RUNNER_TEMP/venv"` instead. Stop background writers
and keep sockets, FIFOs, other special files and unreadable directories
outside the checkout. Use only relative links that stay inside it and
resolve within 40 hops. Keep the top-level `.git` a real directory and
avoid symlinks in Git metadata. The completion hook checks these paths
before requesting credentials. If the check fails, the hook warns and
skips the save. It leaves your files and any earlier publication alone.
If the warning says `could not verify the workspace`, the check itself
failed. Ask the operator to check the runner installation.

## If setup fails

Check the marker count, `SAVE`, `SIZE` and writer permissions. Leave off
all other settings, including `volumes:`, ports, health checks and
credentials. The runner uses `_temp`, `_actions`, `_update` and
`_PipelineMapping` for housekeeping. For repositories with those exact
names, remove the marker or rename the repository.

For a version or mount error, ask the operator to
[check the handoff](runbook.md#troubleshoot-setup). For unsafe restored
paths, startup stops before running steps. Fix what the writer leaves
behind and change the marker's service ID (for example, `disk` to
`disk2`) to start a fresh history. `SAVE: 'false'` still reads the old
history under the old ID until expiry.
Removing the marker returns checkout to task storage. Keep `ci-services`
for any remaining services.

---

## Proposed workspace reuse

**Only proposals follow.** #124 covers directory mappings, #125 branch
and event inheritance, #126 explicit keys and shared architectures,
#127 waiting and #128 retention settings and eviction. These options
are unavailable in Spec #123. The [earlier prototype](persistent-volume-proof.md#github-jobs-on-fargate)
tested parts of the design with its own launcher.

### Choose the paths

**Proposed mappings.** Add an explicit list under the marker to keep just
the directories you name. Include `workspace` in that list if you want the checkout too.

```yaml
services:
  persistent:
    image: zeroae/volume:v1
    env:
      KEY: rust-build
      SIZE: '100'
      RETENTION_DAYS: '14'
    volumes:
      - workspace:${{ github.workspace }}
      - registry:/home/runner/.cargo/registry
```

The two directories share 100 GiB and one snapshot. The left side is a
stable name. Change the path on the right to move the directory without
losing the files. A new name starts empty. Removing a mapping leaves its
data in the snapshot. Use a fresh `KEY` to start over.

In the [Fargate proof](persistent-volume-proof.md#github-jobs-on-fargate),
the patched listener and worker agreed on the value of
`${{ github.workspace }}` in this declaration. A fresh task recovered
both directories before and after private checkout on arm64 and x64.

Use one marker per job. Destinations must be writable and cannot overlap.
Choose the workspace, `/home/runner/.cache`, `/home/runner/.npm`,
`/home/runner/.cargo/registry`, `/home/runner/.cargo/git` or any of their
subdirectories. For example, mapping both the workspace and its `target`
subdirectory fails setup. Only the runner gets these directories. A database
service declaring `registry:/data` would get a separate, empty or image-seeded
[service volume](../README.md#services-on-fargate) lasting one job.

#### Keep only a build directory

**Proposed layout.** The runner sets up the paths once, before the first
step. It leaves links deleted by later steps alone.

On a fresh workspace, checkout can delete a link to `target` even with
`clean: false`. The [local checkout test](persistent-volume-proof.md#local-checkout-results)
found that the old files survived on disk, but the build could no longer
reach them through `target`. A build that recreated that directory would
write to the task's temporary storage.

To avoid that, put the checkout in `src` and the saved directory beside it.
Replace `services` and `steps` in the [first push](#try-two-builds)
with the following settings. The check fails if checkout removed the directory.

```yaml
services:
  persistent:
    image: zeroae/volume:v1
    volumes:
      - build:${{ github.workspace }}/target
steps:
  - uses: actions/checkout@v6
    with:
      path: src
      persist-credentials: false
  - name: Check the build directory from the checkout
    working-directory: src
    run: |
      test -d ../target
      if test -f ../target/previous; then echo restored; else echo empty; fi
      touch ../target/previous
```

For a Rust project, keep your toolchain setup and run `cargo build` from
`src` with `CARGO_TARGET_DIR: ${{ github.workspace }}/target` in the
build step's `env`.

### Choose which jobs share history

**Proposed extensions.** Spec #123 accepts only `SAVE` and `SIZE`.

| Marker `env` setting | Default | When to change it |
|---|---|---|
| `KEY` | Calling workflow file, executing job's YAML ID and marker service ID | Use a common string across workflows or `rust-${{ matrix.toolchain }}` to separate matrix builds. |
| `SHARE_ACROSS_ARCHITECTURES` | `false` | Set to `true` on all participating jobs for architecture-independent data. Keep compiled binaries separate. |
| `SIZE` | Restored size or 50 GiB for a new volume | Grow up to the stack limit (initially 200 GiB). To shrink, use a fresh key. |
| `SAVE` | `true` | Set to `false` to discard local changes. The copy is still writable. |
| `WAIT_FOR_SNAPSHOT` | `false` | Wait for a pending save before starting the task. |
| `RETENTION_DAYS` | 7 | Set the idle lifetime on publication, up to the stack limit (initially 30 days). |

The repository and [event rules](adr/0000-002-persistent-volume-inheritance.md#which-generation-a-job-can-inherit)
apply even with an explicit key. For example, a new feature branch can
inherit the default branch's volume and publish to its own branch. A pull
request from that branch has its own history. Fork pull requests and
`pull_request_target` jobs start empty and cannot publish. A tag push can
restore from the default branch but cannot publish.

An eligible job with saving enabled needs `id-token: write`. If it is
missing, setup fails. The volume itself needs no such permission when
`SAVE: 'false'` or when policy forbids publication. Preserve any permissions
needed by the rest of the job.

In this proposal both Fargate capacities use the same history at any CPU size.

### Waiting for a save

**Proposed waiting policy.** Leave `WAIT_FOR_SNAPSHOT` off when an older
snapshot or an empty volume is good enough. In the [Fargate build experiment](persistent-volume-proof.md#is-an-incremental-build-faster-after-waiting-for-ebs),
even the fastest save took 35.8 seconds. A ready snapshot saved about
5 seconds on arm64 and 17 seconds on x64 for that small project. Only
the time left when the next job arrives counts against those savings.
In the [two-job proof](persistent-volume-proof.md#can-the-completion-hook-register-a-pending-save-in-time),
one snapshot was ready by the time the next job checked. Another job
waited about 18 seconds for its predecessor's save.

Parallel jobs can start from the same generation. The first successful
publication wins. The other job's files are discarded without changing
its result. If each job should see its predecessor's save, give all
writers the same [job concurrency group](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
and enable waiting. Replace the example job's `services:` section with
these two job settings.

```yaml
concurrency:
  group: volume-example-${{ matrix.arch }}-${{ github.ref }}
services:
  persistent:
    image: zeroae/volume:v1
    env:
      WAIT_FOR_SNAPSHOT: 'true'
```

GitHub serializes the jobs. By default, a new arrival replaces the pending
job. If you want up to 100 jobs to wait, add `queue: max` alongside `group`.

The launcher waits up to five minutes for a pending save, less if launch
time is running out. If the save is still pending at the deadline, setup
fails. A snapshot that failed outright produces a warning and the job can
use the previous generation or start empty.

A successful restore or publication resets the idle clock. Expiry or
eviction can make the next job start empty. A failed save leaves the last
good generation in place. See [diagnosing a missing save](runbook.md#diagnose-a-missing-volume-save)
for the other reasons a build might start cold.
