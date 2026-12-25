import { useEffect, useState } from "react";
import { api, currentUser, Unauthorized } from "../markets/use-market";
import { latest, type Stock } from "../markets/prices";

export type PendingOrder = {
  id: string;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  remaining: number;
  limitPriceCents: number | null;
  stopPriceCents?: number | null;
  triggeredAt?: string | null;
  status: "WAITING" | "OPEN" | "PARTIALLY_FILLED";
};
export type Portfolio = {
  availableCashCents?: string;
  reservedCashCents?: string;
  openOrders?: PendingOrder[];
  cashCents: string;
  openingBalanceCents: string;
  realizedPnlCents: string;
  positions: {
    symbol: string;
    quantity: number;
    priceCents: string;
    availableQuantity?: number;
    averagePriceCents: string;
    costBasisCents: string;
    quoteUpdatedAt: string;
  }[];
};
export type Order = {
  stopPriceCents?: number | null;
  triggeredAt?: string | null;
  cancelReason?: string | null;
  status: PendingOrder["status"] | "FILLED" | "CANCELLED";
  remaining: number;
  limitPriceCents: number | null;
  id: string;
  side: "BUY" | "SELL";
  quantity: number;
  stock: { symbol: string };
  trades: {
    id: string;
    quantity: number;
    priceCents: number;
    executedAt: string;
  }[];
};
export type Ticket = {
  symbol: string;
  side: Order["side"];
  quantity: number;
  key: string;
  limitPriceCents?: number;
  stopPriceCents?: number;
};
export class Rejected extends Error {}

export async function request<T>(
  account: string,
  path: string,
  ticket?: Ticket | "DELETE" | "PATCH",
): Promise<T> {
  const send = () =>
    fetch(api + path, {
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
      ...(typeof ticket === "string"
        ? { method: ticket }
        : ticket && {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": ticket.key,
            },
            body: JSON.stringify({
              symbol: ticket.symbol,
              side: ticket.side,
              quantity: ticket.quantity,
              limitPriceCents: ticket.limitPriceCents,
              stopPriceCents: ticket.stopPriceCents,
            }),
          }),
    });
  let response = await send();
  if (response.status === 401) {
    if ((await currentUser())?.id !== account) throw new Unauthorized();
    response = await send();
  }
  if (response.status === 401) throw new Unauthorized();
  const result = await response.json();
  if (!response.ok) {
    if ([400, 404, 409].includes(response.status))
      throw new Rejected(result.message);
    throw new Error("Request failed");
  }
  return result.data;
}

export function usePortfolio(account: string, expire: () => void) {
  const [portfolio, setPortfolio] = useState<Portfolio>();
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  function reload() {
    setPortfolio(undefined);
    setError(false);
    setRevision((n) => n + 1);
  }
  useEffect(() => {
    let version = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      clearTimeout(timer);
      const id = ++version;
      try {
        const data = await request<Portfolio>(account, "/portfolio");
        if (!Array.isArray(data?.positions) || !data.openingBalanceCents)
          throw new Error();
        if (id === version) {
          setPortfolio(data);
          setError(false);
          // Fills can arrive from other traders or the simulator. Stop once the book clears.
          if (data.openOrders?.length) timer = setTimeout(read, 3000);
        }
      } catch (e) {
        if (id !== version) return;
        if (e instanceof Unauthorized) expire();
        else setError(true);
      }
    }
    void read();
    window.addEventListener("focus", read);
    return () => {
      clearTimeout(timer);
      version++;
      window.removeEventListener("focus", read);
    };
  }, [account, expire, revision]);
  return {
    account,
    revision,
    portfolio,
    error,
    reload,
    expire,
    refresh: () => setRevision((n) => n + 1),
  };
}

const hundred = BigInt(100),
  zero = BigInt(0);
export function dollars(cents: bigint, signed = false) {
  const abs = cents < zero ? -cents : cents;
  return (
    (cents < zero ? "−" : signed && cents > zero ? "+" : "") +
    "$" +
    (abs / hundred).toLocaleString("en-US") +
    "." +
    (abs % hundred).toString().padStart(2, "0")
  );
}
export function percent(change: bigint, cost: bigint) {
  if (!cost) return "—";
  const n =
    ((change < zero ? -change : change) * BigInt(10000) + cost / BigInt(2)) /
    cost;
  return (
    (change < zero && n ? "−" : "") +
    n / hundred +
    "." +
    (n % hundred).toString().padStart(2, "0") +
    "%"
  );
}
export const quote = (s: Stock) => BigInt(Math.round(latest(s).price * 100));
export function valuation(p: Portfolio, stocks: Stock[]) {
  let invested = zero,
    market = zero;
  const positions = p.positions.map((row) => {
    const stock = stocks.find((s) => s.symbol === row.symbol);
    const price =
      stock && latest(stock).time >= Date.parse(row.quoteUpdatedAt)
        ? quote(stock)
        : BigInt(row.priceCents);
    const value = price * BigInt(row.quantity),
      cost = BigInt(row.costBasisCents);
    invested += cost;
    market += value;
    return {
      ...row,
      available: row.availableQuantity ?? row.quantity,
      price,
      value,
      cost,
      pnl: value - cost,
    };
  });
  const cash = BigInt(p.cashCents),
    opening = BigInt(p.openingBalanceCents);
  return {
    positions,
    available: BigInt(p.availableCashCents ?? p.cashCents),
    reserved: BigInt(p.reservedCashCents ?? "0"),
    cash,
    invested,
    market,
    value: cash + market,
    unrealized: market - invested,
    realized: BigInt(p.realizedPnlCents),
    opening,
  };
}
export type Summary = ReturnType<typeof valuation>;
