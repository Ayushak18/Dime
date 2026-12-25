import { z } from "zod";
import type { Order, Prisma, Trade } from "../generated/prisma/client.ts";
import { topics } from "./client.ts";

type Tx = Prisma.TransactionClient;
type OrderSnapshot = Omit<Order, "key" | "sequence">;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const positive = z.int32().positive();
const common = z.object({
  userId: id, stockId: id, side: z.enum(["BUY", "SELL"]), quantity: positive,
});
const orderPayload = common.extend({
  fill: z.object({ quantity: positive, averagePriceCents: positive }).optional(),
  status: z.enum(["WAITING", "OPEN", "PARTIALLY_FILLED", "FILLED", "CANCELLED"]),
  remaining: z.int32().nonnegative(),
  limitPriceCents: positive.nullable(), stopPriceCents: positive.nullable(),
  createdAt: z.iso.datetime(), triggeredAt: z.iso.datetime().nullable(),
  cancelledAt: z.iso.datetime().nullable(),
  cancelReason: z.string().max(512).refine(reason => !reason.includes("\0") && !/\p{Cs}/u.test(reason)).nullable(),
}).refine(p => p.remaining <= p.quantity);
const tradePayload = common.extend({ tradeId: id, priceCents: positive });
const envelope = z.object({
  eventId: z.uuid(), version: z.literal(1), occurredAt: z.iso.datetime(), orderId: id,
});
const orderType = z.enum(["OrderPlaced", "OrderTriggered", "OrderFillUpdated", "OrderCancelled"]);

export const tradingEventV1 = z.discriminatedUnion("type", [
  envelope.extend({ type: orderType, payload: orderPayload }),
  envelope.extend({ type: z.literal("TradeExecuted"), payload: tradePayload }),
]);
export type TradingEventV1 = z.infer<typeof tradingEventV1>;
type OrderEvent = z.infer<typeof orderType>;
type OrderPayload = z.infer<typeof orderPayload>;
type TradePayload = z.infer<typeof tradePayload>;

// A snapshot describes the resulting state, including any immediate fills.
// Explicit fields keep request keys and internal queue positions off Kafka.
export async function recordOrder(tx: Tx, type: OrderEvent, order: OrderSnapshot,
  fill?: { quantity: number; averagePriceCents: number }) {
  const { id, userId, stockId, side, quantity, remaining, status, limitPriceCents,
    stopPriceCents, triggeredAt, cancelledAt, cancelReason, createdAt } = order;
  await tx.outboxEvent.create({
    data: {
      topic: topics.orders, orderId: id, type, version: 1,
      occurredAt: type === "OrderFillUpdated" ? new Date() : cancelledAt ?? triggeredAt ?? createdAt,
      payload: {
        userId, stockId, side, quantity, remaining, status, limitPriceCents, stopPriceCents,
        ...(fill && { fill }),
        createdAt: createdAt.toISOString(), triggeredAt: triggeredAt?.toISOString() ?? null,
        cancelledAt: cancelledAt?.toISOString() ?? null, cancelReason,
      } satisfies OrderPayload,
    },
  });
}

export async function recordTrade(tx: Tx, trade: Trade, stockId: string,
  order: Pick<Order, "userId" | "side">) {
  await tx.outboxEvent.create({
    data: {
      topic: topics.trades, orderId: trade.orderId, type: "TradeExecuted", version: 1,
      occurredAt: trade.executedAt,
      payload: {
        tradeId: trade.id, userId: order.userId, stockId, side: order.side,
        quantity: trade.quantity, priceCents: trade.priceCents,
      } satisfies TradePayload,
    },
  });
}
