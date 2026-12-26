import { quotes } from "../metrics/registry.ts";
import { log, failure } from "../lib/logger.ts";
import { matchQuote } from "./order.service.ts";
import { redis } from "../lib/redis.ts";
import prisma from "../lib/prisma.ts";
import { nextPrice, type SimulatorMode } from "./price.ts";

export type { SimulatorMode };

const modeKey = "dime:simulator:mode";

export async function getMode(client = redis): Promise<SimulatorMode> {
  const mode = await client.get(modeKey);
  return mode === "crash" || mode === "high-volatility" ? mode : "normal";
}

export async function setMode(mode: SimulatorMode) {
  await redis.set(modeKey, mode);
}

export async function tick(client = redis) {
  const currentMode = await getMode(client);
  const stocks = await prisma.stock.findMany();

  // Keep the scheduler busy until every write finishes, even when one fails.
  const results = await Promise.allSettled(
    stocks.map((stock) => {
      const priceCents = nextPrice(stock.priceCents, currentMode);
      const updatedAt = new Date();
      // A quote and its simulated fills must commit together.
      return prisma.$transaction(async tx => {
        const saved = await tx.stock.update({
          where: { id: stock.id, updatedAt: stock.updatedAt },
          data: {
            priceCents,
            updatedAt,
            prices: { create: { priceCents, recordedAt: updatedAt } },
          },
        });
        await matchQuote(tx, saved.id, saved.priceCents);
        return saved;
      });
    }),
  );

  return results.flatMap((result, index) => {
    quotes.inc({ result: result.status });
    if (result.status === "rejected") {
      log.error({ symbol: stocks[index].symbol, ...failure(result.reason) }, "simulator.price.failed");
      return [];
    }
    const { symbol, priceCents, updatedAt } = result.value;
    return [{ symbol, price: priceCents / 100, updatedAt }];
  });
}
