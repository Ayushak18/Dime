import { createHash } from "node:crypto";
import { emptyState } from "../../../../packages/execution-ledger/dist/index.js";
import { OrderBooks } from "../../../../packages/trading-domain/dist/index.js";
import { orderInput } from "../../../../packages/event-contracts/dist/index.js";
import { reservations } from "../../src/services/settlement.ts";

function terms(row) {
  const { stopPriceCents: stop, limitPriceCents: limit } = row;
  return stop
    ? limit
      ? { kind: "STOP_LIMIT", stopPriceCents: stop, limitPriceCents: limit }
      : { kind: "STOP", stopPriceCents: stop }
    : limit
      ? { kind: "LIMIT", limitPriceCents: limit }
      : { kind: "MARKET" };
}
const digest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

// Read a repeatable, synthetic V1 archive. No login details or session secrets.
export async function archive(prisma) {
  const data = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      const wallets = await tx.wallet.findMany({ orderBy: { userId: "asc" } });
      const stocks = await tx.stock.findMany({ orderBy: { id: "asc" } });
      const holdings = await tx.holding.findMany({ orderBy: [{ userId: "asc" }, { stockId: "asc" }] });
      const orders = await tx.order.findMany({ orderBy: { sequence: "asc" } });
      return JSON.parse(
        JSON.stringify({ version: 1, wallets, stocks, holdings, orders }, (_, v) =>
          typeof v === "bigint" ? String(v) : v,
        ),
      );
    },
    { isolationLevel: "RepeatableRead" },
  );
  return { data, checksum: digest(data) };
}

export function importGenesis({ data, checksum }) {
  if (data.version !== 1 || checksum !== digest(data)) throw new Error("Invalid genesis archive");
  const state = emptyState();
  const symbols = new Map(data.stocks.map((s) => [s.id, s.symbol]));
  for (const row of data.stocks)
    state.quotes.set(row.symbol, { symbol: row.symbol, priceCents: row.priceCents, quotedAt: row.updatedAt });
  for (const { userId, balanceCents } of data.wallets) {
    if (state.book.wallets.has(userId)) throw new Error("Duplicate account");
    state.book.wallets.set(userId, {
      userId,
      balanceCents: BigInt(balanceCents),
      orders: new Map(),
      holdings: new Map(),
    });
    state.book.credits.add(
      createHash("sha256")
        .update("sandbox:" + userId)
        .digest("hex"),
    );
  }
  for (const h of data.holdings) {
    const symbol = symbols.get(h.stockId);
    const w = state.book.wallets.get(h.userId);
    if (!symbol || !w || w.holdings.has(symbol)) throw new Error("Invalid holding");
    w.holdings.set(symbol, { quantity: h.quantity, costBasisCents: BigInt(h.costBasisCents) });
  }
  const keys = state.legacy;
  for (const row of data.orders) {
    const sequence = BigInt(row.sequence);
    const key = JSON.stringify([row.userId, "PlaceOrder", row.key]);
    const wallet = state.book.wallets.get(row.userId);
    if (!wallet || state.orders.has(row.id) || sequence <= state.book.sequence || keys.has(key))
      throw new Error("Invalid order identity");
    keys.add(key);
    state.orders.add(row.id);
    state.book.sequence = sequence;
    const payload = orderInput.parse({
      symbol: symbols.get(row.stockId),
      side: row.side,
      quantity: row.quantity,
      terms: terms(row),
    });
    if (["FILLED", "CANCELLED"].includes(row.status)) continue;
    wallet.orders.set(row.id, {
      ...payload,
      userId: row.userId,
      orderId: row.id,
      status: row.status,
      remaining: row.remaining,
      sequence,
    });
  }
  const books = new OrderBooks(state.book);
  for (const { userId } of data.wallets) {
    const open = data.orders.filter(
      (o) => o.userId === userId && state.book.wallets.get(userId).orders.has(o.id),
    );
    const holds = reservations(open);
    for (const [stockId, symbol] of symbols) {
      const view = books.read(userId, symbol);
      if (view.reservedCents !== holds.cash || view.reservedShares !== (holds.sells.get(stockId) ?? 0))
        throw new Error("Reservation mismatch");
    }
  }
  return { state, keys };
}
