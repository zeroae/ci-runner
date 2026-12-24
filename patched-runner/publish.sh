#!/usr/bin/env bash
# Publishes the patched runner, and says which published version is live. No
# command here deploys the stack.
#
#   publish.sh publish [<folder>]  build the version, or take the folder build.sh made,
#                                  then upload it and make it live
#   publish.sh live <version>      make a published version live again (a rollback)
#   publish.sh list                the published versions, newest last
#
# In the stack's RunnerBucketName bucket:
#   versions/<version>/launcher.tar.gz   what the launcher needs
#   versions/<version>/task.tar.gz       what the job's task needs
#   live                                 the live version's name, and a newline
# launcher.tar.gz goes up last, so a version that has it is whole.
#
# Overrides: STACK PROFILE REGION RUNNER_BUCKET (BUCKET is the Makefile's deploy bucket)
set -euo pipefail

STACK=${STACK:-ci-runner}
PROFILE=${PROFILE-zeroae-code/ZAEPowerUserAccess}
REGION=${REGION:-us-east-1}
here=$(cd "$(dirname "$0")" && pwd)
aws=(aws ${PROFILE:+--profile "$PROFILE"} --region "$REGION")
bucket=${RUNNER_BUCKET:-$("${aws[@]}" cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='RunnerBucketName'].OutputValue" --output text)}
[[ -n $bucket ]] || { echo "the stack $STACK has no RunnerBucketName output: deploy it first" >&2; exit 1; }

# The version's files that are published, by name.
published() {
  "${aws[@]}" s3api list-objects-v2 --bucket "$bucket" --prefix "versions/$1/" --query 'Contents[].Key' --output text \
    | tr '\t' '\n' | sed -n "s|^versions/$1/||p"
}

check_name() {
  [[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{12}$ ]] || { echo "'$1' is no version; publish.sh list shows them" >&2; exit 1; }
}

refuse_published() {
  check_name "$1"
  local files; files=$(published "$1")
  if grep -qx launcher.tar.gz <<<"$files"; then
    echo "$1 is already published, and is never overwritten. To make it live: publish.sh live $1" >&2; exit 1
  elif [[ -n $files ]]; then
    echo "an upload of $1 stopped halfway. Remove it, then publish again: ${aws[*]} s3 rm --recursive s3://$bucket/versions/$1/" >&2; exit 1
  fi
}

# S3 refuses the write if the key exists, whoever wrote it since the check above.
upload() {
  "${aws[@]}" s3api put-object --bucket "$bucket" --key "versions/$1/$2" --body "$3/$2" --if-none-match '*' >/dev/null
  echo "uploaded versions/$1/$2"
}

live() {
  check_name "$1"
  published "$1" | grep -qx launcher.tar.gz || { echo "$1 is not published; publish.sh list shows what is" >&2; exit 1; }
  local pointer; pointer=$(mktemp)
  echo "$1" > "$pointer"
  "${aws[@]}" s3api put-object --bucket "$bucket" --key live --body "$pointer" --content-type text/plain >/dev/null
  rm -f "$pointer"
  echo "live: $1"
}

case ${1:-} in
  publish)
    if [[ -n ${2:-} ]]; then
      dir=$2 version=$(basename "$2")
      refuse_published "$version"
    else
      version=$("$here/build.sh" version)
      refuse_published "$version"
      dir=$("$here/build.sh" build)
    fi
    upload "$version" task.tar.gz "$dir"
    upload "$version" launcher.tar.gz "$dir"
    live "$version" ;;
  live) live "${2:-}" ;;
  list)
    # One listing for both, so that a bucket with no pointer yet is no error.
    objects=$("${aws[@]}" s3api list-objects-v2 --bucket "$bucket" --query 'Contents[].[LastModified, Key]' --output text | sort)
    now=
    if grep -q $'\tlive$' <<<"$objects"; then now=$("${aws[@]}" s3 cp --only-show-errors "s3://$bucket/live" -); fi
    sed -n 's|^\(.*\)\tversions/\(.*\)/launcher\.tar\.gz$|\2 \1|p' <<<"$objects" \
      | while read -r v at; do
        echo "$v $at$([[ $v == "$now" ]] && echo ' live')"
      done ;;
  *) echo "usage: publish.sh publish [<folder>] | live <version> | list" >&2; exit 2 ;;
esac
