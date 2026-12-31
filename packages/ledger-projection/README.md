# Phase 12.7 · PostgreSQL ledger projection

The worker builds read models from committed records on dime.ledger.v1.
It does not participate in order execution. The V1 API, Prisma migrations
and root development command remain unchanged.

## Verify locally

Use Node 22.17+ and Docker. Run the broker suites sequentially. This test
starts temporary Kafka 4.4.0 and PostgreSQL 16 containers on loopback ports
19095 and 15438. It uses a random database password and no existing volumes.

```sh
for package in event-contracts trading-domain command-intake execution-ledger ledger-projection; do
  npm ci --prefix packages/$package && npm test --prefix packages/$package || exit 1
done
npm run test:broker --prefix packages/ledger-projection
```

## Integration

Use a dedicated development database and a configured pg.Pool. Install
schema.sql once with a schema owner. The worker only needs schema USAGE
and table access for SELECT, INSERT, UPDATE and DELETE in dime_v2.
Use one worker for the single ledger partition.

```ts
import { installSchema, startProjection } from "@dime/ledger-projection";

await installSchema(migrationPool);
const worker = await startProjection(kafka, projectionPool);
// Monitor worker.fault. On shutdown stop the worker before closing its pool.
await worker.close();
await projectionPool.end();
```

The worker reads committed Kafka records in order and projects up to 32
records per SQL transaction. It locks the checkpoint, checks command order,
records each event ID, applies wallet movements once per trade leg, replaces
positions and updates the next ledger offset. A CommandReplay resolves to
the original receipt without applying financial changes again. Ledger
offsets can skip transaction markers. Monetary values are bigint cents.

Kafka acknowledgement follows SQL commit. Restart seeks to the database
checkpoint, including after a missed Kafka acknowledgement. Exact redelivery
is harmless. A conflicting digest, reused event ID at another offset, wrong
cluster, missing history or failed write stops processing. Investigate the
fault, repair the cause and restart. Never skip an authoritative event.

## Reads

```sql
SELECT * FROM dime_v2.available_cash WHERE user_id = $1;
SELECT * FROM dime_v2.available_positions WHERE user_id = $1;
SELECT * FROM dime_v2.receipts WHERE actor = $1 AND command_id = $2;
SELECT next_offset FROM dime_v2.checkpoint WHERE singleton;
```

Read the checkpoint and data in one consistent snapshot. A required ledger
offset is visible when next_offset exceeds it. Until then the read model
may be stale. The engine remains responsible for spending decisions.

This checkpoint restores the projection only. It cannot restore the trading
engine. Production still needs retention planning, topic lineage checks
across recreation, supervised restarts and measured lag under load.
