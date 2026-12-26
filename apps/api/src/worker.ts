import { simulatorMetrics } from "./metrics/registry.ts";
import { startMetrics } from "./metrics/server.ts";
import { log, failure } from "./lib/logger.ts";
import prisma from "./lib/prisma.ts";
import { redis } from "./lib/redis.ts";
import { startSimulator } from "./schedulers/simulator.scheduler.ts";
import { createProducer } from "./services/price-bus.ts";

await redis.connect().catch(error => {
  log.fatal(failure(error), "redis.startup.failed");
  redis.disconnect();
  process.exit(1);
});
const metrics = startMetrics(simulatorMetrics, 9401);
const produce = createProducer(redis);
let active: Promise<void> | undefined;
const stop = startSimulator(() => {
  active = produce();
  return active;
}, 3000);
log.info({ intervalMs: 3000 }, "simulator.ready");

async function shutdown() {
  log.info("simulator.stopping");
  metrics?.close();
  stop();
  await active?.catch(() => {});
  redis.disconnect();
  await prisma.$disconnect();
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
