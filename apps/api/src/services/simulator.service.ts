import prisma from "../lib/prisma.ts";

export type SimulatorMode = "normal" | "high-volatility" | "crash";

const MODE_PARAMS: Record<SimulatorMode, { drift: number; volatility: number }> = {
  normal: { drift: 0, volatility: 0.001 },
  "high-volatility": { drift: 0, volatility: 0.01 },
  crash: { drift: -0.005, volatility: 0.015 },
};

const MIN_PRICE_CENTS = 1;

let currentMode: SimulatorMode = "normal";

export function getMode() {
  return currentMode;
}

export function setMode(mode: SimulatorMode) {
  currentMode = mode;
}

function nextPrice(currentPriceCents: number): number {
  const { drift, volatility } = MODE_PARAMS[currentMode];
  const randomChange = drift + (Math.random() * 2 - 1) * volatility;
  const newPriceCents = Math.round(currentPriceCents * (1 + randomChange));

  return Math.max(newPriceCents, MIN_PRICE_CENTS);
}

export async function tick() {
  const stocks = await prisma.stock.findMany();

  await Promise.all(
    stocks.map((stock) =>
      prisma.stock.update({
        where: { id: stock.id },
        data: { priceCents: nextPrice(stock.priceCents) },
      }),
    ),
  );
}
