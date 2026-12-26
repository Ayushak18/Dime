import { publisherMetrics } from "../metrics/registry.ts";
import { startMetrics } from "../metrics/server.ts";
import { redis } from "../lib/redis.ts";
import { publisherHeartbeat } from "../services/worker-health.ts";
import { log, failure } from "../lib/logger.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { Partitioners } from "kafkajs";
import prisma from "../lib/prisma.ts";
import { createKafka } from "./client.ts";
import { publishNext } from "./outbox.ts";

const producer = createKafka("dime-outbox").producer({
  createPartitioner: Partitioners.DefaultPartitioner,
  allowAutoTopicCreation: false,
});
const metrics = startMetrics(publisherMetrics, 9402);
let stopping = false;
function stop() { stopping = true; }
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
  const heartbeat = publisherHeartbeat(redis);
  void redis.connect().catch(error => log.warn(failure(error), "publisher.heartbeat.unavailable"));
  let connected = false;
  while (!stopping) {
    try {
      if (!connected) {
        await producer.connect();
        connected = true;
        log.info("publisher.ready");
      }
      if (stopping) break;
      const sent = await publishNext(prisma, producer);
      heartbeat();
      if (!sent) await sleep(500);
    } catch (error) {
      log.error(failure(error), "publisher.retry");
      connected = false;
      if (!stopping) await sleep(2000);
    }
  }
} finally {
  log.info("publisher.stopping");
  metrics?.close();
  redis.disconnect();
  await Promise.all([producer.disconnect(), prisma.$disconnect()]);
}
