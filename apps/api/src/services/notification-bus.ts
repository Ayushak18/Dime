import type { Redis } from "ioredis";

export const notificationChannel = "dime:notifications";

// Redis carries only invalidations. The authenticated API owns the history.
export async function signalNotifications(client: Redis, userId: string, id?: string) {
  try {
    await client.publish(notificationChannel, JSON.stringify({ userId, id }));
  } catch {
    console.warn("Live notification unavailable. Clients will catch up from history.");
  }
}
