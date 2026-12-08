#!/usr/bin/env bash
set -euo pipefail
# Keep all dispatcher secrets off the shared workspace and out of step environments.
umask 077
printf '%s' "$DISPATCH_KEY" > /tmp/dispatch-key
unset DISPATCH_KEY
token=$REGISTRATION_TOKEN
unset REGISTRATION_TOKEN
cp /opt/ci-probe/Runner.Worker.dll /home/runner/bin/Runner.Worker.dll
./config.sh --unattended --url "https://github.com/$CANARY_REPO" --token "$token" \
  --name "$RUNNER_LABEL" --labels "$RUNNER_LABEL" --work _work --disableupdate
unset token
umask 022
exec ./run.sh
