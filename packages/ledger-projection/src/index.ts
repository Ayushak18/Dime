import type { DashboardUpdates } from "./dashboard.js";
import { topics } from "@dime/event-contracts";
import type { Kafka } from "kafkajs";
import type { Pool } from "pg";
import { projectBatch } from "./project.js";
export { installSchema } from "./project.js";

const topic = topics.ledger;
export const groupId = "dime.postgres.projection.v1";

export async function startProjection(
  kafka: Kafka,
  pool: Pool,
  afterCommit?: (updates: DashboardUpdates) => void,
) {
  const admin = kafka.admin();
  const consumer = kafka.consumer({
    sessionTimeout: 10_000,
    heartbeatInterval: 2_500,
    groupId,
    allowAutoTopicCreation: false,
    readUncommitted: false,
    retry: { restartOnFailure: async () => false },
  });
  let fault: unknown;
  let ready = false;
  let cluster: string;
  let offset: string;
  consumer.on(consumer.events.CRASH, (e) => {
    fault ??= e.payload.error;
    ready = false;
  });
  async function close() {
    ready = false;
    await consumer.disconnect();
  }
  try {
    await admin.connect();
    try {
      if (!(await admin.listTopics()).includes(topic)) throw new Error("Missing ledger topic");
      const partitions = await admin.fetchTopicOffsets(topic);
      if (partitions.length !== 1 || partitions[0].partition !== 0)
        throw new Error("Expected a single ledger partition");
      cluster = (await admin.describeCluster()).clusterId;
      const state = (await pool.query("SELECT * FROM dime_v2.checkpoint WHERE singleton")).rows[0];
      if (!state || !cluster || (state.cluster_id && cluster !== state.cluster_id))
        throw new Error("Ledger source mismatch");
      offset = state.next_offset;
      if (BigInt(offset) < BigInt(partitions[0].low) || BigInt(offset) > BigInt(partitions[0].high))
        throw new Error("Ledger history unavailable for SQL checkpoint");
    } finally {
      await admin.disconnect();
    }
    await consumer.connect();
    await consumer.subscribe({ topic, fromBeginning: true });
    await consumer.run({
      autoCommit: false,
      eachBatchAutoResolve: false,
      eachBatch: async ({ batch, heartbeat, isRunning, isStale, resolveOffset }) => {
        try {
          if (batch.partition !== 0) throw new Error("Unexpected ledger partition");
          for (let i = 0; i < batch.messages.length; i += 32) {
            if (!ready || !isRunning() || isStale()) return;
            const messages = batch.messages.slice(i, i + 32);
            const updates: DashboardUpdates = { prices: [], alerts: [] };
            const next = await projectBatch(pool, cluster, messages, updates);
            afterCommit?.(updates);
            if (!ready || !isRunning() || isStale()) return;
            await consumer.commitOffsets([{ topic, partition: 0, offset: next }]);
            resolveOffset(messages[messages.length - 1].offset);
            await heartbeat();
          }
        } catch (error) {
          fault = error;
          ready = false;
          throw error;
        }
      },
    });
    // SQL is authoritative even after a crash between SQL COMMIT and Kafka acknowledgement.
    consumer.seek({ topic, partition: 0, offset });
    ready = true;
    return {
      close,
      get fault() {
        return fault;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
