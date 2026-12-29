import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { command, event, ledgerEntry, executionResult, marketData, topics } from "../dist/index.js";

const now = "2026-12-31T09:00:00.000Z";
const owner = { userId: "user_1", orderId: "o1" };
const buy = { ...owner, symbol: "AAPL", side: "BUY", quantity: 3, terms: { kind: "MARKET" } };
const cmd = (type, payload, source = "api") => ({
  version: 1,
  commandId: randomUUID(),
  idempotencyKey: "test:1",
  receivedAt: now,
  source,
  type,
  payload,
});
const fact = (type, payload) => ({ eventId: randomUUID(), type, payload });
const entry = (command, ...events) => ({
  version: 1,
  commandOffset: "0",
  decidedAt: now,
  command,
  events,
});
const accepted = fact("OrderAccepted", { ...buy, sequence: "1", remaining: 0, status: "FILLED" });
const fill = fact("TradeExecuted", {
  ...owner,
  symbol: "AAPL",
  side: "BUY",
  quantity: 3,
  priceCents: 20000,
  tradeId: "t1",
});
const position = fact("HoldingUpdated", {
  userId: "user_1",
  symbol: "AAPL",
  tradeId: "t1",
  quantity: 3,
  costBasisCents: "60000",
});
const place = cmd("PlaceOrder", buy);
const quote = { symbol: "AAPL", priceCents: 20000, quotedAt: now };
const credit = { userId: "user_1", creditId: "opening", amountCents: "9007199254740993" };
const reject = (schema, value) => assert.equal(schema.safeParse(value).success, false);

