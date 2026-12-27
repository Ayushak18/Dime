# Dime | Local API performance report

26 December 2026 · Phase 11.7 · API source at `1946fb3`

**Decision: the burst reliability gate failed.** Keep 100 virtual clients as a repeatable local test point. Do not claim a production user limit from these results. The biggest issue was making many new connections simultaneously. Successful responses alone mask the problem.

## Environment and interpretation

- Local Apple Silicon machine, 10 CPU cores, 16 GiB RAM, Node 22.17.1 and k6 1.4.2. The client, compiled API, simulator and Docker Desktop shared the machine. Loopback bypassed Internet latency, TLS and production ingress.
- Fresh PostgreSQL 16 and Redis 7 per suite, three stocks, 25 funded accounts. The simulator ran every three seconds. Requests used real login cookies. Clients above 25 shared accounts. Each client waited for its response before issuing another request.
- P95 is the time within which 95% of measured responses completed. HTTP duration excludes connection setup. Rates are successful operations per second. Pooled percentiles cover the whole scenario, so a slow endpoint or a short spike may be hidden.
- Baseline and follow-up used separate databases. The follow-up recorded transport failures and successful read latency separately. The initial 100-client unpaced sample was truncated in the console, so this report uses its measured repeat.

## HTTP performance

| Workload | Clients | Time | Successes | Failures | Success/s | Median ms | P95 ms | P99 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Stocks only | 5 | 10 s | 85,029 | 0 | 8,503 | 0.48 | 1.10 | 1.51 |
| Login | 5 | 0.67 s | 10 | 0 | 14.9 | 233 | 441 | 449 |
| Market buy | 25 | 1.03 s | 250 | 0 | 242 | 95.8 | 118 | 150 |
| Market buy repeat | 25 | 1.21 s | 250 | 0 | 207 | 110 | 146 | 173 |
| Paced reads | 100 | 30.5 s | 5,904 | 0 | 194 | 8.41 | 44.3 | 62.9 |
| Continuous reads | 25 | 10 s | 23,113 | 0 | 2,310 | 9.61 | 18.7 | 24.8 |
| Continuous reads | 100 | 10 s | 21,532 | 0 | 2,149 | 40.6 | 74.3 | 92.7 |
| Burst | 250 | 10 s | 16,351 | 31,887 | 1,628 | — | — | — |
| Burst repeat | 250 | 10 s | 21,689 | 8,698 | 2,156 | 96.5 | 192 | 226 |
| Recovery after first burst | 25 | 10 s | 24,196 | 0 | 2,418 | 9.26 | 17.7 | 21.6 |
| Ramp 10 to 250, then hold | 250 peak | 30 s | 66,154 | 0 | 2,200 | 81.7 | 180 | 213 |
| Recovery after ramp | 25 | 10 s | 23,008 | 0 | 2,299 | 9.65 | 18.9 | 25.1 |
| Paced repeat | 100 | 60.5 s | 11,740 | 0 | 194 | 8.41 | 33.5 | 55.8 |

Mixed reads rotated through stocks, wallet, portfolio and order history. Paced clients waited 500 ms after every request. The first burst timing is omitted because failed connections distorted the sample. Repeat burst times cover only HTTP 200 responses. Both bursts exceeded the zero-error budget. All other measured HTTP scenarios met the 500 ms p95 budget.

### Why the burst matters

- Failures were 66.1% and 28.6% of attempts in two abrupt starts. These percentages count requests, not distinct users. Clients immediately retrying their next iteration can inflate the failure count.
- The first run logged TCP resets. On repeat, all 8,698 failed requests had no HTTP response. No application status code can explain those failures. The host listen queue cap was 128. A full accept queue is plausible, but no queue drops were measured directly.
- The gradual test added clients across 15 seconds, then held 250 for 15 seconds. Zero failures across both stages shows connection arrival rate matters. The result gives no guarantee for long-lived production sessions.
- Across the continuous 25 and 100 client samples, successful throughput stayed near 2,200 requests/s while p95 rose roughly fourfold. Collect event-loop delay, connection pool wait time, database timings and CPU before attributing the plateau to a component.

## Trading and streaming

Both database audits found 25 wallets with no negative balance or ledger mismatch, 250 orders, 250 fills, 250 trade rows, 250 shares held in total and 500 outbox records per database. Aggregate counts do not establish per-order event uniqueness.

Each trading trial used 25 accounts buying ten single shares each, all on AAPL. Both trials returned 250 filled orders. These short trials measured order acceptance and execution with database writes. An average over about one second cannot establish sustained trading capacity. The login sample was also too small for reliable tail estimates.

All 100 WebSocket clients connected, acknowledged their AAPL subscription and received at least four price frames over 15.5 seconds. There were 500 price frames total. Connection time was 30.4 ms at p95 and 31.3 ms at p99. Quote age, measured from the supplied update timestamp to k6 receipt, was 20 ms at p95 and 21 ms at p99. This includes local processing and transport, excluding browser rendering. The WebSocket run was separate from HTTP stress.

## Scope and next experiment

1. Repeat the burst at 100, 125, 150, 200 and 250 clients with connection timing, TCP queue counters and a separate load generator. Compare with deployment ingress before changing the server or OS.
2. Run sustained mixed trading and streaming with a larger dataset, separate credentials per user and resource monitoring. A one-minute sample cannot rule out memory leaks.
3. Add isolated Kafka consumers and check outbox drain, delivery lag and duplicate notifications. No messages were published by this harness. It excluded Grafana alerts, the browser, limit and stop orders, sells, conflicting trades and fault injection.

Reproduction commands and thresholds are in the [benchmark guide](README.md).
