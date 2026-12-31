# Execution ledger · Phases 12.6–12.9

An isolated V2 worker for development clusters. The root `npm run dev` starts this worker. Do not point this worker at a live trading cluster.

## Verify

Run from the repository root with Node 22.17+ and Docker Desktop running.
The integration test creates and removes its own single-node Kafka broker on
127.0.0.1:19095. Run the two broker suites sequentially.

```sh
for package in event-contracts trading-domain command-intake execution-ledger; do
  npm ci --prefix packages/$package && npm test --prefix packages/$package || exit 1
done
npm run test:broker --prefix packages/execution-ledger
```

## Lifecycle

Provision dime.commands.v1 and dime.ledger.v1 with one partition each.
Use one worker on an isolated cluster with intact committed history.
Keep the lineage stable until the topics are recreated.
Pass an explicitly chosen maximum quote age in milliseconds.

```ts
const worker = await startWorker(kafka, maxQuoteAgeMs, {lineage: "sandbox-1", snapshotDir});
// Monitor worker.fault and stop serving if set.
const wallet = worker.read(userId, symbol);
await worker.close();
```

The worker processes up to 32 commands in order per transaction. It validates the command
key and envelope, stages financial changes, writes a validated ledger record,
and sends the next input offset in the same Kafka transaction. Only a
successful commit publishes staged state. Rejections also advance the offset.
A failure before commit aborts. An uncertain commit halts execution without
trying to abort or guessing which effects occurred.

Downstream consumers must read committed records and parse ledgerRecord.
A decision carries events. A CommandReplay links a receipt to an earlier
command offset and ID, including for a prior rejection. Resolve the alias
without reapplying financial effects. Match retries by principal, command
type, key and parsed economic payload. Placement ignores generated order IDs.
Credit IDs are checked independently. Offsets are decimal strings.

## Scope

- Quotes activate eligible stops in arrival order, then apply up to 100
  simulated shares per side. A trigger that cannot be funded releases its hold.
- startFreshWorker rejects existing history. startWorker acquires a producer
  epoch, checks partition counts, loads the latest verified snapshot and
  consumes committed facts to the command group checkpoint. A missing or
  damaged snapshot falls back to earlier snapshots or full ledger replay.
  Protect the snapshot directory. These local files contain financial data.
- Checkpoint every 10,000 decisions and on clean shutdown. Preserve the
  ledger and group offsets. If recovery cannot reconcile the pair, stop
  and investigate the source history before allowing writes.
- Current indexes grow with traffic. Oversized decisions above 900,000 bytes
  halt execution. Production needs admission limits, retention planning,
  verified recovery, replication and failover testing.
- The Docker test verifies ordering, replay, transaction rollback and offsets
  on a single broker. It does not measure throughput or host-loss durability.
