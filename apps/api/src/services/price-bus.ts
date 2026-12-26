import { simulatorKey, heartbeatSeconds } from "./worker-health.ts";
import { log, failure } from "../lib/logger.ts";
import { notificationChannel } from "./notification-bus.ts";
import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { createRedis } from "../lib/redis.ts";
import { tick } from "./simulator.service.ts";
import type { attachPriceFeed } from "../ws/price-feed.ts";

const channel = "dime:prices";
const leaseKey = "dime:simulator:owner";
const leaseMs = 12_000;

// Only the current owner can renew. A stopped worker loses its lease automatically.
const acquire = `
  local owner = redis.call('GET', KEYS[1])
  if owner and owner ~= ARGV[1] then return 0 end
  redis.call('PSETEX', KEYS[1], ARGV[2], ARGV[1])
  return 1
`;

export function createProducer(client: Redis) {
  const owner = randomUUID();
  return async () => {
    if (!await client.eval(acquire, 1, leaseKey, owner, leaseMs)) return;
    const quotes = await tick(client);
    if (!quotes.length) return;
    // A long-running database write could outlast the lease.
    await client.eval(`
      if redis.call('GET', KEYS[1]) == ARGV[1] then
        redis.call('SET', KEYS[2], '1', 'EX', ARGV[4])
        return redis.call('PUBLISH', ARGV[2], ARGV[3])
      end
      return 0
    `, 2, leaseKey, simulatorKey, owner, channel, JSON.stringify(quotes), heartbeatSeconds);
  };
}

type Feed = ReturnType<typeof attachPriceFeed>;

function decode(message: string) {
  const quotes: unknown = JSON.parse(message);
  if (!Array.isArray(quotes)) throw new Error("Expected a quote list");
  return quotes.map(item => {
    if (typeof item?.symbol !== "string" || !Number.isFinite(item.price) || item.price <= 0 ||
        typeof item.updatedAt !== "string" || !Number.isFinite(Date.parse(item.updatedAt))) {
      throw new Error("Invalid price update");
    }
    return { symbol: String(item.symbol), price: Number(item.price), updatedAt: new Date(item.updatedAt) };
  });
}

export async function subscribePrices(feed: Feed) {
  const subscriber = createRedis();
  subscriber.on("message", (topic, message) => {
    try {
      if (topic === notificationChannel) {
        const { userId, id } = JSON.parse(message);
        if (typeof userId === "string" && (id === undefined || typeof id === "string"))
          feed.notify(userId, id);
        return;
      }
      if (topic !== channel) return;
      feed.publish(decode(message));
    } catch (error) {
      log.warn({ topic, ...failure(error) }, "redis.message.rejected");
    }
  });
  async function subscribe() {
    await subscriber.subscribe(channel, notificationChannel);
    // Browsers reconnect and reload PostgreSQL history after a Pub/Sub gap.
    log.info("redis.subscriptions.ready");
    feed.reconnectClients();
  }
  try {
    await subscriber.connect();
    await subscribe();
    subscriber.on("ready", () => {
      subscribe().catch(error => {
        log.error(failure(error), "redis.resubscribe.failed");
        subscriber.disconnect(true);
      });
    });
    return subscriber;
  } catch (error) {
    subscriber.disconnect();
    throw error;
  }
}