for (const terms of [
  { kind: "MARKET" },
  { kind: "LIMIT", limitPriceCents: 100 },
  { kind: "STOP", stopPriceCents: 105 },
  { kind: "STOP_LIMIT", limitPriceCents: 110, stopPriceCents: 105 },
]) {
  test("placement " + terms.kind, () => command.parse(cmd("PlaceOrder", { ...buy, terms })));
}
test("reject malformed terms, quantities, untrusted fields and unsupported versions", () => {
  for (const patch of [
    { quantity: 0 },
    { quantity: 0.1 },
    { quantity: 2 ** 31 },
    { symbol: "aapl" },
    { userId: "" },
    { terms: { kind: "STOP_LIMIT", stopPriceCents: 5 } },
    { terms: { kind: "MARKET", limitPriceCents: 10 } },
    { terms: { kind: "LIMIT", limitPriceCents: 0 } },
    { balance: 123 },
  ])
    reject(command, cmd("PlaceOrder", { ...buy, ...patch }));
  for (const patch of [
    { version: 2 },
    { commandId: "x" },
    { receivedAt: "yesterday" },
    { idempotencyKey: "" },
    { extra: true },
  ])
    reject(command, { ...place, ...patch });
});
test("account credits round trip above JS safe integer range", () => {
  const c = cmd("CreditWallet", credit, "accounts");
  const row = entry(c, fact("WalletCredited", credit));
  assert.deepEqual(ledgerEntry.parse(JSON.parse(JSON.stringify(row))), row);
  reject(command, { ...c, source: "api" });
  for (const amountCents of [1, "0", "-1", "01", "1.0", "9223372036854775808"])
    reject(command, cmd("CreditWallet", { ...credit, amountCents }, "accounts"));
  reject(ledgerEntry, entry(c, fact("WalletCredited", { ...credit, amountCents: "1" })));
});
test("complete fill must account for the quantity and position", () => {
  ledgerEntry.parse(entry(place, accepted, fill, position));
  for (const events of [
    [],
    [accepted],
    [accepted, fill],
    [accepted, position, fill],
    [accepted, fill, position, fill],
    [accepted, { ...fill, payload: { ...fill.payload, side: "SELL" } }, position],
    [accepted, fill, { ...position, payload: { ...position.payload, symbol: "MSFT" } }],
  ])
    reject(ledgerEntry, entry(place, ...events));
});
test("waiting stop, reservation and activation", () => {
  const stop = { ...buy, terms: { kind: "STOP", stopPriceCents: 20000 } };
  const waiting = { ...stop, remaining: 3, status: "WAITING", sequence: "4" };
  const cash = { ...owner, amountCents: "60000" };
  ledgerEntry.parse(
    entry(cmd("PlaceOrder", stop), fact("OrderAccepted", waiting), fact("FundsReserved", cash)),
  );
  ledgerEntry.parse(
    entry(
      cmd("UpdateMarketPrice", quote, "simulator"),
      fact("MarketPriceUpdated", quote),
      fact("OrderTriggered", { ...waiting, status: "FILLED", remaining: 0 }),
      fact("FundsReleased", cash),
      fill,
      position,
    ),
  );
  reject(event, fact("OrderAccepted", { ...waiting, terms: buy.terms }));
});
test("order status and remaining must agree", () => {
  const p = {
    ...accepted.payload,
    terms: { kind: "LIMIT", limitPriceCents: 20000 },
    status: "PARTIALLY_FILLED",
  };
  event.parse(fact("OrderFillUpdated", { ...p, remaining: 1 }));
  for (const remaining of [-1, 0, 3, 4]) reject(event, fact("OrderFillUpdated", { ...p, remaining }));
});
test("cancel can release only its own reservation", () => {
  const c = cmd("CancelOrder", owner);
  const cancel = fact("OrderCancelled", { ...owner, cancelledQuantity: 3, reason: "USER" });
  const shares = { ...owner, symbol: "AAPL", quantity: 3 };
  event.parse(fact("SharesReserved", shares));
  ledgerEntry.parse(entry(c, cancel, fact("SharesReleased", shares)));
  reject(ledgerEntry, entry(c, cancel, fact("SharesReleased", { ...shares, userId: "other" })));
  reject(ledgerEntry, entry(c, cancel, fill, position));
});
test("rejections never move funds and event IDs are unique", () => {
  const e = fact("OrderRejected", { ...owner, reason: "INSUFFICIENT_FUNDS" });
  ledgerEntry.parse(entry(place, e));
  reject(ledgerEntry, entry(place, e, fill, position));
  reject(ledgerEntry, entry(place, accepted, fill, { ...position, eventId: fill.eventId }));
  ledgerEntry.parse(
    entry(cmd("CancelOrder", owner), fact("CommandRejected", { reason: "NOT_CANCELLABLE" })),
  );
});
test("derived results and prices require an offset", () => {
  const result = { version: 1, commandId: place.commandId, ledgerOffset: "23", status: "ACCEPTED" };
  executionResult.parse(result);
  reject(executionResult, { ...result, status: "REJECTED" });
  reject(executionResult, { ...result, ledgerOffset: 23 });
  marketData.parse({ version: 1, ledgerOffset: "1", payload: quote });
  assert.equal(new Set(Object.values(topics)).size, 4);
});
test("partial buy reserves only the remaining limit quantity", () => {
  const limit = { ...buy, terms: { kind: "LIMIT", limitPriceCents: 20000 } };
  const decision = entry(
    cmd("PlaceOrder", limit),
    fact("OrderAccepted", { ...limit, sequence: "12", status: "PARTIALLY_FILLED", remaining: 2 }),
    fact("FundsReserved", { ...owner, amountCents: "40000" }),
    fact("TradeExecuted", { ...fill.payload, quantity: 1 }),
    fact("HoldingUpdated", { ...position.payload, quantity: 1, costBasisCents: "20000" }),
  );
  ledgerEntry.parse(decision);
  const wrong = structuredClone(decision);
  wrong.events[0].payload.terms.limitPriceCents = 21000;
  // Break the shared reference between command and outcome before asserting.
  wrong.command.payload.terms = { ...limit.terms };
  reject(ledgerEntry, wrong);
});
test("different event IDs cannot hide a duplicate fill", () => {
  reject(
    ledgerEntry,
    entry(
      place,
      accepted,
      fill,
      position,
      fact("TradeExecuted", fill.payload),
      fact("HoldingUpdated", position.payload),
    ),
  );
});
test("cancellation rejection is immutable and carries no effects", () => {
  const cancel = cmd("CancelOrder", owner);
  const rejected = fact("CommandRejected", { reason: "NOT_CANCELLABLE" });
  reject(ledgerEntry, entry(cancel, rejected, fact("FundsReleased", { ...owner, amountCents: "1" })));
  reject(
    ledgerEntry,
    entry(
      cancel,
      fact("OrderCancelled", { ...owner, orderId: "different", cancelledQuantity: 1, reason: "USER" }),
    ),
  );
});
test("a quote cannot change its price in transit", () => {
  const q = cmd("UpdateMarketPrice", quote, "simulator");
  reject(ledgerEntry, entry(q, fact("MarketPriceUpdated", { ...quote, priceCents: 1 })));
  reject(command, { ...q, source: "api" });
});
