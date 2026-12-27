#!/usr/bin/env bash
# Builds the patched runner from GitHub's release and our patch. Needs git,
# curl, jq, GNU tar, and Docker for the .NET SDK (any architecture: the
# result is always linux-x64).
#
#   build.sh release [<release>]  print which GitHub release that is, as one line of JSON:
#                                 its version, its commit and its x64 archive's SHA-256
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
# fails unless the commit and the archive are still those.
#
# A version is three files, the archives of the same bytes wherever they overlap:
#   task.tar.gz      GitHub's archive with our Runner.Listener.dll, plus handoff/
#                    (start.py and hook.js)
#   launcher.tar.gz  only what the listener loads, under bin/
#   release.json     the GitHub release it was built from
# Everything in the archives but our listener and handoff/ is GitHub's own build.
#
# Environment: GITHUB_TOKEN, optional. GitHub answers more questions an hour with one.
set -euo pipefail

# The exit status that means "no". A failure never ends with it.
NO=3

here=$(cd "$(dirname "$0")" && pwd)
out=$(dirname "$here")/build/patched-runner
src=$out/src
# Every file of ours that decides what a version holds.
ours=(listener.patch start.py hook.js build.sh)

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
    found=$(github "commits/v$name" | jq -c --arg name "$name" --argjson about "$about" '{
      release: $name,
      commit: .sha,
      sha256: ($about.assets[] | select(.name == "actions-runner-linux-x64-\($name).tar.gz") | .digest // "" | ltrimstr("sha256:"))
    }') || { echo "GitHub didn't say what the commit of $name is" >&2; return 1; }
  fi
  jq -ce '{release, commit, sha256} | select(
    (.release | test("^[0-9]+\\.[0-9]+\\.[0-9]+$")) and (.commit | test("^[0-9a-f]{40}$")) and (.sha256 | test("^[0-9a-f]{64}$")))' <<<"$found" \
    || { echo "a release needs a version, a commit and the SHA-256 of its x64 archive, not: $found" >&2; return 1; }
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
  install -m 0644 -t "$task/handoff" "$here/hook.js"

  # The listener's own list of what it loads, all of it in bin/.
  jq -r '.targets[][] | (.runtime // {}), (.native // {}) | keys[] | split("/")[-1]' "$task/bin/Runner.Listener.deps.json" \
    | grep -vxE 'createdump|libmscordaccore\.so|libmscordbi\.so' \
    | (cat; printf 'Runner.Listener%s\n' '' .deps.json .runtimeconfig.json) | sort -u \
    | (cd "$task/bin" && xargs cp -t "$launcher/bin")

  archive "$out/$version/task.tar.gz" "$task"
  archive "$out/$version/launcher.tar.gz" "$launcher"
  echo "$release" > "$out/$version/release.json"
  rm -rf "$task" "$launcher"
  (cd "$out/$version" && ls -l launcher.tar.gz task.tar.gz >&2)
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
RUNNER_X64_SHA256=$(jq -r .sha256 <<<"$release")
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
