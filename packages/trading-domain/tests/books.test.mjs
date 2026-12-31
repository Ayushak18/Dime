import test from "node:test";
import assert from "node:assert/strict";
import { OrderBooks, match, TradingError } from "../dist/index.js";

function order(userId, orderId, side, quantity, price, symbol = "AAPL") {
  return {
    userId,
    orderId,
    side,
    quantity,
    symbol,
    terms: price ? { kind: "LIMIT", limitPriceCents: price } : { kind: "MARKET" },
  };
}
function setup() {
  const books = new OrderBooks();
  const batch = books.begin();
  for (const user of ["a", "b", "c"]) {
    batch.credit({ userId: user, creditId: user, amountCents: "10000" });
    batch.place(order(user, "seed" + user, "BUY", 10), 100);
  }
  batch.commit();
  return books;
}
const ids = (rows) => rows.map((row) => row.orderId);

test("best ask then FIFO across commits, partial maker retains priority and reservation", () => {
  const books = setup();
  const batch = books.begin();
  batch.place(order("a", "high", "SELL", 2, 115), 100);
  batch.place(order("b", "first", "SELL", 2, 110), 100);
  batch.place(order("a", "second", "SELL", 4, 110), 100);
  batch.commit();
  const next = books.begin();
  const result = next.place(order("c", "take", "BUY", 3, 110), 100);
  assert.deepEqual(
    result.fills.map((f) => f.makerOrderId),
    ["first", "second"],
  );
  const asks = next.snapshot("AAPL").asks;
  assert.deepEqual(ids(asks), ["second", "high"]);
  assert.equal(asks[0].remaining, 3);
  assert.equal(next.read("a", "AAPL").reservedShares, 5);
  assert.equal(next.read("c", "AAPL").balanceCents, 8670n);
  assert.equal(next.cancel("a", "second").release.shares, 3);
  next.commit();
  assert.deepEqual(ids(books.snapshot("AAPL").asks), ["high"]);
});

test("highest bid wins and market remainder uses simulator without crossing worse levels", () => {
  const batch = setup().begin();
  batch.place(order("a", "low", "BUY", 2, 90), 110);
  batch.place(order("b", "best", "BUY", 1, 105), 110);
  batch.place(order("a", "other", "BUY", 4, 120, "MSFT"), 130);
  const plan = batch.place(order("c", "sale", "SELL", 3), 100);
  assert.deepEqual(plan.fills, [
    { makerOrderId: "best", quantity: 1, priceCents: 105 },
    { makerOrderId: null, quantity: 2, priceCents: 100 },
  ]);
  assert.deepEqual(ids(batch.snapshot("AAPL").bids), ["low"]);
  assert.deepEqual(ids(batch.snapshot("MSFT").bids), ["other"]);
});

test("self-cross after an external maker rejects the whole order", () => {
  const batch = setup().begin();
  batch.place(order("a", "one", "SELL", 1, 105), 100);
  batch.place(order("b", "two", "SELL", 1, 110), 100);
  const before = batch.snapshot("AAPL");
  assert.throws(() => batch.place(order("b", "take", "BUY", 2, 110), 100), /SELF_TRADE/);
  assert.deepEqual(batch.snapshot("AAPL"), before);
  assert.equal(batch.read("a", "AAPL").reservedShares, 1);
  assert.throws(() => batch.cancel("c", "one"), /NOT_CANCELLABLE/);
  assert.throws(() => batch.place(order("c", "one", "BUY", 1, 80), 100), /IDEMPOTENCY_CONFLICT/);
});

test("waiting stops are hidden until activation and receive fresh priority", () => {
  const batch = setup().begin();
  const stop = {
    ...order("a", "stop", "BUY", 1),
    terms: { kind: "STOP_LIMIT", stopPriceCents: 120, limitPriceCents: 105 },
  };
  batch.place(stop, 100);
  batch.place(order("b", "rest", "BUY", 1, 105), 110);
  assert.deepEqual(ids(batch.snapshot("AAPL").bids), ["rest"]);
  assert.deepEqual(batch.triggered("AAPL", 119), []);
  assert.deepEqual(batch.triggered("AAPL", 120), ["stop"]);
  batch.trigger("stop", 120);
  assert.deepEqual(ids(batch.snapshot("AAPL").bids), ["rest", "stop"]);
  assert.equal(batch.snapshot("AAPL").waiting.length, 0);
  assert.equal(batch.read("a", "AAPL").reservedCents, 105n);
});

