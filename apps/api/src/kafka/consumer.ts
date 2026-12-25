import { redis } from "../lib/redis.ts";
import { saveNotification } from "./notifications.ts";
import prisma from "../lib/prisma.ts";
import { consumeActivity, consumeRecord } from "./activity.ts";
import { createKafka, topics } from "./client.ts";

const notifications = process.argv.includes("--notifications");
const name = notifications ? "dime-notifications" : "dime-activity";
const consumer = createKafka(name).consumer({
  groupId: notifications ? "dime-notifications-v1" : "dime-trading-activity-v1",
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
    eachMessage: input => notifications
      ? consumeRecord(prisma, consumer, input, event => saveNotification(prisma, redis, event))
      : consumeActivity(prisma, consumer, input),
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
