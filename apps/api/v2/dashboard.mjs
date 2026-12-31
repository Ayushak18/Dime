const names = { AAPL: "Apple Inc.", MSFT: "Microsoft Corporation", GOOGL: "Alphabet Inc." };
const details = `o.order_id AS id,o.symbol,o.side,o.quantity,o.status,o.remaining,
(o.terms->>'limitPriceCents')::int AS "limitPriceCents",
(o.terms->>'stopPriceCents')::int AS "stopPriceCents",o.triggered_at AS "triggeredAt",o.cancellation_reason AS "cancelReason"`;

export function dashboardRoutes(app, pool, notify) {
  app.get("/api/v2/stocks/history", async (_req, res) => {
    const { rows } = await pool.query(`SELECT symbol,price_cents,quoted_at FROM dime_v2.price_history
      WHERE quoted_at>now()-interval '1 hour' UNION SELECT symbol,price_cents,quoted_at FROM dime_v2.quotes ORDER BY symbol,quoted_at`);
    const data = new Map();
    for (const r of rows) {
      if (!data.has(r.symbol))
        data.set(r.symbol, { symbol: r.symbol, name: names[r.symbol] ?? r.symbol, points: [] });
      data.get(r.symbol).points.push({ time: r.quoted_at.getTime(), price: r.price_cents / 100 });
    }
    res.json({ data: [...data.values()] });
  });
  app.get("/api/v2/portfolio", async (req, res) => {
    // One consistent database snapshot, with cents encoded as strings throughout.
    const {
      rows: [data],
    } = await pool.query(
      `SELECT balance_cents::text AS "cashCents",
      reserved_cents::text AS "reservedCashCents",available_cents::text AS "availableCashCents",
      (SELECT sum(amount_cents)::text FROM dime_v2.credits WHERE user_id=$1) AS "openingBalanceCents",
      (SELECT json_agg(h) FROM (SELECT p.symbol,quantity,available_shares AS "availableQuantity",
         cost_basis_cents::text AS "costBasisCents",price_cents::text AS "priceCents",
         quoted_at AS "quoteUpdatedAt" FROM dime_v2.available_positions p JOIN dime_v2.quotes USING(symbol)
         WHERE user_id=$1 ORDER BY p.symbol) h) AS positions,
      (SELECT json_agg(a) FROM (SELECT ${details} FROM dime_v2.orders o
         WHERE user_id=$1 AND remaining>0 ORDER BY priority DESC) a) AS "openOrders"
      FROM dime_v2.available_cash WHERE user_id=$1`,
      [req.userId],
    );
    if (!data) return res.sendStatus(204);
    data.positions ??= [];
    data.openOrders ??= [];
    let basis = 0n;
    for (const position of data.positions) {
      const cost = BigInt(position.costBasisCents),
        qty = BigInt(position.quantity);
      position.averagePriceCents = String((cost + qty / 2n) / qty);
      basis += cost;
    }
    data.realizedPnlCents = String(BigInt(data.cashCents) + basis - BigInt(data.openingBalanceCents));
    res.json({ data });
  });
  app.get(["/api/v2/orders", "/api/v2/orders/:id"], async (req, res) => {
    const id = req.params.id ?? null;
    const paged = !id && req.query.limit !== undefined;
    const size = paged ? Number(req.query.limit) : 50;
    const cursor = req.query.before;
    if (
      (paged && typeof req.query.limit !== "string") ||
      !Number.isInteger(size) ||
      size < 1 ||
      size > 50 ||
      (cursor !== undefined && (!paged || typeof cursor !== "string" || !cursor || cursor.length > 256))
    ) {
      return res.status(400).json({ message: "Invalid history page" });
    }
    const args = [req.userId];
    let filter = "";
    if (id) {
      args.push(id);
      filter = "AND o.order_id=$2";
    } else if (cursor) {
      args.push(cursor);
      filter = `AND (coalesce(o.original_priority,o.priority),o.order_id) <
        (SELECT coalesce(original_priority,priority),order_id FROM dime_v2.orders
          WHERE user_id=$1 AND order_id=$2)`;
    }
    args.push(size + 1);
    const { rows } = await pool.query(
      `SELECT ${details},json_build_object('symbol',o.symbol) AS stock,
       COALESCE((SELECT json_agg(json_build_object('id',t.trade_id,'quantity',t.quantity,'priceCents',t.price_cents,
          'executedAt',r.decided_at) ORDER BY t.ledger_offset,t.trade_id)
          FROM dime_v2.trades t JOIN dime_v2.records r USING(ledger_offset) WHERE t.order_id=o.order_id),'[]') AS trades
       FROM dime_v2.orders o WHERE o.user_id=$1 ${filter}
       ORDER BY coalesce(o.original_priority,o.priority) DESC,o.order_id DESC LIMIT $${args.length}`,
      args,
    );
    // The ticket shows the cancelled quantity. V2 clears the active remainder on cancellation.
    for (const row of rows)
      if (row.status === "CANCELLED")
        row.remaining = row.quantity - row.trades.reduce((n, trade) => n + trade.quantity, 0);
    if (id && !rows.length) return res.status(404).json({ message: "Order not found" });
    const items = rows.slice(0, size);
    if (paged) return res.json({ data: { items, next: rows.length > size ? items.at(-1).id : null } });
    res.json({ data: id ? rows[0] : items });
  });
  app.get("/api/v2/notifications", async (req, res) => {
    const {
      rows: [data],
    } = await pool.query(
      `SELECT
       (SELECT count(*)::int FROM dime_v2.notifications WHERE user_id=$1 AND read_at IS NULL) AS unread,
       COALESCE((SELECT json_agg(n) FROM (SELECT id,kind,message,occurred_at AS "occurredAt",read_at AS "readAt"
       FROM dime_v2.notifications WHERE user_id=$1 ORDER BY ledger_offset DESC,ordinal DESC LIMIT 50) n),'[]') AS items`,
      [req.userId],
    );
    res.json({ data });
  });
  app.patch("/api/v2/notifications/:id/read", async (req, res) => {
    const id = req.params.id;
    const result = await pool.query(
      "UPDATE dime_v2.notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL AND ($2='all' OR id::text=$2)",
      [req.userId, id],
    );
    if (result.rowCount) notify(req.userId);
    res.json({ data: { updated: result.rowCount } });
  });
}
