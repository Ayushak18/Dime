#!/usr/bin/env bash
set -euo pipefail
export PGPASSWORD="$(openssl rand -hex 24)"
db=$(docker run --rm -d -p 127.0.0.1:15438:5432 -e POSTGRES_PASSWORD="$PGPASSWORD" postgres:16)
trap 'docker stop "$db" >/dev/null' EXIT
for attempt in {1..30}; do
  if docker exec "$db" pg_isready -U postgres >/dev/null 2>&1; then
    bash "$(dirname "$0")/../../command-intake/tests/broker.sh"
    exit 0
  fi
  sleep 1
done
exit 1
