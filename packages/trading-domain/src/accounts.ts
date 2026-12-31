import type { Command } from "@dime/event-contracts";
import { maxCents, TradingError, type ActiveOrder, type Order, type Position } from "./model.js";
import { planCancellation, planOrder, planTrigger, reservation } from "./orders.js";
import { settle } from "./settlement.js";

type Credit = Extract<Command, { type: "CreditWallet" }>["payload"];
type OrderRef = Pick<Order, "userId" | "orderId">;
export type Wallet = {
  userId: string;
  balanceCents: bigint;
  holdings: Map<string, Position>;
  orders: Map<string, ActiveOrder>;
};

function view(wallet: Wallet, symbol: string) {
  let reservedCents = 0n;
  let reservedShares = 0;
  for (const order of wallet.orders.values()) {
    const held = reservation(order, order.remaining);
    reservedCents += held.cashCents;
    if (order.symbol === symbol) reservedShares += held.shares;
  }
  const position = wallet.holdings.get(symbol);
  return {
    balanceCents: wallet.balanceCents,
    reservedCents,
    availableCents: wallet.balanceCents - reservedCents,
    position: position && { ...position },
    reservedShares,
    availableShares: (position?.quantity ?? 0) - reservedShares,
  };
}

function applyLeg(wallet: Wallet, order: Order, quantity: number, price: number) {
  const result = settle(wallet.balanceCents, wallet.holdings.get(order.symbol), order.side, quantity, price);
  wallet.balanceCents = result.balanceCents;
  if (result.holding) wallet.holdings.set(order.symbol, result.holding);
  else wallet.holdings.delete(order.symbol);
  return {
    orderId: order.orderId,
    userId: order.userId,
    side: order.side,
    symbol: order.symbol,
    quantity,
    priceCents: price,
    holding: result.holding && { ...result.holding },
  };
}

// Single writer. Stage only touched wallets and publish together after durable success.
export class AccountStore {
  #wallets = new Map<string, Wallet>();
  #credits = new Set<string>();
  #revision = 0;

  constructor(state?: { wallets: Map<string, Wallet>; credits: Set<string> }) {
    if (!state) return;
    this.#wallets = state.wallets;
    this.#credits = state.credits;
    for (const [id, w] of this.#wallets) {
      if (w.userId !== id || w.balanceCents < 0n || w.balanceCents > maxCents)
        throw new Error("Invalid wallet");
      const symbols = new Set(w.holdings.keys());
      for (const [key, order] of w.orders) {
        if (
          order.userId !== id ||
          key !== order.orderId ||
          order.remaining < 1 ||
          order.remaining > order.quantity
        )
          throw new Error("Invalid active order");
        symbols.add(order.symbol);
      }
      for (const symbol of symbols) {
        const v = view(w, symbol);
        const h = v.position;
        if (
          v.availableCents < 0n ||
          v.availableShares < 0 ||
          (h &&
            (!Number.isInteger(h.quantity) ||
              h.quantity < 1 ||
              h.quantity > 2147483647 ||
              h.costBasisCents < BigInt(h.quantity) ||
              h.costBasisCents > maxCents))
        )
          throw new Error("Invalid recovered reservation or position");
      }
    }
  }

