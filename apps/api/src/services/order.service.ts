import prisma from "../lib/prisma.ts";
import type { OrderSide } from "../generated/prisma/client.ts";

export type MarketOrder = {
  symbol: string;
  side: OrderSide;
  quantity: number;
  key: string;
};

export class OrderError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const orderFields = {
  id: true, side: true, quantity: true, createdAt: true,
  stock: { select: { symbol: true } },
  trades: { select: { id: true, quantity: true, priceCents: true, executedAt: true } },
} as const;

export async function executeOrder(userId: string, input: MarketOrder) {
  const { key, side, symbol, quantity } = input;
  return prisma.$transaction(async tx => {
    // All trading writes take this lock first, including sells of different symbols.
    const [wallet] = await tx.$queryRaw<{ balanceCents: bigint }[]>`
      SELECT "balanceCents" FROM "Wallet" WHERE "userId" = ${userId} FOR UPDATE
    `;
    if (!wallet) throw new OrderError(404, "Wallet not found");

    // Check after acquiring the lock so a simultaneous retry sees the first fill.
    const existing = await tx.order.findUnique({
      where: { userId_key: { userId, key } }, select: orderFields,
    });
    if (existing) {
      if (existing.side !== side || existing.quantity !== quantity || existing.stock.symbol !== symbol) {
        throw new OrderError(409, "Idempotency key already used for a different order");
      }
      return { order: existing, replay: true };
    }

    const stock = await tx.stock.findUnique({ where: { symbol } });
    if (!stock) throw new OrderError(404, "Unknown stock");
    if (stock.priceCents <= 0) throw new OrderError(409, "No valid quote");
    const stockId = stock.id;
    const where = { userId_stockId: { userId, stockId } };
    const holding = await tx.holding.findUnique({ where });
    const total = BigInt(stock.priceCents) * BigInt(quantity);
    const amountCents = side === "BUY" ? -total : total;

    if (side === "BUY") {
      if (wallet.balanceCents < total) throw new OrderError(409, "Insufficient funds");
      if ((holding?.quantity ?? 0) + quantity > 2147483647) {
        throw new OrderError(409, "Position exceeds maximum quantity");
      }
      await tx.holding.upsert({
        where,
        create: { userId, stockId, quantity, costBasisCents: total },
        update: { quantity: { increment: quantity }, costBasisCents: { increment: total } },
      });
    } else {
      if (!holding || holding.quantity < quantity) throw new OrderError(409, "Insufficient shares");
      const remaining = holding.quantity - quantity;
      if (!remaining) {
        await tx.holding.delete({ where });
      } else {
        // Allocate proportional cost to remaining shares, rounding once to the nearest cent.
        const held = BigInt(holding.quantity);
        const costBasisCents = (holding.costBasisCents * BigInt(remaining) + held / 2n) / held;
        await tx.holding.update({ where, data: { quantity: remaining, costBasisCents } });
      }
    }

    await tx.wallet.update({
      where: { userId }, data: { balanceCents: { increment: amountCents } },
    });
    const now = new Date();
    const order = await tx.order.create({
      data: {
        userId, stockId, key, side, quantity, createdAt: now,
        trades: { create: {
          quantity, priceCents: stock.priceCents, executedAt: now,
          transaction: { create: { userId, type: side, amountCents, createdAt: now } },
        } },
      },
      select: orderFields,
    });
    return { order, replay: false };
  }, { isolationLevel: "ReadCommitted" });
}

export function listOrders(userId: string) {
  return prisma.order.findMany({
    where: { userId }, select: orderFields,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 50,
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
