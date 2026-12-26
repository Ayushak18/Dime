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
let stopping = false;
function stop() { stopping = true; }
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
  let connected = false;
  while (!stopping) {
    try {
      if (!connected) {
        await producer.connect();
        connected = true;
        log.info("publisher.ready");
      }
      if (!stopping && !await publishNext(prisma, producer)) await sleep(500);
    } catch (error) {
      log.error(failure(error), "publisher.retry");
      connected = false;
      if (!stopping) await sleep(2000);
    }
  }
} finally {
  log.info("publisher.stopping");
  await Promise.all([producer.disconnect(), prisma.$disconnect()]);
}