  exportState() {
    return structuredClone({ wallets: this.#wallets, credits: this.#credits });
  }

  read(userId: string, symbol: string) {
    const wallet = this.#wallets.get(userId);
    return wallet && view(wallet, symbol);
  }

  begin() {
    const revision = this.#revision;
    const changes = new Map<string, Wallet>();
    const credits = new Set<string>();
    let closed = false;
    const check = () => {
      if (closed || revision !== this.#revision) throw new Error("Closed or stale account batch");
    };
    const get = (id: string) => {
      check();
      return changes.get(id) ?? this.#wallets.get(id);
    };
    const copy = (id: string): Wallet => {
      const wallet = get(id);
      if (!wallet) throw new Error("Account not provisioned");
      return { ...wallet, holdings: new Map(wallet.holdings), orders: new Map(wallet.orders) };
    };

    // The book supplies candidate makers. Resolve actual prices and quantities
    // from our own reservations, never from a caller-provided order snapshot.
    function execute(
      input: Order | OrderRef,
      quote: number,
      sequence: bigint,
      makers: readonly OrderRef[] = [],
    ) {
      const account = copy(input.userId);
      const previous = account.orders.get(input.orderId);
      const placing = "terms" in input;
      if (placing && previous) throw new TradingError("IDEMPOTENCY_CONFLICT");
      const order = placing ? input : previous;
      if (!order) throw new TradingError("INVALID_STOP");
      const active = [...account.orders.values()];
      const byId = new Map<string, ActiveOrder>();
      for (const ref of makers) {
        if (ref.userId === account.userId) continue;
        const row = get(ref.userId)?.orders.get(ref.orderId);
        if (!row || byId.has(row.orderId) || account.orders.has(row.orderId))
          throw new Error("Inconsistent maker reference");
        byId.set(row.orderId, row);
        active.push(row);
      }
      const snapshot = { account, active, quotes: new Map([[order.symbol, quote]]) };
      const plan = placing ? planOrder(order, snapshot) : planTrigger(order.orderId, snapshot);
      // A failed leg must leave even earlier speculative commands intact.
      const touched = new Map([[account.userId, account]]);
      account.orders.delete(order.orderId);
      const matchedMakers: ActiveOrder[] = [];
      const legs: ReturnType<typeof applyLeg>[] = [];
      for (const fill of plan.fills) {
        legs.push(applyLeg(account, order, fill.quantity, fill.priceCents));
        if (fill.makerOrderId === null) continue;
        const maker = byId.get(fill.makerOrderId);
        if (!maker) throw new Error("Unknown maker");
        matchedMakers.push(structuredClone(maker));
        const owner = touched.get(maker.userId) ?? copy(maker.userId);
        legs.push(applyLeg(owner, maker, fill.quantity, fill.priceCents));
        const remaining = maker.remaining - fill.quantity;
        if (remaining) owner.orders.set(maker.orderId, { ...maker, remaining, status: "PARTIALLY_FILLED" });
        else owner.orders.delete(maker.orderId);
        touched.set(owner.userId, owner);
      }
      if (plan.status !== "FILLED") {
        account.orders.set(order.orderId, {
          ...order,
          terms: { ...order.terms },
          sequence,
          status: plan.status,
          remaining: plan.remaining,
        });
      }
      for (const [id, wallet] of touched) changes.set(id, wallet);
      return { ...plan, legs, matchedMakers };
    }

    return {
      credit: ({ userId, creditId, amountCents }: Credit) => {
        const wallet = get(userId);
        if (credits.has(creditId) || this.#credits.has(creditId)) throw new TradingError("DUPLICATE_CREDIT");
        const amount = BigInt(amountCents);
        const balanceCents = (wallet?.balanceCents ?? 0n) + amount;
        if (amount <= 0n || balanceCents > maxCents) throw new RangeError("Invalid credit");
        changes.set(userId, {
          userId,
          balanceCents,
          holdings: wallet?.holdings ?? new Map(),
          orders: wallet?.orders ?? new Map(),
        });
        credits.add(creditId);
      },
      tickFill(order: ActiveOrder, quantity: number, price: number) {
        const wallet = copy(order.userId);
        const row = wallet.orders.get(order.orderId);
        if (
          !row ||
          row.status === "WAITING" ||
          row.remaining < quantity ||
          row.remaining !== order.remaining ||
          !("limitPriceCents" in row.terms) ||
          (row.side === "BUY" ? price > row.terms.limitPriceCents : price < row.terms.limitPriceCents)
        )
          throw new Error("Invalid tick execution");
        const leg = applyLeg(wallet, row, quantity, price);
        const remaining = row.remaining - quantity;
        if (remaining) wallet.orders.set(row.orderId, { ...row, remaining, status: "PARTIALLY_FILLED" });
        else wallet.orders.delete(row.orderId);
        changes.set(row.userId, wallet);
        return leg;
      },
      place: (order: Order, quote: number, sequence: bigint, makers?: readonly OrderRef[]) =>
        execute(order, quote, sequence, makers),
      trigger: (
        userId: string,
        orderId: string,
        quote: number,
        sequence: bigint,
        makers?: readonly OrderRef[],
      ) => execute({ userId, orderId }, quote, sequence, makers),
      cancel(userId: string, orderId: string) {
        const account = copy(userId);
        const result = planCancellation(orderId, {
          account,
          active: [...account.orders.values()],
          quotes: new Map(),
        });
        account.orders.delete(orderId);
        changes.set(userId, account);
        return result;
      },
      read(userId: string, symbol: string) {
        const wallet = get(userId);
        return wallet && view(wallet, symbol);
      },
      commit: () => {
        check();
        for (const [id, wallet] of changes) this.#wallets.set(id, wallet);
        for (const id of credits) this.#credits.add(id);
        this.#revision++;
        closed = true;
      },
      discard() {
        closed = true;
      },
    };
  }
}
