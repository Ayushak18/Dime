import type { Stock } from "./prices";

export const periods = ["1D", "1W", "1M", "3M", "1Y", "All"] as const;
export type Period = (typeof periods)[number];
const days = [1, 7, 30, 90, 365, 730];
const shapes = [
  [
    0, 0.14, 0.08, 0.41, 0.34, 0.46, 0.24, 0.29, 0.23, 0.44, 0.55, 0.43, 0.79,
    0.88, 0.61, 0.73, 0.53, 0.64, 0.92, 0.77, 1.03, 0.91, 1,
  ],
  [
    0, -0.1, -0.44, -0.23, -0.54, -0.12, -0.42, -0.79, -0.42, -0.63, -0.87,
    -0.64, -1,
  ],
  [0, 0.34, 0.19, 0.51, 0.42, 0.79, 0.54, 0.68, 1.06, 0.79, 1],
];

export const demoStocks: Stock[] = [
  { symbol: "AAPL", name: "Apple Inc.", points: [] },
  { symbol: "MSFT", name: "Microsoft", points: [] },
  { symbol: "GOOGL", name: "Alphabet", points: [] },
];
const prices = [227.52, 511.05, 167.72];
const moves = [4.11, -3.24, 1.53];
export const demoVolume = ["38.2M", "22.7M", "31.6M"];

// Repeatable fixtures for the preview and Storybook. Never mixed with socket data.
export function demoSeries(index: number, period: Period) {
  const range = periods.indexOf(period);
  const shape = shapes[index];
  const end = Date.UTC(2026, 11, 23, 16);
  const duration = range ? days[range] * 86400000 : 390 * 60000;
  const move = moves[index] * Math.sqrt(range + 1) * (range + 1);
  return Array.from({ length: 157 }, (_, i) => {
    const fraction = i / 156;
    const x = fraction * (shape.length - 1);
    const j = Math.floor(x);
    const trend = shape[j] + ((shape[j + 1] ?? shape[j]) - shape[j]) * (x - j);
    const noise =
      i === 0 || i === 156
        ? 0
        : Math.sin(i * 474.2 + range) * 0.044 +
          Math.sin(i * 2.38) * 0.037 +
          Math.sin(fraction * 15) * range * 0.11;
    return {
      time: end - duration * (1 - fraction),
      price:
        Math.round(
          (prices[index] - move + Math.abs(move) * (trend + noise)) * 100,
        ) / 100,
    };
  });
}
export const previewStocks = demoStocks.map((stock, index) => ({
  ...stock,
  points: demoSeries(index, "1D"),
}));
