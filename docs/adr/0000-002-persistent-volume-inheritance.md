# Branches and pull requests can inherit the default branch's volume

Status: Proposed

A [persistent volume](0000-001-volume-marker-and-ebs-snapshots.md) can contain executable build products. A first build on a branch can reuse the default branch's work, but a default branch build must never run files that a pull request or another branch left behind. The launcher determines the repository and the job's right to restore and publish from GitHub, independently of any name the workflow supplies.

## Which volume a job requests

The default volume key combines the workflow file, the job ID in the workflow (`jobs.<job_id>`) and the marker's service ID. This lets two workflows use a marker called `persistent` without accidentally sharing their builds. Setting `env.KEY` on the marker replaces all three parts, so workflows can deliberately share a key or separate matrix builds with a value such as `rust-${{ matrix.toolchain }}`.

The repository ID and the rules below apply to every key. The two architectures have separate copies by default because a checkout can contain compiled binaries. Jobs that set `env.SHARE_ACROSS_ARCHITECTURES` to `true` use a common copy for architecture-independent data. Changing the vCPU count or switching between Fargate Spot and On-Demand leaves the volume identity unchanged.

## Which generation a job can inherit

| Job | Restore in order of preference | May publish to |
|---|---|---|
| Default branch | Default branch | Default branch |
| Other branch in the repository | That branch, then the default branch | That branch |
| Pull request from the same repository | That pull request, then the default branch | That pull request |
| Pull request from a fork | Start empty | Nowhere |

The first matching snapshot supplies all directories together. If there is no match, the job starts empty. A push to a branch and a pull request from that branch have separate histories, even for the same commit.

## Consequences

Jobs on branches and pull requests from the same repository can read everything saved in the default branch's volume. Workflow authors must keep credentials and other secrets out of persistent directories. A fork pull request gets no access even when GitHub runs the workflow in the base repository.
