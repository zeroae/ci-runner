#!/usr/bin/env bash
# Installs aws/aws-emulator on a GitHub-hosted Ubuntu machine, x64 or arm64, for the tests
# that need AWS's real request and response shapes. The package is signed by
# AWS; the signing key's fingerprint and the signature are checked first.
set -euo pipefail

cd "$(mktemp -d)"
deb=aws-emulator_$(dpkg --print-architecture).deb
base=https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/latest
curl -fsSLO "$base/$deb"
curl -fsSLO "$base/$deb.sig"
curl -fsSLo aws-publishing.asc https://downloads.aws.com/keys/gpg/current.asc
gpg --import aws-publishing.asc
gpg --fingerprint --with-colons ssm-publishing@amazon.com | grep -q '^fpr:::::::::98BCF336A3BE53B734E967C52E5BF49BD940F624:$'
gpg --verify "$deb.sig" "$deb"
sudo apt-get install -y "./$deb"
aws-emulator -v
