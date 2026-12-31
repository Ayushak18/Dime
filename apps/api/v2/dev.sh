#!/usr/bin/env bash
set -euo pipefail
umask 077
mkdir -p apps/api/.v2
secret=apps/api/.v2/password
if [[ ! -s "$secret" ]]; then openssl rand -hex 24 > "$secret"; fi
export DIME_V2_PASSWORD="$(cat "$secret")"
compose=(docker compose -f apps/api/v2/compose.yml)
if [[ "${1:-}" == stop ]]; then "${compose[@]}" stop; exit; fi
# Catch duplicate launches before joining Kafka or starting the simulator.
node --input-type=module - "${1:-}" <<'JS'
import { createServer } from "node:net";
import { once } from "node:events";

const ports = [4100];
if (process.argv[2] === "dashboard") ports.unshift(Number(process.env.PORT || 3000));
for (const port of ports) {
  const probe = createServer();
  try {
    probe.listen(port, port === 4100 ? "127.0.0.1" : undefined);
    await once(probe, "listening");
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    console.error(`Port ${port} is already in use. No new Dime services started.`);
    console.error("If Dime is already running, use the existing session. Otherwise free the port and retry.");
    process.exit(1);
  }
  probe.close();
}
JS
for package in event-contracts trading-domain command-intake execution-ledger ledger-projection; do
  if [[ ! -d "packages/$package/node_modules" ]]; then npm ci --prefix "packages/$package"; fi
  npm run build --prefix "packages/$package"
done
# Share only identity and watchlist storage with the legacy login system.
docker compose up -d --no-recreate --wait postgres
"${compose[@]}" up -d --wait
if [[ "${1:-}" == dashboard ]]; then
  export NEXT_PUBLIC_DIME_ENGINE=v2
  exec node_modules/.bin/concurrently -k -n v2,web "cd apps/api && node --import tsx v2/dev.mjs" "npm run dev --prefix apps/web"
fi
cd apps/api
exec node --import tsx v2/dev.mjs
