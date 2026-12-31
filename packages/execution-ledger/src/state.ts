import { OrderBooks, reservation } from "@dime/trading-domain";
import { type LedgerRecord, type Command } from "@dime/event-contracts";
import type { Quote } from "./decision.js";

export type Identity = { commandId: string; offset: string; intent: string; scope: string };
export function identify(c: Command, offset: string): Identity {
  const actor = "userId" in c.payload ? c.payload.userId : c.source;
  const scope = JSON.stringify([actor, c.type, c.idempotencyKey]);
  const intent = JSON.stringify(
    c.payload,
    c.type === "PlaceOrder" ? (key, value) => (key === "orderId" ? undefined : value) : undefined,
  );
  return { scope, intent, offset, commandId: c.commandId };
}
export type State = {
  book: ReturnType<OrderBooks["exportState"]>;
  quotes: Map<string, Quote>;
  keys: Map<string, Identity>;
  receipts: Map<string, Identity>;
  orders: Set<string>;
  legacy: Set<string>;
  last: bigint;
  ledger: bigint;
};
export function emptyState(): State {
  return {
    book: new OrderBooks().exportState(),
    quotes: new Map<string, Quote>(),
    keys: new Map<string, Identity>(),
    receipts: new Map<string, Identity>(),
    orders: new Set<string>(),
    legacy: new Set<string>(),
    last: -1n,
    ledger: -1n,
  };
}

// Apply committed facts only. No matching, clock reads or ID generation during replay.
export function replay(state: State, r: LedgerRecord, offset: bigint) {
  const { book } = state;
  const c = r.command;
  if (offset <= state.ledger || BigInt(r.commandOffset) <= state.last)
    throw new Error("Ledger order mismatch");
  const identity = identify(c, r.commandOffset);
  if ("type" in r) {
    const original = state.receipts.get(r.originalCommandId);
    if (
      !original ||
      original.offset !== r.originalCommandOffset ||
      original.scope !== identity.scope ||
      original.intent !== identity.intent
    )
      throw new Error("Invalid replay alias");
    state.receipts.set(c.commandId, original);
  } else {
    if (state.receipts.has(c.commandId)) throw new Error("Duplicate decision");
    state.receipts.set(c.commandId, identity);
    if (!state.keys.has(identity.scope)) state.keys.set(identity.scope, identity);
    const holds = new Map<string, { cash: bigint; shares: number; user: string }>();
    for (const { type, payload: p } of r.events) {
      if (type === "CommandRejected" || type === "OrderRejected") continue;
      if (type === "MarketPriceUpdated") {
        state.quotes.set(p.symbol, { ...p });
        continue;
      }
      if (type === "WalletCredited") {
        if (book.credits.has(p.creditId)) throw new Error("Duplicate credit");
        book.credits.add(p.creditId);
        const wallet = book.wallets.get(p.userId) ?? {
          userId: p.userId,
          balanceCents: 0n,
          holdings: new Map(),
          orders: new Map(),
        };
        wallet.balanceCents += BigInt(p.amountCents);
        book.wallets.set(p.userId, wallet);
        continue;
      }
      const w = book.wallets.get(p.userId);
      if (!w) throw new Error("Missing replay wallet");
      if (type === "HoldingUpdated") {
        if (p.quantity)
          w.holdings.set(p.symbol, { quantity: p.quantity, costBasisCents: BigInt(p.costBasisCents) });
        else w.holdings.delete(p.symbol);
        continue;
      }
      const prior = w.orders.get(p.orderId);
      if (!holds.has(p.orderId)) {
        const before = prior ? reservation(prior, prior.remaining) : null;
        holds.set(p.orderId, { cash: before?.cashCents ?? 0n, shares: before?.shares ?? 0, user: p.userId });
      }
      const h = holds.get(p.orderId)!;
      if (h.user !== p.userId) throw new Error("Conflicting replay owner");
      switch (type) {
        case "OrderAccepted":
        case "OrderTriggered":
        case "OrderFillUpdated": {
          const sequence = BigInt(p.sequence);
          if (type === "OrderAccepted") {
            if (state.orders.has(p.orderId)) throw new Error("Duplicate order");
            state.orders.add(p.orderId);
          } else if (!prior) throw new Error("Missing replay order");
          if (type !== "OrderFillUpdated") {
            if (sequence !== book.sequence + 1n) throw new Error("Invalid priority sequence");
            book.sequence = sequence;
          } else if (sequence !== prior?.sequence) throw new Error("Priority changed");
          if (p.status === "FILLED") w.orders.delete(p.orderId);
          else w.orders.set(p.orderId, { ...p, status: p.status, sequence });
          break;
        }
        case "OrderCancelled":
          if (prior?.remaining !== p.cancelledQuantity) throw new Error("Invalid cancellation");
          w.orders.delete(p.orderId);
          break;
        case "TradeExecuted":
          w.balanceCents += (p.side === "BUY" ? -1n : 1n) * BigInt(p.priceCents) * BigInt(p.quantity);
          break;
        case "FundsReserved":
        case "FundsReleased":
          h.cash += (type === "FundsReserved" ? 1n : -1n) * BigInt(p.amountCents);
          break;
        case "SharesReserved":
        case "SharesReleased":
          h.shares += (type === "SharesReserved" ? 1 : -1) * p.quantity;
          break;
      }
    }
    for (const [id, h] of holds) {
      const row = book.wallets.get(h.user)!.orders.get(id);
      const expected = row ? reservation(row, row.remaining) : null;
      if (h.cash !== (expected?.cashCents ?? 0n) || h.shares !== (expected?.shares ?? 0))
        throw new Error("Reservation replay mismatch");
    }
  }
  state.last = BigInt(r.commandOffset);
  state.ledger = offset;
}
