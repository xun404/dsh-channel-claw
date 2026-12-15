#!/usr/bin/env sh
# Install the repository's git hooks into this clone (pre-commit secret scan).
# A fresh clone has no hooks until this runs; CI runs the same scan regardless, so skipping it is not a bypass.
set -eu
cd "$(dirname "$0")/.."
git config core.hooksPath .githooks
chmod +x .githooks/pre-commit
echo "install-hooks: core.hooksPath=.githooks (pre-commit runs scripts/check-secrets.mjs --staged)"
