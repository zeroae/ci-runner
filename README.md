# ci-runner

Single-use EC2 and Fargate runners for the GitHub Actions jobs of zeroae's
private repos.

Each queued job labelled `ci-spot` or `ci-ondemand` gets a fresh EC2
instance of the size and architecture it asks for. The instance runs that one job in `ghcr.io/zeroae/ci-runner:latest`
(GitHub's runner image on Ubuntu 24.04, plus general tools) and then
terminates. Each job labelled `ci-fargate-spot` or `ci-fargate` gets a fresh
Fargate task instead, from the same image, which runs that one job and exits.
Neither has an IAM role, so a job finds no AWS credentials on it. Short jobs
stay on GitHub-hosted runners, or go to a Fargate capacity if they need no
Docker.

| Label in `runs-on` | Capacity | For |
|---|---|---|
| `ci-spot` | EC2 Spot (`m8i`/`m8a`/`m7i`/`m6i`/`m6a`/`m7a` for `x64`, `m7g`/`m6g`/`m8g` for `arm64`) | long jobs: a job that runs well over 2 minutes, which is about how long a CI runner takes to come up |
| `ci-ondemand` | EC2 On-Demand (the same families) | critical jobs: a job that, cut off half-way, leaves state a person must repair (`terraform apply`) |
| `ci-fargate-spot` | Fargate Spot, **no Docker** but for [`services:`](#services-on-fargate) | Docker-free jobs that should start fast: about 30 s from queued to started |
| `ci-fargate` | Fargate On-Demand, **no Docker** but for [`services:`](#services-on-fargate) | Docker-free jobs that must not be cut off half-way |
| (none; `ubuntu-latest`) | GitHub-hosted | everything else |

A **size label** picks the vCPUs, at 4 GB of memory per vCPU, and an
**architecture label** the CPU:

| Size label | vCPUs / memory | Instance size |
|---|---|---|
| `ci-cpu-2` | 2 / 8 GB | `.large` |
| `ci-cpu-4` | 4 / 16 GB | `.xlarge` |
| `ci-cpu-8` | 8 / 32 GB | `.2xlarge` |
| `ci-cpu-16` | 16 / 64 GB | `.4xlarge` |

On a Fargate capacity the size label sets the task's vCPUs and memory the
same way.

The architecture label is `x64` (Intel and AMD) or `arm64` (Graviton). Both
architectures run the same image, built natively for each. Every job names
one size label and one architecture label: neither has a default, so a job
without them waits for a runner that never comes. A job that used to name only
its capacity got 4 vCPUs and `x64`; add `ci-cpu-4` and `x64` to keep that shape.

The CI runners hold at most 128 Spot, 8 On-Demand, 112 Fargate Spot and 8
Fargate On-Demand vCPUs at once, across all repos (32, two, 28 and two
`ci-cpu-4` runners). A job that would go over that waits until enough finish, and
waiting jobs start in the order they came: a small one doesn't overtake a large
one on the same capacity. If an EC2 Spot reclaim kills
a job, a failed check run named `ci-runner / <job name>` appears on its
commit. Nothing retries it automatically: a person re-runs it.

Only private repos in `zeroae` are served, and only repos that have the App
installed and are in the runner group. A public repo is refused even when
it's in both.

## Moving a private repo's jobs onto it

1. Ask an owner to turn the repo on (the [runbook](docs/runbook.md#turn-a-repo-on-and-off)
   lists the steps): they install the GitHub App on the repo and add the repo
   to the `ci-runner` runner group.
2. Route each moved job through **one repo variable**, so the repo can go back
   to GitHub-hosted runners without a code change. For example, with
   `ZAE_CI_RUNNER`:

   ```yaml
   jobs:
     tests:
       runs-on: ${{ vars.ZAE_CI_RUNNER && fromJSON(format('["self-hosted","ci-spot","ci-cpu-8","x64","ci-job-{0}-{1}-tests-{2}"]', github.run_id, github.run_attempt, strategy.job-index)) || 'ubuntu-latest' }}
     build-arm:
       runs-on: ${{ vars.ZAE_CI_RUNNER && fromJSON(format('["self-hosted","ci-spot","ci-cpu-4","arm64","ci-job-{0}-{1}-build-arm-{2}"]', github.run_id, github.run_attempt, strategy.job-index)) || 'ubuntu-latest' }}
     apply:
       runs-on: ${{ vars.ZAE_CI_RUNNER && fromJSON(format('["self-hosted","ci-ondemand","ci-cpu-2","x64","ci-job-{0}-{1}-apply-{2}"]', github.run_id, github.run_attempt, strategy.job-index)) || 'ubuntu-latest' }}
     lint:
       runs-on: ${{ vars.ZAE_CI_RUNNER && fromJSON(format('["self-hosted","ci-fargate-spot","ci-cpu-2","arm64","ci-job-{0}-{1}-lint-{2}"]', github.run_id, github.run_attempt, strategy.job-index)) || 'ubuntu-latest' }}
     docs:
       runs-on: ${{ vars.ZAE_CI_RUNNER && fromJSON(format('["self-hosted","ci-fargate","ci-cpu-4","x64","ci-job-{0}-{1}-docs-{2}"]', github.run_id, github.run_attempt, strategy.job-index)) || 'ubuntu-latest' }}
   ```

   Each `runs-on` names the full shape: capacity, size and architecture, and
   the job label, `ci-job-<run id>-<attempt>-<job key>-<matrix index>`, with
   the job key typed by hand (`github.job` is empty inside `runs-on`). The
   label pins the runner launched for the job to that job
   ([ADR-0004](docs/adr/0004-a-job-label-pins-each-runner-to-its-job.md));
   a reusable workflow needs an input in it too (see "The job label" in
   [docs/stack.md](docs/stack.md)).
   A job on `ci-fargate-spot` or `ci-fargate` promises not to use Docker
   (no `container:`, Docker actions or `docker` commands): a Fargate task has
   no Docker daemon
   ([ADR-0002-001](docs/adr/0002-001-services-run-as-sidecars-on-fargate.md)).
   It can have `services:`, with one more label: see
   [Services on Fargate](#services-on-fargate).

   While the variable is unset (the default), every job runs on `ubuntu-latest`,
   so the change can merge before the repo is switched on. Once the variable
   holds any value, the moved jobs run on our runners. To roll back, unset it.
3. Make the moved job's first step the repo's own toolset check: a script
   that names any missing tool and prints each tool's version.
4. Give each moved job a `timeout-minutes` under 120 (110 leaves room). The
   sweeper ends any instance or task 2 hours after launch, so a job without one
   dies with its machine instead of failing on a timeout that names it.
5. Move one job first, as a canary (usually the test job). Its queued-to-started
   time is the boot time, and that tells you which other jobs are long enough to
   move. The runbook's "Measured numbers" has what the canary repo measured.
6. Set the variable (`gh variable set ZAE_CI_RUNNER --body 1`) and watch the
   canary.

**The label contract:** `runs-on` must include `self-hosted`, exactly one of
`ci-spot`, `ci-ondemand`, `ci-fargate-spot` or `ci-fargate`, exactly one size label (`ci-cpu-2`, `ci-cpu-4`,
`ci-cpu-8`, `ci-cpu-16`), exactly one of `x64` or `arm64`, and exactly one
job label of its own run and attempt. It may also include `linux`, and
`ci-services` once (see [Services on Fargate](#services-on-fargate)). None of
them has a default. A job missing a size, an architecture or a job label, or
with any other label (`aarch64`, an unknown `ci-cpu-*`, two size labels, both
`x64` and `arm64`), is ignored, and it waits for a runner that never comes. Before changing the contract, `make consumers`
lists every job it affects.

**What the job gets:** Ubuntu 24.04, the runner as user `runner` (passwordless
sudo), Docker through the host's socket, the `docker compose` and `buildx`
plugins, `gh`, `jq`, `make`, a C and C++ compiler (`build-essential`: `cc`, `c++`), `pkg-config`, `git`, `curl`, `file`, `zstd`, `zip`, `unzip`, Python 3.12 as `python3`,
Node.js and AWS CLI v2. `actions/setup-*` work, but there is no warm toolcache,
so each job downloads its runtime again. The job runs in a container that drives
the host's Docker daemon, so a `docker run -v` source is a path on the host.
`/tmp` and the runner's home (`/home/runner`: `$HOME`, and the work directory
`_work` with the checkout and `$RUNNER_TEMP`) are at the same paths on both, so
a bind mount from any of them works as it does on a GitHub-hosted runner,
`mktemp` files and `~/` config included. Both are on the 50 GB root disk. The job shares
the instance's network, as it does for `/tmp` and `$HOME`: its `localhost` is the
instance's, so a port it publishes with `docker run -p` is reachable at `localhost`,
and a server it starts on `127.0.0.1` is reachable from `docker build --network host`,
as on a GitHub-hosted runner. A mount from anywhere else (`/opt`, `/etc`, `/var`) gets
an empty host path. Nothing is pinned: every boot pulls
`:latest`, and the image is rebuilt weekly, for linux/amd64 and linux/arm64,
each built and smoke-tested on its own native runner.

**On a Fargate capacity** the job gets the same image, user, tools, paths and
50 GB, with three differences:

- **No Docker.** There is no daemon and no socket (the `docker` CLI is still
  there, and fails). Picking `ci-fargate-spot` or `ci-fargate` is the job's
  promise never to use Docker: no `container:`, no Docker actions, no `docker
  build`
  ([ADR-0002-001](docs/adr/0002-001-services-run-as-sidecars-on-fargate.md)).
  `services:` work with the label `ci-services`: see below. A job that breaks
  the promise fails, and an error on its page says what to change in `runs-on`.
  GitHub adds two lines of its own, an exit code and one about a "custom container
  implementation" that asks you to contact the administrator: ignore them. Two
  cases differ:
  - **A Docker action** fails at its own step, so the steps before it run first.
    On EC2, GitHub pulls or builds it while it sets up the job; here it doesn't.
  - **A `docker` command in a `run:` step** keeps its own error, `failed to
    connect to the docker API`. Use `ci-spot` or `ci-ondemand` for it.
- **Older CPUs.** A Fargate task starts in about 30 s against EC2's 100 s,
  but its CPUs are older: a 4-minute Rust build ran about 45% longer. So
  Fargate wins for short jobs, and is even at about 4 minutes; for builds
  much longer than that, EC2 is faster (the runbook's "Measured numbers").
- **`nproc` over-reports.** Inside a task, `nproc` can show twice the task's
  vCPUs. The runner caps cargo's jobs at the task's vCPUs (in
  `~/.cargo/config.toml`, so `Swatinem/rust-cache` shares its cache with EC2)
  and sets `MAKEFLAGS=-j<n>` and `CI_RUNNER_VCPUS=<n>`. A tool that sizes
  itself by `nproc` some other way should be given `-j$CI_RUNNER_VCPUS`.

`/tmp`, `$HOME` and `_work` use the task's own disk. The checkout can have
[a separate disk](#a-private-workspace-on-fargate).

### A private workspace on Fargate

For a checkout and build that need more space, request a fresh encrypted
gp3 EBS disk at `$GITHUB_WORKSPACE`. Only the runner mounts it. This example
asks for 100 GiB and checks out the selected commit in a private repo.
Once the launcher and patched runner [both support the marker](docs/stack.md#private-workspace-disks),
put this workflow on the default branch and choose **Run workflow**.

```yaml
name: Check a large workspace
on: workflow_dispatch
jobs:
  build:
    runs-on: [self-hosted, ci-fargate, ci-cpu-2, x64, ci-services, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-build-${{ strategy.job-index }}"]
    timeout-minutes: 30
    permissions:
      contents: read
    services:
      disk:
        image: zeroae/volume:v1
        env:
          SAVE: 'false'
          SIZE: '100'
    steps:
      - uses: actions/checkout@v6
      - run: |
          test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
          df -h "$GITHUB_WORKSPACE"
```

Keep `ci-services` even with just this **volume marker**. It starts no
container. A manual dispatch starts empty. `SAVE: 'false'` discards local
changes and needs no volume OIDC permission. Checkout needs `contents: read`.
Omit `SIZE` for 50 GiB on a cold start or the saved size on restore.
You can grow a disk up to the stack limit (initially 200 GiB). To shrink,
start a new history by changing the marker's service ID.

**Reuse across pushes** needs the deployed Spec #123 stack and a matching
v2 patched runner. The [canary proof](docs/persistent-volume-proof.md#workspace-reuse-on-default-branch-pushes)
verified reuse on x64 and arm64 with the v2 candidate. The #121 build
stayed live during the proof. It requires `SAVE: 'false'` for a fresh
private disk and cannot restore or save.

On a verified push to the private repo's default branch, the v2 runner
uses the marker alone to restore the last published workspace and
request a save. Give writers `id-token: write`.
A reader with `SAVE: 'false'` can still restore and modify its own copy.
A receipt means the save is pending. Only successful jobs with a completed
snapshot can publish. Be prepared to build from empty and keep secrets
off the disk. Use [artifacts](#saving-and-fetching-a-file-the-artifact-store)
for required outputs.

[Try two builds](docs/persistent-volumes.md#try-two-builds) on `x64` and
`arm64`. Each architecture has its own history. Both Fargate capacities
support the marker [alongside services](docs/persistent-volumes.md#use-the-default-size-alongside-a-service).
Omit it on EC2 and GitHub-hosted runners.

### Services on Fargate

A job on `ci-fargate-spot` or `ci-fargate`, on `x64` or `arm64`, can declare
`services:` if its `runs-on` also carries the label `ci-services`:

```yaml
jobs:
  tests:
    runs-on: [self-hosted, ci-fargate-spot, ci-cpu-2, x64, ci-services, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-tests-${{ strategy.job-index }}"]
    timeout-minutes: 30
    services:
      redis:
        image: public.ecr.aws/docker/library/redis:7-alpine
        ports: ['6379:6379']
    steps:
      - run: |
          exec 3<>"/dev/tcp/localhost/$PORT"
          echo PING >&3
          head -1 <&3     # +PONG
        env:
          PORT: ${{ job.services.redis.ports['6379'] }}
```

- **A service is at `localhost`**, at the port it declares, from the steps and
  from the other services. Its name (`redis`) doesn't resolve.
- **`ports:`** takes `6379:6379` or `6379`; both give 6379. The two numbers
  can't differ, and two services can't share a port.
- **`image:`** is any public image except the exact
  [volume marker](#a-private-workspace-on-fargate) `zeroae/volume:v1`.
  Prefer the copies of Docker's official
  images at `public.ecr.aws/docker/library/`: Docker Hub limits how many images
  an address may pull without an account. Image and ports take expressions, and a
  service whose image is empty is left out.
- **On `arm64`** the same `services:` work, with every setting below: of an image
  published for both architectures, each job gets its own. An image needs an `arm64`
  version:
  - If it is published for a list of architectures without `arm64`, the job fails before
    its first step, with a message that says so. AWS doesn't say which image it is, so with
    several services the message lists them all.
  - An image built for `x64` only, with no such list, can't be told: AWS may start it all
    the same, and it stops at once. With a health check, the job fails before its first
    step, and the message says that the image *may* have no `arm64` version. **Without one,
    the job goes on without that service**, as with any service that stops. That
    service's log, in the stack's log group, then says `exec format error`.
- **`env:`** takes the same expressions as on EC2, `${{ secrets.X }}` included,
  and each value arrives exactly as written, to that service only. The values
  are kept in a secret that is deleted soon after the job, and we write them to no
  other AWS setting. Without a [volume marker](#a-private-workspace-on-fargate),
  the runner logs the job assignment, including literals, repo variables and
  earlier jobs' outputs. AWS keeps that log for 7 days. GitHub's runner masks
  secrets there as `***`. With a marker the runner keeps the assignment out
  of the task log. Debugging can still upload local diagnostics to GitHub.
  Pass anything private as a secret. The other settings can be read in AWS, so
  a job that puts `${{ github.token }}` in one of them fails before its first
  step: pass it through `env:`. Every service also gets `CI=true`, unless its
  `env:` sets `CI`, and `GITHUB_ACTIONS=true`. What differs from EC2:
  - An empty value arrives as an empty value; there, GitHub's runner normally
    leaves the variable unset.
  - A variable's name can hold only letters, digits, `_`, `.` and `-`.
  - All the values of a job, with the job itself compressed, must fit in 65,536
    bytes, and its services can set about 200 variables between them, fewer with
    names much longer than 20 characters. A job over either limit fails before its
    first step.
  - What a service prints goes to the stack's own log group, not to the job's log,
    and nothing masks secrets there. Don't use an image that prints its password.
- **`options:`** takes a health check: `--health-cmd`, `--health-interval`,
  `--health-timeout`, `--health-retries` and `--health-start-period`, written as on
  EC2. The steps start once every service with a `--health-cmd` is healthy.
  **Give a database one**, as in the example below: a service without one only has to
  have started, so your first step may find a database that takes no connections yet.
  - A health check built into an image doesn't count: Fargate runs only a
    `--health-cmd`.
  - A setting you leave out has Docker's default: an interval and a timeout of 30 s,
    3 retries, no start period.
  - Fargate allows an interval of 5 to 300 s, a timeout of 2 to 60 s, 1 to 10
    retries and a start period of 0 to 300 s, in whole seconds.
  - The services have about 6 minutes to become healthy, whatever their settings
    allow. Pulling their images counts, but waiting for capacity doesn't. They may have
    only 4 if GitHub was slow to hand the job over and AWS was short of capacity too. One that takes longer, becomes unhealthy or stops first fails
    the job before its first step, with a message that names it. If one stops, Fargate
    stops the others too, so the message may name several it could be.
  - That message links the log of each service it names that ran. The link opens in the AWS console, for
    someone signed in to the stack's account, for 7 days.
  - As on EC2, double quotes group the words of a command, and single quotes don't.
  - The command can be read in AWS's settings, so take a password from the service's
    `env:`, as `$POSTGRES_PASSWORD`, rather than write it there.
- **`command:`** replaces the image's default arguments. It is split into words as
  on EC2: double quotes group them, single quotes don't.
- **`entrypoint:`** replaces the image's start program, and drops its default
  arguments. It is the name of one program, as on EC2: its arguments go in
  `command:`. Both work whether or not GitHub has switched them on for the repo, and
  both can be read in AWS's settings, so put no password there.
- **`volumes:`** takes named volumes, `name:/path`, or `name:/path:ro` for a service
  that may only read it. Services that name the same volume share it, and **the steps
  find it at `/mnt/services/<name>`**, where they can write even if it is `:ro` for
  a service. It is new for each job, and is gone with it. What differs from EC2:
  - A volume gets the files that the image has at that path only if the image declares
    the path with `VOLUME`. From any other image it starts empty, where Docker would
    copy them.
  - A service can write to its volume from its start, whichever user it runs as, and
    the steps can without `sudo`. That goes for the volume's top directory: what an image
    or a service puts in it keeps its owner and mode. A service may close the top one
    too, as Postgres does with its data, or its image may with `VOLUME`, as Solr's does.
    Use `sudo` in the steps for those.
  - A name can hold only letters, digits, `_` and `-`, and needs to be there: a path
    alone, a host folder and the Docker socket don't work.
- **A job can have 9 services**, or 8 if one has `volumes:`. A volume
  marker takes no service slot.
- **The size label is shared**: the job and its services run on its vCPUs and
  memory.
- **A service that stops doesn't stop the job** once its steps have started.
- **It starts later** than a Fargate job without services: about a minute from
  queued to the first step.
- **It waits up to 5 minutes for capacity** if AWS has none, then fails with a message
  that says so. It isn't moved to another capacity by itself: re-run it later, or on the
  other Fargate capacity if the message names that. While it waits, its vCPUs count
  towards the limit of its capacity, so on `ci-fargate`, which has 8, a waiting 8-vCPU job
  holds up every other job there.

A Postgres with its password in a secret, ready before the first step:

```yaml
    services:
      postgres:
        image: public.ecr.aws/docker/library/postgres:17-alpine
        env:
          POSTGRES_PASSWORD: ${{ secrets.POSTGRES_PASSWORD }}
        ports: ['5432:5432']
        # With -h: the image first runs a server without a port, for its own setup.
        options: >-
          --health-cmd "pg_isready -h localhost -U postgres"
          --health-interval 5s
          --health-timeout 5s
          --health-retries 10
    steps:
      - run: |
          sudo apt-get update && sudo apt-get install -y postgresql-client
          psql -h localhost -U postgres -c 'select version()'
        env:
          PGPASSWORD: ${{ secrets.POSTGRES_PASSWORD }}
```

(This image doesn't ask for the password of a connection from `localhost`, so a wrong
one goes unnoticed there; on EC2 it is refused.)

A page that a step writes and nginx serves:

```yaml
    services:
      web:
        image: public.ecr.aws/docker/library/nginx:alpine
        ports: ['80:80']
        volumes: ['site:/usr/share/nginx/html:ro']
    steps:
      - run: |
          echo hello > /mnt/services/site/index.html
          curl -fsS localhost     # hello
```

Not supported: any other option under `options`, host folders under `volumes`,
`credentials` of a service, UDP, a service named `runner` and `container:`. A job that
uses one fails before its first step. To run it on `ci-spot` or `ci-ondemand`,
remove any volume marker. Services there run in Docker and `ci-services`
changes nothing. Without the label, a Fargate job that declares
`services:` fails too, with a message that says to add it.

**Deploy jobs** keep their AWS access as before (typically GitHub OIDC into the
repo's own role). A trust policy that pins `runner_environment: github-hosted`
must drop that condition before a deploy job moves.

## Saving and fetching a file: the artifact store

When GitHub refuses artifact uploads ("Artifact storage quota has been hit"),
a job on a CI runner can save a file to the stack's own **artifact store**
instead, and a later job of the same run can fetch it. Use
[`zeroae/actions`](https://github.com/zeroae/actions#upload-artifact-and-download-artifact):
swap `actions/upload-artifact` for `zeroae/actions/upload-artifact@v1` and
`actions/download-artifact` for `zeroae/actions/download-artifact@v1`, and
give the job `id-token: write`:

```yaml
jobs:
  build:
    runs-on: [self-hosted, ci-spot, ci-cpu-4, x64, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-build-${{ strategy.job-index }}"]
    permissions:
      id-token: write   # the actions trade a GitHub OIDC token for AWS access
      contents: read
    steps:
      # ... build dist/ ...
      - uses: zeroae/actions/upload-artifact@v1
        with: { name: dist, path: dist }
  test:
    needs: build
    runs-on: [self-hosted, ci-spot, ci-cpu-4, x64, "ci-job-${{ github.run_id }}-${{ github.run_attempt }}-test-${{ strategy.job-index }}"]
    permissions:
      id-token: write
      contents: read
    steps:
      - uses: zeroae/actions/download-artifact@v1
        with: { name: dist, path: dist }
```

Both actions at `v1` now default to the broker invoker role (released
in [v1.1.0](https://github.com/zeroae/actions/releases/tag/v1.1.0)).
Older pins and explicit `role-arn` overrides still work during the
[migration](docs/runbook.md#proposed-broker-role-migration).

Only jobs of private repos in `zeroae`, on CI runners, can use it: the bucket
refuses every transfer that doesn't come through the stack's VPC, so it fails
on a GitHub-hosted runner. Artifacts last 7 days, a name can be saved once per
run attempt, and an artifact is at most 5 GiB. After "Re-run failed jobs", a
re-run job fetches what the first attempt saved. The actions' README lists
their inputs, the differences from GitHub's actions, and each error; the
broker's contract, for a job that can't use the actions, is under "The
artifact store" in [docs/stack.md](docs/stack.md#the-artifact-store).

## Docs

- [Private workspaces on Fargate](docs/persistent-volumes.md) covers disk
  size, isolation and the two-push workspace reuse example.
- [docs/runbook.md](docs/runbook.md): deploy, create the App, turn repos on and
  off, read a lost job or the logs, prove a change live.
- [docs/traps.md](docs/traps.md): symptoms and their causes.
- [docs/stack.md](docs/stack.md): the stack's layout, the Lambdas, and how to
  change them.
- [The design spec](docs/superpowers/specs/2026-11-12-ci-runner-design.md).
