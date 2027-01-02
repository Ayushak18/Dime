# Private Dime V2 on the Dell

Use the Mac terminal from the repo root. The SSH host alias `dime` must already be verified.
The server should report `dime-server` and have Docker Engine with Compose, OpenSSL, curl and sudo.
Keep inbound firewall rules limited to SSH from the LAN. Keep laptop power and cooling stable.

```sh
ssh dime 'hostname && docker compose version && df -h /'
bash deploy/dell.sh
```

The script uploads the current selected source files, including working tree edits, to a new release
under ~/dime-v2. It builds on Ubuntu, prompts for sudo if required, and starts a private Compose
project. It does not upload Git history, Mac credentials, local databases or snapshots. The release
name records the base commit and a timestamp. Run the same script for subsequent releases.
The generated .env and TLS key remain in ~/dime-v2 outside release directories. Only the public
certificate is copied back to the Mac. The V1 Compose file supplies common database and Kafka
service definitions via extends. Do not run the V1 stack or start a second V2 execution owner.

## Connect

Keep this command running in a separate Mac terminal.

```sh
ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:18443:127.0.0.1:18443 dime
```

From the Mac, verify the certificate and dashboard without disabling TLS checks.

```sh
curl --cacert ~/.ssh/dime-localhost.pem -fsS https://localhost:18443/ -o /dev/null
```

For browser access import the SSH-retrieved public certificate into the Mac login keychain
and trust that leaf certificate for SSL only after comparing the SHA-256 fingerprint with
`ssh dime 'openssl x509 -in dime-v2/tls/fullchain.pem -noout -fingerprint -sha256'`.
Open https://localhost:18443 in a separate browser profile to isolate localhost cookies.
The certificate expires after 90 days. Rotate the certificate and key together, recreate
the proxy, replace the trusted leaf and remove stale trust. Never copy the server key.

Optional smoke check from the Mac with apps/api dependencies installed. Each run creates a
synthetic account and buys one AAPL share with simulated money.

```sh
NODE_EXTRA_CA_CERTS="$HOME/.ssh/dime-localhost.pem" node deploy/smoke-v2.mjs
```

## Operations

On the Dell use `sudo docker compose -p dime-dell-v2 ps` and
`sudo docker compose -p dime-dell-v2 logs --tail 60 api` to diagnose startup.
The auth database, ledger projections, Kafka and snapshots have separate persistent volumes.
Avoid deleting volumes. Kafka history has unlimited retention. Monitor disk usage, keep
off-host backups, and verify restore and restart recovery before endurance testing.
This single-machine setup has no failover. Only the HTTPS proxy binds a host port on loopback.
