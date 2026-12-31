import { useEffect, useState } from "react";
import {
  tradingApi,
  v2,
  currentUser,
  Unauthorized,
} from "../markets/use-market";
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

// Strict Mode and focus refreshes can request the first portfolio together.
const openingWallets = new Map<string, Promise<unknown>>();

export async function request<T>(
  account: string,
  path: string,
  ticket?: Ticket | "DELETE" | "PATCH",
): Promise<T> {
  async function call(url: string, options: RequestInit = {}) {
    const send = () =>
      fetch(tradingApi + url, {
        credentials: "include",
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
        ...options,
      });
    let response = await send();
    if (response.status === 401) {
      if ((await currentUser())?.id !== account) throw new Unauthorized();
      response = await send();
    }
    if (response.status === 401) throw new Unauthorized();
    if (v2 && response.status === 429)
      throw new Rejected(
        "Too many requests. Wait a second before trying again.",
      );
    return response;
  }
  async function result(response: Response) {
    const json = await response.json();
    if (!response.ok) {
      if ([400, 404, 409].includes(response.status))
        throw new Rejected(json.message);
      throw new Error("Request failed");
    }
    return json;
  }
  async function confirm(response: Response) {
    const receipt = await result(response);
    if (response.status !== 202 || !receipt.commandId)
      throw new Error("Missing receipt");
    for (let i = 0; i < 24; i++) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(1000, 100 + i * 100)),
      );
      const lookup = await call(
        "/commands/" + encodeURIComponent(receipt.commandId),
      );
      if (lookup.status === 404) continue;
      const decision = await result(lookup);
      if (decision.status === "REJECTED")
        throw new Rejected(
          String(decision.reason).replaceAll("_", " ").toLowerCase(),
        );
      if (decision.status === "ACCEPTED") return decision;
    }
    throw new Error("Confirmation delayed");
  }
  const options: RequestInit = {};
  if (typeof ticket === "string") {
    options.method = ticket;
    if (v2 && ticket === "DELETE")
      options.headers = {
        "Idempotency-Key": "cancel:" + path.split("/").at(-1),
      };
  } else if (ticket) {
    const { key, side, symbol, quantity, limitPriceCents, stopPriceCents } =
      ticket;
    const kind = stopPriceCents
      ? limitPriceCents
        ? "STOP_LIMIT"
        : "STOP"
      : limitPriceCents
        ? "LIMIT"
        : "MARKET";
    options.method = "POST";
    options.headers = {
      "Content-Type": "application/json",
      "Idempotency-Key": key,
    };
    options.body = JSON.stringify(
      v2
        ? {
            side,
            symbol,
            quantity,
            terms: { kind, limitPriceCents, stopPriceCents },
          }
        : { side, symbol, quantity, limitPriceCents, stopPriceCents },
    );
  }
  let response = await call(path, options);
  if (v2 && path === "/portfolio" && response.status === 204) {
    let pending = openingWallets.get(account);
    if (!pending) {
      pending = call("/sandbox", { method: "POST" })
        .then(confirm)
        .finally(() => openingWallets.delete(account));
      openingWallets.set(account, pending);
    }
    await pending;
    response = await call(path);
  }
  if (v2 && (options.method === "POST" || options.method === "DELETE")) {
    const decision = await confirm(response);
    if (!decision.orderId) throw new Error("Missing order");
    response = await call("/orders/" + encodeURIComponent(decision.orderId));
  }
  return (await result(response)).data;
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
