import { z } from "zod";
import { command } from "./commands.js";
import {
  amount,
  credit,
  id,
  orderInput,
  positive,
  quote,
  side,
  symbol,
  timestamp,
  unsigned,
} from "./schemas.js";

const order = { userId: id, orderId: id };
const rejection = z.enum([
  "INSUFFICIENT_FUNDS",
  "INSUFFICIENT_SHARES",
  "UNKNOWN_SYMBOL",
  "INVALID_STOP",
  "SELF_TRADE",
  "POSITION_LIMIT",
  "NOT_CANCELLABLE",
  "STALE_QUOTE",
  "EXPIRED",
  "DUPLICATE_CREDIT",
  "IDEMPOTENCY_CONFLICT",
]);

const orderState = orderInput
  .extend({
    ...order,
    sequence: unsigned,
    remaining: z.int32().nonnegative(),
    status: z.enum(["WAITING", "OPEN", "PARTIALLY_FILLED", "FILLED"]),
  })
  .refine(({ status, remaining, quantity, terms }) => {
    if (status === "FILLED") return remaining === 0;
    if (status === "WAITING") return remaining === quantity && "stopPriceCents" in terms;
    if (!("limitPriceCents" in terms)) return false;
    return status === "OPEN" ? remaining === quantity : remaining > 0 && remaining < quantity;
  }, "Order status conflicts with remaining quantity or terms");

function eventOf<T extends string, S extends z.ZodType>(type: T, payload: S) {
  return z.strictObject({ eventId: z.uuid(), type: z.literal(type), payload });
}

const cash = z.strictObject({ ...order, amountCents: amount });
const shares = z.strictObject({ ...order, symbol, quantity: positive });
const trade = z.strictObject({
  ...order,
  tradeId: id,
  symbol,
  side,
  quantity: positive,
  priceCents: positive,
});
const holding = z
  .strictObject({
    userId: id,
    symbol,
    tradeId: id,
    quantity: z.int32().nonnegative(),
    costBasisCents: unsigned,
  })
  .refine((h) => (h.quantity === 0) === (h.costBasisCents === "0"));

export const event = z.discriminatedUnion("type", [
  eventOf("OrderAccepted", orderState),
  eventOf("OrderTriggered", orderState),
  eventOf("OrderFillUpdated", orderState),
  eventOf(
    "OrderCancelled",
    z.strictObject({
      ...order,
      cancelledQuantity: positive,
      reason: z.enum(["USER", "TRIGGER_REJECTED"]),
    }),
  ),
  eventOf("OrderRejected", z.strictObject({ ...order, reason: rejection })),
  eventOf("CommandRejected", z.strictObject({ reason: rejection })),
  eventOf("WalletCredited", credit),
  eventOf("FundsReserved", cash),
  eventOf("FundsReleased", cash),
  eventOf("SharesReserved", shares),
  eventOf("SharesReleased", shares),
  eventOf("TradeExecuted", trade),
  eventOf("HoldingUpdated", holding),
  eventOf("MarketPriceUpdated", quote),
]);

export type TradingEvent = z.infer<typeof event>;

const resultKey = { version: z.literal(1), commandId: z.uuid(), ledgerOffset: unsigned };
export const executionResult = z.discriminatedUnion("status", [
  z.strictObject({ ...resultKey, status: z.literal("ACCEPTED") }),
  z.strictObject({ ...resultKey, status: z.literal("REJECTED"), reason: rejection }),
]);
export const marketData = z.strictObject({
  version: z.literal(1),
  ledgerOffset: unsigned,
  payload: quote,
});
export type ExecutionResult = z.infer<typeof executionResult>;
export type MarketData = z.infer<typeof marketData>;

