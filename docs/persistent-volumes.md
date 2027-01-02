# A private workspace on Fargate

Use a volume marker when the checkout and build need their own disk.
The [README workflow](../README.md#a-private-workspace-on-fargate)
requests 100 GiB with no other services. Check the
[rollout and proof status](persistent-volume-proof.md) before using it.
Both the deployed launcher and the live patched runner need workspace support.

- On `ci-fargate` or `ci-fargate-spot`, choose `x64` or `arm64` and include
  `ci-services` with the other [required labels](../README.md#moving-a-private-repos-jobs-onto-it).
  The marker can come anywhere under `services:`. Only the exact evaluated
  image `zeroae/volume:v1` requests storage. Other nonempty images name service containers.
- Set `env.SAVE` to `'false'`. Every job starts with an empty, writable
  checkout directory, including a rerun of the same commit. The runner
  leaves checkout inputs to you. A private checkout needs `contents: read`.
  The disk needs no GitHub OIDC permission or AWS credentials.
- The encrypted gp3 disk holds only `$GITHUB_WORKSPACE` and its contents.
  Write large outputs there. Increasing `env.SIZE` leaves the space for
  `/tmp`, `$RUNNER_TEMP` and the rest of the runner's home unchanged.
  Omit it for 50 GiB. Otherwise use decimal digits without leading zeros,
  from `'1'` to the stack's `WorkspaceMaxGiB` (initially `'200'`), without a
  unit suffix. Allow room for the filesystem.
- ECS deletes the disk when the task ends. To pass files to a later job
  in this run, use the [artifact store](../README.md#saving-and-fetching-a-file-the-artifact-store).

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

## If setup fails

Check for exactly one marker, `SAVE: 'false'` and a valid optional `SIZE`.
Leave off all other settings, including `volumes:`, ports, health checks,
credentials and other environment variables. A refusal names the setting.
If setup reports a version, workspace or mount mismatch, ask the operator
to [check the deployment](runbook.md#prove-a-private-workspace).
Removing the marker returns the checkout to task storage. Keep
`ci-services` for any remaining services.

---

## Proposed workspace reuse

**The remaining examples are proposals.** They require saving, restoration
or explicit mappings, which this release refuses. The [prototype](persistent-volume-proof.md#github-jobs-on-fargate)
tested parts of this design with its own launcher.

Use a persistent volume when a fresh checkout would throw away useful
work, such as a compiler's incremental build directory. Each job gets
its own writable copy. It must still pass with an empty volume. To pass a
required output to another job in the same run, use the
[artifact store](../README.md#saving-and-fetching-a-file-the-artifact-store).

### Try two builds

**Proposed checkout reuse.** In a private scratch repository enabled for
ci-runner, put this workflow on the default branch. Dispatch it twice on
that branch. The marker's service ID is `persistent`. With no `volumes:` list it keeps the entire
workspace, including the checkout.

```yaml
name: Check workspace reuse
on: workflow_dispatch
jobs:
  build:
    runs-on: [self-hosted, ci-fargate-spot, ci-cpu-2, x64, ci-services, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-build-${{ strategy.job-index }}"]
    timeout-minutes: 30
    permissions:
      contents: read
      id-token: write
    services:
      persistent:
        image: zeroae/volume:v1
    steps:
      - name: Check before checkout
        run: |
          if test -f .volume-example/previous; then echo restored; else echo empty; fi
      - uses: actions/checkout@v6
        with:
          clean: false
          persist-credentials: false
      - name: Check after checkout and leave a file for next time
        run: |
          if test -f .volume-example/previous; then echo kept; else echo absent; fi
          mkdir -p .volume-example
          touch .volume-example/previous
```

With a fresh key, expect `empty` and `absent`. After the first successful
job's snapshot has been published, expect `restored` and `kept`. A green job
can finish before the snapshot is ready. For back-to-back runs see
[waiting for a save](#waiting-for-a-save).

If the log says `restored` and then `absent`, inspect checkout first.
[`actions/checkout`](https://github.com/actions/checkout/blob/v6/action.yml)
cleans untracked and ignored files by default. With `clean: false`, stale
files can also survive. Ensure your build invalidates them. Checkout can
still [recreate the directory contents](https://github.com/actions/checkout/blob/v6/src/git-directory-helper.ts)
if the existing repository is unusable or its remote differs.

**Keep secrets out of every saved directory.** Use `persist-credentials: false`
and put temporary credentials in `$RUNNER_TEMP`. A job that can restore a
volume can read the entire snapshot, including files outside its current
mappings. Same-repository branches and pull requests can inherit the
default branch's files.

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
Replace `services` and `steps` in the [proposed workflow](#try-two-builds)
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

**Proposed defaults.** This release requires explicit `SAVE: 'false'`.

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
  group: volume-example-x64-${{ github.ref }}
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
