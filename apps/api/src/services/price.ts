export type SimulatorMode = "normal" | "high-volatility" | "crash";

const MODE_PARAMS: Record<SimulatorMode, { drift: number; volatility: number }> = {
  normal: { drift: 0, volatility: 0.001 },
  "high-volatility": { drift: 0, volatility: 0.01 },
  crash: { drift: -0.005, volatility: 0.015 },
};

const MIN_PRICE_CENTS = 1;

export function nextPrice(currentPriceCents: number, mode: SimulatorMode, random = Math.random()): number {
  const { drift, volatility } = MODE_PARAMS[mode];
  const randomChange = drift + (random * 2 - 1) * volatility;
  const newPriceCents = Math.round(currentPriceCents * (1 + randomChange));

  return Math.max(newPriceCents, MIN_PRICE_CENTS);
}
