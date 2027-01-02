import kafkaJS, { type Kafka } from "kafkajs";
import { topics } from "@dime/event-contracts";
import { LedgerEngine, groupId, SplitBatch } from "./engine.js";

import { recover } from "./recovery.js";
export { emptyState, replay, type State } from "./state.js";
export { saveSnapshot, loadSnapshot } from "./recovery.js";

export function startWorker(
  kafka: Kafka,
  maxQuoteAgeMs: number,
  options: { snapshotDir?: string; lineage: string; checkpointEvery?: number },
) {
  if (!options.lineage) throw new Error("A topic generation is required");
  return startFreshWorker(kafka, maxQuoteAgeMs, options);
}
export async function startFreshWorker(
  kafka: Kafka,
  maxQuoteAgeMs: number,
  recovery?: { snapshotDir?: string; lineage: string; checkpointEvery?: number },
) {
  const admin = kafka.admin();
  const producer = kafka.producer({
    transactionalId: "dime.execution.v1.partition-0",
    idempotent: true,
    maxInFlightRequests: 1,
    allowAutoTopicCreation: false,
    createPartitioner: kafkaJS.Partitioners.DefaultPartitioner,
    retry: { retries: 8, initialRetryTime: 10 },
  });
  const consumer = kafka.consumer({
    sessionTimeout: 10_000,
    heartbeatInterval: 2_500,
    groupId,
    allowAutoTopicCreation: false,
    readUncommitted: false,
    retry: { restartOnFailure: async () => false },
  });
  let engine: LedgerEngine;
  let source = "";
  let checkpointMs = 0,
    decisions = 0,
    transactions = 0,
    commitMs = 0,
    lastSnapshot = 0,
    lastOffset = "-1",
    fills = 0,
    rejections = 0,
    replays = 0;
  let writing: Promise<void> | undefined;
  function scheduleCheckpoint() {
    if (!recovery?.snapshotDir || !engine || engine.halted || writing || decisions === lastSnapshot) return;
    const boundary = decisions;
    const started = performance.now();
    writing = engine
      .persist(recovery.snapshotDir, source)
      .then(() => {
        checkpointMs = performance.now() - started;
        lastSnapshot = boundary;
      })
      .catch(fail)
      .finally(() => {
        writing = undefined;
      });
  }
  async function checkpoint() {
    const target = decisions;
    if (writing) await writing;
    if (!fault && lastSnapshot < target) {
      scheduleCheckpoint();
      await writing;
    }
    if (fault) throw fault;
  }
  let stopped = false;
  let fault: unknown;
  let joined = false;
  const fail = (error: unknown) => {
    fault ??= error;
    stopped = true;
  };
  consumer.on(consumer.events.CRASH, (e) => fail(e.payload.error));
  consumer.on(consumer.events.REBALANCING, () => {
    if (joined) fail(new Error("Partition revoked"));
  });
  consumer.on(consumer.events.GROUP_JOIN, () => {
    if (joined) fail(new Error("Group ownership changed"));
    joined = true;
  });
  async function close() {
    stopped = true;
    try {
      await consumer.disconnect();
      if (!fault) await checkpoint();
    } finally {
      await writing;
      await producer.disconnect();
    }
  }
  try {
    await admin.connect();
    try {
      const names = await admin.listTopics();
      for (const topic of [topics.commands, topics.ledger]) {
        if (!names.includes(topic)) throw new Error("Missing topic: " + topic);
      }
      await producer.connect();
      // Obtain the transactional epoch before capturing the recovery boundary.
      await (await producer.transaction()).abort();
      const led = await admin.fetchTopicOffsets(topics.ledger);
      const cmd = await admin.fetchTopicOffsets(topics.commands);
      if (led.length !== 1 || cmd.length !== 1) throw new Error("Expected one partition");
      const offsets = await admin.fetchOffsets({ groupId, topics: [topics.commands] });
      const cursor = BigInt(offsets[0]?.partitions[0]?.offset ?? "-1");
      if (!recovery && (cursor !== -1n || led[0].high !== "0")) throw new Error("History requires recovery");
      if (
        (cursor === -1n && led[0].high !== "0") ||
        cursor > BigInt(cmd[0].high) ||
        (cursor < 0n ? 0n : cursor) < BigInt(cmd[0].low)
      )
        throw new Error("Inconsistent command history");
      source = JSON.stringify([
        (await admin.describeCluster()).clusterId,
        topics.ledger,
        topics.commands,
        recovery?.lineage,
      ]);
      const state = await recover(
        kafka,
        source,
        cursor < 0n ? -1n : cursor - 1n,
        BigInt(led[0].low),
        BigInt(led[0].high),
        recovery?.snapshotDir,
      );
      lastOffset = String(state.last);
      engine = new LedgerEngine(producer, maxQuoteAgeMs, state);
    } finally {
      await admin.disconnect();
    }
    await consumer.connect();
    await consumer.subscribe({ topic: topics.commands, fromBeginning: true });
    await consumer.run({
      autoCommit: false,
      eachBatchAutoResolve: false,
      eachBatch: async ({ batch, isRunning, isStale, heartbeat, resolveOffset }) => {
        const owns = () => !stopped && isRunning() && !isStale() && batch.partition === 0;
        try {
          for (let i = 0; i < batch.messages.length;) {
            if (stopped) return;
            let count = Math.min(32, batch.messages.length - i);
            const start = performance.now();
            let records;
            for (;;) {
              try {
                records = await engine.processBatch(batch.messages.slice(i, i + count), owns);
                break;
              } catch (error) {
                if (!(error instanceof SplitBatch) || count === 1) throw error;
                count = Math.max(1, Math.floor(count / 2));
              }
            }
            transactions++;
            commitMs += performance.now() - start;
            for (const record of records) {
              if ("events" in record) {
                const first = record.events[0];
                if (
                  first.type === "OrderAccepted" &&
                  first.payload.status === "FILLED" &&
                  first.payload.terms.kind === "MARKET"
                )
                  fills++;
                if (first.type === "OrderRejected" || first.type === "CommandRejected") rejections++;
              } else replays++;
            }
            i += count;
            decisions += count;
            lastOffset = batch.messages[i - 1].offset;
            resolveOffset(lastOffset);
            await heartbeat();
            if (decisions - lastSnapshot >= (recovery?.checkpointEvery ?? 10000)) scheduleCheckpoint();
          }
        } catch (error) {
          fail(error);
          throw error;
        }
      },
    });
    return {
      close,
      get fault() {
        return fault;
      },
      checkpoint,
      metrics: () => ({
        ...engine.indexSizes(),
        checkpointMs,
        checkpoint_active: Number(Boolean(writing)),
        checkpoint_decisions: lastSnapshot,
        decisions,
        transactions,
        commitMs,
        lastOffset,
        fills,
        rejections,
        replays,
      }),
      read: engine.read.bind(engine),
      snapshot: engine.snapshot.bind(engine),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
