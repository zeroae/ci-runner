#!/usr/bin/env bash
# Builds the patched runner from GitHub's release and our patch. Needs git,
# curl, jq, GNU tar, and Docker for the .NET SDK. A machine of either architecture
# builds a version for both, but `test` runs only on the machine's own.
#
#   build.sh release [<release>]  print which GitHub release that is, as one line of JSON:
#                                 its version, its commit and the SHA-256 of its
#                                 x64 and arm64 archives
#   build.sh version [<release>]  print the version these files make of it: <release>-<hash>
#   build.sh source [<release>]   leave the patched source in build/patched-runner/src, to edit the patch
#   build.sh test [<release>]     run GitHub's unit tests, ours among them, on the patched source
#   build.sh [build [<release>]]  build the version, and print the folder that holds it
#   build.sh outdated             whether main has newer ones of the files that decide a
#                                 version than this commit: exit status 0 yes, 3 no, and
#                                 anything else says neither
#
# <release> is a GitHub release, such as 2.339.1; without one it is GitHub's
# newest, never a pre-release. It can also be the JSON that `release` prints,
# which each published version keeps: then nothing is looked up, and the build
# fails unless the commit and the archives are still those.
#
# A version is four files, the x64 archives of the same bytes wherever they overlap:
#   task.tar.gz        GitHub's x64 archive with our listener and worker, plus handoff/
#                      (start.py, hook.js and save.js)
#   task-arm64.tar.gz  the same of GitHub's arm64 archive
#   launcher.tar.gz    only what the listener loads, under bin/, for x64
#   release.json       the GitHub release they were built from
# Everything else in the archives is GitHub's own build.
#
# Environment: GITHUB_TOKEN, optional. GitHub answers more questions an hour with one.
set -euo pipefail

# The exit status that means "no". A failure never ends with it.
NO=3

here=$(cd "$(dirname "$0")" && pwd)
out=$(dirname "$here")/build/patched-runner
src=$out/src
# Every file of ours that decides what a version holds.
ours=(listener.patch start.py hook.js save.js build.sh)
# The architectures of a task, as GitHub's archives name them.
architectures=(x64 arm64)

github() { # <path under the runner's repo>
  curl -fsSL --retry 3 --config - "https://api.github.com/repos/actions/runner/$1" \
    <<<"${GITHUB_TOKEN:+header = \"Authorization: Bearer $GITHUB_TOKEN\"}"
}

