#!/usr/bin/env bash
# Build in a scratch checkout of the exact upstream runner used by the image.
set -euo pipefail
: "${1:?path for output tar.gz}"
out=$(realpath -m "$1")
here=$(cd "$(dirname "$0")" && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
git clone --quiet --depth 1 --branch v2.338.2 https://github.com/actions/runner.git "$scratch/runner"
expected=d1eb12d4b115c301201de27d667284e1a80f2ab5
[[ $(git -C "$scratch/runner" rev-parse HEAD) == "$expected" ]]
git -C "$scratch/runner" apply "$here/listener.patch" "$here/worker.patch"
docker run --rm -v "$scratch/runner:/build" -w /build/src mcr.microsoft.com/dotnet/sdk:8.0.427 bash -ec '
  trap "chown -R $(stat -c %u:%g /build) /build" EXIT
  git config --global --add safe.directory /build
  dotnet msbuild dir.proj -t:GenerateConstant -p:PackageRuntime=linux-x64 -p:RunnerVersion=2.338.2
  for target in Runner.Listener Runner.Worker; do
    dotnet build "$target/$target.csproj" -c Release -p:Version=2.338.2 -p:PackageRuntime=linux-x64 -p:RuntimeIdentifiers=linux-x64 -p:WarningsNotAsErrors=NU1903 -r linux-x64
  done'
tar czf "$out" -C "$scratch/runner/src/Runner.Listener/bin/Release/net8.0/linux-x64" Runner.Listener.dll \
  -C "$scratch/runner/src/Runner.Worker/bin/Release/net8.0/linux-x64" Runner.Worker.dll Runner.Common.dll \
  -C "$here" hook.js dispatch.py executor.py listener.sh
