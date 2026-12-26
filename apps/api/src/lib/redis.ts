import { log, failure } from "./logger.ts";
import "./env.ts";
import { Redis } from "ioredis";

export function createRedis() {
  const client = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", {
    lazyConnect: true,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    autoResubscribe: false,
    commandTimeout: 2500,
    connectTimeout: 3000,
  });
  client.on("error", error => log.error(failure(error), "redis.connection.failed"));
  return client;
}

// One command connection per process. Pub/Sub needs a separate connection.
export const redis = createRedis();
