import prisma from "./lib/prisma.ts";
import { redis } from "./lib/redis.ts";
import { startSimulator } from "./schedulers/simulator.scheduler.ts";
import { createProducer } from "./services/price-bus.ts";

await redis.connect();
const produce = createProducer(redis);
let active: Promise<void> | undefined;
const stop = startSimulator(() => {
  active = produce();
  return active;
}, 3000);
console.log("Simulator worker connected to Redis");

async function shutdown() {
  stop();
  await active?.catch(() => {});
  redis.disconnect();
  await prisma.$disconnect();
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
