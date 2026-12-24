export type Point = { time: number; price: number };
export type Stock = { symbol: string; name: string; points: Point[] };
export type Quote = { symbol: string; price: number; updatedAt: string };

export const money = (value: number) => "$" + value.toFixed(2);
export const latest = (stock: Stock) => stock.points[stock.points.length - 1];

export function appendQuotes(stocks: Stock[], quotes: Quote[]) {
  return stocks.map((stock) => {
    const quote = quotes.find((q) => q.symbol === stock.symbol);
    if (!quote) return stock;
    const time = Date.parse(quote.updatedAt);
    if (!Number.isFinite(time) || time <= latest(stock).time) return stock;
    const points = [...stock.points, { time, price: quote.price }];
    return {
      ...stock,
      points: points.slice(-1200).filter((p) => p.time >= time - 3_600_000),
    };
  });
}

export function change(points: Point[]) {
  const first = points[0].price;
  const delta =
    Math.round((points[points.length - 1].price - first) * 100) / 100;
  const percent = (delta / first) * 100;
  const sign = delta > 0 ? "+" : delta < 0 ? "−" : "";
  return {
    amount: sign + money(Math.abs(delta)),
    percent: sign + Math.abs(percent).toFixed(2) + "%",
    tone: delta > 0 ? "gain" : delta < 0 ? "loss" : "flat",
  };
}
