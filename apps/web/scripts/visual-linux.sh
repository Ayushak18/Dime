#!/usr/bin/env bash
set -euo pipefail

# Match GitHub's CPU, fonts and Chromium even on Apple Silicon.
version=$(node -p "require('@playwright/test/package.json').version")
test -f storybook-static/index.json || { echo "Run npm run build-storybook first." >&2; exit 1; }
mkdir -p test-results
modules=$(cd node_modules && pwd -P)
docker run --rm --platform linux/amd64 --network none --shm-size=1g \
  --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI=1 -w /work \
  -v "$modules/@playwright/test:/work/node_modules/@playwright/test:ro" \
  -v "$modules/playwright:/work/node_modules/playwright:ro" \
  -v "$modules/playwright-core:/work/node_modules/playwright-core:ro" \
  -v "$PWD/storybook-static:/work/storybook-static:ro" \
  -v "$PWD/playwright.visual.config.ts:/work/playwright.visual.config.ts:ro" \
  -v "$PWD/visual:/work/visual" \
  -v "$PWD/test-results:/work/test-results" \
  "mcr.microsoft.com/playwright:v${version}-noble" \
  node node_modules/@playwright/test/cli.js test -c playwright.visual.config.ts "$@"
