# Single-host staging

Use Docker Compose v2 on a dedicated staging host. The repository root Compose file is for development. This stack uses separate volumes and exposes only the HTTPS proxy, on loopback by default. Keep staging restricted to approved testers through the host firewall or a tunnel.

1. In `deploy/`, copy `.env.example` to `.env` if missing. Use independent values from two invocations of `openssl rand -hex 32` for DB_PASSWORD and JWT_SECRET. Restrict the file to the deployment account. Keep the database password stable across redeployments.
2. Configure WEB_ORIGIN to match the browser's exact HTTPS origin without a trailing slash. For a tunnel, keep the default loopback bind. For a remote host, configure HTTPS_BIND to the intended interface and port, with cloud ingress restricted. Provide the matching certificate chain and private key at `deploy/tls/fullchain.pem` and `deploy/tls/privkey.pem`. Protect the key and arrange certificate renewal and an nginx reload.
3. From the repository root, run the commands below. The init container applies migrations, adds missing simulated stocks without resetting existing prices, and sets up Kafka topics. Its successful exit is expected.

```sh
docker compose -f deploy/compose.yaml config -q
docker compose -f deploy/compose.yaml up --build -d
docker compose -f deploy/compose.yaml ps -a
docker compose -f deploy/compose.yaml exec api node -e "fetch('http://127.0.0.1:4000/api/v1/health/services').then(r=>r.text()).then(console.log)"
```

Check all seven dependencies, then verify signup, login, live prices and logout over HTTPS. Production writes require a matching Origin header. Simulator mode changes are disabled. Recreate the proxy after replacing upstream containers so nginx resolves current addresses. Stop with `docker compose -f deploy/compose.yaml down` to retain volumes.

## Before public access

- Verify database backup and restore, deployment rollback, certificate renewal and disk retention. This stack uses one host and one broker. No high availability is implied.
- Connect private monitoring and configure log rotation on the host. This staging configuration disables worker metrics listeners and does not include the development monitoring stack.
- Review abuse limits, registration policy and dependency updates. The proxy restricts login and signup to 10 requests per minute per IP with a burst of five. API limits apply per source IP. Keep the edge directly reachable from the intended clients or configure trusted proxy handling first.
- Benchmark separately in authorized cloud staging with synthetic accounts, a budget and explicit workload limits. Record the effect of per-IP limits when interpreting results. Keep load generation off the public instance.
