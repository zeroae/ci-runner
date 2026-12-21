#!/usr/bin/env bash
set -euo pipefail
: "${STACK:?ci-runner-dispatch-* stack name}" "${CANARY_REPO:?owner/repository}"
[[ $STACK == ci-runner-dispatch-?* && ${#STACK} -le 38 ]]
export AWS_PROFILE=${AWS_PROFILE:-zeroae-code/ZAEPowerUserAccess} AWS_REGION=${AWS_REGION:-us-east-1}
outputs=$(aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Outputs')
output() { jq -er --arg key "$1" '.[]|select(.OutputKey==$key)|.OutputValue' <<<"$outputs"; }
url="$(output Api)/github"
hooks=$(gh api --paginate "repos/$CANARY_REPO/hooks" --jq '.[]|{id,url:.config.url}' | jq -rs --arg url "$url" '.[]|select(.url==$url)|.id')
for hook in $hooks; do gh api -X DELETE "repos/$CANARY_REPO/hooks/$hook"; done
cluster=$(output Cluster)
machine=$(output Machine)
executions=$(aws stepfunctions list-executions --state-machine-arn "$machine" --query executions)
while read -r execution; do
  aws stepfunctions stop-execution --execution-arn "$execution" >/dev/null
done < <(jq -r '.[]|select(.status=="RUNNING")|.executionArn' <<<"$executions")
tasks=$(aws ecs list-tasks --cluster "$cluster" --query taskArns --output json)
while read -r task; do
  [[ -n $task ]] || continue
  aws ecs stop-task --cluster "$cluster" --task "$task" --reason 'Prototype teardown' >/dev/null
  aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
done < <(jq -r '.[]' <<<"$tasks")
runners=$(gh api --paginate "repos/$CANARY_REPO/actions/runners" --jq '.runners[]|{id,name}' | jq -rs --arg label "$STACK" --argjson runs "$executions" '
  .[] as $runner | select(any($runs[]; $runner.name == ($label + "-" + .name))) | $runner.id')
for runner in $runners; do gh api -X DELETE "repos/$CANARY_REPO/actions/runners/$runner"; done
# CloudFormation deregisters task definitions. Capture their ARNs so teardown can also delete the inactive revisions.
stacks=$(aws cloudformation list-stacks --query 'StackSummaries[].[StackName,StackId,StackStatus]' --output json)
revisions=$(mktemp)
trap 'rm -f "$revisions"' EXIT
while read -r name id state; do
  aws cloudformation describe-stack-events --stack-name "$id" \
    --query 'StackEvents[?ResourceType==`AWS::ECS::TaskDefinition`].PhysicalResourceId' --output json |
    jq -r '.[]' >>"$revisions"
  if [[ $name != "$STACK" && $state != DELETE_COMPLETE ]]; then
    aws cloudformation delete-stack --stack-name "$id"
    aws cloudformation wait stack-delete-complete --stack-name "$id"
  fi
done < <(jq -r --arg stack "$STACK" '.[]|select(.[0]==$stack or (.[0]|startswith($stack+"-job-")))|@tsv' <<<"$stacks")
aws cloudformation delete-stack --stack-name "$STACK"
aws cloudformation wait stack-delete-complete --stack-name "$STACK"
while read -r revision; do
  [[ -n $revision ]] || continue
  result=$(aws ecs delete-task-definitions --task-definitions "$revision")
  jq -e '.failures | length == 0' <<<"$result" >/dev/null || { jq '.failures' <<<"$result" >&2; exit 1; }
done < <(sort -u "$revisions")
account=$(aws sts get-caller-identity --query Account --output text)
aws s3 rm "s3://${BUCKET:-ci-runner-deploy-$account}/$STACK/" --recursive --only-show-errors
