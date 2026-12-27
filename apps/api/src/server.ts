import { apiMetrics } from "./metrics/registry.ts";
import { startMetrics } from "./metrics/server.ts";
import { refreshDependencies } from "./metrics/dependencies.ts";
import { log, failure } from "./lib/logger.ts";
import { createServer } from "node:http";
import app from "./app.ts";
import prisma from "./lib/prisma.ts";
import { redis } from "./lib/redis.ts";
import { subscribePrices } from "./services/price-bus.ts";
import { attachPriceFeed } from "./ws/price-feed.ts";

if (process.env.NODE_ENV === "production") {
  const origin = new URL(process.env.WEB_ORIGIN ?? "");
  if (origin.protocol !== "https:" || origin.origin !== process.env.WEB_ORIGIN) {
    throw new Error("WEB_ORIGIN must be an HTTPS origin without a trailing slash");
  }
  if ((process.env.JWT_SECRET?.trim().length ?? 0) < 32 ||
      process.env.JWT_SECRET === "replace-with-a-long-random-value") {
    throw new Error("Set a private JWT_SECRET of at least 32 characters");
  }
}

const port = Number(process.env.PORT ?? 4000);
const server = createServer(app);
const feed = attachPriceFeed(server);

await redis.connect().catch(error => {
  log.fatal(failure(error), "redis.startup.failed");
  redis.disconnect();
  process.exit(1);
});
const subscriber = await subscribePrices(feed).catch(error => {
  log.fatal(failure(error), "redis.subscribe.failed");
  redis.disconnect();
  process.exit(1);
});
server.once("error", error => {
  log.fatal({ port, ...failure(error) }, "api.server.failed");
  process.exitCode = 1;
  shutdown();
});
const metrics = startMetrics(apiMetrics, 9400, refreshDependencies);
server.listen(port, () => log.info({ port }, "api.listening"));

function shutdown() {
  log.info("api.stopping");
  subscriber.disconnect();
  metrics?.close();
  feed.close();
  server.close(async () => {
    redis.disconnect();
    await prisma.$disconnect();
  });
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
