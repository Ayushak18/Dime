import prisma from "../lib/prisma.ts";
import { nextPrice, type SimulatorMode } from "./price.ts";

export type { SimulatorMode };

let currentMode: SimulatorMode = "normal";

export function getMode() {
  return currentMode;
}

export function setMode(mode: SimulatorMode) {
  currentMode = mode;
}

export async function tick() {
  const stocks = await prisma.stock.findMany();

  // Keep the scheduler busy until every write finishes, even when one fails.
  const results = await Promise.allSettled(
    stocks.map((stock) => {
      const priceCents = nextPrice(stock.priceCents, currentMode);
      const updatedAt = new Date();
      // Prisma commits both writes together, independently for each symbol.
      return prisma.stock.update({
        where: { id: stock.id },
        data: {
          priceCents,
          updatedAt,
          prices: { create: { priceCents, recordedAt: updatedAt } },
        },
      });
    }),
  );

  return results.flatMap((result, index) => {
    if (result.status === "rejected") {
      console.error(`Price update failed for ${stocks[index].symbol}:`, result.reason);
      return [];
    }
    const { symbol, priceCents, updatedAt } = result.value;
    return [{ symbol, price: priceCents / 100, updatedAt }];
  });
}
