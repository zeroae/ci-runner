#!/usr/bin/env bash
# Builds the patched runner from GitHub's release and our patch. Needs git,
# curl, jq, GNU tar, and Docker for the .NET SDK (any architecture: the
# result is always linux-x64).
#
#   build.sh version   print the version these files make: <release>-<hash>
#   build.sh test      run GitHub's unit tests, ours among them, on the patched source
#   build.sh           build the version, and print the folder that holds it
#   build.sh source    leave the patched source in build/patched-runner/src, to edit the patch
#
# A version is two files, of the same bytes wherever they overlap:
#   task.tar.gz      GitHub's archive with our Runner.Listener.dll, plus handoff/
#                    (start.py, volumes.py and hook.js)
#   launcher.tar.gz  only what the listener loads, under bin/
# Everything in them but our listener and handoff/ is GitHub's own build.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
out=$(dirname "$here")/build/patched-runner
# shellcheck source=release.env
. "$here/release.env"
# The hash covers every file that decides what a version holds.
hash=$(cd "$here" && sha256sum release.env listener.patch start.py volumes.py hook.js build.sh | sha256sum | cut -c1-12)
version=$RUNNER_VERSION-$hash
src=$out/src

source_tree() {
  rm -rf "$src"
  mkdir -p "$out"
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "v$RUNNER_VERSION" https://github.com/actions/runner.git "$src"
  local commit; commit=$(git -C "$src" rev-parse HEAD)
  [[ $commit == "$RUNNER_COMMIT" ]] || { echo "v$RUNNER_VERSION is $commit, not the $RUNNER_COMMIT of release.env" >&2; exit 1; }
  git -C "$src" apply "$here/listener.patch"
}

# Runs a command in src/ with the .NET SDK the release names. The files it
# leaves are root's inside the container, so they are handed back at the end.
sdk() {
  local image; image=mcr.microsoft.com/dotnet/sdk:$(jq -r .sdk.version "$src/src/global.json")
  docker run --rm -e DOTNET_CLI_TELEMETRY_OPTOUT=1 -e DOTNET_NOLOGO=1 -e OWNER="$(id -u):$(id -g)" \
    -v "$src:/runner" -w /runner/src "$image" bash -ec '
      trap "chown -R $OWNER /runner" EXIT
      git config --global --add safe.directory /runner
      "$@"' sdk "$@"
}

# The same archive bytes for the same files, whenever and wherever it is made.
archive() { # <file.tar.gz> <directory>
  tar --format=ustar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --mode=u+rwX,go+rX,go-w -C "$2" -cf - . | gzip -9n > "$1"
}

build() {
  local tgz=$out/actions-runner-linux-x64-$RUNNER_VERSION.tar.gz task=$out/task launcher=$out/launcher
  [[ -e $tgz ]] || curl -fsSL --retry 3 -o "$tgz" \
    "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/${tgz##*/}"
  sha256sum --quiet -c <<<"$RUNNER_X64_SHA256  $tgz" || { rm -f "$tgz"; exit 1; }

  # GitHub's own build target, so our listener asks for the assembly versions
  # that GitHub's archive holds.
  sdk dotnet msbuild dir.proj -t:Build -p:BUILDCONFIG=Release -p:PackageRuntime=linux-x64 -p:RunnerVersion="$RUNNER_VERSION" >&2

  rm -rf "$task" "$launcher" "${out:?}/$version"
  mkdir -p "$task" "$launcher/bin" "$out/$version"
  tar -xzf "$tgz" -C "$task"
  cp "$src/_layout/bin/Runner.Listener.dll" "$task/bin/"
  install -D -m 0755 -t "$task/handoff" "$here/start.py"
  install -m 0644 -t "$task/handoff" "$here/hook.js" "$here/volumes.py"

  # The listener's own list of what it loads, all of it in bin/.
  jq -r '.targets[][] | (.runtime // {}), (.native // {}) | keys[] | split("/")[-1]' "$task/bin/Runner.Listener.deps.json" \
    | grep -vxE 'createdump|libmscordaccore\.so|libmscordbi\.so' \
    | (cat; printf 'Runner.Listener%s\n' '' .deps.json .runtimeconfig.json) | sort -u \
    | (cd "$task/bin" && xargs cp -t "$launcher/bin")

  archive "$out/$version/task.tar.gz" "$task"
  archive "$out/$version/launcher.tar.gz" "$launcher"
  rm -rf "$task" "$launcher"
  (cd "$out/$version" && ls -l launcher.tar.gz task.tar.gz >&2)
  echo "$out/$version"
}

case ${1:-build} in
  version) echo "$version" ;;
  source) source_tree; echo "$src" ;;
  test) source_tree; sdk ./dev.sh layout; sdk ./dev.sh test ;;
  build) source_tree; build ;;
  *) echo "usage: build.sh [version|source|test|build]" >&2; exit 2 ;;
esac
