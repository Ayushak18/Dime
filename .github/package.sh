#!/usr/bin/env bash
set -euo pipefail

stage=$(mktemp -d "${RUNNER_TEMP:?}/dime.XXXXXXXX")
mkdir "$stage/api"
cp -R apps/api/{dist,package.json,package-lock.json,prisma,prisma7.config.ts} "$stage/api/"
npm ci --prefix "$stage/api" --omit=dev --no-audit

cp -R apps/web/.next/standalone "$stage/web"
cp -R apps/web/public "$stage/web/"
cp -R apps/web/.next/static "$stage/web/.next/"

cd "$stage"
# Load the compiled Express app without starting the simulator or touching a database.
node --input-type=module <<'JS'
import app from "./api/dist/app.js";
import { once } from "node:events";
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const result = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/health`);
  if (!result.ok || (await result.json()).status !== "ok") throw Error("API health check failed");
} finally {
  server.close();
}
JS

HOSTNAME=127.0.0.1 PORT=3100 node web/server.js &
web_pid=$!
trap 'kill "$web_pid" 2>/dev/null || true' EXIT
curl --fail --silent --show-error --retry 6 --retry-connrefused --retry-delay 1 --max-time 10 http://127.0.0.1:3100/ -o /dev/null
kill -0 "$web_pid"
tar -czf "$RUNNER_TEMP/dime.tar.gz" api web
