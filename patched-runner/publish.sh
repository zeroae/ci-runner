#!/usr/bin/env bash
# Publishes the patched runner, and says which published version is live and
# which is the candidate. No command here deploys the stack.
#
#   publish.sh publish [<folder>]  build the version, or take the folder build.sh made,
#                                  then upload it. Nobody uses it yet
#   publish.sh publish --update <folder>
#                                  the same, but as the weekly update: it replaces an
#                                  upload that stopped halfway, and a version that is
#                                  already published is done
#   publish.sh candidate <version> have the canary repo's service jobs try a published version
#   publish.sh clear-candidate     have them use the live version again
#   publish.sh live <version>      make a published version live. Going back refuses the one
#                                  it leaves: to an older GitHub release or, of the same
#                                  release, to a version published earlier or live before.
#                                  The first move forward after that refuses nothing; a
#                                  second one can refuse the version it leaves
#   publish.sh live --update <version>
#                                  the same, but as the weekly update and not a person:
#                                  never a refused version
#   publish.sh list                the published versions, newest last, and the refused ones
#   publish.sh refused <version>   whether a version is refused
#   publish.sh record              each time a version went live, newest last
#   publish.sh clean               remove the versions older than 90 days, but never the live
#                                  one, the one live before it, or the candidate
#
# Exit status: 0 done, or yes; 3 no (not refused, or refused to the update); anything
# else is a failure, and says neither. A live or a clean that failed can be run again.
# A live that moved the pointer and only missed the record's entry is done, and warns.
#
# In the stack's RunnerBucketName bucket:
#   versions/<version>/launcher.tar.gz   what the launcher needs
#   versions/<version>/task.tar.gz       what the job's task needs, on x64
#   versions/<version>/task-arm64.tar.gz the same on arm64. Older versions have none, and
#                                        are published all the same
#   versions/<version>/release.json      the GitHub release it was built from
#   live                                 the live version's name, and a newline
#   candidate                            the same for the version under test, if there is one
#   refused/<version>                    empty: someone rolled back from this version
#   record/<number>                      one entry per time a version went live
# launcher.tar.gz goes up last, so a version that has it is whole.
#
# Overrides: STACK PROFILE REGION RUNNER_BUCKET (BUCKET is the Makefile's deploy bucket)
#            RELEASE (the GitHub release to build, not the newest: build.sh says how)
#            NOW (the clock clean goes by, for the tests)
set -euo pipefail

# The exit status that means "no". Nothing else ends with it, so a script can
# tell a "no" from a question that couldn't be answered.
NO=3

