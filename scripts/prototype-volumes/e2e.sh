#!/bin/bash
# PROTOTYPE. Explicit --live only, uses the configured private canary.
set -euo pipefail
[[ ${1:-} == --live && -n ${REPO:-} ]] || { echo 'Set REPO and pass --live arm64|x64 [variant]'; exit 1; }
export AWS_PROFILE=${AWS_PROFILE:-zeroae-code/ZAEPowerUserAccess} AWS_REGION=us-east-1
export NODE_PATH="$PWD/build/proof-deps/node_modules"
if [[ ! -d "$NODE_PATH/@aws-sdk/client-cloudformation" ]]; then
  npm install --prefix build/proof-deps --no-save --no-fund --no-audit \
    @aws-sdk/client-{cloudformation,dynamodb,ec2,ecs,s3,secrets-manager}@3.1200.0 \
    @aws-sdk/{s3-request-presigner,lib-dynamodb}@3.1200.0
fi
node scripts/prototype-volumes/e2e.js "${@:2}"
