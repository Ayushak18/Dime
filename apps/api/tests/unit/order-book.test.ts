import { expect, it } from "vitest";
import { match, SelfTrade, type Resting } from "../../src/services/order-book.ts";

function row(id: number, price: number, side: Resting["side"] = "SELL"): Resting {
  return { id: String(id), userId: "maker", sequence: BigInt(id), side, limitPriceCents: price, remaining: 5 };
}
const buy = { side: "BUY", quantity: 7, limitPriceCents: 100, userId: "buyer" } as const;

it("takes cheaper asks first, with FIFO ties and a partial last fill", () => {
  const book = [row(3, 99), row(1, 100), row(2, 99), row(4, 101)];
  const result = match(book, buy);
  expect(result.fills.map(f => [f.maker.id, f.quantity, f.priceCents])).toEqual([["2", 5, 99], ["3", 2, 99]]);
  expect(result.remaining).toBe(0);
  expect(book[0].remaining).toBe(5);
});

it("takes the highest bids down to the limit and leaves the rest open", () => {
  const result = match([row(1, 100, "BUY"), row(2, 101, "BUY"), row(3, 99, "BUY"), row(4, 105)],
    { ...buy, quantity: 12, side: "SELL" });
  expect(result.fills.map(f => f.priceCents)).toEqual([101, 100]);
  expect(result.remaining).toBe(2);
});

it("never crosses an order with the same owner", () => {
  expect(() => match([row(1, 99)], { ...buy, userId: "maker" })).toThrow(SelfTrade);
});

it("conserves quantity across different depths and limits", () => {
  const book = Array.from({ length: 30 }, (_, i) => row(i, 90 + i));
  for (let quantity = 1; quantity < 160; quantity++) {
    const { fills, remaining } = match(book, { ...buy, quantity });
    expect(remaining).toBe(Math.max(0, quantity - 55));
    expect(fills.reduce((sum, f) => sum + f.quantity, remaining)).toBe(quantity);
  }
});