STACK=${STACK:-ci-runner}
PROFILE=${PROFILE-zeroae-code/ZAEPowerUserAccess}
REGION=${REGION:-us-east-1}
here=$(cd "$(dirname "$0")" && pwd)
aws=(aws ${PROFILE:+--profile "$PROFILE"} --region "$REGION")
bucket=${RUNNER_BUCKET:-$("${aws[@]}" cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='RunnerBucketName'].OutputValue" --output text)}
[[ -n $bucket ]] || { echo "the stack $STACK has no RunnerBucketName output: deploy it first" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The version's files that are published, by name.
published() {
  "${aws[@]}" s3api list-objects-v2 --bucket "$bucket" --prefix "versions/$1/" --query 'Contents[].Key' --output text \
    | tr '\t' '\n' | sed -n "s|^versions/$1/||p"
}

usage() {
  echo "usage: publish.sh publish [[--update] <folder>] | candidate <version> | clear-candidate | live [--update] <version> | list | refused <version> | record | clean" >&2; exit 2
}

is_name() { [[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{12}$ ]]; }

check_name() {
  is_name "$1" || { echo "'$1' is no version; publish.sh list shows them" >&2; exit 1; }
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

# For the update, which nobody may be there to help. Two updates never overlap,
# so half a version is what an earlier one left, and nobody uses it.
make_way() {
  check_name "$1"
  local files; files=$(published "$1")
  if grep -qx launcher.tar.gz <<<"$files"; then echo "$1 is already published"; exit 0; fi
  if [[ -n $files ]]; then
    "${aws[@]}" s3 rm --only-show-errors --recursive "s3://$bucket/versions/$1/"
    echo "removed an upload of $1 that stopped halfway"
  fi
}

# S3 refuses the write if the key exists, whoever wrote it since the check above.
upload() {
  "${aws[@]}" s3api put-object --bucket "$bucket" --key "versions/$1/$2" --body "$3/$2" --if-none-match '*' >/dev/null
  echo "uploaded versions/$1/$2"
}

# Everything in the bucket, as "<when> <key>" lines, oldest first. What isn't in
# a listing that worked isn't there; a failed read says nothing of the sort.
look() {
  objects=$("${aws[@]}" s3api list-objects-v2 --bucket "$bucket" --query 'Contents[].[LastModified, Key]' --output text | sort)
}
since() { awk -F'\t' -v key="$1" '$2 == key { print $1 }' <<<"$objects"; }
has() { [[ -n $(since "$1") ]]; }
must_be_published() {
  has "versions/$1/launcher.tar.gz" || { echo "$1 is not published; publish.sh list shows what is" >&2; exit 1; }
}

# The live pointer: the version it names, its ETag, and its metadata, which
# holds what the record's entry for it says.
read_live() {
  now='' etag='' live_at='' live_by='' live_replaced=''
  has live || return 0
  local about
  about=$("${aws[@]}" s3api get-object --bucket "$bucket" --key live "$tmp/live" \
    --query '[ETag, LastModified, Metadata.by, Metadata.replaced]' --output text)
  IFS=$'\t' read -r etag live_at live_by live_replaced <<<"$about"
  live_at=$(date -u -d "$live_at" +%FT%TZ)
  now=$(<"$tmp/live")
}

# The record's last entry: its number, its version and the version it replaced.
read_last() {
  last=$(sed -n 's|^.*\trecord/\([0-9]\{6\}\)$|\1|p' <<<"$objects" | sort | tail -n 1)
  last_version='' last_replaced=''
  [[ -n $last ]] || return 0
  "${aws[@]}" s3 cp --only-show-errors "s3://$bucket/record/$last" "$tmp/last"
  last_version=$(jq -er .version "$tmp/last")
  last_replaced=$(jq -r .replaced "$tmp/last")
}

# S3 refuses the write if the entry exists, so none is ever changed. Its status
# says whether the entry is there, and the caller what that means.
record() { # <version> <replaced> <when> <person|update>
  last=$(printf %06d $((10#${last:-0} + 1)))
  jq -n --arg version "$1" --arg replaced "$2" --arg at "$3" --arg by "$4" '$ARGS.named' > "$tmp/entry" \
    && "${aws[@]}" s3api put-object --bucket "$bucket" --key "record/$last" --body "$tmp/entry" \
      --content-type application/json --if-none-match '*' >/dev/null
}

# Adds the entry the record misses, when the last command stopped between the
# pointer and the record, or something else wrote the pointer. A pointer from
# before there was a record gets none: the first entry names it as replaced.
mend_record() {
  if ! is_name "$now" || [[ $now == "$last_version" ]]; then return 0; fi
  local entry=("$now" "$live_replaced" "$live_at" "$live_by")
  if [[ $live_by == None ]]; then
    [[ -n $last ]] || return 0
    entry=("$now" "$last_version" "$live_at" person)
  fi
  record "${entry[@]}" || { echo "the record misses $now, which is live, and could not be mended: nothing else was changed" >&2; exit 1; }
  last_version=${entry[0]} last_replaced=${entry[1]}
}

# Whether going from the live version to this one is going back, as `back`. The
# dates of publication can't say it alone: a version whose proof failed can go live
# after one that was published later. Nor can having been live before: after a
# rollback, the way forward leads to such versions too.
read_back() { # <version>
  back=''
  is_name "$now" || return 0
  local from=${now%-*} to=${1%-*} left='' were_live
  # The version that the last move left, if that move was a rollback.
  if has "refused/$last_replaced"; then left=$last_replaced; fi
  if [[ $from != "$to" ]]; then
    if printf '%s\n' "$to" "$from" | sort -VC; then back=yes; fi
  # Undoing that rollback.
  elif [[ $1 == "$left" ]]; then return 0
  elif [[ $(since "versions/$1/launcher.tar.gz") < $(since "versions/$now/launcher.tar.gz") ]]; then back=yes
  elif [[ -n $last && -z $left ]] && ! has "refused/$1"; then
    "${aws[@]}" s3 cp --only-show-errors --recursive "s3://$bucket/record/" "$tmp/record"
    # The version live before there was a record is only named as replaced.
    were_live=$(jq -r '.version, .replaced' "$tmp"/record/*)
    if grep -qxF "$1" <<<"$were_live"; then back=yes; fi
  fi
}

live() { # <version> <person|update>
  check_name "$1"
  # The pointer is read before the marks: a rollback writes its mark first, so
  # an update that misses the mark also finds the pointer changed, and stops.
  look
  read_live
  look
  must_be_published "$1"
  if [[ $2 == update ]] && has "refused/$1"; then
    echo "$1 is refused: someone rolled back from it. To accept it again: publish.sh live $1" >&2; exit "$NO"
  fi
  read_last
  mend_record
  if [[ $now != "$1" ]]; then
    back=''
    if [[ $2 == person ]]; then read_back "$1"; fi
    if [[ -n $back ]]; then
      "${aws[@]}" s3api put-object --bucket "$bucket" --key "refused/$now" >/dev/null
      echo "refused: $now"
    fi
    echo "$1" > "$tmp/pointer"
    # Only the pointer that was read is replaced, never one set since.
    local unchanged=(--if-none-match '*'); [[ -z $etag ]] || unchanged=(--if-match "$etag")
    local replaced=none; if is_name "$now"; then replaced=$now; fi
    "${aws[@]}" s3api put-object --bucket "$bucket" --key live --body "$tmp/pointer" --content-type text/plain \
      --metadata "by=$2,replaced=$replaced" "${unchanged[@]}" >/dev/null \
      || { echo "$1 was not made live. If the live version changed meanwhile, see publish.sh list, then run this again" >&2; exit 1; }
    # The version is live, so this is no failure. The pointer's metadata keeps what
    # the entry says, and clean removes nothing until it is there.
    record "$1" "$replaced" "$(date -u +%FT%TZ)" "$2" \
      || echo "warning: $1 is live, but the record misses it. The next publish.sh live adds it; to add it now: publish.sh live $1" >&2
  fi
  if has "refused/$1"; then
    "${aws[@]}" s3api delete-object --bucket "$bucket" --key "refused/$1" >/dev/null
    echo "accepted again: $1"
  fi
  echo "live: $1"
}

# The version under test, or nothing when there is none.
read_candidate() {
  if has candidate; then "${aws[@]}" s3 cp --only-show-errors "s3://$bucket/candidate" -; fi
}

candidate() {
  check_name "$1"
  look
  must_be_published "$1"
  echo "$1" > "$tmp/pointer"
  "${aws[@]}" s3api put-object --bucket "$bucket" --key candidate --body "$tmp/pointer" --content-type text/plain >/dev/null
  echo "candidate: $1"
}

clean() {
  # Until all that must stay is known, any way out of here says so.
  trap 'rm -rf "$tmp"; echo "nothing was removed" >&2' EXIT
  look
  read_live
  is_name "$now" || { echo "the live pointer names no version" >&2; exit 1; }
  read_last
  # From the record, not from the dates of publication: after a rollback, the
  # version before the live one is the newer of the two.
  [[ $last_version == "$now" ]] \
    || { echo "the record does not end with $now, which is live, so the version before it is unknown" >&2; exit 1; }
  local candidate; candidate=$(read_candidate)
  if has candidate && ! is_name "$candidate"; then echo "the candidate pointer names no version" >&2; exit 1; fi
  local before versions v at
  before=$(date -u -d "@$(($(date -d "${NOW:-now}" +%s) - 90 * 86400))" +%FT%T)
  # A version is as old as its newest file, also when its upload stopped halfway.
  versions=$(awk -F'[\t/]' '$2 == "versions" { at[$3] = $1 } END { for (v in at) print v, at[v] }' <<<"$objects" | sort)
  trap 'rm -rf "$tmp"' EXIT

  while read -r v at; do
    if ! is_name "$v" || [[ $v == "$now" || $v == "$last_replaced" || $v == "$candidate" || ! $at < $before ]]; then continue; fi
    # The file that says a version is whole goes first, so that a removal that
    # stops halfway leaves no version that looks whole.
    "${aws[@]}" s3api delete-object --bucket "$bucket" --key "versions/$v/launcher.tar.gz" >/dev/null
    "${aws[@]}" s3 rm --only-show-errors --recursive "s3://$bucket/versions/$v/"
    echo "removed $v"
  done <<<"$versions"
}

case ${1:-} in
  publish)
    if [[ ${2:-} == --update && -n ${3:-} ]]; then
      dir=$3 version=$(basename "$3")
      make_way "$version"
    elif [[ ${2:-} == --update ]]; then usage
    elif [[ -n ${2:-} ]]; then
      dir=$2 version=$(basename "$2")
      refuse_published "$version"
    else
      # Looked up once: GitHub's newest release could change before the build.
      release=$("$here/build.sh" release "${RELEASE:-}")
      version=$("$here/build.sh" version "$release")
      refuse_published "$version"
      dir=$("$here/build.sh" build "$release")
    fi
    upload "$version" release.json "$dir"
    upload "$version" task.tar.gz "$dir"
    upload "$version" task-arm64.tar.gz "$dir"
    upload "$version" launcher.tar.gz "$dir"
    echo "published: $version" ;;
  candidate) candidate "${2:-}" ;;
  # S3 takes it for done if there is none.
  clear-candidate)
    "${aws[@]}" s3api delete-object --bucket "$bucket" --key candidate >/dev/null
    echo "no candidate" ;;
  live)
    if [[ ${2:-} == --update ]]; then live "${3:-}" update; else live "${2:-}" person; fi ;;
  refused)
    check_name "${2:-}"
    look
    has "refused/$2" || { echo "$2 is not refused"; exit "$NO"; }
    echo "$2 is refused" ;;
  record)
    look
    if grep -q $'\trecord/' <<<"$objects"; then
      "${aws[@]}" s3 cp --only-show-errors --recursive "s3://$bucket/record/" "$tmp/record"
      # Our own files are the same when both versions end in the same hash.
      jq -r 'def files: split("-")[1];
        (if .by == "person" or (.version | files) != (.replaced | files) then "yes" else "no" end) as $helped
        | "\(.at) \(.version) replaced=\(.replaced) by=\(.by) helped=\($helped)"' "$tmp"/record/*
    fi ;;
  list)
    look
    read_live
    next=$(read_candidate)
    sed -n 's|^\(.*\)\tversions/\(.*\)/launcher\.tar\.gz$|\2 \1|p' <<<"$objects" \
      | while read -r v at; do
        echo "$v $at$([[ $v == "$now" ]] && echo ' live')$([[ $v == "$next" ]] && echo ' candidate')$(has "refused/$v" && echo ' refused')"
      done
    # A mark outlasts its version.
    sed -n 's|^.*\trefused/||p' <<<"$objects" | while read -r v; do
      has "versions/$v/launcher.tar.gz" || echo "$v removed refused"
    done ;;
  clean) clean ;;
  *) usage ;;
esac
