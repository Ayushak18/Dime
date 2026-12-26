import { log } from "../lib/logger.ts";
import type { Redis } from "ioredis";
import type { PrismaClient } from "../generated/prisma/client.ts";
import { signalNotifications } from "../services/notification-bus.ts";
import type { TradingEventV1 } from "./trading.events.ts";

export async function saveNotification(db: PrismaClient, redis: Redis, event: TradingEventV1) {
  if (event.type === "TradeExecuted") return;
  const { eventId: id, orderId, payload: p } = event;
  if (event.type === "OrderPlaced" && (p.status === "OPEN" || p.status === "WAITING")) return;

  // Resolve the owner and symbol against the order, even when consuming old events.
  const order = await db.order.findFirst({
    where: { id: orderId, userId: p.userId, stockId: p.stockId },
    select: { userId: true, stock: { select: { symbol: true } } },
  });
  if (!order) return;
  const { userId, stock: { symbol } } = order;
  const action = p.side === "BUY" ? "Bought" : "Sold";
  const triggered = event.type === "OrderTriggered";
  let kind: string, message: string;
  if (p.status === "CANCELLED") {
    kind = p.cancelReason ? "FAILED" : "CANCELLED";
    message = p.cancelReason ? symbol + " · " + p.cancelReason
      : symbol + " · Cancelled " + p.remaining + " unfilled " + (p.remaining === 1 ? "share" : "shares");
  } else if (p.status === "OPEN" && triggered) {
    kind = "TRIGGERED";
    message = symbol + " · Stop reached. Your limit order is open.";
  } else if (p.status === "FILLED" || p.status === "PARTIALLY_FILLED") {
    kind = p.remaining ? "PARTIAL" : "FILLED";
    const quantity = p.fill?.quantity ?? p.quantity - p.remaining;
    const price = p.fill ? " at $" + (p.fill.averagePriceCents / 100).toFixed(2) + " avg" : " in total";
    message = (triggered ? "Stop reached. " : "") + action + " " + quantity + " " + symbol + price
      + (p.remaining ? " · " + p.remaining + " remaining" : "");
  } else return;

  const saved = await db.notification.createMany({
    data: [{ id, userId, orderId, kind, message, occurredAt: new Date(event.occurredAt) }],
    skipDuplicates: true,
  });
  if (saved.count) {
    log.debug({ eventId: id, orderId, kind }, "notification.saved");
    await signalNotifications(redis, userId, id);
  }
}
