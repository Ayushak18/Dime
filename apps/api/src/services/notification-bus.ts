import { log, failure } from "../lib/logger.ts";
import type { Redis } from "ioredis";

export const notificationChannel = "dime:notifications";

// Redis carries only invalidations. The authenticated API owns the history.
export async function signalNotifications(client: Redis, userId: string, id?: string) {
  try {
    await client.publish(notificationChannel, JSON.stringify({ userId, id }));
  } catch (error) {
    log.warn({ eventId: id, ...failure(error) }, "notification.live.failed");
  }
}
