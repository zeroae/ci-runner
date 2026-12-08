#!/usr/bin/env bash
set -euo pipefail
: "${STACK:?}" "${CANARY_REPO:?}"
export AWS_PROFILE=${AWS_PROFILE:-zeroae-code/ZAEPowerUserAccess} AWS_REGION=${AWS_REGION:-us-east-1}
outputs=$(aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Outputs')
output() { jq -er --arg key "$1" '.[]|select(.OutputKey==$key)|.OutputValue' <<<"$outputs"; }
url="$(output Api)/github"
# Both credentials travel on pipes. The executor never receives them.
gh api --method POST "repos/$CANARY_REPO/actions/runners/registration-token" --jq .token | tr -d '\n' |
  aws secretsmanager put-secret-value --secret-id "$(output Registration)" --secret-string file:///dev/stdin --query VersionId --output text >/dev/null
if gh api --paginate "repos/$CANARY_REPO/hooks" --jq '.[].config.url' | grep -Fxq "$url"; then exit 0; fi
aws secretsmanager get-secret-value --secret-id "$(output GithubKey)" --query SecretString --output text |
  jq -Rs --arg url "$url" '{name:"web",active:true,events:["workflow_job"],config:{url:$url,content_type:"json",secret:rtrimstr("\n"),insecure_ssl:"0"}}' |
  gh api -X POST "repos/$CANARY_REPO/hooks" --input - --jq .id
