import prisma from "../lib/prisma.ts";
import { consumeActivity } from "./activity.ts";
import { createKafka, topics } from "./client.ts";

const consumer = createKafka("dime-activity").consumer({
  groupId: "dime-trading-activity-v1",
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
  await consumer.connect();
  await consumer.subscribe({ topics: [topics.orders, topics.trades], fromBeginning: true });
  await consumer.run({
    autoCommit: false,
    eachMessage: input => consumeActivity(prisma, consumer, input),
  });
  console.log("Trading activity consumer ready");
  await stopped;
} finally {
  try {
    await consumer.disconnect();
  } finally {
    await prisma.$disconnect();
  }
}