// One decision is an indivisible ledger record. Its first event describes the
// command outcome. Further effects can belong to other orders on the book.
export const ledgerEntry = z
  .strictObject({
    version: z.literal(1),
    command,
    commandOffset: unsigned,
    decidedAt: timestamp,
    events: z.array(event).min(1),
  })
  .superRefine(({ command: c, events }, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (new Set(events.map((e) => e.eventId)).size !== events.length) fail("Duplicate event ID");
    const first = events[0];
    if (!first) return;
    const rejected = first.type === "CommandRejected" || first.type === "OrderRejected";
    if (rejected && events.length !== 1) fail("Rejected commands cannot have effects");
    if (
      events
        .slice(1)
        .some((e) =>
          [
            "OrderRejected",
            "CommandRejected",
            "WalletCredited",
            "MarketPriceUpdated",
            "OrderAccepted",
          ].includes(e.type),
        )
    )
      fail("Unexpected command outcome");
    if (first.type === "CommandRejected") {
      if (c.type === "PlaceOrder") fail("Use OrderRejected for placement");
      return;
    }
    const executions = new Map<string, z.infer<typeof trade>>();
    const positions = new Set<string>();
    let filled = 0;
    for (const e of events.slice(1)) {
      if (
        c.type === "CancelOrder" &&
        ((e.type !== "FundsReleased" && e.type !== "SharesReleased") ||
          e.payload.userId !== c.payload.userId ||
          e.payload.orderId !== c.payload.orderId)
      )
        fail("Cancellation permits only its own reservation releases");
      if ("symbol" in e.payload && "symbol" in c.payload && e.payload.symbol !== c.payload.symbol)
        fail("Cross-symbol effect");
      if (e.type === "TradeExecuted") {
        const fill = e.payload;
        if (executions.has(fill.tradeId)) fail("Duplicate trade ID");
        executions.set(fill.tradeId, fill);
        if (c.type === "PlaceOrder" && fill.orderId === c.payload.orderId) {
          if (fill.userId !== c.payload.userId || fill.side !== c.payload.side)
            fail("Fill owner or side mismatch");
          filled += fill.quantity;
        }
      }
      if (e.type === "HoldingUpdated") {
        const h = e.payload;
        const fill = executions.get(h.tradeId);
        if (!fill || positions.has(h.tradeId) || fill.userId !== h.userId || fill.symbol !== h.symbol)
          fail("Holding must follow its own trade exactly once");
        positions.add(h.tradeId);
      }
    }
    if (positions.size !== executions.size) fail("Missing holding update");
    const p = first.payload;
    switch (c.type) {
      case "PlaceOrder":
        if (first.type !== "OrderAccepted" && first.type !== "OrderRejected") {
          fail("Expected placement outcome");
          break;
        }
        if (first.payload.userId !== c.payload.userId || first.payload.orderId !== c.payload.orderId)
          fail("Placement owner or order mismatch");
        if (first.type === "OrderAccepted") {
          const a = first.payload;
          if (filled !== a.quantity - a.remaining) fail("Executed quantity mismatch");
          if ("stopPriceCents" in a.terms !== (a.status === "WAITING"))
            fail("New stop orders must wait for a quote");
          if (
            a.symbol !== c.payload.symbol ||
            a.side !== c.payload.side ||
            a.quantity !== c.payload.quantity ||
            JSON.stringify(a.terms) !== JSON.stringify(c.payload.terms)
          )
            fail("Accepted order changed its terms");
        }
        break;
      case "CancelOrder":
        if (
          first.type !== "OrderCancelled" ||
          first.payload.userId !== c.payload.userId ||
          first.payload.orderId !== c.payload.orderId ||
          first.payload.reason !== "USER"
        )
          fail("Cancellation mismatch");
        break;
      case "CreditWallet":
        if (
          first.type !== "WalletCredited" ||
          events.length !== 1 ||
          JSON.stringify(p) !== JSON.stringify(c.payload)
        )
          fail("Credit mismatch");
        break;
      case "UpdateMarketPrice":
        if (first.type !== "MarketPriceUpdated" || JSON.stringify(p) !== JSON.stringify(c.payload))
          fail("Quote mismatch");
        break;
    }
  });
export type LedgerEntry = z.infer<typeof ledgerEntry>;

// A retry advances the input offset but never repeats financial facts.
export const ledgerRecord = z.union([
  ledgerEntry,
  z
    .strictObject({
      version: z.literal(1),
      type: z.literal("CommandReplay"),
      command,
      commandOffset: unsigned,
      decidedAt: timestamp,
      originalCommandId: z.uuid(),
      originalCommandOffset: unsigned,
    })
    .refine((row) => BigInt(row.originalCommandOffset) < BigInt(row.commandOffset)),
]);
export type LedgerRecord = z.infer<typeof ledgerRecord>;
