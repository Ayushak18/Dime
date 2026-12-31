import assert from "node:assert/strict";
import test from "node:test";
import { match as baseline, SelfTrade } from "../../../apps/api/src/services/order-book.ts";
import { match, TradingError } from "../dist/index.js";

test("V1 and V2 produce identical maker choices, prices, quantities, residuals and self-crosses", () => {
  let seed = 1024;
  function next(n) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * n);
  }
  for (let i = 0; i < 1000; i++) {
    const rows = Array.from({ length: next(24) }, (_, index) => ({
      id: String(index),
      userId: String(next(9)),
      side: next(2) ? "BUY" : "SELL",
      limitPriceCents: 95 + next(11),
      remaining: 1 + next(10),
      sequence: 9007199254740992n + BigInt(index),
    })).reverse();
    const input = {
      userId: String(next(9)),
      side: next(2) ? "BUY" : "SELL",
      quantity: 1 + next(50),
      limitPriceCents: 94 + next(13),
    };
    const run = () =>
      match(
        rows.map((r) => ({
          ...r,
          symbol: "AAPL",
          orderId: r.id,
          quantity: r.remaining,
          status: "OPEN",
          terms: { kind: "LIMIT", limitPriceCents: r.limitPriceCents },
        })),
        { ...input, symbol: "AAPL", boundaryCents: input.limitPriceCents },
      );
    let v1;
    try {
      v1 = baseline(rows, input);
    } catch (e) {
      assert.ok(e instanceof SelfTrade);
      assert.throws(run, (err) => err instanceof TradingError && err.reason === "SELF_TRADE");
      continue;
    }
    assert.deepEqual(run(), {
      remaining: v1.remaining,
      fills: v1.fills.map(({ maker, quantity, priceCents }) => ({
        makerOrderId: maker.id,
        quantity,
        priceCents,
      })),
    });
  }
});
