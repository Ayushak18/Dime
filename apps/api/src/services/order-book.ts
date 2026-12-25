import type { OrderSide } from "../generated/prisma/client.ts";

export type Resting = {
  id: string;
  userId: string;
  side: OrderSide;
  limitPriceCents: number;
  remaining: number;
  sequence: bigint;
};

type Incoming = {
  userId: string | null;
  side: OrderSide;
  quantity: number;
  limitPriceCents: number;
};

export class SelfTrade extends Error {}

// Pure matching for one locked symbol. A plan changes no balances or orders.
export function match(book: Resting[], incoming: Incoming) {
  const buy = incoming.side === "BUY";
  const candidates = book.filter(row =>
    row.side !== incoming.side && row.remaining > 0 && (buy
      ? row.limitPriceCents <= incoming.limitPriceCents
      : row.limitPriceCents >= incoming.limitPriceCents));
  candidates.sort((a, b) => {
    const byPrice = (a.limitPriceCents - b.limitPriceCents) * (buy ? 1 : -1);
    return byPrice || (a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0);
  });

  const fills = [];
  let remaining = incoming.quantity;
  for (const maker of candidates) {
    if (!remaining) break;
    if (maker.userId === incoming.userId) throw new SelfTrade();
    const quantity = Math.min(maker.remaining, remaining);
    fills.push({ maker, quantity, priceCents: maker.limitPriceCents });
    remaining -= quantity;
  }
  return { fills, remaining };
}
