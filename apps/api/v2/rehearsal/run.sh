#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export NODE_OPTIONS="--import tsx"
bash ../../../../packages/ledger-projection/tests/integration.sh
