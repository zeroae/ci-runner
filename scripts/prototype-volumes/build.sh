#!/bin/bash
# PROTOTYPE. Same small real C build on ephemeral storage and a new or restored disk.
set -euo pipefail
now() { date +%s%3N; }
start=$(now)
sha=f8745da6ff1ad1e7bab384bd1f9d742439278e99 # facebook/zstd v1.5.7
parent=/home/runner/_work/zstd
sudo install -d -o runner "$parent"
mkdir -p "$parent/zstd"
cd "$parent/zstd"
if ! test -d .git; then
  git init -q
  git remote add origin https://github.com/facebook/zstd.git
fi
git fetch --quiet --depth=1 origin "$sha"
git checkout -q --detach "$sha"
test "$(git rev-parse HEAD)" = "$sha"
if [[ $TRIAL == edit ]]; then
  echo 'int volume_probe_revision(void) { return 2; }' >> lib/common/zstd_common.c
fi
checked=$(now)
touch /tmp/build-start
make -C programs -j2 CFLAGS="-O1 -g" zstd >/tmp/build-log 2>&1 || { tail /tmp/build-log; exit 1; }
built=$(now)
programs/zstd -q -c README.md | programs/zstd -q -dc | cmp - README.md
output=$(programs/zstd -q -c README.md | sha256sum | cut -d' ' -f1)
mkdir -p "$parent/@saved/registry"
if [[ $TRIAL == warm || $TRIAL == edit ]]; then
  test "$(cat "$parent/@saved/registry/previous")" = "$sha"
fi
echo "$sha" > "$parent/@saved/registry/previous"
sync -f "$parent"
finished=$(now)
changed=$(find . -type f -newer /tmp/build-start -printf '%s\n' | awk '{n+=$1}END{print n+0}')
objects=$(find . -name '*.o' -newer /tmp/build-start | wc -l)
bytes=$(du -sbc "$parent/zstd" "$parent/@saved" | tail -1 | cut -f1)
printf 'VOLUME_PROOF {"trial":"%s","arch":"%s","start":%d,"checkout_ms":%d,"build_ms":%d,"flush_done":%d,"bytes":%d,"rebuilt_bytes":%d,"objects":%d,"digest":"%s"}\n' \
  "$TRIAL" "$(uname -m)" "$start" "$((checked-start))" "$((built-checked))" "$finished" "$bytes" "$changed" "$objects" "$output"
# On Fargate give the external controller a bounded window to request a snapshot.
sleep "${HOLD_SECONDS:-0}"
