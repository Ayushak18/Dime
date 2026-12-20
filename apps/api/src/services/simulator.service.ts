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

  await Promise.all(
    stocks.map((stock) =>
      prisma.stock.update({
        where: { id: stock.id },
        data: { priceCents: nextPrice(stock.priceCents, currentMode) },
      }),
    ),
  );
}
