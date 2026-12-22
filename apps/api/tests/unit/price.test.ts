import { expect, it } from "vitest";
import { nextPrice } from "../../src/services/price.ts";

it.each([
  ["normal", 9990, 10000, 10010],
  ["high-volatility", 9900, 10000, 10100],
  ["crash", 9800, 9950, 10100],
] as const)("applies %s volatility and drift to a $100 stock", (mode, low, middle, high) => {
  expect(nextPrice(10000, mode, 0)).toBe(low);
  expect(nextPrice(10000, mode, 0.5)).toBe(middle);
  expect(nextPrice(10000, mode, 0.99999)).toBe(high);
});

it("rounds fractional cents and enforces a one-cent minimum", () => {
  expect(nextPrice(1666, "normal", 0)).toBe(1664);
  expect(nextPrice(0, "crash", 0)).toBe(1);
});