# The release's JSON, with every value checked: they go into paths and commands.
find_release() { # [<release>]
  local found=${1:-}
  if [[ $found != '{'* ]]; then
    local about name path=releases/latest
    [[ -z $found ]] || path=releases/tags/v$found
    about=$(github "$path") || { echo "GitHub didn't say what its release ${found:-latest} is" >&2; return 1; }
    name=$(jq -r '.tag_name | ltrimstr("v")' <<<"$about")
    if jq -e '.prerelease or .draft' <<<"$about" >/dev/null; then echo "GitHub's $name is not a full release" >&2; return 1; fi
    local sums lacks
    sums=$(jq -c --arg name "$name" '[$ARGS.positional[] as $arch | {key: $arch, value: (
      [.assets[] | select(.name == "actions-runner-linux-\($arch)-\($name).tar.gz") | .digest // empty | ltrimstr("sha256:")] | first)}]
      | from_entries' --args "${architectures[@]}" <<<"$about")
    lacks=$(jq -r '[to_entries[] | select(.value == null) | .key] | join(" and no ")' <<<"$sums")
    [[ -z $lacks ]] || { echo "GitHub's $name has no $lacks archive with a checksum" >&2; return 1; }
    found=$(github "commits/v$name" | jq -c --arg name "$name" --argjson sums "$sums" '{release: $name, commit: .sha, sha256: $sums}') \
      || { echo "GitHub didn't say what the commit of $name is" >&2; return 1; }
  fi
  if jq -e '.sha256 | type == "string"' <<<"$found" >/dev/null 2>&1; then
    echo "this record is from before versions had an arm64 archive. To build its version again, check out the commit that made it: $found" >&2; return 1
  fi
  jq -ce '{release, commit, sha256: {x64: .sha256.x64, arm64: .sha256.arm64}} | select(
    (.release | test("^[0-9]+\\.[0-9]+\\.[0-9]+$")) and (.commit | test("^[0-9a-f]{40}$")) and all(.sha256[]; test("^[0-9a-f]{64}$")))' <<<"$found" \
    || { echo "a release needs a version, a commit and the SHA-256 of its x64 and arm64 archives, not: $found" >&2; return 1; }
}

source_tree() {
  rm -rf "$src"
  mkdir -p "$out"
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "v$RUNNER_VERSION" https://github.com/actions/runner.git "$src"
  local commit; commit=$(git -C "$src" rev-parse HEAD)
  [[ $commit == "$RUNNER_COMMIT" ]] || { echo "v$RUNNER_VERSION is now $commit, not $RUNNER_COMMIT" >&2; exit 1; }
  git -C "$src" apply "$here/listener.patch" || { echo "the patch does not apply to $RUNNER_VERSION" >&2; exit 1; }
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

# GitHub's archive for an architecture, once its checksum is right.
fetch() { # <architecture>
  local tgz=$out/actions-runner-linux-$1-$RUNNER_VERSION.tar.gz
  [[ -e $tgz ]] || curl -fsSL --retry 3 -o "$tgz" \
    "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/${tgz##*/}"
  sha256sum --quiet -c <<<"$(jq -r --arg arch "$1" '.sha256[$arch]' <<<"$release")  $tgz" >&2 || { rm -f "$tgz"; return 1; }
}

# What a task runs: GitHub's archive with our listener, worker and handoff/.
task_tree() { # <architecture> <directory>
  # Emptied, so that a listener is never the one built for the other architecture.
  rm -rf "$2" "$src/_layout"
  # GitHub's own build target, so our listener asks for the assembly versions
  # that GitHub's archive holds.
  sdk dotnet msbuild dir.proj -t:Build -p:BUILDCONFIG=Release -p:PackageRuntime="linux-$1" -p:RunnerVersion="$RUNNER_VERSION" >&2
  mkdir -p "$2"
  tar -xzf "$out/actions-runner-linux-$1-$RUNNER_VERSION.tar.gz" -C "$2"
  cp "$src/_layout/bin/Runner."{Listener,Worker}.dll "$2/bin/"
  install -D -m 0755 -t "$2/handoff" "$here/start.py"
  install -m 0644 -t "$2/handoff" "$here/hook.js" "$here/save.js"
}

build() {
  local arch task=$out/task launcher=$out/launcher
  for arch in "${architectures[@]}"; do fetch "$arch"; done
  for arch in "${architectures[@]}"; do task_tree "$arch" "$task-$arch"; done

  rm -rf "$launcher" "${out:?}/$version"
  mkdir -p "$launcher/bin" "$out/$version"
  # The listener's own list of what it loads, all of it in bin/. A Lambda is x64.
  jq -r '.targets[][] | (.runtime // {}), (.native // {}) | keys[] | split("/")[-1]' "$task-x64/bin/Runner.Listener.deps.json" \
    | grep -vxE 'createdump|libmscordaccore\.so|libmscordbi\.so' \
    | (cat; printf 'Runner.Listener%s\n' '' .deps.json .runtimeconfig.json) | sort -u \
    | (cd "$task-x64/bin" && xargs cp -t "$launcher/bin")

  # The names of the x64 ones are those that every launcher knows.
  archive "$out/$version/task.tar.gz" "$task-x64"
  archive "$out/$version/task-arm64.tar.gz" "$task-arm64"
  archive "$out/$version/launcher.tar.gz" "$launcher"
  echo "$release" > "$out/$version/release.json"
  rm -rf "$task-x64" "$task-arm64" "$launcher"
  (cd "$out/$version" && ls -l ./*.tar.gz >&2)
  echo "$out/$version"
}

# Compares only those files: anything else that reached main changes no version.
outdated() {
  git -C "$here" fetch --quiet origin main
  local differ=0
  git -C "$here" diff --quiet HEAD FETCH_HEAD -- "${ours[@]}" || differ=$?
  case $differ in
    0) echo "main has the same files"; exit "$NO" ;;
    1) echo "main has newer files" ;;
    *) exit 1 ;;
  esac
}

command=${1:-build}
case $command in
  outdated) outdated; exit ;;
  release|version|source|test|build) ;;
  *) echo "usage: build.sh [release|version|source|test|build] [<release>] | outdated" >&2; exit 2 ;;
esac
release=$(find_release "${2:-}")
RUNNER_VERSION=$(jq -r .release <<<"$release")
RUNNER_COMMIT=$(jq -r .commit <<<"$release")
# The hash covers nothing of GitHub's: two versions with the same one differ only
# by the release.
hash=$(cd "$here" && sha256sum "${ours[@]}" | sha256sum | cut -c1-12)
version=$RUNNER_VERSION-$hash

case $command in
  release) echo "$release" ;;
  version) echo "$version" ;;
  source) source_tree; echo "$src" ;;
  test) source_tree; sdk ./dev.sh layout; sdk ./dev.sh test ;;
  build) source_tree; build ;;
esac
