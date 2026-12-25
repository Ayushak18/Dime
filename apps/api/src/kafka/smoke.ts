import { randomUUID } from "node:crypto";
import { Partitioners } from "kafkajs";
import { createKafka, topics } from "./client.ts";

const kafka = createKafka("dime-smoke");
const topic = topics.smoke;
const replayId = process.argv[2];
const id = replayId ?? randomUUID();
const value = JSON.stringify({ type: "SmokeTest", id });

// Publish before subscribing to verify that the broker retains the event.
if (!replayId) {
  const producer = kafka.producer({
    createPartitioner: Partitioners.DefaultPartitioner,
    allowAutoTopicCreation: false,
  });
  try {
    await producer.connect();
    const [record] = await producer.send({ topic, acks: -1, messages: [{ key: id, value }] });
    console.log("Published", id, "partition", record.partition, "offset", record.baseOffset);
  } finally {
    await producer.disconnect();
  }
}

// A fresh group reads retained records independently of any application consumer.
const consumer = kafka.consumer({
  groupId: "dime-smoke-" + randomUUID(),
  allowAutoTopicCreation: false,
});
let timer: ReturnType<typeof setTimeout> | undefined;
try {
  await consumer.connect();
  await consumer.subscribe({ topic, fromBeginning: true });
  const received = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error("No matching event within 20 seconds")), 20000);
    consumer.on(consumer.events.CRASH, event => reject(event.payload.error));
    consumer.run({
      autoCommit: false,
      eachMessage: async ({ message, partition }) => {
        if (message.key?.toString() !== id) return;
        if (message.value?.toString() !== value) throw new Error("Unexpected smoke payload");
        console.log("Received", id, "partition", partition, "offset", message.offset);
        resolve();
      },
    }).catch(reject);
  });
  await received;
} finally {
  clearTimeout(timer);
  await consumer.disconnect();
}
