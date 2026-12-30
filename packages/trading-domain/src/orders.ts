import { match } from "./matching.js";
import {
  maxQuantity,
  positiveInt,
  TradingError,
  valueCents,
  type Account,
  type ActiveOrder,
  type Order,
} from "./model.js";

export function reservation(order: Order, remaining: number) {
  if (remaining === 0) return { cashCents: 0n, shares: 0 };
  if (order.side === "SELL") return { cashCents: 0n, shares: positiveInt(remaining) };
  const terms = order.terms;
  if (terms.kind === "MARKET") throw new Error("Market orders cannot rest");
  const price = terms.kind === "STOP" ? terms.stopPriceCents : terms.limitPriceCents;
  return { cashCents: valueCents(remaining, price), shares: 0 };
}

function checkCapacity(
  account: Account,
  order: Order,
  active: readonly ActiveOrder[],
  required: bigint,
  activating: boolean,
) {
  let cash = account.balanceCents;
  let sells = 0,
    buys = 0;
  for (const row of active) {
    if (row.userId !== account.userId || (activating && row.orderId === order.orderId)) continue;
    cash -= reservation(row, row.remaining).cashCents;
    if (row.symbol === order.symbol) {
      if (row.side === "BUY") buys += row.remaining;
      else sells += row.remaining;
    }
  }
  const held = account.holdings.get(order.symbol)?.quantity ?? 0;
  if (order.side === "SELL") {
    if (held - sells < order.quantity) throw new TradingError("INSUFFICIENT_SHARES");
  } else {
    if (cash < required) throw new TradingError("INSUFFICIENT_FUNDS");
    if (held + buys + order.quantity > maxQuantity) throw new TradingError("POSITION_LIMIT");
  }
}

export type Snapshot = Readonly<{
  account: Account;
  // Include every active order for this account AND the symbol's resting book.
  active: readonly ActiveOrder[];
  quotes: ReadonlyMap<string, number>;
}>;

function plan(order: Order, snapshot: Snapshot, activating: boolean) {
  const { account, active, quotes } = snapshot;
  if (order.userId !== account.userId) throw new Error("Account mismatch");
  const price = quotes.get(order.symbol);
  if (price === undefined) throw new TradingError("UNKNOWN_SYMBOL");
  if (price <= 0) throw new TradingError("STALE_QUOTE");
  positiveInt(price);
  const { terms, quantity, side } = order;
  const waiting = !activating && "stopPriceCents" in terms;
  if (waiting && (side === "BUY" ? terms.stopPriceCents <= price : terms.stopPriceCents >= price))
    throw new TradingError("INVALID_STOP");
  const limit = "limitPriceCents" in terms ? terms.limitPriceCents : undefined;
  const matched = waiting
    ? { fills: [], remaining: quantity }
    : match(active, { ...order, boundaryCents: limit ?? price });
  if (!waiting && limit === undefined && matched.remaining) {
    matched.fills.push({ makerOrderId: null, quantity: matched.remaining, priceCents: price });
    matched.remaining = 0;
  }
  const { fills, remaining } = matched;
  const reserved = reservation(order, remaining);
  const executedCents = fills.reduce((sum, f) => sum + valueCents(f.quantity, f.priceCents), 0n);
  checkCapacity(account, order, active, executedCents + reserved.cashCents, activating);
  const status: ActiveOrder["status"] | "FILLED" = waiting
    ? "WAITING"
    : !remaining
      ? "FILLED"
      : remaining === quantity
        ? "OPEN"
        : "PARTIALLY_FILLED";
  const count = BigInt(quantity - remaining);
  const averagePriceCents = count ? Number((executedCents + count / 2n) / count) : null;
  return { status, fills, remaining, reserved, executedCents, averagePriceCents };
}

// Inputs are validated V2 payloads. The engine owns command identity and replay.
export function planOrder(order: Order, snapshot: Snapshot) {
  return plan(order, snapshot, false);
}

export function planTrigger(orderId: string, snapshot: Snapshot) {
  const row = snapshot.active.find((o) => o.orderId === orderId && o.userId === snapshot.account.userId);
  if (!row || row.status !== "WAITING" || !("stopPriceCents" in row.terms))
    throw new TradingError("INVALID_STOP");
  const quote = snapshot.quotes.get(row.symbol);
  if (quote === undefined) throw new TradingError("UNKNOWN_SYMBOL");
  if (row.side === "BUY" ? quote < row.terms.stopPriceCents : quote > row.terms.stopPriceCents)
    throw new TradingError("INVALID_STOP");
  return plan(row, snapshot, true);
}

export function planCancellation(orderId: string, snapshot: Snapshot) {
  const row = snapshot.active.find((o) => o.orderId === orderId && o.userId === snapshot.account.userId);
  if (!row) throw new TradingError("NOT_CANCELLABLE");
  return { cancelledQuantity: row.remaining, release: reservation(row, row.remaining) };
}
