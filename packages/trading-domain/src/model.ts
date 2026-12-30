import type { Command, TradingEvent } from "@dime/event-contracts";

export type Order = Readonly<Extract<Command, { type: "PlaceOrder" }>["payload"]>;
export type Side = Order["side"];
export type ActiveOrder = Order &
  Readonly<{
    status: "WAITING" | "OPEN" | "PARTIALLY_FILLED";
    remaining: number;
    sequence: bigint;
  }>;
export type Account = Readonly<{
  userId: string;
  balanceCents: bigint;
  holdings: ReadonlyMap<string, Position>;
}>;
export type Position = Readonly<{ quantity: number; costBasisCents: bigint }>;
export type Fill = Readonly<{
  makerOrderId: string | null;
  priceCents: number;
  quantity: number;
}>;

type Reason = Extract<TradingEvent, { type: "OrderRejected" }>["payload"]["reason"];
export class TradingError extends Error {
  readonly reason: Reason;
  constructor(reason: Reason) {
    super(reason);
    this.reason = reason;
  }
}

export const maxQuantity = 2147483647;
export const maxCents = (1n << 63n) - 1n;

export function positiveInt(value: number) {
  if (!Number.isInteger(value) || value <= 0 || value > maxQuantity)
    throw new RangeError("Expected positive int32");
  return value;
}

export function valueCents(quantity: number, priceCents: number) {
  return BigInt(positiveInt(quantity)) * BigInt(positiveInt(priceCents));
}
