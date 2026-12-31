import type { PoolClient } from "pg";
import type { decode } from "./project.js";

// Collapse consecutive single-leg simulator fills into one set of SQL writes.
// Multi-leg trades, quotes, aliases and reservations take the ordered path.
export function marketFill({ record: r, offset, digest }: ReturnType<typeof decode>) {
  if (!("events" in r) || r.command.type !== "PlaceOrder" || r.events.length !== 3) return;
  const [a, t, h] = r.events;
  if (
    a.type !== "OrderAccepted" ||
    a.payload.terms.kind !== "MARKET" ||
    a.payload.status !== "FILLED" ||
    t.type !== "TradeExecuted" ||
    h.type !== "HoldingUpdated"
  )
    return;
  return {
    pos: offset,
    digest,
    cmd: r.commandOffset,
    id: r.command.commandId,
    at: r.decidedAt,
    events: r.events.map((e) => e.eventId),
    user_id: a.payload.userId,
    order_id: a.payload.orderId,
    symbol: a.payload.symbol,
    side: a.payload.side,
    qty: t.payload.quantity,
    priority: a.payload.sequence,
    price: t.payload.priceCents,
    trade_id: t.payload.tradeId,
    held: h.payload.quantity,
    cost: h.payload.costBasisCents,
  };
}
export type MarketFill = NonNullable<ReturnType<typeof marketFill>>;
export async function writeFills(db: PoolClient, rows: MarketFill[]) {
  if (!rows.length) return;
  const result = await db.query(
    `WITH f AS MATERIALIZED (
 SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(pos bigint,digest text,cmd bigint,id uuid,at timestamptz,events uuid[],
 user_id text,order_id text,symbol text,side text,qty integer,priority bigint,price integer,trade_id text,held integer,cost bigint)
 ), rec AS (INSERT INTO records SELECT pos,cmd,id,digest,at FROM f),
 ids AS (INSERT INTO applied_events SELECT unnest(events),pos FROM f),
 receipts_written AS (INSERT INTO receipts SELECT id,pos,pos,user_id,'PlaceOrder',order_id,'ACCEPTED',NULL FROM f),
 orders_written AS (INSERT INTO orders(order_id,user_id,symbol,side,terms,quantity,remaining,priority,status)
 SELECT order_id,user_id,symbol,side,'{"kind":"MARKET"}'::jsonb,qty,0,priority,'FILLED' FROM f),
 trades_written AS (INSERT INTO trades SELECT trade_id,pos,order_id,user_id,symbol,side,qty,price FROM f),
 delta AS (SELECT user_id,sum((CASE side WHEN 'BUY' THEN -1 ELSE 1 END)*qty::bigint*price)::bigint amount FROM f GROUP BY user_id),
 cash AS (UPDATE wallets w SET balance_cents=balance_cents+d.amount FROM delta d WHERE w.user_id=d.user_id),
 latest AS (SELECT DISTINCT ON(user_id,symbol) * FROM f ORDER BY user_id,symbol,pos DESC),
 closed AS (DELETE FROM positions p USING latest l WHERE l.held=0 AND l.user_id=p.user_id AND l.symbol=p.symbol),
 held AS (INSERT INTO positions SELECT user_id,symbol,held,cost FROM latest WHERE held>0
 ON CONFLICT(user_id,symbol) DO UPDATE SET quantity=EXCLUDED.quantity,cost_basis_cents=EXCLUDED.cost_basis_cents)
 SELECT count(*) as applied FROM f`,
    [JSON.stringify(rows)],
  );
  if (Number(result.rows[0].applied) !== rows.length) throw new Error("Incomplete fill projection");
  rows.length = 0;
}
