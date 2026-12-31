import type { LedgerEntry } from "@dime/event-contracts";
import type { PoolClient } from "pg";

type Alert = {
  id: string;
  userId: string;
  offset: string;
  ordinal: number;
  kind: string;
  message: string;
  at: string;
};
type Price = { symbol: string; priceCents: number; quotedAt: string };
export type DashboardUpdates = { alerts: Alert[]; prices: Price[] };

export function collectUpdates(updates: DashboardUpdates, record: LedgerEntry, offset: string) {
  for (const [ordinal, event] of record.events.entries()) {
    const { type, payload: p } = event;
    if (type === "MarketPriceUpdated") {
      updates.prices.push(p);
      continue;
    }
    if (!("orderId" in p)) continue;
    const alert = (kind: string, message: string) =>
      updates.alerts.push({
        id: event.eventId,
        userId: p.userId,
        offset,
        ordinal,
        kind,
        message,
        at: record.decidedAt,
      });
    if (type === "OrderRejected" && record.command.type === "PlaceOrder") {
      alert("FAILED", record.command.payload.symbol + " · " + p.reason.toLowerCase().replaceAll("_", " "));
    } else if (type === "OrderCancelled") {
      alert(
        p.reason === "USER" ? "CANCELLED" : "FAILED",
        p.cancelledQuantity + " unfilled shares cancelled" + (p.reason === "USER" ? "." : " at trigger."),
      );
    } else if (type === "OrderFillUpdated" || type === "OrderAccepted" || type === "OrderTriggered") {
      const label = p.symbol + " · " + (p.side === "BUY" ? "Buy" : "Sell");
      if (p.status === "FILLED") alert("FILLED", label + " order filled for " + p.quantity + " shares.");
      else if (p.status === "PARTIALLY_FILLED")
        alert("PARTIAL", label + " order partially filled. " + p.remaining + " shares remaining.");
      else if (type === "OrderTriggered") alert("TRIGGERED", label + " stop activated.");
    }
  }
}

export async function writeUpdates(db: PoolClient, { prices, alerts }: DashboardUpdates) {
  if (prices.length) {
    await db.query(
      `INSERT INTO price_history SELECT symbol,"quotedAt","priceCents"
    FROM jsonb_to_recordset($1::jsonb) AS x(symbol text,"quotedAt" timestamptz,"priceCents" integer)
    ON CONFLICT DO NOTHING`,
      [JSON.stringify(prices)],
    );
    await db.query("DELETE FROM price_history WHERE quoted_at < now() - interval '1 hour'");
  }
  if (alerts.length)
    await db.query(
      `INSERT INTO notifications(id,user_id,ledger_offset,ordinal,kind,message,occurred_at)
 SELECT id,"userId","offset",ordinal,kind,message,at FROM jsonb_to_recordset($1::jsonb)
 AS x(id uuid,"userId" text,"offset" bigint,ordinal integer,kind text,message text,at timestamptz)`,
      [JSON.stringify(alerts)],
    );
}
