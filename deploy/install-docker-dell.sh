#!/usr/bin/env bash
# Run on the Mac. Pass the commands as an argument so sudo can use the terminal.
set -eu
remote=$(cat <<'REMOTE'
set -eu
test "$(hostname)" = dime-server || { echo "Unexpected SSH host"; exit 1; }
. /etc/os-release
test "$ID" = ubuntu && test "$VERSION_CODENAME" = resolute || { echo "Expected Ubuntu 26.04"; exit 1; }
df -h /
if ! docker compose version 2>/dev/null; then
  if test -x /snap/bin/docker; then
    echo "Docker Snap detected. Check the SSH PATH before installing another Docker."
    exit 1
  fi
  for pkg in docker.io docker-compose docker-compose-v2 docker-doc podman-docker containerd runc; do
    if [ "$(dpkg-query -W -f='${db:Status-Status}' "$pkg" 2>/dev/null || true)" = installed ]; then
      echo "Existing $pkg detected. Stopping without removing packages."
      exit 1
    fi
  done
  sudo apt-get update
  sudo apt-get install -y --no-remove ca-certificates curl
  sudo install -m 0755 -d /etc/apt/keyrings
  tmp=$(mktemp -d)
  trap 'rm -f "$tmp/docker.asc" "$tmp/docker.sources"; rmdir "$tmp"' EXIT
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o "$tmp/docker.asc"
  sudo install -m 0644 "$tmp/docker.asc" /etc/apt/keyrings/docker.asc
  cat > "$tmp/docker.sources" <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $VERSION_CODENAME
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
  sudo install -m 0644 "$tmp/docker.sources" /etc/apt/sources.list.d/docker.sources
  sudo apt-get update
  sudo apt-get install -y --no-remove docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
sudo systemctl enable --now docker
docker compose version
sudo docker version --format 'Docker Engine {{.Server.Version}}'
sudo docker run --rm hello-world
REMOTE
)
ssh -t -o StrictHostKeyChecking=yes -o ConnectTimeout=10 dime "$remote"
