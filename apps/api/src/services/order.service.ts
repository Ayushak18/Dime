import { recordOrder } from "../kafka/trading.events.ts";
import prisma from "../lib/prisma.ts";
import type { OrderSide, Prisma } from "../generated/prisma/client.ts";
import { match, SelfTrade, type Resting } from "./order-book.ts";
import { active, checkCapacity, lockWallets, OrderError, settle } from "./settlement.ts";

export { OrderError };
type Tx = Prisma.TransactionClient;
type Input = {
  symbol: string;
  side: OrderSide;
  quantity: number;
  key: string;
  limitPriceCents?: number;
  stopPriceCents?: number;
};

const orderFields = {
  id: true, side: true, quantity: true, createdAt: true,
  stopPriceCents: true, triggeredAt: true, cancelReason: true,
  limitPriceCents: true, status: true, remaining: true, cancelledAt: true,
  stock: { select: { symbol: true } },
  trades: {
    select: { id: true, quantity: true, priceCents: true, executedAt: true },
    orderBy: { executedAt: "asc" },
  },
} as const;

async function book(tx: Tx, stockId: string): Promise<Resting[]> {
  const rows = await tx.order.findMany({
    where: { stockId, status: { in: ["OPEN", "PARTIALLY_FILLED"] } },
    select: { id: true, userId: true, side: true, remaining: true, limitPriceCents: true, sequence: true },
  });
  return rows.map(row => ({ ...row, limitPriceCents: row.limitPriceCents! }));
}

async function fillResting(tx: Tx, stockId: string, maker: Resting, quantity: number, price: number) {
  await settle(tx, stockId, maker, quantity, price);
  const remaining = maker.remaining - quantity;
  const updated = await tx.order.update({
    where: { id: maker.id },
    data: { remaining, status: remaining ? "PARTIALLY_FILLED" : "FILLED" },
  });
  await recordOrder(tx, "OrderFillUpdated", updated, { quantity, averagePriceCents: price });
}

type Submission = {
  userId: string; stockId: string; key: string; side: OrderSide;
  quantity: number; limitPriceCents: number | null;
};

// Reuse the same matching path for an immediate submission and a triggered stop.
// Capacity checks run before any settlement. Only the triggering order's own
// reservation is available for reuse.
async function place(tx: Tx, input: Submission, orders: Resting[], quote: number, waitingId?: string) {
  const { userId, stockId, side, quantity, limitPriceCents } = input;
  const boundary = limitPriceCents ?? quote;
  let plan;
  try {
    plan = match(orders, { userId, side, quantity, limitPriceCents: boundary });
  } catch (error) {
    if (error instanceof SelfTrade) throw new OrderError(409, "Cancel your crossing order first");
    throw error;
  }
  const remaining = limitPriceCents === null ? 0 : plan.remaining;
  const required = plan.fills.reduce((sum, f) => sum + BigInt(f.priceCents) * BigInt(f.quantity),
    BigInt(boundary) * BigInt(plan.remaining));
  await checkCapacity(tx, userId, stockId, side, quantity, required, waitingId);
  const status = !remaining ? "FILLED" : remaining === quantity ? "OPEN" : "PARTIALLY_FILLED";
  if (waitingId) {
    // A triggered limit joins the queue now, behind existing orders at its price.
    await tx.$executeRaw`UPDATE "Order" SET "sequence" = DEFAULT WHERE id = ${waitingId}`;
  }
  const incoming = waitingId
    ? await tx.order.update({ where: { id: waitingId }, data: { status, remaining, triggeredAt: new Date() } })
    : await tx.order.create({ data: { ...input, status, remaining, createdAt: new Date() } });
  // Exclude the reservation on unfilled shares from this execution's average.
  const filled = BigInt(quantity - remaining);
  const spent = required - BigInt(boundary) * BigInt(remaining);
  await recordOrder(tx, waitingId ? "OrderTriggered" : "OrderPlaced", incoming, filled ? {
    quantity: Number(filled), averagePriceCents: Number((spent + filled / 2n) / filled),
  } : undefined);
  for (const { maker, quantity: size, priceCents } of plan.fills) {
    await fillResting(tx, stockId, maker, size, priceCents);
    await settle(tx, stockId, incoming, size, priceCents);
  }
  if (limitPriceCents === null && plan.remaining)
    await settle(tx, stockId, incoming, plan.remaining, quote);
  return incoming.id;
}

// The tick owns the stock lock. Lock the complete participant set before
// activating stops so two symbols cannot take wallet locks in opposite orders.
export async function matchQuote(tx: Tx, stockId: string, priceCents: number) {
  const triggers = await tx.order.findMany({
    where: { stockId, status: "WAITING", OR: [
      { side: "BUY", stopPriceCents: { lte: priceCents } },
      { side: "SELL", stopPriceCents: { gte: priceCents } },
    ] },
    orderBy: { sequence: "asc" },
  });
  let orders = await book(tx, stockId);
  if (triggers.length) {
    await lockWallets(tx, [...orders, ...triggers].map(o => o.userId));
    for (const stop of triggers) {
      try {
        await place(tx, stop, orders, priceCents, stop.id);
      } catch (error) {
        // A price gap may exhaust free cash. Cancel only this stop. Database
        // failures must still roll back the entire quote and all related fills.
        if (!(error instanceof OrderError)) throw error;
        const now = new Date();
        const cancelled = await tx.order.update({ where: { id: stop.id }, data: {
          status: "CANCELLED", triggeredAt: now, cancelledAt: now, cancelReason: error.message,
        } });
        await recordOrder(tx, "OrderCancelled", cancelled);
      }
      orders = await book(tx, stockId);
    }
  }
  if (!orders.length) return;
  const fills = (["BUY", "SELL"] as const).flatMap(side =>
    match(orders, { userId: null, side, quantity: 100, limitPriceCents: priceCents }).fills);
  if (!triggers.length) await lockWallets(tx, fills.map(f => f.maker.userId));
  for (const { maker, quantity } of fills) await fillResting(tx, stockId, maker, quantity, priceCents);
}

