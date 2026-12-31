"use client";
import Link from "next/link";
import { useState, useEffect, useRef } from "react";
import { currentUser, v2Base } from "../../markets/use-market";
import styles from "./sandbox.module.css";

type Snapshot = {
  nextOffset: string;
  wallet: {
    balance_cents: string;
    available_cents: string;
    reserved_cents: string;
  } | null;
  positions:
    { symbol: string; quantity: number; available_shares: number }[] | null;
  quotes: { symbol: string; price_cents: number; quoted_at: string }[] | null;
  orders:
    | {
        order_id: string;
        symbol: string;
        side: string;
        quantity: number;
        remaining: number;
        status: string;
        terms: { kind: string };
      }[]
    | null;
};
type Intent = { path: string; key: string; body?: string; method: string };
const root = v2Base + "/api/v2";
const money = (value: number | string) =>
  (Number(value) / 100).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
  });
const kinds = {
  MARKET: "Trade at the best available price.",
  LIMIT: "Buy at or below your limit, or sell at or above it.",
  STOP: "Submit a market order when the stop price is reached.",
  STOP_LIMIT: "Activate a limit order when the stop price is reached.",
};
const cents = (value: FormDataEntryValue | null) =>
  Math.round(Number(value) * 100);

export default function Sandbox() {
  const [state, setState] = useState<Snapshot>();
  const [symbol, select] = useState("AAPL");
  const [side, setSide] = useState("BUY");
  const [kind, setKind] = useState<keyof typeof kinds>("MARKET");
  const [message, setMessage] = useState("");
  const [connection, setConnection] = useState("Connecting");
  const [pending, setPending] = useState(false);
  const [retry, setRetry] = useState<Intent>();
  const lock = useRef(false);
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    if (location.hostname !== "localhost") {
      queueMicrotask(() => setConnection("Available on localhost only"));
      return;
    }
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    let fetching = false;
    let identity = "";
    async function sync() {
      if (closed || fetching) return;
      clearTimeout(timer);
      fetching = true;
      try {
        if (!identity) identity = (await currentUser())?.id ?? "";
        if (!identity) throw new Error();
        const res = await fetch(root + "/account", {
          credentials: "include",
          signal: AbortSignal.timeout(5000),
        });
        if (res.status === 401) identity = "";
        if (!res.ok) throw new Error();
        const data: Snapshot = await res.json();
        if (!closed) {
          setState(data);
          setConnection("Connected");
        }
      } catch {
        if (!closed) {
          setConnection(
            identity ? "Start the V2 server" : "Sign in on Markets",
          );
          setState(undefined);
        }
      } finally {
        fetching = false;
        if (!closed) timer = setTimeout(sync, 2000);
      }
    }
    refresh.current = sync;
    void sync();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, []);
  async function send(intent: Intent) {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    setRetry(undefined);
    setMessage("Submitting…");
    try {
      const response = await fetch(root + intent.path, {
        method: intent.method,
        body: intent.body,
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": intent.key,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 400) {
        setMessage("Please check the order details.");
        return;
      }
      if (!response.ok) throw new Error();
      const receipt = await response.json();
      setMessage("Pending · Waiting for the ledger");
      for (let i = 0; i < 24; i++) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(1000, 150 + i * 100)),
        );
        const result = await fetch(root + "/commands/" + receipt.commandId, {
          credentials: "include",
          signal: AbortSignal.timeout(4000),
        });
        if (result.status === 404) continue;
        if (!result.ok) throw new Error();
        const data = await result.json();
        setMessage(
          data.status === "ACCEPTED"
            ? "Confirmed in the ledger"
            : data.reason.replaceAll("_", " ").toLowerCase(),
        );
        refresh.current();
        return;
      }
      throw new Error();
    } catch {
      setRetry(intent);
      setMessage(
        "Confirmation delayed. Retry this request with its original key.",
      );
    } finally {
      lock.current = false;
      setPending(false);
    }
  }
  const quote = state?.quotes?.find((q) => q.symbol === symbol);
  const disabled = pending || !!retry;
  return (
    <main className={styles.page}>
      <header>
        <Link href="/">← Markets</Link>
        <span>{connection}</span>
      </header>
      <h1>Trading sandbox</h1>
      <p>V2 · Simulated USD · Separate from your main portfolio</p>
      <div role="status">
        {message}{" "}
        {retry && <button onClick={() => send(retry)}>Retry request</button>}
      </div>
      {state && !state.wallet && (
        <section>
          <h2>Open a paper account</h2>
          <p>Start with $100,000 in simulated cash.</p>
          <button
            disabled={disabled}
            onClick={() =>
              send({
                path: "/sandbox",
                method: "POST",
                key: crypto.randomUUID(),
              })
            }
          >
            Activate sandbox
          </button>
        </section>
      )}
      {state?.wallet && (
        <>
          <div className={styles.grid}>
            {Object.entries({
              "Available cash": state.wallet.available_cents,
              "Reserved cash": state.wallet.reserved_cents,
              "Total cash": state.wallet.balance_cents,
            }).map(([label, value]) => (
              <section key={label}>
                {label}
                <strong>{money(value)}</strong>
              </section>
            ))}
          </div>
          <div className={styles.columns}>
            <section>
              <h2>New order</h2>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const data = new FormData(e.currentTarget);
                  const terms = {
                    kind,
                    ...(kind.includes("LIMIT")
                      ? { limitPriceCents: cents(data.get("limit")) }
                      : {}),
                    ...(kind.includes("STOP")
                      ? { stopPriceCents: cents(data.get("stop")) }
                      : {}),
                  };
                  void send({
                    path: "/orders",
                    method: "POST",
                    key: crypto.randomUUID(),
                    body: JSON.stringify({
                      symbol,
                      side,
                      quantity: Number(data.get("quantity")),
                      terms,
                    }),
                  });
                }}
              >
                <label>
                  Stock
                  <select
                    value={symbol}
                    onChange={(e) => select(e.target.value)}
                  >
                    {state.quotes?.map((q) => (
                      <option key={q.symbol} value={q.symbol}>
                        {q.symbol} · {money(q.price_cents)}
                      </option>
                    ))}
                  </select>
                </label>
                <div className={styles.tabs}>
                  {["BUY", "SELL"].map((s) => (
                    <button
                      key={s}
                      type="button"
                      aria-pressed={side === s}
                      onClick={() => setSide(s)}
                    >
                      {s}
                    </button>
                  ))}
                </div>
                <label>
                  Order type
                  <select
                    value={kind}
                    onChange={(e) =>
                      setKind(e.target.value as keyof typeof kinds)
                    }
                  >
                    {Object.keys(kinds).map((k) => (
                      <option key={k} value={k}>
                        {k.replace("_", " ")}
                      </option>
                    ))}
                  </select>
                </label>
                <p>{kinds[kind]}</p>
                <label>
                  Shares
                  <input
                    name="quantity"
                    type="number"
                    min="1"
                    step="1"
                    defaultValue="1"
                    required
                  />
                </label>
                {kind.includes("STOP") && (
                  <label>
                    Stop price ($)
                    <input
                      name="stop"
                      type="number"
                      min=".01"
                      step=".01"
                      required
                    />
                  </label>
                )}
                {kind.includes("LIMIT") && (
                  <label>
                    Limit price ($)
                    <input
                      name="limit"
                      type="number"
                      min=".01"
                      step=".01"
                      required
                    />
                  </label>
                )}
                <button disabled={disabled || !quote}>
                  {side === "BUY" ? "Buy" : "Sell"} {symbol}
                </button>
              </form>
            </section>
            <div>
              <section>
                <h2>Holdings</h2>
                {state.positions?.map((p) => (
                  <div key={p.symbol} className={styles.row}>
                    <b>{p.symbol}</b>
                    <span>
                      {p.quantity} shares · {p.available_shares} available
                    </span>
                  </div>
                )) ?? "No holdings yet."}
              </section>
              <section>
                <h2>Orders</h2>
                {state.orders?.map((o) => (
                  <div className={styles.row} key={o.order_id}>
                    <span>
                      <b>
                        {o.symbol} · {o.side} {o.quantity}
                      </b>
                      <br />
                      {o.terms.kind.replace("_", " ")} ·{" "}
                      {o.status.replaceAll("_", " ")}
                    </span>
                    {o.remaining > 0 && (
                      <button
                        disabled={disabled}
                        onClick={() =>
                          send({
                            path: "/orders/" + o.order_id,
                            method: "DELETE",
                            key: crypto.randomUUID(),
                          })
                        }
                      >
                        Cancel {o.remaining}
                      </button>
                    )}
                  </div>
                )) ?? "No orders yet."}
              </section>
              <p>Next ledger offset · {state.nextOffset}</p>
            </div>
          </div>
        </>
      )}
    </main>
  );
}
