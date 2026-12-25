import { active, reservations } from "./settlement.ts";
import prisma from "../lib/prisma.ts";

// Round the absolute percentage to hundredths before restoring its sign.
function percent(pnl: bigint, basis: bigint) {
  if (basis === 0n) return null;
  const magnitude = pnl < 0n ? -pnl : pnl;
  const hundredths = (magnitude * 10000n + basis / 2n) / basis;
  const sign = pnl < 0n && hundredths !== 0n ? "-" : "";
  return sign + (hundredths / 100n) + "." + (hundredths % 100n).toString().padStart(2, "0");
}

export async function getPortfolio(userId: string) {
  // Prisma may load relations with multiple queries. Keep cash, positions and
  // quotes on one snapshot even when a trade or simulator tick commits mid-read.
  const wallet = await prisma.$transaction(async tx => {
    const account = await tx.wallet.findUnique({
      where: { userId },
      select: {
        balanceCents: true,
        transactions: { where: { type: "OPENING_CREDIT" }, select: { amountCents: true } },
      },
    });
    if (!account) return null;
    const orders = await tx.order.findMany({
      where: { userId, status: active },
      orderBy: { sequence: "desc" },
      select: {
        id: true, stockId: true, stock: { select: { symbol: true } }, side: true,
        quantity: true, remaining: true, status: true, limitPriceCents: true, stopPriceCents: true, triggeredAt: true,
      },
    });
    const holdings = await tx.holding.findMany({
      where: { userId },
      orderBy: { stock: { symbol: "asc" } },
      select: {
        stockId: true, quantity: true, costBasisCents: true,
        stock: { select: { symbol: true, priceCents: true, updatedAt: true } },
      },
    });
    return { ...account, orders, holdings };
  }, { isolationLevel: "RepeatableRead" });

  if (!wallet) return null;
  const opening = wallet.transactions[0]?.amountCents;
  if (!opening) throw new Error("Missing wallet opening credit");

  const reserved = reservations(wallet.orders);
  let invested = 0n;
  let market = 0n;
  const positions = wallet.holdings.map(({ stockId, stock, quantity, costBasisCents }) => {
    const shares = BigInt(quantity);
    const value = BigInt(stock.priceCents) * shares;
    const unrealized = value - costBasisCents;
    invested += costBasisCents;
    market += value;
    return {
      symbol: stock.symbol, quantity, availableQuantity: quantity - (reserved.sells.get(stockId) ?? 0), quoteUpdatedAt: stock.updatedAt,
      priceCents: stock.priceCents.toString(),
      averagePriceCents: ((costBasisCents + shares / 2n) / shares).toString(),
      costBasisCents: costBasisCents.toString(),
      marketValueCents: value.toString(),
      unrealizedPnlCents: unrealized.toString(),
      returnPercent: percent(unrealized, costBasisCents),
    };
  });

  const value = wallet.balanceCents + market;
  const total = value - opening;
  const unrealized = market - invested;
  // Opening credit is the only external cash flow. Revisit if deposits or
  // withdrawals are added. Closed positions remain reflected in wallet cash.
  return {
    currency: "USD",
    openingBalanceCents: opening.toString(),
    cashCents: wallet.balanceCents.toString(),
    availableCashCents: (wallet.balanceCents - reserved.cash).toString(),
    reservedCashCents: reserved.cash.toString(),
    openOrders: wallet.orders.map(({ id, stock, side, quantity, remaining, status, limitPriceCents, stopPriceCents, triggeredAt }) =>
      ({ id, symbol: stock.symbol, side, quantity, remaining, status, limitPriceCents, stopPriceCents, triggeredAt })),
    investedCents: invested.toString(),
    marketValueCents: market.toString(),
    portfolioValueCents: value.toString(),
    realizedPnlCents: (total - unrealized).toString(),
    unrealizedPnlCents: unrealized.toString(),
    totalPnlCents: total.toString(),
    openReturnPercent: percent(unrealized, invested),
    accountReturnPercent: percent(total, opening),
    positions,
  };
}
