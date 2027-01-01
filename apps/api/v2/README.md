# Phase 13 · Local paper trading

1. Complete the [repository setup](../../../README.md) for Node, Docker,
   environment files, identity database migrations and dependencies.
2. Run `npm run dev` from the root. Wait for V2 to be ready, then sign in
   at http://localhost:3000. The API on port 4100 serves shared login and
   watchlists under /api/v1/auth and /api/v1/watchlist. V1 workers can stay off.
3. Opening the signed-in dashboard provisions a separate $100,000 V2 paper
   wallet once. Existing V2 balances are preserved. No V1 orders or funds move.
   The dashboard reads projected holdings, P&L, order history and notifications.
   /api/v2/ws streams price updates and private notification events.
4. Stop with Ctrl+C, then run `npm run stop:v2` to stop the dedicated containers.
   Preserve apps/api/.v2 and the corresponding volumes for restarts.
   Monitor disk space as the ledger and snapshots grow.

Use `npm run dev:v2` for the backend alone or `npm run dev:v1` for the legacy stack.

| Surface | Local address |
| --- | --- |
| Dashboard | http://localhost:3000 |
| Compact sandbox | http://localhost:3000/v2 |
| Authenticated API | http://localhost:4100/api/v2 |
| Prometheus scrape | http://127.0.0.1:9412/metrics |
| Kafka | 127.0.0.1:19096 |
| PostgreSQL | 127.0.0.1:15439 |

## Request and recovery boundaries

The HTTP adapter authenticates the cookie, checks the origin and limits
writes per account. POST /orders and DELETE /orders/:id require an
Idempotency-Key. POST /sandbox assigns a stable, server-controlled credit.
GET /commands/:id resolves an owner-scoped receipt. A missing receipt is
ambiguous while projection is pending. GET /account reads the projection
and next offset in one SQL snapshot. The compact sandbox polls this resource.
Check for a receipt and a caught-up projection before assuming funds moved.

Kafka acknowledges intake before HTTP 202. The ordered execution engine
commits decisions and consumed offsets atomically. Price changes use the
same path as orders. Ticks activate eligible stops, then supply simulated
liquidity. PostgreSQL projects committed records in bounded batches. The
ledger remains authoritative. Snapshot recovery restores deduplication,
balances, priority and reservations before replaying the committed tail.

The execution, recovery and projection consumers use a 10-second Kafka
session timeout and a 2.5-second heartbeat interval. The timeout runs
from the last successful heartbeat. Replay and startup can add time.
Restart the V2 process after changing these settings.

Watch the following Prometheus queries while running the sandbox.

- `dime_v2_ready`
- `rate(dime_v2_fills[1m])`
- `dime_v2_command_lag_offsets` and `dime_v2_projection_lag_offsets`
- `histogram_quantile(0.95, rate(dime_v2_intake_seconds_bucket[1m]))`

Lag counts offset distance, including Kafka control markers. A small
nonzero distance can remain when all consumer-visible work has finished.
The local sandbox pauses intake at 1,000 command or 2,000 projection
offsets. It rejects stale quotes after 15 seconds. These are development
defaults. Investigate a halted worker before restarting. Do not reset
consumer groups or delete history to work around a failed recovery.

## Phase 14 · Reliability

- GET /api/v2/orders?limit=50 returns data.items and data.next. Pass the last ID as the URL-encoded before parameter on the next request. Limit is 1–50. The endpoint scopes cursors to the authenticated account. Existing clients without a limit still receive the latest 50 as an array. A priority change on a triggered stop retains its original position in history.
- The API keeps the 20-write fixed window per account per second. HTTP 429 includes Retry-After. Keep the original idempotency key for any ambiguous submission. The benchmark reports client errors without hiding them through automatic order resubmission.
- The execution thread captures the live book and committed offset together. It streams the append-only indexes to one background worker in chunks of up to 512 entries. The worker serializes, hashes and atomically publishes the file while trading continues. Clean shutdown waits for the write and captures any later decisions. A failed write faults the worker and pauses intake. It checkpoints every 50,000 decisions and on clean shutdown. Larger intervals allow a longer replay tail. Retention covers the latest three new snapshots for each ledger source. Older unscoped snapshots remain readable and untouched. Never delete Kafka history to reclaim snapshot space.
- Track dime_v2_checkpoint_active, dime_v2_checkpoint_decisions, dime_v2_checkpointMs (whole write duration), dime_v2_receipt_entries, dime_v2_key_entries, dime_v2_order_entries, dime_v2_heap_bytes and dime_v2_rss_bytes. The identity maps preserve retry safety. Their size can grow with every distinct command, so heap growth needs monitoring even after snapshot rotation.

## Validation

For the longer run, use npm run test:v2:endurance after building the packages. It creates disposable PostgreSQL and Kafka services, starts the V2 backend in a separate process and rotates through 1,000 funded accounts at 250 requests/sec. The default 30 minutes includes a checkpoint report at 15 minutes. Use DIME_SECONDS=900 npm run test:v2:endurance for a standalone 15-minute run. Each account buys or sells one share every four seconds. This workload does not simulate 1,000 simultaneous browser sessions.

Minute reports are cumulative. Admission and receipt arrays show p95, p99 and max milliseconds. Receipt checks poll every 100 ms. In-flight orders may still be pending at an intermediate report. The harness drains requests and compares distinct traded orders, holdings and signed cash flows after the last submission. It stops early for more than 100 errors or pacing drift over one second.

Run the integration scripts sequentially from the repository root. They
use temporary containers on loopback ports 19095 and 15438. Install Playwright Chromium in apps/web for the browser test. Build the packages
in the order shown in .github/workflows/ci.yml.

```sh
npm run test:v2:dashboard
bash apps/api/v2/test.sh
bash apps/api/v2/crash/run.sh
bash apps/api/v2/rehearsal/run.sh
bash apps/api/v2/smoke/run.sh
MIXED=1 bash apps/api/v2/smoke/run.sh
```

The crash test kills only its own worker after a confirmed market purchase
and a resting limit order. A second crash interrupts a burst across 64 accounts. Retrying all 64 keys must leave one reservation per account. It verifies the snapshot directory is empty,
restarts against the same disposable Kafka and PostgreSQL services, retries
the purchase with its original key, cancels the bid and sells one share.
The reported time includes consumer group reassignment and receipt polling.
This covers a worker crash after commit, with both data services still up.

The rehearsal runs Prisma migrations on a disposable database, imports
a checksummed versioned V1 fixture including live orders, verifies reserved
shares and cash, compares partial fills and stops, rejects duplicate legacy
keys, and detects a stale rollback before reconciling a cancellation. It
also compares five alternating trades per account across 100 accounts.
V1 measures service completion and V2 polls the SQL receipt every 25 ms.

The smoke tests pace 1,000 synthetic users on the same host for 12 seconds.
They count confirmed receipts and reconcile PostgreSQL with executed trades.
They are diagnostics. They cannot certify sustained throughput.

## Release boundary

Keep V1 authoritative until real workload testing and migration review are
complete. The rehearsal uses synthetic accounts and never imports production
data. A live switch still requires frozen writes, a verified archive, durable
genesis and projection seeding, single-writer ownership, and full ledger
reconciliation before rollback. Separate-host sustained tests, a 24-hour
soak, broker failure and retention tests are outstanding. Do not deploy the
single-broker sandbox as a production service.
