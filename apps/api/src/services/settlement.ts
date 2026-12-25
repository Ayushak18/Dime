import { recordTrade } from "../kafka/trading.events.ts";
import { Prisma, type OrderSide } from "../generated/prisma/client.ts";
import type { Resting } from "./order-book.ts";

type Tx = Prisma.TransactionClient;
export const active = { in: ["WAITING", "OPEN", "PARTIALLY_FILLED"] } satisfies Prisma.EnumOrderStatusFilter;

export class OrderError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// Lock the stock first, then every participating wallet in the same order.
// This also serializes a user's simultaneous reservations across symbols.
export async function lockWallets(tx: Tx, users: string[]) {
  if (!users.length) return;
  const ids = [...new Set(users)];
  const rows = await tx.$queryRaw<{ userId: string }[]>`
    SELECT "userId" FROM "Wallet" WHERE "userId" IN (${Prisma.join(ids)})
    ORDER BY "userId" FOR UPDATE
  `;
  if (rows.length !== ids.length) throw new OrderError(404, "Wallet not found");
}

type Reservation = { side: OrderSide; stockId: string; remaining: number; limitPriceCents: number | null; stopPriceCents: number | null };
export function reservations(orders: Reservation[]) {
  let cash = 0n;
  const sells = new Map<string, number>();
  const buys = new Map<string, number>();
  for (const order of orders) {
    const counts = order.side === "BUY" ? buys : sells;
    counts.set(order.stockId, (counts.get(order.stockId) ?? 0) + order.remaining);
    if (order.side === "BUY") cash += BigInt(order.remaining) * BigInt(order.limitPriceCents ?? order.stopPriceCents!);
  }
  return { cash, sells, buys };
}

export async function checkCapacity(tx: Tx, userId: string, stockId: string,
  side: OrderSide, quantity: number, required: bigint, excludeId?: string) {
  const open = await tx.order.findMany({
    where: { userId, status: active, ...(excludeId && { id: { not: excludeId } }) },
    select: { side: true, stockId: true, remaining: true, limitPriceCents: true, stopPriceCents: true },
  });
  const reserved = reservations(open);
  const position = await tx.holding.findUnique({
    where: { userId_stockId: { userId, stockId } }, select: { quantity: true },
  });
  const held = position?.quantity ?? 0;
  if (side === "SELL") {
    if (held - (reserved.sells.get(stockId) ?? 0) < quantity) throw new OrderError(409, "Insufficient shares");
  } else {
    const wallet = await tx.wallet.findUniqueOrThrow({ where: { userId } });
    if (wallet.balanceCents - reserved.cash < required) throw new OrderError(409, "Insufficient funds");
    if (held + (reserved.buys.get(stockId) ?? 0) + quantity > 2147483647)
      throw new OrderError(409, "Position exceeds maximum quantity");
  }
}

export async function settle(tx: Tx, stockId: string,
  order: Pick<Resting, "id" | "side" | "userId">, quantity: number, priceCents: number) {
  const { userId, side } = order;
  const where = { userId_stockId: { userId, stockId } };
  const total = BigInt(priceCents) * BigInt(quantity);
  const amountCents = side === "BUY" ? -total : total;

  if (side === "BUY") {
    await tx.holding.upsert({
      where, create: { userId, stockId, quantity, costBasisCents: total },
      update: { quantity: { increment: quantity }, costBasisCents: { increment: total } },
    });
  } else {
    const holding = await tx.holding.findUniqueOrThrow({ where });
    const remaining = holding.quantity - quantity;
    if (!remaining) await tx.holding.delete({ where });
    else {
      const held = BigInt(holding.quantity);
      const costBasisCents = (holding.costBasisCents * BigInt(remaining) + held / 2n) / held;
      await tx.holding.update({ where, data: { quantity: remaining, costBasisCents } });
    }
  }
  await tx.wallet.update({ where: { userId }, data: { balanceCents: { increment: amountCents } } });
  const now = new Date();
  const trade = await tx.trade.create({
    data: {
      orderId: order.id, quantity, priceCents, executedAt: now,
      transaction: { create: { userId, type: side, amountCents, createdAt: now } },
    },
  });
  await recordTrade(tx, trade, stockId, order);
}
