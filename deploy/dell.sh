#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
release="$(git rev-parse --short HEAD)-$(date -u +%Y%m%d%H%M%S)"
bundle() {
  {
    git ls-files -z -- apps/api/{package.json,package-lock.json,tsconfig.json,prisma7.config.ts,prisma,src} \
      apps/web/{package.json,package-lock.json,tsconfig.json,next.config.ts,postcss.config.mjs,src,public} \
      'packages/*/src/*' 'packages/*/package*.json' 'packages/*/tsconfig.json' packages/ledger-projection/schema.sql
    printf '%s\0' apps/api/v2/{stage,runtime,api,dashboard}.mjs \
      deploy/{Dockerfile,Dockerfile.dockerignore,compose.yaml,compose.v2.yaml,v2.conf,start-v2.sh}
  } | COPYFILE_DISABLE=1 tar -czf - --null -T -
}
if [[ "${1:-}" == --bundle ]]; then bundle; exit; fi
ssh_cmd=(ssh -o StrictHostKeyChecking=yes -o ConnectTimeout=10)
dir="dime-v2/$release"
"${ssh_cmd[@]}" dime "test \"\$(hostname)\" = dime-server && docker compose version && umask 077 && mkdir -p dime-v2 && touch dime-v2/.dime-staging && mkdir '$dir'"
bundle | "${ssh_cmd[@]}" dime "tar -xzf - -C '$dir'"
"${ssh_cmd[@]}" -t dime "bash '$dir/deploy/start-v2.sh'"
echo "Tunnel with ssh -N -L 127.0.0.1:18443:127.0.0.1:18443 dime"
cert="$HOME/.ssh/dime-localhost.pem"
"${ssh_cmd[@]}" dime 'cat dime-v2/tls/fullchain.pem' > "$cert"
openssl x509 -in "$cert" -noout -fingerprint -sha256
echo "Public TLS certificate saved to $cert"
