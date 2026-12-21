#!/usr/bin/env bash
set -euo pipefail
# Only the listener task receives the provisioning and registration secrets.
umask 077
printf '%s' "$DISPATCH_KEY" > /tmp/dispatch-key
unset DISPATCH_KEY
token=$REGISTRATION_TOKEN
unset REGISTRATION_TOKEN
cp /opt/ci-probe/Runner.Listener.dll /home/runner/bin/Runner.Listener.dll
./config.sh --unattended --url "https://github.com/$CANARY_REPO" --token "$token" \
  --name "$RUNNER_LABEL" --labels "$RUNNER_LABEL" --work _work --disableupdate
unset token
umask 022
exec ./run.sh
