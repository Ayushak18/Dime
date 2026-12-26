import { createKafka, topics } from "../kafka/client.ts";
import { groups } from "../kafka/recovery.ts";
import { simulatorKey, publisherKey } from "./worker-health.ts";
import prisma from "../lib/prisma.ts";
import { redis } from "../lib/redis.ts";

type State = "up" | "down" | "unknown";
type RedisStatus = Record<"redis" | "simulator" | "publisher", State>;
type KafkaStatus = Record<"kafka" | "activity" | "notifications", State>;

// Share a probe across callers. Keep the underlying operation single-flight
// even after the HTTP deadline so an outage cannot build a queue of checks.
export function probe<T>(run: () => Promise<T>, unavailable: T, timeoutMs = 2000) {
  let running = false;
  let cached: Promise<T> | undefined;
  let expires = 0;
  return () => {
    if (cached && (running || Date.now() < expires)) return cached;
    running = true;
    const pending = Promise.resolve().then(run).catch(() => unavailable)
      .finally(() => { running = false; });
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<T>(resolve => {
      timer = setTimeout(() => resolve(unavailable), timeoutMs);
    });
    expires = Date.now() + 3000;
    cached = Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
    return cached;
  };
}

const postgres = probe<State>(async () => {
  await prisma.$queryRaw`SELECT 1`;
  return "up";
}, "down");

const cache = probe<RedisStatus>(async () => {
  const [simulator, publisher] = await redis.mget(simulatorKey, publisherKey);
  return { redis: "up", simulator: simulator ? "up" : "down", publisher: publisher ? "up" : "down" };
}, { redis: "down", simulator: "unknown", publisher: "unknown" });

const broker = probe<KafkaStatus>(async () => {
  const admin = createKafka("dime-health", {
    retry: { retries: 0 }, connectionTimeout: 750, requestTimeout: 1000,
  }).admin();
  try {
    await admin.connect();
    const { topics: metadata } = await admin.fetchTopicMetadata();
    const available = [topics.orders, topics.trades].every(name => {
      const topic = metadata.find(item => item.name === name);
      return topic?.partitions.length && topic.partitions.every(p => p.leader >= 0);
    });
    const description = await admin.describeGroups(Object.values(groups)).catch(() => null);
    function state(groupId: string): State {
      if (!description) return "unknown";
      const group = description.groups.find(group => group.groupId === groupId);
      return group?.state === "Stable" && group.members.length ? "up" : "down";
    }
    return { kafka: available ? "up" : "down", activity: state(groups.activity),
      notifications: state(groups.notifications) };
  } finally {
    await admin.disconnect();
  }
}, { kafka: "down", activity: "unknown", notifications: "unknown" });

export async function readiness() {
  const [database, { redis }] = await Promise.all([postgres(), cache()]);
  return { postgres: database, redis };
}

export async function services() {
  const [database, redisStatus, kafkaStatus] = await Promise.all([postgres(), cache(), broker()]);
  return { postgres: database, ...redisStatus, ...kafkaStatus };
}
