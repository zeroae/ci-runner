#!/bin/bash
# PROTOTYPE. Private Docker container. Take one assignment with the real
# patched listener, then hand it to the real worker in a fresh runner root.
set -euo pipefail
umask 077
mkdir /tmp/accept /tmp/held
cd /tmp/accept
tar -xzf /task.tgz ./bin
read -r jit
CI_HANDOFF_DIR=/tmp/held bin/Runner.Listener run --jitconfig "$jit" >/tmp/accept.log 2>&1 &
listener=$!
unset jit
until test -f /tmp/held/ready; do kill -0 "$listener"; sleep .2; done
echo accepted
cd /home/runner
tar -xzf /task.tgz
cp /tmp/accept/.runner /tmp/accept/.credentials* .
cp /tmp/held/job .assigned-job
# No image is pulled. The existing container hook compares the worker's
# evaluated service with the patched listener's report, including volumes.
SERVICE_LAYOUT=$(jq -ce 'select(.error == null and .services[0].image == "zeroae/volume:v1") |
  [.services[] | .env = ((.env // {}) | keys)]' /tmp/held/services)
export SERVICE_LAYOUT
export ACTIONS_RUNNER_CONTAINER_HOOKS="$PWD/handoff/hook.js"
export ACTIONS_RUNNER_HOOK_JOB_STARTED=/probe/setup.sh
export ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/probe/save.sh
touch /tmp/held/release
sleep 1
CI_RESUME_JOB=1 bin/Runner.Listener run >/tmp/worker.log 2>&1 &
worker=$!
until test -e /tmp/setup.json || ! kill -0 "$worker" 2>/dev/null; do sleep .2; done
touch /tmp/held/done
wait "$worker"
wait "$listener"
