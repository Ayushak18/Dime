import { consumerMetrics } from "../metrics/registry.ts";
import { startMetrics } from "../metrics/server.ts";
import { log, failure } from "../lib/logger.ts";
import { deliver, groups } from "./recovery.ts";
import { redis } from "../lib/redis.ts";
import { saveNotification } from "./notifications.ts";
import prisma from "../lib/prisma.ts";
import { consumeActivity, consumeRecord } from "./activity.ts";
import { createKafka, topics } from "./client.ts";

const notifications = process.argv.includes("--notifications");
const name = notifications ? "dime-notifications" : "dime-activity";
const consumer = createKafka(name).consumer({
  groupId: notifications ? groups.notifications : groups.activity,
  allowAutoTopicCreation: false,
});
const metrics = startMetrics(consumerMetrics, notifications ? 9404 : 9403);
let stop!: () => void;
const stopped = new Promise<void>(resolve => { stop = resolve; });
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
consumer.on(consumer.events.CRASH, ({ payload }) => {
  log.error({ restart: payload.restart, ...failure(payload.error) }, "consumer.crashed");
  if (!payload.restart) {
    process.exitCode = 1;
    stop();
  }
});

try {
  if (notifications) void redis.connect().catch(error => log.warn(failure(error), "notification.live.unavailable"));
  await consumer.connect();
  await consumer.subscribe({ topics: notifications ? [topics.orders] : [topics.orders, topics.trades], fromBeginning: true });
  await consumer.run({
    autoCommit: false,
    async eachMessage(input) {
      try {
        if (notifications) {
          await consumeRecord(prisma, consumer, input, event =>
            deliver(prisma, groups.notifications, event, item => saveNotification(prisma, redis, item)));
        } else await consumeActivity(prisma, consumer, input);
      } catch (error) {
        // A storage outage must not advance offsets or permanently stop KafkaJS.
        if (error instanceof Error && "retriable" in error) throw error;
        log.error({ topic: input.topic, partition: input.partition, offset: input.message.offset,
          ...failure(error) }, "consumer.storage.failed");
        throw Object.assign(new Error("Retry uncommitted delivery"), { retriable: true });
      }
    },
  });
  log.info({ groupId: notifications ? groups.notifications : groups.activity }, "consumer.ready");
  await stopped;
} catch (error) {
  log.fatal(failure(error), "consumer.startup.failed");
  process.exitCode = 1;
} finally {
  metrics?.close();
  log.info("consumer.stopping");
  try {
    await consumer.disconnect();
  } finally {
    if (notifications) redis.disconnect();
    await prisma.$disconnect();
  }
}
