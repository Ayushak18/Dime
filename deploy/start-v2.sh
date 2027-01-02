#!/usr/bin/env bash
# Run from an unpacked release on the Dell. Keep state outside the release.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
state="$(cd ../.. && pwd)"
[[ -f "$state/.dime-staging" ]] || { echo "Use bash deploy/dell.sh from the Mac"; exit 1; }
export RELEASE="$(basename "$(dirname "$PWD")")"
engine=(docker)
if ! docker info >/dev/null 2>&1; then engine=(sudo env "RELEASE=$RELEASE" docker); fi
"${engine[@]}" compose version
if [[ ! -e "$state/.env" ]]; then
  {
    echo WEB_ORIGIN=https://localhost:18443
    for key in JWT_SECRET DB_PASSWORD PROJECTION_PASSWORD; do
      secret=$(openssl rand -hex 32)
      echo "$key=$secret"
    done
  } > "$state/.env.tmp"
  mv "$state/.env.tmp" "$state/.env"
fi
mkdir -p "$state/tls"
if [[ ! -e "$state/tls/privkey.pem" ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 90 -subj /CN=localhost \
    -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' \
    -addext 'basicConstraints=critical,CA:FALSE' -addext 'extendedKeyUsage=serverAuth' \
    -keyout "$state/tls/privkey.pem" -out "$state/tls/fullchain.pem"
fi
openssl x509 -in "$state/tls/fullchain.pem" -noout -checkend 0
compose=("${engine[@]}" compose --env-file "$state/.env" -f compose.v2.yaml)
"${compose[@]}" config -q
"${compose[@]}" build api web
"${compose[@]}" up -d --no-build --wait --wait-timeout 300
curl --fail --silent --show-error --retry 8 --retry-connrefused \
  --cacert "$state/tls/fullchain.pem" https://localhost:18443/ -o /dev/null
"${compose[@]}" ps
