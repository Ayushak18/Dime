import { randomUUID } from "node:crypto";
import { type Command, type TradingEvent } from "@dime/event-contracts";
import { type OrderBooks, TradingError, reservation, type Order } from "@dime/trading-domain";

type Batch = ReturnType<OrderBooks["begin"]>;
type Fact = TradingEvent extends infer T ? (T extends TradingEvent ? Omit<T, "eventId"> : never) : never;

function release(order: Order, quantity: number): Fact {
  const { userId, orderId, symbol } = order;
  if (order.side === "SELL")
    return { type: "SharesReleased", payload: { userId, orderId, symbol, quantity } };
  return {
    type: "FundsReleased",
    payload: { userId, orderId, amountCents: String(reservation(order, quantity).cashCents) },
  };
}

function placement(order: Order, plan: ReturnType<Batch["place"]>, trigger = false): Fact[] {
  const { userId, orderId, symbol } = order;
  const events: Fact[] = [
    {
      type: trigger ? "OrderTriggered" : "OrderAccepted",
      payload: {
        ...order,
        status: plan.status,
        remaining: plan.remaining,
        sequence: String(plan.sequence),
      },
    },
  ];
  if (plan.reserved.cashCents)
    events.push({
      type: "FundsReserved",
      payload: { userId, orderId, amountCents: String(plan.reserved.cashCents) },
    });
  if (plan.reserved.shares)
    events.push({
      type: "SharesReserved",
      payload: { userId, orderId, symbol, quantity: plan.reserved.shares },
    });
  events.push(...executions(plan.legs, plan.matchedMakers, orderId));
  return events;
}

function executions(
  legs: ReturnType<Batch["place"]>["legs"],
  makers: ReturnType<Batch["place"]>["matchedMakers"],
  takerId?: string,
): Fact[] {
  const events: Fact[] = [];
  let index = 0;
  for (const { holding, ...leg } of legs) {
    if (leg.orderId !== takerId) {
      const maker = makers[index++];
      if (maker.orderId !== leg.orderId) throw new Error("Mismatched maker leg");
      const remaining = maker.remaining - leg.quantity;
      events.push(
        {
          type: "OrderFillUpdated",
          payload: {
            ...maker,
            sequence: String(maker.sequence),
            remaining,
            status: remaining ? "PARTIALLY_FILLED" : "FILLED",
          },
        },
        release(maker, leg.quantity),
      );
    }
    const tradeId = randomUUID();
    events.push(
      { type: "TradeExecuted", payload: { ...leg, tradeId } },
      {
        type: "HoldingUpdated",
        payload: {
          tradeId,
          userId: leg.userId,
          symbol: leg.symbol,
          quantity: holding?.quantity ?? 0,
          costBasisCents: String(holding?.costBasisCents ?? 0n),
        },
      },
    );
  }
  return events;
}

export function rejection(c: Command, reason: TradingError["reason"]): Fact[] {
  if (c.type === "PlaceOrder")
    return [
      { type: "OrderRejected", payload: { userId: c.payload.userId, orderId: c.payload.orderId, reason } },
    ];
  return [{ type: "CommandRejected", payload: { reason } }];
}

export type Quote = Extract<Command, { type: "UpdateMarketPrice" }>["payload"];

export function decide(
  batch: Batch,
  c: Command,
  quotes: ReadonlyMap<string, Quote>,
  now: number,
  maxAge: number,
): Fact[] {
  switch (c.type) {
    case "CreditWallet":
      batch.credit(c.payload);
      return [{ type: "WalletCredited", payload: c.payload }];
    case "UpdateMarketPrice": {
      const time = Date.parse(c.payload.quotedAt);
      const last = quotes.get(c.payload.symbol);
      if (time > now || now - time > maxAge || (last && time < Date.parse(last.quotedAt)))
        throw new TradingError("STALE_QUOTE");
      const facts: Fact[] = [{ type: "MarketPriceUpdated", payload: c.payload }];
      const { symbol, priceCents } = c.payload;
      try {
        for (const orderId of batch.triggered(symbol, priceCents)) {
          const row = batch.active(orderId)!;
          const { status, sequence, remaining, ...order } = row;
          try {
            const plan = batch.trigger(orderId, priceCents);
            facts.push(release(order, remaining), ...placement(order, plan, true));
          } catch (error) {
            if (!(error instanceof TradingError)) throw error;
            batch.cancel(row.userId, orderId);
            facts.push(
              {
                type: "OrderCancelled",
                payload: {
                  orderId,
                  userId: row.userId,
                  cancelledQuantity: remaining,
                  reason: "TRIGGER_REJECTED",
                },
              },
              release(order, remaining),
            );
          }
        }
        for (const { maker, leg } of batch.tick(symbol, priceCents))
          facts.push(...executions([leg], [maker]));
      } catch (cause) {
        throw new Error("Tick aborted", { cause });
      }
      return facts;
    }
    case "CancelOrder": {
      const order = batch.active(c.payload.orderId);
      if (!order || order.userId !== c.payload.userId) throw new TradingError("NOT_CANCELLABLE");
      const { cancelledQuantity } = batch.cancel(order.userId, order.orderId);
      return [
        { type: "OrderCancelled", payload: { ...c.payload, cancelledQuantity, reason: "USER" } },
        release(order, cancelledQuantity),
      ];
    }
    case "PlaceOrder": {
      const quote = quotes.get(c.payload.symbol);
      if (!quote) throw new TradingError("UNKNOWN_SYMBOL");
      if (now - Date.parse(quote.quotedAt) > maxAge) throw new TradingError("STALE_QUOTE");
      if (!batch.read(c.payload.userId, c.payload.symbol))
        throw new TradingError(c.payload.side === "BUY" ? "INSUFFICIENT_FUNDS" : "INSUFFICIENT_SHARES");
      return placement(c.payload, batch.place(c.payload, quote.priceCents));
    }
  }
}
