import { maxCents, maxQuantity, TradingError, valueCents, type Position, type Side } from "./model.js";

// One account leg. Callers commit both counterparties or discard both plans.
export function settle(
  balanceCents: bigint,
  holding: Position | undefined,
  side: Side,
  quantity: number,
  priceCents: number,
) {
  const total = valueCents(quantity, priceCents);
  const held = holding?.quantity ?? 0;
  const basis = holding?.costBasisCents ?? 0n;
  if (
    balanceCents < 0n ||
    balanceCents > maxCents ||
    !Number.isInteger(held) ||
    held < 0 ||
    held > maxQuantity ||
    basis < BigInt(held) ||
    basis > maxCents ||
    (held === 0 && basis !== 0n)
  )
    throw new RangeError("Invalid settlement snapshot");
  const buy = side === "BUY";
  const amountCents = buy ? -total : total;
  const balance = balanceCents + amountCents;
  const remaining = held + (buy ? quantity : -quantity);
  if (remaining < 0) throw new TradingError("INSUFFICIENT_SHARES");
  if (balance < 0n) throw new TradingError("INSUFFICIENT_FUNDS");
  if (remaining > maxQuantity) throw new TradingError("POSITION_LIMIT");
  // Round the remaining basis half-up, as in V1. A full sale removes the position.
  const costBasisCents = buy
    ? basis + total
    : (basis * BigInt(remaining) + BigInt(held) / 2n) / BigInt(held);
  if (balance > maxCents || costBasisCents > maxCents) throw new RangeError("Ledger amount overflow");
  return {
    amountCents,
    balanceCents: balance,
    holding: remaining ? { quantity: remaining, costBasisCents } : null,
  };
}
