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
let stop!: () => void;
const stopped = new Promise<void>(resolve => { stop = resolve; });
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
consumer.on(consumer.events.CRASH, ({ payload }) => {
  if (!payload.restart) {
    process.exitCode = 1;
    stop();
  }
});

try {
  if (notifications) void redis.connect().catch(() => console.warn("Live notifications unavailable"));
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
        console.error("Consumer storage unavailable", name, input.topic, input.message.offset);
        throw Object.assign(new Error("Retry uncommitted delivery"), { retriable: true });
      }
    },
  });
  console.log(name, "consumer ready");
  await stopped;
} finally {
  try {
    await consumer.disconnect();
  } finally {
    if (notifications) redis.disconnect();
    await prisma.$disconnect();
  }
}
