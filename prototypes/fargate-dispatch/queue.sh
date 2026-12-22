#!/usr/bin/env bash
# Queue only the specified disposable canary fixture from a fresh orphan branch.
set -euo pipefail
: "${CANARY_REPO:?}" "${STACK:?}"
mode=${1:?provide mixed, success, handoff, short, long, lease or cancel}
key=service
case $mode in
  mixed|success|handoff) flavors='[stable, mainline]' ;;
  short) flavors='[stable]' ;;
  long|cancel) flavors='[mainline]' ;;
  lease) flavors='[mainline]'; key=lease ;;
  *) exit 2 ;;
esac
branch="${STACK}-$(date -u +%Y%m%d%H%M%S)-$mode"
root=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git -C "$tmp" init -qb "$branch"
mkdir -p "$tmp/.github/workflows"
sed -e "s/PROBE_LABEL/$STACK/g" -e "s/MATRIX_VALUES/$flavors/" \
  -e "s/SERVICE_KEY/$key/g" \
  -e 's/ACTION_SHA/ed597411d8f924073f98dfc5c65a23a2325f34cd/' \
  "$root/canary.yml" >"$tmp/.github/workflows/probe.yml"
git -C "$tmp" add .github/workflows/probe.yml
git -C "$tmp" commit -qm 'Prove service dispatch and task-local host-job steps'
git -C "$tmp" push -q "https://github.com/$CANARY_REPO.git" "HEAD:refs/heads/$branch"
echo "$branch"
