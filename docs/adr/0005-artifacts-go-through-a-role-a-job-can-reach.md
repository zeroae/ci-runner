# Artifacts go through a role a job can reach

Status: Proposed

When GitHub stops accepting artifact uploads ("Artifact storage quota has been hit"), a job that passes files to a later job fails, even on our own runners, because GitHub still stores the artifacts. The stack keeps a run's files itself instead, in the **artifact store**, without opening anything an outsider could call to run up our AWS bill.

A job requests a GitHub OIDC token for `sts.amazonaws.com` and trades it, with `AssumeRoleWithWebIdentity`, for the **artifact role**. The role's trust takes only tokens from repos of our org, in both of GitHub's subject formats, and its one permission is `lambda:InvokeFunction` on the **artifact broker**. The job then invokes the broker with a second token, whose audience is the broker's own (`<stack>-artifacts`), so the token it gave STS can't be replayed there. The broker checks that token itself (GitHub's signature, issuer, audience, expiry, the org's owner id, a private repo), takes the repo, run and attempt from its claims, and returns a presigned S3 URL. The job moves the bytes to and from S3 through the VPC's S3 gateway endpoint, and the bucket refuses object reads and writes from anywhere else.

The only public step is AWS STS, which costs us nothing when it rejects a stranger. This is the first role a job can reach, an exception to "no runner carries a role" in `CODING_STANDARDS.md`: it is reached through STS, not attached to a runner, and it may do nothing but ask the broker for URLs. The broker has no Function URL.

## Considered Options

- **A public Function URL or API Gateway**, with a JWT authorizer, a throttle and a custom domain. Rejected: anyone can reach it, and every call is ours to pay for.
- **A private API Gateway behind an interface endpoint.** Rejected: the interface endpoint costs about $22 a month for three AZs.
- **A role per repo, or one shared role with direct S3 access.** Rejected: a shared role lets any repo read another's artifacts, and a role per repo means one more role for every repo we add.
- **Intercepting `actions/upload-artifact` through `ACTIONS_RESULTS_URL`.** Rejected: it means imitating an internal GitHub service and Azure's upload protocol.
