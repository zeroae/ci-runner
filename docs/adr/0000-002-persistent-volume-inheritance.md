# Branches and pull requests can inherit the default branch's volume

Status: Proposed

A [persistent volume](0000-001-volume-marker-and-ebs-snapshots.md) can contain executable build products. A first build on a branch can reuse the default branch's work, but a default branch build must never run files that a pull request or another branch left behind. The launcher determines the repository and the job's right to restore and publish from GitHub, independently of any name the workflow supplies.

## Which volume a job requests

The default volume key combines the workflow file, the job ID in the workflow (`jobs.<job_id>`) and the marker's service ID. A reusable workflow uses the calling workflow's file and the executing job's YAML ID. Two calls with the same three parts share a key, as do matrix variants. The [job label](0004-a-job-label-pins-each-runner-to-its-job.md) still distinguishes the individual jobs for scheduling.

Setting `env.KEY` on the marker replaces all three parts, so workflows can deliberately share a key or separate matrix builds with a value such as `rust-${{ matrix.toolchain }}`.

The repository ID and the rules below apply to every key. The two architectures have separate copies by default because a checkout can contain compiled binaries. Jobs that set `env.SHARE_ACROSS_ARCHITECTURES` to `true` use a common copy for architecture-independent data. Changing the vCPU count or switching between Fargate Spot and On-Demand leaves the volume identity unchanged.

## Which generation a job can inherit

| Trigger | Restore in order of preference | May publish to |
|---|---|---|
| Push to the default branch or scheduled run | Default branch | Default branch |
| Push to another branch in the repository | That branch, then the default branch | That branch |
| Manual dispatch on a branch | Selected branch, then the default branch | Selected branch |
| `pull_request` from the same repository | That pull request, then the default branch | That pull request |
| Push of a tag | Default branch | Nowhere |
| `pull_request` from a fork, or any `pull_request_target` | Start empty | Nowhere |
| Other or unverifiable trigger | Start empty | Nowhere |

The first matching snapshot supplies all directories together. If there is no match, the job starts empty. A push to a branch and a pull request from that branch have separate histories, even for the same commit. Check the event as well as the ref because [`pull_request_target` runs in the base repository's context](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target).

## Consequences

Any job allowed to inherit the default branch's volume can read everything saved in it. Workflow authors must keep credentials and other secrets out of persistent directories. A fork pull request gets no access even when GitHub runs the workflow in the base repository. The [volume broker](0000-004-shared-broker-invoker-role.md) checks the right to publish independently of the launcher's restore decision.
