# Staging stock benchmark

For the Ubuntu staging host with Docker, systemd, cgroup v2 and the
dime-stage_default network. Only run against owned staging infrastructure.
The reader shares the live staging API and database. It isolates ingress
limits only. Stop testing if the staging service degrades.

Copy this directory to /opt/dime-bench and run as root there.

```sh
mkdir -p metrics
install -m644 dime-collect.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now dime-collect
docker compose up -d
```

On the client, forward both loopback ports in a separate terminal.

```sh
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:18081:127.0.0.1:18081 -L 127.0.0.1:19090:127.0.0.1:19090 user@staging-host
```

Open http://127.0.0.1:19090 and check these PromQL queries before testing.

- up{job="staging"}
- count(dime_memory_bytes)
- time() - node_textfile_mtime_seconds
- rate(dime_cpu_seconds_total[20s]) * 100
- node_memory_MemAvailable_bytes

Expect up=1, ten containers and a fresh snapshot (under 15 seconds).
Run from the project root.

```sh
k6 run --no-usage-report apps/api/performance/staging-read.js
```

The 50-second test uses a one-second pause per user. The reader only
forwards GET /api/v1/stocks and caps steady traffic at 150 requests/s.
Traffic traverses SSH and a separate Nginx listener. Public TLS, auth,
WebSockets and browser rendering are outside the measurement.

Stop the reader with docker compose stop reader on the host after use.
Restart with docker compose start reader. Monitoring retains up to two
days of samples with a 512 MB TSDB retention setting. To stop monitoring,
run systemctl disable --now dime-collect and docker compose down in
/opt/dime-bench. The data volume persists.

### Paced concurrency series

Use one of 250, 500 or 1000 for PEAK, for example

```sh
k6 run --no-usage-report -e PEAK=250 apps/api/performance/staging-read.js
```

These runs ramp up for 20 seconds, hold for 30 and ramp down for 10.
Allow extra time for iterations to finish. Each virtual user pauses ten
seconds after the response to stay within the private proxy budget.
The 100-user default uses a one-second pause, so compare throughput and
latency within the larger series separately. Verify the API is healthy
and Prometheus samples are current before increasing PEAK.

### WebSocket concurrency

Use ws.conf separately from the reader. On the staging host in
/opt/dime-bench, with the API already healthy, run

```sh
docker run -d --rm --name dime-ws-bench --network dime-stage_default \
  --ulimit nofile=8192:8192 -p 127.0.0.1:18082:8080 \
  -v /opt/dime-bench/ws.conf:/etc/nginx/nginx.conf:ro nginx:stable-alpine
```

Use two separate SSH sessions forwarding client ports 18082 and 18083
to host 127.0.0.1:18082. The test expects the localhost:18443 staging
origin. Supply a short-lived synthetic account access token as a private
file outside the repository. From the repo root run

```sh
k6 run --no-usage-report -e PEAK=250 -e TOKEN_FILE=/absolute/path/to/token apps/api/performance/staging-ws.js
```

Check health and socket cleanup between levels (250, 500, 1000).
Stop the proxy with docker stop dime-ws-bench and close both tunnels.
Discard the temporary token file. This proxy only accepts WebSocket
upgrades at /api/v1/ws. The API still checks authentication and origin.
