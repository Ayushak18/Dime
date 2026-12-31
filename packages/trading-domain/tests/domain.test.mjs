import test from "node:test";
import assert from "node:assert/strict";
import { command } from "@dime/event-contracts";
import {
  planOrder,
  planTrigger,
  planCancellation,
  settle,
  triggeredOrders,
  quoteFills,
  TradingError,
} from "../dist/index.js";

const order = {
  userId: "u",
  orderId: "new",
  symbol: "AAPL",
  side: "BUY",
  quantity: 3,
  terms: { kind: "MARKET" },
};
const limit = (limitPriceCents) => ({ kind: "LIMIT", limitPriceCents });
const stop = (stopPriceCents) => ({ kind: "STOP", stopPriceCents });
function row(id, patch = {}) {
  return {
    ...order,
    orderId: String(id),
    userId: "maker",
    sequence: BigInt(id),
    remaining: 3,
    status: "OPEN",
    side: "SELL",
    terms: limit(95),
    ...patch,
  };
}
function snapshot(active = [], balanceCents = 1000n, quantity = 0, price = 100) {
  return {
    active,
    quotes: new Map([["AAPL", price]]),
    account: {
      userId: "u",
      balanceCents,
      holdings: new Map(
        quantity ? [["AAPL", { quantity, costBasisCents: BigInt(quantity) * 80n }]] : [],
      ),
    },
  };
}
function rejects(reason, fn) {
  assert.throws(fn, (e) => e instanceof TradingError && e.reason === reason);
}

