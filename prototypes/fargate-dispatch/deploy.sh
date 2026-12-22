#!/usr/bin/env bash
set -euo pipefail
: "${STACK:?ci-runner-dispatch-* stack name}" "${CANARY_REPO:?owner/repository}" "${1:?built artifact}"
[[ $STACK == ci-runner-dispatch-?* && ${#STACK} -le 38 ]]
export AWS_PROFILE=${AWS_PROFILE:-zeroae-code/ZAEPowerUserAccess} AWS_REGION=${AWS_REGION:-us-east-1}
here=$(cd "$(dirname "$0")" && pwd)
make -s -C "$here/../.." test build
account=$(aws sts get-caller-identity --query Account --output text)
bucket=${BUCKET:-ci-runner-deploy-$account}
outputs=$(aws cloudformation describe-stacks --stack-name "${BASE_STACK:-ci-runner}" --query 'Stacks[0].Outputs')
output() { jq -er --arg key "$1" '.[]|select(.OutputKey==$key)|.OutputValue' <<<"$outputs"; }
params=$(aws cloudformation describe-stacks --stack-name "${BASE_STACK:-ci-runner}" --query 'Stacks[0].Parameters')
param() { jq -er --arg key "$1" '.[]|select(.ParameterKey==$key)|.ParameterValue' <<<"$params"; }
org=$(param GitHubOrg)
[[ "${CANARY_REPO%%/*}" == "$org" ]]
gh api "repos/$CANARY_REPO" | jq -e '.private and .permissions.admin' >/dev/null
installation=$(gh api --paginate "orgs/$org/installations" | jq -ers --arg slug "$(param AppName)" '[.[].installations[]|select(.app_slug==$slug)|.id]|if length==1 then first else error("expected one runner App installation") end')
image=$(output ImageRepositoryUri)
repository=${image#*/}
subnets=$(output SubnetIds)
subnet=${subnets%%,*}
vpc=$(aws ec2 describe-subnets --subnet-ids "$subnet" --query 'Subnets[0].VpcId' --output text)
repoArn=$(aws ecr describe-repositories --repository-names "$repository" --query 'repositories[0].repositoryArn' --output text)
# Match the listener patch to the image used for the live proof, even after the repository's latest tag moves.
digest=${RUNNER_IMAGE_DIGEST:-sha256:0b304e78305b00ff53c8a816eccfd494335f9fc6bbd315ed1c1684eb93a95ce5}
aws ecr describe-images --repository-name "$repository" --image-ids "imageDigest=$digest" --query 'imageDetails[0].imageDigest' --output text >/dev/null
key="$STACK/$(sha256sum "$1.zip" |cut -d' ' -f1).zip"
aws s3 cp --only-show-errors "$1.zip" "s3://$bucket/$key"
sha=$(sha256sum "$1" |cut -d' ' -f1)
aws s3 cp --only-show-errors "$1" "s3://$bucket/$STACK/$sha.tgz"
url=$(aws s3 presign "s3://$bucket/$STACK/$sha.tgz" --expires-in 21600)
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
python3 "$here/build.py" >"$tmp"
aws cloudformation validate-template --template-body "file://$tmp" >/dev/null
aws cloudformation deploy --stack-name "$STACK" --template-file "$tmp" --s3-bucket "$bucket" --s3-prefix "$STACK" \
  --capabilities CAPABILITY_NAMED_IAM --no-execute-changeset --parameter-overrides \
  "Subnet=$subnet" "Vpc=$vpc" "Image=$image@$digest" "RepositoryArn=$repoArn" "CanaryRepo=$CANARY_REPO" \
  "AppSecretArn=$(output AppSecretArn)" "RunnerGroup=$(param RunnerGroup)" "GitHubOrg=$org" "InstallationId=$installation" \
  "LeaseProbeSeconds=${LEASE_PROBE_SECONDS:-360}" \
  "CodeBucket=$bucket" "CodeKey=$key" "ArtifactUrl=$url" "ArtifactSha=$sha"
