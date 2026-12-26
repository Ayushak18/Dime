import { Gauge } from "@prometheus-io/client";
import { createKafka } from "../kafka/client.ts";
import { consumerLag } from "../kafka/maintenance.ts";
import prisma from "../lib/prisma.ts";
import { probe, services } from "../services/health.ts";
import { apiMetrics } from "./registry.ts";

const dependencies = new Gauge({
  name: "dime_dependency_up", help: "Last health probe, 1 up, 0 down, omitted when unknown.",
  labelNames: ["component"], registers: [apiMetrics],
});
const backlog = new Gauge({
  name: "dime_event_backlog", help: "Pending outbox rows and unresolved consumer failures.",
  labelNames: ["queue"], registers: [apiMetrics],
});
const lag = new Gauge({
  name: "dime_kafka_consumer_lag", help: "Retained offset backlog by group, topic and partition.",
  labelNames: ["group", "topic", "partition", "state"], registers: [apiMetrics],
});
const collection = new Gauge({
  name: "dime_collector_up", help: "Whether the last backlog or lag collection succeeded.",
  labelNames: ["collector"], registers: [apiMetrics],
});

const queues = probe(async () => Promise.all([
  prisma.outboxEvent.count({ where: { publishedAt: null } }),
  prisma.failedDelivery.count({ where: { resolvedAt: null } }),
]), null);
const offsets = probe(async () => {
  const admin = createKafka("dime-metrics", {
    // A new KafkaJS admin may need a metadata refresh before coordinator discovery.
    retry: { retries: 1, initialRetryTime: 50 }, connectionTimeout: 750, requestTimeout: 1000,
  }).admin();
  try {
    await admin.connect();
    return await consumerLag(admin);
  } finally {
    await admin.disconnect();
  }
}, null);

export async function refreshDependencies() {
  const [health, counts, rows] = await Promise.all([services(), queues(), offsets()]);
  // Drop stale series when a dependency fails. Missing data is not zero lag.
  dependencies.reset();
  backlog.reset();
  lag.reset();
  for (const [component, state] of Object.entries(health)) {
    if (state !== "unknown") dependencies.set({ component }, Number(state === "up"));
  }
  collection.set({ collector: "backlog" }, Number(counts !== null));
  collection.set({ collector: "lag" }, Number(rows !== null));
  if (counts) {
    backlog.set({ queue: "outbox" }, counts[0]);
    backlog.set({ queue: "failed" }, counts[1]);
  }
  for (const row of rows ?? []) {
    lag.set({ group: row.groupId, topic: row.topic, partition: String(row.partition),
      state: row.state }, Number(row.lag));
  }
}
