import { deliveries } from "../metrics/registry.ts";
import { log, failure } from "../lib/logger.ts";
import { setTimeout as sleep } from "node:timers/promises";
import type { PrismaClient } from "../generated/prisma/client.ts";
import { tradingEventV1, type TradingEventV1 } from "./trading.events.ts";

export const groups = {
  activity: "dime-trading-activity-v1",
  notifications: "dime-notifications-v1",
} as const;
export type Group = typeof groups[keyof typeof groups];
type Handler = (event: TradingEventV1) => Promise<void>;

function reason(error: unknown) {
  // Avoid persisting full Prisma exceptions, credentials or user input.
  if (error instanceof Error && "code" in error && typeof error.code === "string"
    && /^[A-Z0-9_]{1,40}$/.test(error.code)) return error.code;
  return error instanceof Error ? error.name.slice(0, 64) : "Handler failure";
}

// Only retry application writes. Offset commits and malformed input are separate.
export async function deliver(db: PrismaClient, groupId: Group, event: TradingEventV1,
  handle: Handler, wait: (ms: number) => Promise<void> = sleep) {
  const { eventId } = event;
  const previous = await db.failedDelivery.findUnique({
    where: { groupId_eventId: { groupId, eventId } }, select: { id: true },
  });
  // An offset commit can fail after quarantine. Only explicit replay may retry it.
  if (previous) return;
  for (let attempt = 1; ; attempt++) {
    try {
      await handle(event);
      deliveries.inc({ result: "completed" });
      log.debug({ groupId, eventId, orderId: event.orderId, attempt }, "delivery.completed");
      return;
    } catch (error) {
      if (attempt < 4) {
        deliveries.inc({ result: "retry" });
        const delayMs = 250 * 2 ** (attempt - 1);
        log.warn({ groupId, eventId, attempt, delayMs, ...failure(error) }, "delivery.retry");
        await wait(delayMs);
        continue;
      }
      await db.failedDelivery.createMany({
        data: [{ groupId, eventId, event, attempts: attempt, reason: reason(error) }],
        skipDuplicates: true,
      });
      deliveries.inc({ result: "quarantined" });
      log.error({ groupId, eventId, orderId: event.orderId, attempt, ...failure(error) }, "delivery.quarantined");
      return;
    }
  }
}

export async function replay(db: PrismaClient, id: string, handlers: Record<Group, Handler>) {
  const row = await db.failedDelivery.findUniqueOrThrow({ where: { id } });
  if (row.resolvedAt) return "Already resolved";
  const event = tradingEventV1.parse(row.event);
  if (event.eventId !== row.eventId ||
    (row.groupId !== groups.activity && row.groupId !== groups.notifications) ||
    (row.groupId === groups.notifications && event.type === "TradeExecuted"))
    throw new Error("Invalid recovery record");
  const where = { id, resolvedAt: null };
  try {
    // Both handlers enforce unique event IDs, including concurrent replays.
    await handlers[row.groupId](event);
  } catch (error) {
    await db.failedDelivery.updateMany({
      where, data: { attempts: { increment: 1 }, reason: reason(error) },
    });
    throw error;
  }
  await db.failedDelivery.updateMany({
    where, data: { attempts: { increment: 1 }, resolvedAt: new Date() },
  });
  return "Resolved";
}