test("V2 command payload plans a deterministic market sweep with simulator residual", () => {
  const c = command.parse({
    type: "PlaceOrder",
    payload: order,
    commandId: "9fa2bdcf-9cf3-4fce-907b-b2cf367701a4",
    version: 1,
    source: "api",
    receivedAt: "2026-12-28T12:00:00Z",
    idempotencyKey: "x",
  });
  const s = snapshot(
    [row(3, { terms: limit(101) }), row(1, { remaining: 1 }), row(2, { symbol: "MSFT" })],
    295n,
  );
  const original = structuredClone(s);
  const p = planOrder(c.payload, s);
  assert.deepEqual(p.fills, [
    { makerOrderId: "1", quantity: 1, priceCents: 95 },
    { makerOrderId: null, quantity: 2, priceCents: 100 },
  ]);
  assert.equal(p.status, "FILLED");
  assert.equal(p.executedCents, 295n);
  assert.equal(p.averagePriceCents, 98);
  assert.deepEqual(planOrder(c.payload, s), p);
  assert.deepEqual(s, original);
});
test("partial buy reserves only unfilled quantity and excludes it from average", () => {
  const input = { ...order, terms: limit(110) };
  const book = [row(1, { remaining: 1 })];
  const p = planOrder(input, snapshot(book, 315n));
  assert.equal(p.status, "PARTIALLY_FILLED");
  assert.equal(p.averagePriceCents, 95);
  assert.equal(p.reserved.cashCents, 220n);
  rejects("INSUFFICIENT_FUNDS", () => planOrder(input, snapshot(book, 314n)));
});
test("a resting limit waits for a tick even if marketable against the simulator", () => {
  const p = planOrder({ ...order, terms: limit(120) }, snapshot());
  assert.equal(p.status, "OPEN");
  assert.equal(p.averagePriceCents, null);
  assert.equal(p.reserved.cashCents, 360n);
});
test("a late self-cross rejects the whole plan", () => {
  const s = snapshot([row(1, { remaining: 1 }), row(2, { userId: "u" })], 1000n, 3);
  rejects("SELF_TRADE", () => planOrder(order, s));
  assert.equal(s.active[0].remaining, 1);
});
test("cash reservations span symbols but never accounts", () => {
  const own = row(1, { userId: "u", symbol: "MSFT", side: "BUY", terms: limit(100) });
  const other = row(2, { userId: "someone", side: "BUY", terms: limit(1000) });
  rejects("INSUFFICIENT_FUNDS", () => planOrder(order, snapshot([own], 599n)));
  assert.equal(planOrder(order, snapshot([own, other], 600n)).status, "FILLED");
});
test("shares are reserved per symbol and user", () => {
  const sell = { ...order, side: "SELL", terms: limit(120) };
  const reserved = row(1, { userId: "u" });
  rejects("INSUFFICIENT_SHARES", () => planOrder(sell, snapshot([reserved], 0n, 5)));
  assert.equal(planOrder(sell, snapshot([{ ...reserved, symbol: "MSFT" }], 0n, 3)).reserved.shares, 3);
});
test("outstanding buys count toward int32 position limit", () => {
  const active = [row(1, { userId: "u", side: "BUY" })];
  rejects("POSITION_LIMIT", () => planOrder(order, snapshot(active, 1000n, 2147483642)));
});
test("invalid quote, unknown symbol and wrong owner cannot be used", () => {
  rejects("UNKNOWN_SYMBOL", () => planOrder({ ...order, symbol: "XYZ" }, snapshot()));
  rejects("STALE_QUOTE", () => planOrder(order, snapshot([], 1000n, 0, 0)));
  assert.throws(() => planOrder({ ...order, userId: "other" }, snapshot()), /Account mismatch/);
});
test("buy and sell stops must be strictly beyond the current price", () => {
  for (const side of ["BUY", "SELL"])
    rejects("INVALID_STOP", () => planOrder({ ...order, side, terms: stop(100) }, snapshot()));
  const p = planOrder({ ...order, terms: stop(120) }, snapshot([row(1)]));
  assert.equal(p.status, "WAITING");
  assert.deepEqual(p.fills, []);
  assert.equal(p.reserved.cashCents, 360n);
});
const waiting = row(4, { userId: "u", side: "BUY", terms: stop(120), status: "WAITING" });
test("trigger reuses only its own reservation and rechecks a price gap", () => {
  assert.equal(planTrigger("4", snapshot([waiting], 360n, 0, 120)).executedCents, 360n);
  rejects("INVALID_STOP", () => planTrigger("4", snapshot([waiting], 360n)));
  rejects("INSUFFICIENT_FUNDS", () => planTrigger("4", snapshot([waiting], 360n, 0, 121)));
  const other = row(5, { userId: "u", side: "BUY", terms: limit(10) });
  rejects("INSUFFICIENT_FUNDS", () => planTrigger("4", snapshot([waiting, other], 380n, 0, 120)));
});
test("triggered stop-limit may rest and reserves at its limit", () => {
  const terms = { kind: "STOP_LIMIT", stopPriceCents: 120, limitPriceCents: 110 };
  assert.equal(planOrder({ ...order, terms }, snapshot()).reserved.cashCents, 330n);
  const p = planTrigger("4", snapshot([{ ...waiting, terms }], 330n, 0, 130));
  assert.equal(p.status, "OPEN");
  assert.equal(p.reserved.cashCents, 330n);
});
test("waiting orders trigger in sequence and never participate as makers", () => {
  const sell = row(1, { terms: stop(120), status: "WAITING" });
  const book = [waiting, sell, { ...waiting, symbol: "MSFT" }];
  assert.deepEqual(
    triggeredOrders(book, "AAPL", 120).map((o) => o.orderId),
    ["1", "4"],
  );
  assert.deepEqual(quoteFills(book, "AAPL", 120), []);
});
test("simulator supplies 100 per side and fills at the tick, not the maker price", () => {
  const book = [row(1, { remaining: 110, quantity: 110 }), row(2, { side: "BUY", terms: limit(105) })];
  assert.deepEqual(quoteFills(book, "AAPL", 100), [
    { makerOrderId: "1", quantity: 100, priceCents: 100 },
    { makerOrderId: "2", quantity: 3, priceCents: 100 },
  ]);
});
test("cancel releases only the owner's remaining reservation", () => {
  const s = snapshot([
    waiting,
    row(1),
    row(2, { userId: "u", status: "PARTIALLY_FILLED", remaining: 1 }),
  ]);
  rejects("NOT_CANCELLABLE", () => planCancellation("1", s));
  assert.equal(planCancellation("2", s).release.shares, 1);
  assert.equal(planCancellation("4", s).release.cashCents, 360n);
});
test("counterparty cash and share movements balance", () => {
  const a = settle(500n, undefined, "BUY", 3, 95);
  const b = settle(0n, { quantity: 3, costBasisCents: 150n }, "SELL", 3, 95);
  assert.equal(a.amountCents + b.amountCents, 0n);
  assert.equal(a.balanceCents + b.balanceCents, 500n);
  assert.deepEqual(a.holding, { quantity: 3, costBasisCents: 285n });
  assert.equal(b.holding, null);
});
test("sell cost basis rounds half up and additional buys preserve existing basis", () => {
  const h = settle(1000n, { quantity: 1, costBasisCents: 100n }, "BUY", 1, 101);
  assert.equal(settle(h.balanceCents, h.holding, "SELL", 1, 110).holding.costBasisCents, 101n);
});
test("bigint amounts stay exact above JS safe integer range", () => {
  const r = settle(9007199254740993n, undefined, "BUY", 1, 2);
  assert.equal(r.balanceCents, 9007199254740991n);
});
test("invalid settlement cannot overdraw, oversell or overflow", () => {
  rejects("INSUFFICIENT_FUNDS", () => settle(20n, undefined, "BUY", 1, 21));
  rejects("INSUFFICIENT_SHARES", () => settle(20n, undefined, "SELL", 1, 21));
  assert.throws(() => settle(1n, undefined, "BUY", 0, 1), RangeError);
  assert.throws(
    () => settle(9223372036854775807n, { quantity: 1, costBasisCents: 1n }, "SELL", 1, 1),
    RangeError,
  );
});