test("failed stop can be cancelled without consuming liquidity", () => {
  const batch = setup().begin();
  batch.place({ ...order("a", "stop", "BUY", 50), terms: { kind: "STOP", stopPriceCents: 150 } }, 100);
  batch.place(order("b", "ask", "SELL", 1, 110), 100);
  assert.throws(() => batch.trigger("stop", 200), /INSUFFICIENT_FUNDS/);
  batch.cancel("a", "stop");
  assert.equal(batch.read("a", "AAPL").reservedCents, 0n);
  assert.deepEqual(ids(batch.snapshot("AAPL").asks), ["ask"]);
});

test("snapshots are isolated and discarded or stale batches cannot publish", () => {
  const books = setup();
  const stale = books.begin();
  const batch = books.begin();
  batch.place(order("a", "rest", "BUY", 2, 90), 100);
  batch.snapshot("AAPL").bids[0].terms.limitPriceCents = 1;
  assert.equal(books.snapshot("AAPL").bids.length, 0);
  batch.commit();
  assert.throws(() => stale.commit(), /stale/);
  const next = books.begin();
  next.place(order("b", "sale", "SELL", 1, 90), 100);
  next.discard();
  assert.equal(books.snapshot("AAPL").bids[0].remaining, 2);
  assert.equal(books.read("a", "AAPL").reservedCents, 180n);
});

test("1,000 limit submissions agree with full matching and conserve cash and shares", () => {
  const books = setup();
  const users = ["a", "b", "c"];
  let seed = 123;
  const next = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * n);
  };
  for (let i = 0; i < 1000; i++) {
    const batch = books.begin();
    const before = batch.snapshot("AAPL");
    const price = 95 + next(11);
    const incoming = order(users[next(3)], String(i), next(2) ? "BUY" : "SELL", 1 + next(3), price);
    const wallet = batch.read(incoming.userId, "AAPL");
    let expected, rejection;
    try {
      expected = match([...before.bids, ...before.asks], { ...incoming, boundaryCents: price });
      if (incoming.side === "SELL" && wallet.availableShares < incoming.quantity)
        rejection = "INSUFFICIENT_SHARES";
      const cost = expected.fills.reduce(
        (sum, f) => sum + f.quantity * f.priceCents,
        expected.remaining * price,
      );
      if (incoming.side === "BUY" && wallet.availableCents < BigInt(cost)) rejection = "INSUFFICIENT_FUNDS";
    } catch (error) {
      if (!(error instanceof TradingError)) throw error;
      rejection = error.reason;
    }
    if (rejection) {
      assert.throws(() => batch.place(incoming, 100), { reason: rejection });
      assert.deepEqual(batch.snapshot("AAPL"), before);
    } else {
      const actual = batch.place(incoming, 100);
      assert.deepEqual(actual.fills, expected.fills);
      assert.equal(actual.remaining, expected.remaining);
    }
    batch.commit();
    const accounts = users.map((id) => books.read(id, "AAPL"));
    assert.equal(
      accounts.reduce((sum, a) => sum + a.balanceCents, 0n),
      27000n,
    );
    assert.equal(
      accounts.reduce((sum, a) => sum + (a.position?.quantity ?? 0), 0),
      30,
    );
    const { bids, asks } = books.snapshot("AAPL");
    accounts.forEach((a, index) => {
      assert.equal(
        a.reservedCents,
        bids
          .filter((r) => r.userId === users[index])
          .reduce((sum, r) => sum + BigInt(r.remaining * r.terms.limitPriceCents), 0n),
      );
      assert.equal(
        a.reservedShares,
        asks.filter((r) => r.userId === users[index]).reduce((sum, r) => sum + r.remaining, 0),
      );
    });
  }
});
