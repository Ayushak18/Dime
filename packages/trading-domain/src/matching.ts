import { positiveInt, TradingError, type ActiveOrder, type Fill, type Side } from "./model.js";

type Incoming = {
  userId: string | null;
  symbol: string;
  side: Side;
  quantity: number;
  boundaryCents: number;
};

function bySequence(a: ActiveOrder, b: ActiveOrder) {
  return a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0;
}

function limit(order: ActiveOrder) {
  if (!("limitPriceCents" in order.terms)) throw new Error("Resting order requires a limit");
  return positiveInt(order.terms.limitPriceCents);
}

// Sort a filtered copy. A later self-cross invalidates the entire tentative plan.
export function match(orders: readonly ActiveOrder[], incoming: Incoming) {
  const buy = incoming.side === "BUY";
  const boundary = positiveInt(incoming.boundaryCents);
  const candidates = orders.filter(
    (row) =>
      row.symbol === incoming.symbol &&
      row.status !== "WAITING" &&
      row.side !== incoming.side &&
      row.remaining > 0 &&
      (buy ? limit(row) <= boundary : limit(row) >= boundary),
  );
  candidates.sort((a, b) => (limit(a) - limit(b)) * (buy ? 1 : -1) || bySequence(a, b));

  const fills: Fill[] = [];
  let remaining = positiveInt(incoming.quantity);
  for (const maker of candidates) {
    if (!remaining) break;
    if (maker.userId === incoming.userId) throw new TradingError("SELF_TRADE");
    const quantity = Math.min(positiveInt(maker.remaining), remaining);
    fills.push({ makerOrderId: maker.orderId, quantity, priceCents: limit(maker) });
    remaining -= quantity;
  }
  return { fills, remaining };
}

export function triggeredOrders(orders: readonly ActiveOrder[], symbol: string, priceCents: number) {
  positiveInt(priceCents);
  return orders
    .filter(
      (o) =>
        o.symbol === symbol &&
        o.status === "WAITING" &&
        "stopPriceCents" in o.terms &&
        (o.side === "BUY" ? priceCents >= o.terms.stopPriceCents : priceCents <= o.terms.stopPriceCents),
    )
    .sort(bySequence);
}

// After stop activation V1 supplies 100 shares per side, at the tick price.
export function quoteFills(orders: readonly ActiveOrder[], symbol: string, priceCents: number): Fill[] {
  return (["BUY", "SELL"] as const).flatMap((side) =>
    match(orders, { userId: null, symbol, side, quantity: 100, boundaryCents: priceCents }).fills.map(
      (fill) => ({ ...fill, priceCents }),
    ),
  );
}
