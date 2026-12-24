#!/usr/bin/env bash
# Installs aws/aws-emulator on a GitHub-hosted x64 Ubuntu machine, for the tests
# that need AWS's real request and response shapes. The package is signed by
# AWS; the signing key's fingerprint and the signature are checked first.
set -euo pipefail

cd "$(mktemp -d)"
base=https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/latest
curl -fsSLO "$base/aws-emulator_amd64.deb"
curl -fsSLO "$base/aws-emulator_amd64.deb.sig"
curl -fsSLo aws-publishing.asc https://downloads.aws.com/keys/gpg/current.asc
gpg --import aws-publishing.asc
gpg --fingerprint --with-colons ssm-publishing@amazon.com | grep -q '^fpr:::::::::98BCF336A3BE53B734E967C52E5BF49BD940F624:$'
gpg --verify aws-emulator_amd64.deb.sig aws-emulator_amd64.deb
sudo apt-get install -y ./aws-emulator_amd64.deb
aws-emulator -v
