# Dime

A real-time stock market platform, built incrementally from a simple stock dashboard into an event-driven system — simulator, WebSockets, Redis, paper trading, a matching engine, and Kafka — each piece introduced only once a real problem calls for it.

## Status

Early-stage, actively being built. So far:

- REST API with a Postgres-backed stock list (`GET /api/v1/stocks`)
- Full auth flow: signup, login, logout, and refresh-token rotation, using `httpOnly` cookies
- Stock simulator with normal, high-volatility and crash modes
- Redis Pub/Sub distributes confirmed prices to authenticated WebSocket subscribers across API instances
- [Next.js dashboard](apps/web/README.md) with demo data, sign-in, live simulator history and account watchlists

Signed-in users can place simulated market, limit, stop and stop-limit orders, cancel unfilled shares, view executions and track portfolio P&L. Trading transactions save events in PostgreSQL. A separate publisher forwards them to Kafka.

## Phase 14 · V2 reliability

Order history now supports cursor navigation. See [V2 validation](apps/api/v2/README.md#validation) for repeatable multi-account load, recovery and dashboard tests. The next deployment is planned for [Ubuntu Server on the Dell laptop](deploy/ubuntu-server.md).

## Phase 13 · V2 dashboard

The local dashboard now trades through the [V2 execution engine](apps/api/v2/README.md).
Login and watchlists are shared with V1. Each user has a separate V2 paper wallet,
orders and holdings. Production remains on V1.

## Tech stack

- **API** — Node, Express 5, TypeScript (native ESM), Prisma, PostgreSQL
- **Web** — Next.js (App Router), React Compiler, Tailwind
- **Infra (local)** — Docker Compose (PostgreSQL, Redis and Apache Kafka in KRaft mode)
- **Auth** — JWT access tokens + rotating refresh tokens, both as `httpOnly` cookies

## Architecture at a glance

```
apps/
  api/   Express API — routes -> services -> Prisma -> Postgres
  web/   Next.js dashboard, Storybook and Playwright tests
```

The API is versioned under `/api/v1`. `app.ts` builds and exports the configured Express app; `server.ts` starts the HTTP server and WebSocket feed, and `worker.ts` runs the simulator — kept separate so the app can be tested without binding a port.

## Getting started

This is a monorepo without npm workspaces, so dependencies are installed per app.

Run these steps from the repository root. Keep any existing environment files.

**1. Configure a fresh checkout**
```bash
cp -n .env.example .env
cp -n apps/api/.env.example apps/api/.env
```

**2. Start PostgreSQL for login and watchlists**
```bash
docker compose up -d --wait postgres
```

**3. Install dependencies**
```bash
npm ci
npm ci --prefix apps/api
npm ci --prefix apps/web
```

**4. Apply migrations and seed data:**
```bash
cd apps/api
npx prisma migrate deploy --config prisma7.config.ts
npm run db:generate
npm run db:seed
cd ../..
```

**5. Start V2 and the dashboard**

```bash
npm run dev
```

Wait for the API on port 4100 and sign in at http://localhost:3000.
The launcher builds the V2 packages and starts dedicated Kafka and PostgreSQL containers.
See the [V2 guide](apps/api/v2/README.md) for shutdown and recovery.

**Optional V1 setup**

Stop the current dashboard before switching versions. For the legacy API on port 4000,
simulator, web app and three Kafka workers, run the following from the root.

```bash
docker compose up -d --wait
npm run kafka:setup --prefix apps/api
npm run dev:v1
```

## API tests

Start Docker, then run these commands from the repository root. The first two commands prepare a fresh checkout.

```bash
npm ci --prefix apps/api
npm run db:generate --prefix apps/api
npm test
npm run test:coverage
```

Vitest and Supertest exercise the Express app directly. Testcontainers starts disposable PostgreSQL 16 and Redis 7 containers, applies migrations and removes the containers after the suite. You can leave the development server and Compose database stopped.

- Run price calculation tests without Docker with `npm run test:unit --prefix apps/api`.
- Type-check the API and tests with `npm run test:types --prefix apps/api`.
- Open `apps/api/coverage/index.html` after a coverage run. Coverage excludes generated Prisma code and `server.ts`. Scheduler tests use fake timers. Integration tests use real WebSocket connections and call the simulator directly.

Initial API coverage baseline (17 tests) — 97.18% lines, 86.66% branches, 100% functions.

## CI and delivery

[GitHub Actions](.github/workflows/ci.yml) runs [Storybook visual checks](apps/web/README.md#visual-checks) and application checks in parallel on Ubuntu for pushes and pull requests. The required **Test and build** check succeeds only when both jobs pass. It installs locked dependencies, generates the Prisma client, lints and type-checks both apps, runs the API suite against disposable PostgreSQL and Redis and builds both apps. Download the HTML coverage report from the workflow run under **Artifacts** for seven days.

Open a pull request when a branch is ready for review. The workflow has read-only repository permissions and never opens or merges a pull request. To block failing changes, require **Test and build** in the branch rules for `main`.

After both checks pass on `main`, the delivery job rebuilds the same commit with locked dependencies. The [packaging script](.github/package.sh) checks the compiled API health endpoint and the standalone web homepage before publishing `dime-<commit SHA>` as a workflow artifact for 14 days. A merge into `main` also triggers this step. No hosting target is configured.

The archive targets Linux x64 with Node 22. Extract `dime.tar.gz` and supply runtime configuration separately. Apply migrations to the target database before starting the API. Run `node dist/server.js` and `node dist/worker.js` as separate processes from `api/`, and `node server.js` from `web/`. The packaging check loads the API without starting its background simulator.

## API

| Method | Route | Description |
|---|---|---|
| GET | `/api/v1/health` | API liveness |
| GET | `/api/v1/health/ready` | PostgreSQL and Redis readiness |
| GET | `/api/v1/health/services` | Dependencies and background workers |
| GET | `/api/v1/wallet` | Signed-in user's simulated USD balance in cents |
| GET | `/api/v1/wallet/transactions` | Latest 50 wallet entries, newest first |
| POST | `/api/v1/orders` | Submit a simulated buy or sell with an `Idempotency-Key` header and optional `stopPriceCents` and `limitPriceCents` |
| GET | `/api/v1/orders` | Latest 50 orders and their trades |
| GET | `/api/v1/orders?status=open` | All waiting, open and partially filled orders for the signed-in user |
| DELETE | `/api/v1/orders/:id` | Cancel the unfilled remainder of your order |
| GET | `/api/v1/trades` | Latest 50 executions with price in cents |
| GET | `/api/v1/portfolio` | Signed-in account value, positions, realized and unrealized P&L and returns |
| GET | `/api/v1/holdings` | Open positions, total cost and rounded average cost in cents |
| GET | `/api/v1/stocks` | List stocks |
| GET | `/api/v1/stocks/history?minutes=60` | Chronological points for each symbol. Choose 5, 15 or 60 minutes. Defaults to 60. |
| GET | `/api/v1/watchlist` | List the signed-in user's starred symbols |
| PUT | `/api/v1/watchlist/:symbol` | Star a stock for the signed-in user |
| DELETE | `/api/v1/watchlist/:symbol` | Remove a star for the signed-in user |
| POST | `/api/v1/auth/signup` | Create an account |
| POST | `/api/v1/auth/login` | Log in, sets auth cookies |
| POST | `/api/v1/auth/refresh` | Rotate the refresh token, issue a new access token |
| POST | `/api/v1/auth/logout` | Invalidate the refresh token, clear cookies |

### Test WebSockets in Postman

Use **Import → Files** to load [Dime API](postman/Dime.postman_collection.json) and [Dime Local](postman/Dime%20Local.postman_environment.json). Skip the YAML folder. Select **Dime Local** as the active environment in both tabs.

1. Use the updated collection's **Login** request with a local test account. Run **Signup** first if needed. Login and Refresh read the access cookie from the response and update the local environment.
2. Choose **New → WebSocket** and enter `{{dime_ws_url}}`. Before connecting, add a header named `Cookie` with value `accessToken={{dime_access_token}}`.
3. Click **Connect**. Send `{{dime_subscribe}}` as text, or paste the literal JSON below. Expect a subscription acknowledgement, then AAPL and MSFT prices.
4. Send `{{dime_unsubscribe}}` to drop MSFT or `{{dime_invalid}}` to test validation. Save the socket tab once for reuse.
5. After code 4001, run **Refresh** or **Login**, reconnect and resubscribe. Disconnect before **Logout** to clear the local token. Keep token values private and never export a populated environment.

## Live price feed

1. Start the API and sign in with `POST /api/v1/auth/login`. Use the same host for login and the socket.
2. Connect a WebSocket client to `ws://localhost:4000/api/v1/ws` with the `accessToken` cookie. Browsers send matching cookies automatically. In Postman, use a WebSocket request and supply the login cookie if needed. Keep credentials out of saved requests.
3. Send a JSON text frame such as `{"type":"subscribe","symbols":["AAPL","MSFT"]}`. The reply lists the full active set, for example `{"type":"subscriptions","symbols":["AAPL","MSFT"]}`.
4. Wait for a simulator tick. To remove a symbol, send `{"type":"unsubscribe","symbols":["MSFT"]}`.

Example price frame (prices in dollars, timestamps in UTC)

```json
{
  "type": "prices",
  "data": [
    { "symbol": "AAPL", "price": 226.49, "updatedAt": "2026-12-23T10:00:00.000Z" }
  ]
}
```

Each connection starts with no subscriptions. Fetch `GET /api/v1/stocks` for initial values. The simulator attempts a tick every three seconds and skips busy intervals. Only successful writes produce quotes. Retain the previous price for missing symbols and use the last update time to detect stale quotes. Subscription acknowledgements confirm the filter only. Unknown symbols produce no quotes.

- Use at most 100 distinct uppercase symbols per connection and 4 KiB per message. Malformed commands receive an error frame.
- Browser origins must match `WEB_ORIGIN` (default `http://localhost:3000`). An invalid login returns HTTP 401 during upgrade. A disallowed origin returns 403.
- On close code 4001, refresh over HTTP and reconnect. Resend subscriptions on each connection. Logout clients should close their socket because access tokens remain valid until expiry.
- The server pings every 30 seconds and drops unresponsive or slow clients. Subscriptions live in memory on one API instance.

## Roadmap

1. **Live dashboard** — DB-backed stocks (done) → auth (done) → market simulator → testing and CI/CD (Phase 3.5) → WebSocket price feed → Redis pub/sub → frontend with Storybook → deploy
2. **Paper trading** — orders, holdings, P&L, an in-memory matching engine
3. **Kafka + alerts** — event-driven fan-out once there are real producers/consumers
4. **Proof** — load testing, metrics, a full architecture write-up

### Phase 3.5 — Testing and CI/CD

After the simulator is complete and before WebSockets, work through this checklist.

- [x] Set up Vitest, Supertest and an isolated PostgreSQL database with Testcontainers.
- [x] Write and run tests for existing auth flows, stock data and simulator behaviour. Fix regressions and record baseline coverage.
- [x] Configure lint, type checks, API tests, coverage and builds for pushes and pull requests.
- [x] Package and smoke-test successful builds from `main` for continuous delivery.
- [ ] Require the passing **Test and build** check before merging into `main`.
- [ ] Connect deployment when hosting is ready and verify each release with a health check.
- [ ] Verify the pipeline on a test branch by introducing a failing test, confirming it blocks merging, then fixing it and checking the successful run.

From this phase onward, include relevant tests with every feature and a regression test with each bug fix. Add component and browser tests as the dashboard takes shape.

### Phase 5 — Dashboard and Storybook

- [x] **5.1** Set up Storybook in `apps/web` with the dashboard’s shared styles, typography and colours.
- [x] **5.2** Build stock cards, charts, the watchlist and the connection indicator in isolation. Use fixed sample data to preview rising and falling prices, loading, empty, error and offline states.
- [x] **5.3** Connect the dashboard to the API and WebSocket feed. Keep stories independent of the running backend.
- [x] **5.4** Build Storybook and run Playwright dashboard flows in CI.
- [x] **5.5** Compare [Storybook screenshots](apps/web/README.md#visual-checks) in CI and upload differences on failure.

### Phase 6 — Simulated history and watchlists

Each tick updates the current price and records its history in one transaction per stock. The dashboard reloads the last hour on connection and reconnection, with up to 1,200 points per stock. Each point contains `time` in Unix milliseconds and `price` in USD. A stock without recent samples returns its last known quote with the original timestamp. Stored ticks currently have no automatic expiration.

Watchlist changes require an authenticated cookie. Repeating an add or removal returns HTTP 204. Adding an unknown symbol returns HTTP 404.

### Phase 7 — Redis price distribution

```text
Simulator worker → PostgreSQL (current price and history)
                 → Redis channel dime:prices → API :4000 → WebSocket clients
                                             → API :4001 → WebSocket clients
```

Each worker attempts a tick every three seconds. One worker holds a renewable 12-second Redis lease. A standby can take over on its first tick after expiry. Workers check ownership before publishing, and each database update checks that the previous price timestamp still matches. This reduces overlap but does not guarantee exactly-once execution across Redis and PostgreSQL.

All processes need the same PostgreSQL database and Redis instance. Use a separate Redis instance for each environment because Pub/Sub channels span logical databases. The default `REDIS_URL` is `redis://127.0.0.1:6379`. Redis also stores the shared simulator mode, which defaults to normal if the key is missing.

To try two servers, leave `npm run dev:v1` running and execute `PORT=4001 npm run dev --prefix apps/api` in another terminal. Connect authenticated WebSocket clients to ports 4000 and 4001 and subscribe to the same symbols. Compare their prices and timestamps. Run `npm run dev:worker --prefix apps/api` separately only for a standby or when starting processes individually.

Redis must be available at startup. During a Redis outage, workers cannot renew their leases and mode requests return HTTP 503. The dashboard marks quiet feeds as delayed. A restored subscription closes affected sockets with code 1012 so the browser reloads recent history and subscribes again. Pub/Sub has no replay. A committed price can miss publication if the worker exits between the two operations. PostgreSQL retains that price for the next history load.

### Phase 8 — Virtual wallet

Each account starts with $100,000 in simulated USD. Signup creates the account, wallet and opening credit together. Existing accounts receive the same credit during migration. Logging in again never resets the balance.

For an existing installation, run `npx prisma migrate deploy --config prisma7.config.ts` and `npm run db:generate` from `apps/api`, then restart the API.

In Postman, run **Login**, **Wallet Balance**, then **Wallet Transactions**. Amounts are integer cents encoded as JSON strings to preserve precision. A new account returns `"10000000"` and one `OPENING_CREDIT` entry.

### Phase 8.2 — Simulated market orders

After migrating and regenerating the client as above, log in and open **Market Orders** in Postman. Run **Buy AAPL**, **Holdings**, **Sell AAPL**, **Order History** and **Trade History**. Check **Wallet Transactions** for the debit and credit linked by trade ID.

Send `{"symbol":"AAPL","side":"BUY","quantity":2}` with `Idempotency-Key: demo-buy-1`. Use a different key for each intentional order. A new order returns 201. Repeating a successful request returns 200 with the same order and its current fill status, even after a price change. Reusing a successful key for different inputs returns 409. Rejected requests leave no order or reserved key.

Only whole shares are supported. Market orders take available opposing limits at the stored quote or better and fill the remainder at that quote, which may be stale if the simulator stops. Each market order fills completely or fails. Insufficient cash or shares returns 409. A wallet row lock serializes orders for each account. The order, trade, position, wallet balance and ledger entry commit together. Partial sales retain proportional cost rounded to the nearest cent. Selling the last share removes the position.

### Phase 8.3 — Portfolio and P&L

In Postman, run **Login**, then **Portfolio**. Send it again after a simulator tick or a trade. Each response uses one PostgreSQL snapshot. Check each position's `quoteUpdatedAt` for the age of its last stored quote. Money amounts are strings in USD cents. Percentage strings are rounded to two decimal places.

- Portfolio value equals cash plus the market value of open positions.
- Unrealized P&L equals market value minus remaining cost. Realized P&L equals total P&L minus unrealized P&L, including all closed positions.
- Open return divides unrealized P&L by remaining cost. It is null with no holdings. Account return divides total P&L by the opening credit, currently the only external cash flow.

Buying ten shares at $150 and holding them at $180 gives $300 of unrealized profit. That is a 20% return on the $1,500 investment and a 0.30% return on a $100,000 account.

### Phase 8.4 — Trading dashboard

Sign in and wait for **Simulator live**. Select a stock on **Overview** or **Watchlist**, choose **Buy** or **Sell**, enter whole shares and review the estimate. Confirm to submit a simulated market order. The actual fill can differ from the estimate.

**Portfolio** shows current holdings and returns. Select a position to return to its chart. **Activity** shows executions from the latest 50 orders. If a response is lost, **Retry same order** reuses the order key while the ticket stays open. After closing or reloading, check Activity before submitting a new order.

### Phase 9 — Matching and limit orders

For an existing installation, run `npx prisma migrate deploy --config prisma7.config.ts` and `npm run db:generate` from `apps/api`. Restart the API and simulator worker.

Select **Buy** or **Sell**, switch to **Limit**, enter the maximum purchase price or minimum sale price in USD, and review. Check **Activity → Open orders** to see fills or cancel the remaining quantity. The dashboard refreshes the account every three seconds while it has open orders. For a Postman walkthrough, run **Login**, then the requests in **Limit Orders** in sequence.

Send `{"symbol":"AAPL","side":"BUY","quantity":3,"limitPriceCents":9950}` to reserve up to $298.50. The API uses integer cents. Omit both price fields for a market order. Reuse the key only to retry the same request. An order that would trade against its own account is rejected.

- The engine loads the active book for one symbol into memory inside a PostgreSQL transaction. The stock row serializes changes for that symbol. Participant wallets lock in a consistent order across symbols. Resting orders survive restarts.
- Buys take the cheapest eligible asks and sells take the highest eligible bids. Earlier sequence numbers win ties. Trades between users execute at the resting order's price. Any unfilled limit quantity stays open until matched or cancelled.
- Each simulator tick supplies up to 100 shares per side per symbol at its new price. This is simulated liquidity. The price update, fills, positions and ledger entries commit together. The simulator remains the chart price source.
- Open buys reserve their remaining quantity times the limit. Open sells reserve shares. The portfolio reports spendable cash and sellable shares separately from total assets. Cancelling releases the unused reservation and preserves all prior trades.
- Orders move from `OPEN` to `PARTIALLY_FILLED`, `FILLED` or `CANCELLED`. Immediate fills can start at `FILLED`. Repeating a cancellation is safe. A filled order returns 409 on cancellation.

### Phase 9.1 — Conditional orders

The **Buy** and **Sell** tickets show a short explanation for each order type. All orders require a whole-share quantity. The dashboard accepts prices in USD and sends integer cents to the API.

| Tab | Additional fields on POST /api/v1/orders | What happens |
|---|---|---|
| Market | None | Execute immediately at available simulated prices. |
| Limit | `limitPriceCents` | Buy at or below the limit, or sell at or above it. |
| Stop | `stopPriceCents` | Activate a market order when the simulator reaches or crosses the stop. The fill can be worse than the stop. |
| Stop Limit | Both | Activate a limit order once. The order can remain open if the price moves past the limit. |

Set a buy stop above the current quote or a sell stop below it. For example, with AAPL at $230, submit `{"symbol":"AAPL","side":"BUY","quantity":1,"stopPriceCents":25000,"limitPriceCents":25200}`. A tick at $260 activates the order. Without a qualifying seller, the order waits for $252 or less, even after a restart.

**Activity** shows waiting stops, active limits, fills and cancellation reasons. Waiting orders do not participate in matching. A triggered limit receives queue priority at activation. Selling reserves shares. Buying reserves cash at the limit if provided, otherwise at the stop. A market buy triggered above its reservation can use additional free cash. If that is insufficient, the order is cancelled without consuming other reservations.

In Postman, run **Login** and **List Stocks**, then open **Stop Orders**. Adjust the example buy stop above the latest quote. Each placement saves its own order ID for cancellation. A retry with the original key returns the existing order, including its current status.

### Phase 10.1 — Local Kafka

The official Apache Kafka 4.4.0 image runs one combined KRaft broker and controller. The host listener is bound to `127.0.0.1:9092`. A client inside the Compose network can use `KAFKA_BROKERS=kafka:29092`. Both listeners use plaintext for local development. A single replica provides no failover.

From the repository root, with API dependencies installed, run

```bash
docker compose up -d --wait kafka
npm run kafka:setup --prefix apps/api
npm run kafka:smoke --prefix apps/api
```

Setup creates missing topics and checks their partition and replica counts. Each new topic has three partitions, one replica and a 24-hour retention setting. Kafka cleans up old segments periodically, so expiry is approximate. Automatic topic creation is disabled.

| Topic | Purpose |
|---|---|
| `dime.orders.v1` | Order state snapshots |
| `dime.trades.v1` | Individual trade executions |
| `dime.smoke.v1` | Test messages only |

The smoke test publishes one unique event, disconnects the producer and reads the event with a fresh consumer group. Compare the ID, partition and offset on the Published and Received lines. To replay without publishing again, replace `EVENT_ID` below with that ID.

```bash
npm run kafka:smoke --prefix apps/api -- EVENT_ID
```

The named `dime_kafka_data` volume preserves records across container recreation. Keep the cluster ID stable. Avoid volume removal commands, which can also erase local PostgreSQL data. The API and simulator still work without Kafka. To run just their dependencies, use `docker compose up -d --wait postgres redis`.

### Phase 10.2 — Transactional outbox

The full development command includes the publisher. To run it individually after database and Kafka setup, use the following command.

```bash
npm run dev:publisher --prefix apps/api
```

For the compiled version, run `npm run build --prefix apps/api` followed by `npm run start:publisher --prefix apps/api`. Restart the API and simulator after regenerating Prisma.

Each new order change and fill writes an `OutboxEvent` inside the same PostgreSQL transaction as the business data. A rollback removes both. Replaying an existing request adds no events. Existing history is not backfilled. Redis continues to deliver price ticks.

The [v1 contract](apps/api/src/kafka/trading.events.ts) uses the order ID as the Kafka key. Each JSON message contains `eventId`, `type`, `version`, `occurredAt` (UTC), `orderId` and `payload`. Prices are integer cents.

| Topic | Event | Meaning |
|---|---|---|
| `dime.orders.v1` | `OrderPlaced` | Initial state including immediate fills or a waiting stop |
| `dime.orders.v1` | `OrderTriggered` | Successful stop activation including any immediate fills |
| `dime.orders.v1` | `OrderFillUpdated` | Remaining quantity and status after a resting order fills partially or fully |
| `dime.orders.v1` | `OrderCancelled` | Manual cancellation or failed stop activation with its reason |
| `dime.trades.v1` | `TradeExecuted` | One persisted trade with trade ID, side, quantity and execution price. A match between users produces one trade per side. |

The publisher claims one row for 60 seconds and waits for Kafka acknowledgement before setting `publishedAt`. Failures retry with exponential backoff capped at 60 seconds. A pending row blocks later rows for that order only. Consumers can receive the two topics in different orders. Delivery is **at least once**. A crash after acknowledgement can repeat a message, so consumers must deduplicate by `eventId`.

To check recovery, stop the publisher, place a simulated order and run this query in PostgreSQL. Restart the publisher and check that the same IDs acquire publication timestamps.

```sql
SELECT "eventId", type, attempts, "publishedAt"
FROM "OutboxEvent" ORDER BY sequence DESC LIMIT 10;
```

Published rows remain in PostgreSQL until manual cleanup. Kafka retention applies only to broker records.

### Phase 10.3 — Trading activity consumer

For isolated debugging with `npm run dev:core`, start these two processes in separate terminals. Both are included in the full development command.

```bash
npm run dev:publisher --prefix apps/api
npm run dev:consumer --prefix apps/api
```

The compiled consumer runs with `npm run start:consumer --prefix apps/api` after building the API. The group `dime-trading-activity-v1` subscribes to both trading topics. On first start it reads the oldest retained messages. Restarts resume from the group's committed offsets. If downtime exceeds Kafka retention, older events can be missing from this log. Orders and trades in PostgreSQL remain authoritative.

Place a simulated market order and inspect the latest activity in PostgreSQL. A single fill produces one `OrderPlaced` and one `TradeExecuted`. Either can arrive first.

```sql
SELECT "eventId", "orderId", type, "receivedAt"
FROM "TradingActivity" ORDER BY "receivedAt" DESC LIMIT 10;

SELECT topic, partition, "offset", reason
FROM "RejectedTradingEvent" ORDER BY "receivedAt" DESC LIMIT 10;
```

The consumer validates the v1 schema, Kafka key and topic. Each valid event inserts one activity row with a unique event ID. Replays hit the same primary key and have no further effect. The consumer never settles a trade or changes a balance.

Malformed records are saved with their original bytes and Kafka position for investigation. Treat this table as sensitive. The consumer commits the next offset only after processing succeeds or PostgreSQL records a rejection or failed delivery. If recovery storage is unavailable the offset remains uncommitted. A crash between the write and the offset commit is safe to replay. Neither table has automatic cleanup yet.

### Phase 10.4 — Trade notifications

The root `npm run dev:v1` includes all three Kafka workers. To start only the workers, use `npm run dev:events`.

If the publisher and activity consumer are already running, add just `npm run dev:notifications --prefix apps/api`. The compiled worker runs with `npm run start:notifications --prefix apps/api` after building the API.

Sign in, open a second tab and place a simulated market order. Both tabs should show a toast and an unread badge. Click the bell to see recent events. Click a blue dot to mark that row as read, or use **Mark all as read**. Close the dashboard, place an order through the API and sign back in to check offline history. Storybook examples are under **Trading → Notifications**.

| Authenticated endpoint | Result |
|---|---|
| `GET /api/v1/notifications` | Latest 50 notifications and total unread count |
| `PATCH /api/v1/notifications/:id/read` | Mark one owned notification as read |
| `PATCH /api/v1/notifications/all/read` | Mark all owned notifications as read, including older rows |

The independent `dime-notifications-v1` group reads `dime.orders.v1`. Each order snapshot can produce one notification for a fill, partial fill, activated stop, cancellation or failed activation. A stop that fills immediately produces a combined alert. New fill snapshots include quantity and average price in cents. Older snapshots show cumulative quantity. The event ID is the notification primary key, so replays preserve read status.

PostgreSQL stores history before Redis signals connected API instances. Authenticated sockets receive `{"type":"notifications","id":"…"}` on creation or `{"type":"notifications"}` after read changes. The client fetches its own history again on reconnect, focus, opening the bell and once a minute. Missed live signals can delay an update. If the worker falls behind Kafka retention, expired events need a separate backfill. Stored notifications currently have no automatic expiry.

### Phase 10.5 — Event recovery

Run the following from the repository root after migrating PostgreSQL and regenerating Prisma. Use the CLI only with a trusted database connection. The failed delivery table contains account and order data.

```bash
npm run kafka:ops --prefix apps/api -- status
npm run kafka:ops --prefix apps/api -- failures
npm run kafka:ops --prefix apps/api -- replay FAILURE_UUID
npm run kafka:ops --prefix apps/api -- cleanup
```

- **Status** reports unpublished events, unresolved failures, malformed records and a snapshot of each consumer group's members and partition lag. Zero members means the group is offline even if lag is zero. Uninitialized groups count retained offsets from the low watermark. Expired offsets indicate a retention gap that needs investigation.
- **Retries** apply to valid handler writes. After the initial attempt, retries wait 250, 500 and 1,000 ms. Persistent failures go to the PostgreSQL dead-letter queue, keyed by consumer group and event ID. Subsequent records can proceed. Invalid bytes and incompatible schemas remain in `RejectedTradingEvent` for separate investigation.
- **Replay** uses the ID from `failures` (oldest 50 unresolved rows). Fix the cause first. Replay calls only the affected handler using the original event ID. It never places another order or rewinds Kafka. Both handlers deduplicate by event ID. Verify the resulting row and rerun `failures`. A failed replay stays open.
- **Cleanup** previews up to 500 rows published over seven days ago. Require activity history, any expected notification and no unresolved failure. Use `npm run kafka:ops --prefix apps/api -- cleanup --apply` to delete one eligible batch. The command rechecks eligibility. It preserves pending rows, consumer history, deduplication keys and the failure queue. No automatic deletion is scheduled.

### Phase 11.1 — Structured logging

The API, simulator, publisher and both consumers write Pino JSON to stdout. Each record includes a UTC timestamp, level, service, process ID and event name (`msg`). The root development command also prefixes each line with a process label. Run a compiled entry point directly for plain JSON. The Next.js dashboard and administrative CLI keep their normal output.

By default, logs include request summaries, worker startup and failures. Enable detailed delivery and simulator logs temporarily with `LOG_LEVEL=debug npm run dev:v1` or set `LOG_LEVEL` in `apps/api/.env` and restart. The test default is `silent`.

1. Run `curl -i http://localhost:4000/api/v1/health`. Match the response's `X-Request-Id` to `requestId` in `http.completed`. The API generates this ID for each request.
2. For a successful order, use the request log's `orderId` to find `outbox.sent` at debug level. One order can generate multiple event IDs.
3. Follow each `eventId` through `delivery.completed`, `delivery.retry`, `delivery.quarantined` or `notification.saved`. A saved notification confirms persistence. A subsequent `notification.live.failed` means the browser may need to reload history.
4. If delivery logs are absent, check worker membership and queued events with `npm run kafka:ops --prefix apps/api -- status`.

HTTP logs record route templates, status and duration in milliseconds. Unknown routes and early parser failures use `unmatched`. Interrupted requests use the synthetic log status 499. Unexpected HTTP errors return generic JSON. Avoid logging raw URLs, request bodies, headers, SQL, exceptions and Kafka payloads. Keep logs private because they contain operational IDs.

### Phase 11.2 — Service health

Run these checks after starting the application. Allow a few seconds for the first simulator tick and Kafka group assignments.

```bash
curl -i http://localhost:4000/api/v1/health
curl -i http://localhost:4000/api/v1/health/ready
curl -i http://localhost:4000/api/v1/health/services
```

- **Liveness** preserves the lightweight API response used by release packaging. It performs no dependency checks.
- **Readiness** checks a PostgreSQL query and a Redis read. Kafka downtime can delay delivery while the trading API continues saving orders and outbox events.
- **Services** includes readiness plus Kafka topic leaders, the simulator, publisher and both consumer groups. Use this for diagnostics. Running only `dev:core` will normally show degraded services.

Readiness and services return HTTP 200 when every required check is up and 503 otherwise. An unknown worker means its monitoring dependency could not report a result. Probes run concurrently, share results for three seconds and have a two-second response deadline. No addresses, exception text or credentials are returned.

The simulator refreshes a Redis marker when the active lease owner publishes quotes. An empty stock table will show the simulator as down. The publisher refreshes a marker after successful outbox polls, including idle polls. Markers expire after 15 seconds. The Kafka check requires leaders for both trading topics. Each consumer group must have stable membership with at least one member. Group membership can take time to reflect an abrupt crash. Check `npm run kafka:ops --prefix apps/api -- status` for actual consumer lag and pending events.

### Phase 11.3 — Prometheus metrics

Start Dime with `npm run dev:v1` after the normal setup. On Docker Desktop, start the optional monitoring container from the repository root.

```bash
docker compose up -d prometheus
```

Open [Prometheus targets](http://127.0.0.1:9090/targets) and allow at least one 10-second scrape. Each Node process exposes a separate loopback-only `GET /metrics` endpoint. The application port stays separate. This configuration relies on Docker Desktop reaching the host via `host.docker.internal`. Native Linux Docker may require a different networking setup. The Prometheus UI binds to localhost and uses a named volume with seven-day and 512 MB retention settings.

| Process | Metrics port | Signals |
|---|---:|---|
| API | 9400 | HTTP response status and latency, WebSocket connections and queued messages, dependency health, backlog and consumer lag |
| Simulator | 9401 | Scheduled runs, skipped intervals and individual quote write outcomes |
| Publisher | 9402 | Kafka send acknowledgements and failures |
| Activity | 9403 | Processing attempts and distinct order snapshots by status |
| Notifications | 9404 | Processing attempts, retries, quarantines and malformed records |

All five processes expose default Node.js metrics. Use `METRICS_PORT=0` to disable a listener or set a different port for a second instance and add the target to `monitoring/prometheus.yml`. The first listener keeps its port if a second process attempts to reuse it. A metrics bind error logs a warning and leaves the business process running.

Try these queries individually in the [Prometheus query editor](http://127.0.0.1:9090/query).

```promql
up{job="dime"}
sum by (route) (rate(dime_http_requests_total[5m]))
sum(rate(dime_http_requests_total{status=~"5.."}[5m]))
histogram_quantile(0.95, sum by (le, route) (rate(dime_http_request_duration_seconds_bucket[5m])))
dime_websocket_connections
dime_dependency_up
dime_event_backlog
dime_collector_up
sum by (group, topic) (dime_kafka_consumer_lag)
```

Rates need multiple scrapes and traffic. A P95 value is an estimate from histogram buckets in seconds. The HTTP labels use route templates, never account or order IDs. WebSocket counters measure sends queued by the server. Order snapshots reflect activity ingestion time, and one order can have several snapshots. The API reads shared backlog and partition offsets during scrapes. When scaling to multiple APIs, deduplicate those shared series before summing. If a collector fails, its `dime_collector_up` becomes zero and its stale measurements are omitted.

### Phases 11.4 and 11.5 — Grafana dashboards and searchable logs

After the normal Docker Desktop setup, run these commands from the repository root. The first command starts Prometheus, Grafana, Loki and Alloy. It also creates a private log directory. Restart any already-running Dime processes once so they detect it.

```bash
npm run monitoring
npm run dev:v1
```

Open [Dime in Grafana](http://127.0.0.1:3001/d/dime-overview) as `admin`. Get the initial password locally with `cat monitoring/.grafana-password`. Keep this ignored file private. Grafana stores the account in its Docker volume, so replacing the file won't reset an existing account.

The dashboard refreshes every ten seconds. It shows the five processes, dependency health, Kafka lag, HTTP traffic, simulator writes and resource use. Allow two scrapes for rate charts. The service, level and text filters apply to logs only.

To trace a request, run `curl -i http://localhost:4000/api/v1/health`. Copy the response's `X-Request-Id` into the dashboard search box and press Enter. In Grafana Explore, select Loki and try either query separately.

```logql
{app="dime", service="api"} | json | requestId="REPLACE_WITH_ID"
{app="dime", level=~"warn|error|fatal"}
```

Pino sends the same redacted JSON to the terminal and to `apps/api/.logs/`. Each service has one active file and up to three archives, rotating daily or at 10 MB. Run one writer per service. Set `LOG_FILES=off` before starting Dime to use terminal output only. Stopping Docker alone leaves file logging enabled.

Alloy reads active files through a read-only mount and saves its positions in a Docker volume. Request IDs stay in the JSON to avoid a separate index entry per request. Earlier terminal output cannot be recovered, and rotation while Alloy is offline can leave gaps. Loki stores logs in its own volume with seven-day retention and asynchronous cleanup. Monitor disk space as there is no hard size cap. Grafana listens on loopback. Loki and Alloy have no published ports.

### Phase 11.6 — Discord alerts

Run `npm run monitoring` from the repo root to load the Dime rules. With no webhook they stay paused. To enable delivery, start all five Dime processes, then set `DISCORD_WEBHOOK_URL` in `monitoring/.env` using the format in `monitoring/.env.example`. Create the private file only if it doesn't exist. Run `npm run monitoring` again after changing the URL or rules. This can send alerts to the configured channel.

Keep the webhook private. Git ignores the local file, and the generated provisioning YAML contains only a variable reference. Anyone with Docker admin access can inspect the Grafana container environment. Rotate the webhook in Discord if exposed.

Check [Grafana alert rules](http://127.0.0.1:3001/alerting/list) and allow about a minute for initial routing. The `dime-discord` contact point sends grouped firing and recovery messages. Unchanged firing groups repeat after four hours. Testing the contact point posts a real message.

| Signal | Condition | Sustained for |
|---|---|---|
| Process metrics, dependency or worker health, Kafka, lag or backlog collector | Unreachable or unhealthy | 1 minute |
| HTTP latency | Five-minute p95 above 500 ms | 2 minutes |
| HTTP errors | More than 5% of requests return 5xx over five minutes | 2 minutes |
| Consumer lag | Over 100 messages per group and topic | 2 minutes |
| CPU | Five-minute average above 80% of one core per process | 5 minutes |
| Failed deliveries | At least one unresolved failure | 5 minutes |

Stopping Dime while monitoring runs can trigger alerts. To pause Dime rules, empty the URL and rerun `npm run monitoring`. This does not revoke the webhook or remove an existing Grafana contact point. Local Grafana cannot report a host shutdown. Run `node --test monitoring/alerts.test.mjs` to check configuration without contacting Discord.

### Phase 11.7 — k6 performance tests

See the [isolated benchmark guide](apps/api/performance/README.md) and [local results](apps/api/performance/REPORT.md). Both profiles exercise sudden connection bursts and can fail the reliability threshold.

## Staging

Follow the [isolated HTTPS deployment guide](deploy/README.md) before public access. The next staging target is the [Dell laptop running Ubuntu Server](deploy/ubuntu-server.md).

## License

ISC
