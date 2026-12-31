#!/usr/bin/env bash
set -euo pipefail
export DIME_SAMPLE=1
cd "$(dirname "$0")"
export JWT_SECRET="$(openssl rand -hex 32)"
export NODE_OPTIONS="--import tsx"
bash ../../../../packages/ledger-projection/tests/integration.sh
