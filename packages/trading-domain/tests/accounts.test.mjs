import test from "node:test";
import assert from "node:assert/strict";
import { AccountStore } from "../dist/index.js";

const credit = (userId, amountCents = "1000") => ({ userId, creditId: userId, amountCents });
const buy = (orderId, quantity, price) => ({
  userId: "a",
  orderId,
  quantity,
  symbol: "AAPL",
  side: "BUY",
  terms: price ? { kind: "LIMIT", limitPriceCents: price } : { kind: "MARKET" },
});
function setup() {
  const store = new AccountStore();
  const batch = store.begin();
  batch.credit(credit("a"));
  batch.credit(credit("b"));
  batch.commit();
  return store;
}

test("cash is shared across symbols and only committed changes are visible", () => {
  const store = setup();
  const batch = store.begin();
  const first = buy("first", 8, 100);
  batch.place(first, 110, 1n);
  first.terms.limitPriceCents = 1;
  assert.equal(batch.read("a", "MSFT").availableCents, 200n);
  assert.equal(store.read("a", "AAPL").availableCents, 1000n);
  assert.throws(() => batch.place({ ...buy("second", 3), symbol: "MSFT" }, 100, 2n), /INSUFFICIENT_FUNDS/);
  assert.throws(() => batch.cancel("b", "first"), /NOT_CANCELLABLE/);
  batch.commit();
  const next = store.begin();
  assert.equal(next.cancel("a", "first").release.cashCents, 800n);
  assert.throws(() => next.cancel("a", "first"), /NOT_CANCELLABLE/);
  next.discard();
  assert.equal(store.read("a", "AAPL").reservedCents, 800n);
});

test("sell holds prevent overselling and partial trades settle both legs once", () => {
  const batch = setup().begin();
  batch.place({ ...buy("stock", 5), userId: "b" }, 100, 1n);
  const sell = { ...buy("sell", 4, 110), userId: "b", side: "SELL" };
  batch.place(sell, 100, 2n);
  assert.throws(
    () => batch.place({ ...sell, orderId: "extra", quantity: 2 }, 100, 3n),
    /INSUFFICIENT_SHARES/,
  );
  batch.place(buy("take", 2, 120), 120, 4n, [sell]);
  assert.deepEqual(batch.read("b", "AAPL"), {
    balanceCents: 720n,
    reservedCents: 0n,
    availableCents: 720n,
    position: { quantity: 3, costBasisCents: 300n },
    reservedShares: 2,
    availableShares: 1,
  });
  assert.equal(batch.read("a", "AAPL").availableCents, 780n);
  assert.equal(batch.cancel("b", "sell").release.shares, 2);
  assert.equal(batch.read("b", "AAPL").availableShares, 3);
});

test("partial buy reserves only the remainder until cancellation", () => {
  const batch = setup().begin();
  batch.place({ ...buy("stock", 2), userId: "b" }, 90, 1n);
  const sell = { ...buy("sell", 2, 95), userId: "b", side: "SELL" };
  batch.place(sell, 90, 2n);
  batch.place(buy("bid", 5, 100), 110, 3n, [sell]);
  assert.equal(batch.read("a", "AAPL").availableCents, 510n);
  assert.equal(batch.cancel("a", "bid").release.cashCents, 300n);
  assert.equal(batch.read("a", "AAPL").availableCents, 810n);
  assert.equal(batch.read("b", "AAPL").position, undefined);
});

test("stop activation rechecks capacity and replaces the original hold", () => {
  const batch = setup().begin();
  batch.place({ ...buy("stop", 5), terms: { kind: "STOP", stopPriceCents: 180 } }, 150, 1n);
  assert.throws(() => batch.trigger("a", "stop", 210, 2n), /INSUFFICIENT_FUNDS/);
  assert.equal(batch.read("a", "AAPL").reservedCents, 900n);
  batch.trigger("a", "stop", 190, 3n);
  assert.equal(batch.read("a", "AAPL").availableCents, 50n);
  assert.equal(batch.read("a", "AAPL").reservedCents, 0n);
});

test("credit retries and stale or discarded batches cannot overwrite balances", () => {
  const store = setup();
  const stale = store.begin();
  const batch = store.begin();
  assert.throws(() => batch.credit(credit("a")), /DUPLICATE_CREDIT/);
  batch.credit(credit("c"));
  assert.throws(() => batch.credit(credit("c")), /DUPLICATE_CREDIT/);
  batch.commit();
  assert.throws(() => stale.commit(), /stale/);
  assert.throws(() => batch.commit(), /Closed/);
  assert.equal(store.read("c", "AAPL").balanceCents, 1000n);
});

test("overflow on the maker leg rolls back both legs without losing earlier orders", () => {
  const batch = setup().begin();
  batch.credit(credit("rich", "9223372036854775807"));
  batch.place({ ...buy("stock", 1), userId: "rich" }, 90, 1n);
  const sell = { ...buy("ask", 1, 100), userId: "rich", side: "SELL" };
  batch.place(sell, 90, 2n);
  assert.throws(() => batch.place(buy("take", 1), 100, 3n, [sell]), /overflow/);
  assert.equal(batch.read("a", "AAPL").balanceCents, 1000n);
  assert.equal(batch.read("rich", "AAPL").reservedShares, 1);
});
