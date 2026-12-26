import type { Redis } from "ioredis";
import { failure, log } from "../lib/logger.ts";

export const simulatorKey = "dime:health:simulator";
export const publisherKey = "dime:health:publisher";
export const heartbeatSeconds = 15;

// Call only after a successful outbox poll, including an empty queue.
// Redis is optional for publishing. Never hold up delivery for a heartbeat.
export function publisherHeartbeat(client: Redis) {
  let next = 0;
  return () => {
    const now = Date.now();
    if (now < next || client.status !== "ready") return;
    next = now + 4000;
    void client.set(publisherKey, "1", "EX", heartbeatSeconds).catch(error => {
      log.warn(failure(error), "publisher.heartbeat.failed");
    });
  };
}
