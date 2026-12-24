import prisma from "../lib/prisma.ts";

export async function getAllStocks() {
  const stocks = await prisma.stock.findMany();

  return stocks.map((stock) => ({
    symbol: stock.symbol,
    name: stock.name,
    price: stock.priceCents / 100,
  }));
}

export async function getPriceHistory(minutes: number) {
  const since = new Date(Date.now() - minutes * 60_000);
  const stocks = await prisma.stock.findMany({ orderBy: { symbol: "asc" } });
  return Promise.all(stocks.map(async (stock) => {
    const rows = await prisma.stockPrice.findMany({
      where: { stockId: stock.id, recordedAt: { gte: since } },
      orderBy: { recordedAt: "desc" },
      take: 1200,
      select: { recordedAt: true, priceCents: true },
    });
    const points = rows.reverse().map(row => ({
      time: row.recordedAt.getTime(),
      price: row.priceCents / 100,
    }));
    // A newly seeded stock may not have received its first tick yet.
    if (!points.length || points[points.length - 1].time < stock.updatedAt.getTime()) {
      points.push({ time: stock.updatedAt.getTime(), price: stock.priceCents / 100 });
    }
    return { symbol: stock.symbol, name: stock.name, points: points.slice(-1200) };
  }));
}
