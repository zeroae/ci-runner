# Jobs use one role to invoke both brokers

Status: Proposed

This extends [ADR-0005](0005-artifacts-go-through-a-role-a-job-can-reach.md). The artifact and volume brokers both accept calls from jobs in the same GitHub organization. Two invocation roles with the same trust policy would let the same jobs assume either one, so we generalize the artifact role to `BrokerInvokerRole`.

## What the role grants

A job exchanges a GitHub OIDC token for `sts.amazonaws.com` at STS. The role grants only `lambda:InvokeFunction` on the two named brokers. Neither a runner instance nor a Fargate task carries the role. The job gets no direct storage permissions.

Each broker requires a second token for its own audience and has its own execution role. Both use the same code to verify the signature, issuer, audience, lifetime, organization ID and private repository. The artifact broker keeps its `<stack>-artifacts` audience and run-scoped permissions. The volume broker accepts `<stack>-volumes` and enforces the [volume inheritance rules](0000-002-persistent-volume-inheritance.md).

## Who can save a volume

The launcher restores the volume. Only a job that requests a save and is allowed to publish requires [`id-token: write`](https://docs.github.com/en/actions/reference/security/oidc). Fail setup if that permission is missing. A job with `SAVE: false` or a trigger that cannot publish needs no OIDC permission for the volume.

The completion hook requests a snapshot of the job's own volume. The broker matches the signed repository ID, run ID, run attempt and [check run ID](https://docs.github.com/en/actions/reference/security/oidc#custom-claims-provided-by-github) to the launcher's record of the job, runner and task. That record determines the volume and destination. The caller cannot choose an EBS volume or override `SAVE`.

Any step with the permission can request a token. The token identifies the job but cannot prove the job has finished. [Publication](0000-003-publishing-volume-generations.md) requires both a completed snapshot and GitHub's confirmation that the same job attempt succeeded.

The [integrated proof](../persistent-volume-proof.md#can-the-completion-hook-register-a-pending-save-in-time) used the artifact broker's verifier in a temporary volume Lambda. A role scoped to the canary branch allowed only that invocation. The proof exercised both token audiences and the job-to-task binding. The shared role and artifact migration still need a deployment test.

## Migration

The [current IAM rule](../../CODING_STANDARDS.md#iam) and its tests allow a job to invoke only the artifact broker. They must change with the role. Keep the artifact broker's execution role and function name unchanged.

[CloudFormation replaces a role when its name changes](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-iam-role.html#cfn-iam-role-rolename). The [upload](https://github.com/zeroae/actions/blob/v1.0.0/upload-artifact/action.yml#L15-L17) and [download](https://github.com/zeroae/actions/blob/v1.0.0/download-artifact/action.yml#L16-L18) actions in `zeroae/actions` v1.0.0 default to the old role ARN. Changing the stack output alone leaves those callers using the old ARN.

The [three-stage migration](../runbook.md#proposed-broker-role-migration) temporarily allows two roles a job can assume. Add `BrokerInvokerRole` alongside the existing artifact-only role, migrate the actions and their consumers, then retire the old role after accounting for queued jobs and reruns. This exception ends with the migration. Neither role attaches to a runner.