export async function executeOrder(userId: string, input: Input) {
  const { key, side, symbol, quantity, limitPriceCents = null, stopPriceCents = null } = input;
  return prisma.$transaction(async tx => {
    const [stock] = await tx.$queryRaw<{ id: string; priceCents: number }[]>`
      SELECT "id", "priceCents" FROM "Stock" WHERE "symbol" = ${symbol} FOR UPDATE
    `;
    if (!stock) throw new OrderError(404, "Unknown stock");
    const stockId = stock.id;
    const orders = stopPriceCents === null ? await book(tx, stockId) : [];
    const boundary = limitPriceCents ?? stock.priceCents;
    const opposite = orders.filter(o => o.side !== side &&
      (side === "BUY" ? o.limitPriceCents <= boundary : o.limitPriceCents >= boundary));
    await lockWallets(tx, [userId, ...opposite.map(o => o.userId)]);
    const existing = await tx.order.findUnique({
      where: { userId_key: { userId, key } }, select: orderFields,
    });
    if (existing) {
      if (existing.side !== side || existing.quantity !== quantity || existing.stock.symbol !== symbol ||
          existing.limitPriceCents !== limitPriceCents || existing.stopPriceCents !== stopPriceCents) {
        throw new OrderError(409, "Idempotency key already used for a different order");
      }
      return { order: existing, replay: true };
    }
    if (stock.priceCents <= 0) throw new OrderError(409, "No valid quote");
    const submission = { userId, stockId, key, side, quantity, limitPriceCents };
    if (stopPriceCents !== null) {
      if (side === "BUY" ? stopPriceCents <= stock.priceCents : stopPriceCents >= stock.priceCents)
        throw new OrderError(400, side === "BUY" ? "Buy stop must be above the current price" : "Sell stop must be below the current price");
      const required = BigInt(limitPriceCents ?? stopPriceCents) * BigInt(quantity);
      await checkCapacity(tx, userId, stockId, side, quantity, required);
      const order = await tx.order.create({
        data: { ...submission, stopPriceCents, status: "WAITING", remaining: quantity, createdAt: new Date() },
        select: orderFields,
      });
      await recordOrder(tx, "OrderPlaced", { ...order, userId, stockId });
      return { order, replay: false };
    }
    const id = await place(tx, submission, opposite, stock.priceCents);
    const order = await tx.order.findUniqueOrThrow({ where: { id }, select: orderFields });
    return { order, replay: false };
  }, { isolationLevel: "ReadCommitted" });
}

export async function cancelOrder(userId: string, id: string) {
  return prisma.$transaction(async tx => {
    const target = await tx.order.findFirst({ where: { id, userId }, select: { stockId: true } });
    if (!target) throw new OrderError(404, "Order not found");
    await tx.$queryRaw`SELECT "id" FROM "Stock" WHERE "id" = ${target.stockId} FOR UPDATE`;
    await lockWallets(tx, [userId]);
    const current = await tx.order.findUniqueOrThrow({ where: { id }, select: orderFields });
    if (current.status === "FILLED") throw new OrderError(409, "Order already filled");
    if (current.status === "CANCELLED") return current;
    const cancelled = await tx.order.update({
      where: { id }, data: { status: "CANCELLED", cancelledAt: new Date() }, select: orderFields,
    });
    await recordOrder(tx, "OrderCancelled", { ...cancelled, userId, stockId: target.stockId });
    return cancelled;
  });
}

export function listOrders(userId: string, openOnly = false) {
  return prisma.order.findMany({
    where: { userId, ...(openOnly && { status: active }) }, select: orderFields,
    orderBy: { sequence: "desc" }, take: openOnly ? undefined : 50,
  });
}

export function listTrades(userId: string) {
  return prisma.trade.findMany({
    where: { order: { userId } },
    select: {
      id: true, orderId: true, priceCents: true, quantity: true, executedAt: true,
      order: { select: { side: true, stock: { select: { symbol: true } } } },
    },
    orderBy: [{ executedAt: "desc" }, { id: "desc" }], take: 50,
  });
}

export async function listHoldings(userId: string) {
  const rows = await prisma.holding.findMany({
    where: { userId }, orderBy: { stock: { symbol: "asc" } },
    select: { stock: { select: { symbol: true } }, quantity: true, costBasisCents: true },
  });
  return rows.map(({ stock, quantity, costBasisCents }) => ({
    symbol: stock.symbol, quantity, costBasisCents: costBasisCents.toString(),
    averagePriceCents: ((costBasisCents + BigInt(quantity) / 2n) / BigInt(quantity)).toString(),
  }));
}
