import type { TradingEvent } from "@dime/event-contracts";
import type { PoolClient } from "pg";

export async function applyEvent(db: PoolClient, offset: string, event: TradingEvent) {
  async function one(sql: string, params: unknown[]) {
    const result = await db.query(sql, params);
    if (result.rowCount !== 1) throw new Error("Inconsistent projection for " + event.type);
  }
  const { type, payload: p } = event;
  switch (type) {
    case "CommandRejected":
    case "OrderRejected":
      return;
    case "WalletCredited":
      await one("INSERT INTO credits VALUES ($1,$2,$3)", [p.creditId, p.userId, p.amountCents]);
      return one(
        `INSERT INTO wallets VALUES ($1,$2) ON CONFLICT (user_id)
        DO UPDATE SET balance_cents=wallets.balance_cents+EXCLUDED.balance_cents`,
        [p.userId, p.amountCents],
      );
    case "MarketPriceUpdated":
      return one(
        `INSERT INTO quotes VALUES ($1,$2,$3) ON CONFLICT(symbol)
        DO UPDATE SET price_cents=EXCLUDED.price_cents,quoted_at=EXCLUDED.quoted_at`,
        [p.symbol, p.priceCents, p.quotedAt],
      );
    case "OrderAccepted":
      return one(
        `INSERT INTO orders(order_id,user_id,symbol,side,terms,quantity,remaining,priority,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [p.orderId, p.userId, p.symbol, p.side, p.terms, p.quantity, p.remaining, p.sequence, p.status],
      );
    case "OrderTriggered":
    case "OrderFillUpdated":
      return one(
        `UPDATE orders SET original_priority=coalesce(original_priority,priority),remaining=$1,priority=$2,status=$3
        WHERE order_id=$4 AND user_id=$5 AND symbol=$6 AND side=$7 AND quantity=$8
        AND remaining>0 AND remaining >= $1 AND (status='WAITING')=$9`,
        [
          p.remaining,
          p.sequence,
          p.status,
          p.orderId,
          p.userId,
          p.symbol,
          p.side,
          p.quantity,
          type === "OrderTriggered",
        ],
      );
    case "OrderCancelled":
      return one(
        `UPDATE orders SET remaining=0,status='CANCELLED',cancellation_reason=$1
        WHERE order_id=$2 AND user_id=$3 AND remaining=$4`,
        [p.reason, p.orderId, p.userId, p.cancelledQuantity],
      );
    case "FundsReleased":
    case "FundsReserved":
      return one(
        `UPDATE orders SET reserved_cents=reserved_cents+$1
        WHERE order_id=$2 AND user_id=$3 AND side='BUY'`,
        [type === "FundsReserved" ? p.amountCents : "-" + p.amountCents, p.orderId, p.userId],
      );
    case "SharesReleased":
    case "SharesReserved":
      return one(
        `UPDATE orders SET reserved_shares=reserved_shares+$1
        WHERE order_id=$2 AND user_id=$3 AND symbol=$4 AND side='SELL'`,
        [type === "SharesReserved" ? p.quantity : -p.quantity, p.orderId, p.userId, p.symbol],
      );
    case "TradeExecuted": {
      const value = BigInt(p.quantity) * BigInt(p.priceCents);
      await one(
        `INSERT INTO trades SELECT $1,$2,order_id,user_id,symbol,side,$3,$4 FROM orders
        WHERE order_id=$5 AND user_id=$6 AND symbol=$7 AND side=$8`,
        [p.tradeId, offset, p.quantity, p.priceCents, p.orderId, p.userId, p.symbol, p.side],
      );
      return one("UPDATE wallets SET balance_cents=balance_cents+$1 WHERE user_id=$2", [
        p.side === "BUY" ? -value : value,
        p.userId,
      ]);
    }
    case "HoldingUpdated":
      if (!p.quantity)
        return one("DELETE FROM positions WHERE user_id=$1 AND symbol=$2", [p.userId, p.symbol]);
      return one(
        `INSERT INTO positions VALUES ($1,$2,$3,$4) ON CONFLICT(user_id,symbol)
        DO UPDATE SET quantity=EXCLUDED.quantity,cost_basis_cents=EXCLUDED.cost_basis_cents`,
        [p.userId, p.symbol, p.quantity, p.costBasisCents],
      );
    default:
      return type satisfies never;
  }
}
