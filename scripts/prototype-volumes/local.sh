#!/bin/bash
# PROTOTYPE. Private copies on the host are a control for the Fargate experiment.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d)
image=${IMAGE:-ghcr.io/zeroae/ci-runner:latest}
cleanup() {
  docker run --rm -v "$root:/scratch" "$image" sudo chown -R "$(id -u):$(id -g)" /scratch
  rm -rf "$root"
}
trap cleanup EXIT
for trial in baseline cold warm edit; do
  args=()
  if [[ $trial != baseline ]]; then
    mkdir "$root/$trial"
    if [[ $trial != cold ]]; then
      docker run --rm -v "$root:/scratch" "$image" sudo cp -a /scratch/cold/. "/scratch/$trial/"
    fi
    args=(-v "$root/$trial:/home/runner/_work/zstd")
  fi
  docker run --rm --cpus 2 --memory 8g -i -e TRIAL="$trial" "${args[@]}" "$image" bash -se < "$here/build.sh"
done
