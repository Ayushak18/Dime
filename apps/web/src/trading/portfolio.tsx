import { useEffect, useState } from "react";
import { ArrowUpRight, ArrowDownLeft } from "lucide-react";
import { Unauthorized } from "../markets/use-market";
import {
  dollars,
  percent,
  request,
  type Order,
  type PendingOrder,
  type Summary,
} from "./account";

function tone(n: bigint) {
  return n > 0 ? "gain" : n < 0 ? "loss" : "";
}
export function BalanceStrip({ data }: { data: Summary }) {
  return (
    <section aria-label="Account summary" className="balances trade-box">
      <div>
        <small>Portfolio value</small>
        <b>{dollars(data.value)}</b>
      </div>
      <div>
        <small>Available cash</small>
        <b>{dollars(data.available)}</b>
        {data.reserved > 0 && <small>{dollars(data.reserved)} reserved</small>}
      </div>
      <div>
        <small>Unrealized P&amp;L</small>
        <b className={tone(data.unrealized)}>
          {dollars(data.unrealized, true)}
        </b>
      </div>
      <div>
        <small>Realized P&amp;L</small>
        <b className={tone(data.realized)}>{dollars(data.realized, true)}</b>
      </div>
    </section>
  );
}
export function Holdings({
  data,
  open,
}: {
  data: Summary;
  open: (symbol?: string) => void;
}) {
  const total = data.value - data.opening;
  return (
    <section className="trade-box">
      <h2>Holdings</h2>
      <div className="trade-meta">
        <span>Invested {dollars(data.invested)}</span>
        <span>Market value {dollars(data.market)}</span>
        <span>
          Account return{" "}
          <strong className={tone(total)}>
            {dollars(total, true)} ({percent(total, data.opening)})
          </strong>
        </span>
      </div>
      {data.positions.length ? (
        <div className="trade-list">
          <div className="labels">
            <span>Stock</span>
            <span>Shares</span>
            <span>Average cost</span>
            <span>Price</span>
            <span>Market value</span>
            <span>Open P&amp;L</span>
          </div>
          {data.positions.map((p) => (
            <button key={p.symbol} onClick={() => open(p.symbol)}>
              <strong>{p.symbol}</strong>
              <span data-label="Shares">
                {p.quantity}
                {p.available < p.quantity && (
                  <small>{p.available} available</small>
                )}
              </span>
              <span data-label="Average cost">
                {dollars(BigInt(p.averagePriceCents))}
              </span>
              <span data-label="Price">{dollars(p.price)}</span>
              <span data-label="Market value">{dollars(p.value)}</span>
              <span data-label="Open P&L" className={tone(p.pnl)}>
                {dollars(p.pnl, true)} <small>{percent(p.pnl, p.cost)}</small>
              </span>
            </button>
          ))}
        </div>
      ) : (
        <div className="trade-empty">
          No open positions yet.
          <button className="switch" onClick={() => open()}>
            Browse markets
          </button>
        </div>
      )}
    </section>
  );
}

export function OpenOrders({
  pending,
  cancel,
  busy,
}: {
  pending: PendingOrder[];
  cancel: (id: string) => void;
  busy: boolean;
}) {
  return (
    <section className="trade-box">
      <h2>
        Open orders <span>{pending.length}</span>
      </h2>
      {pending.length === 0 ? (
        <p className="trade-meta">No pending orders</p>
      ) : (
        pending.map((o) => (
          <div key={o.id} className="pending-row">
            <div>
              <strong>{o.symbol}</strong>
              <small>
                {o.side === "BUY" ? "Buy" : "Sell"} ·{" "}
                {o.stopPriceCents
                  ? o.limitPriceCents
                    ? "Stop Limit"
                    : "Stop"
                  : "Limit"}
                {o.stopPriceCents && (
                  <>
                    {" "}
                    ·{" "}
                    {o.status === "WAITING"
                      ? "Waiting for"
                      : "Triggered at stop"}{" "}
                    {dollars(BigInt(o.stopPriceCents))}
                  </>
                )}
                {o.limitPriceCents && (
                  <> · Limit {dollars(BigInt(o.limitPriceCents))}</>
                )}
              </small>
            </div>
            <div>
              {o.quantity - o.remaining} of {o.quantity} filled
              <small>
                {o.side === "BUY"
                  ? dollars(
                      BigInt(o.remaining) *
                        BigInt(o.limitPriceCents ?? o.stopPriceCents!),
                    )
                  : o.remaining + " shares"}{" "}
                reserved
              </small>
            </div>
            <button disabled={busy} onClick={() => cancel(o.id)}>
              Cancel order
            </button>
          </div>
        ))
      )}
    </section>
  );
}

export function Activity({
  revision,
  pending,
  refresh,
  account,
  expire,
  open,
}: {
  revision: number;
  pending?: PendingOrder[];
  refresh: () => void;
  account: string;
  expire: () => void;
  open: (symbol: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const change = pending
    ?.map((o) => o.id + ":" + o.status + ":" + o.remaining)
    .join(",");
  async function cancel(id: string) {
    setBusy(true);
    setMessage("");
    try {
      await request<Order>(
        account,
        "/orders/" + encodeURIComponent(id),
        "DELETE",
      );
      setMessage("Unfilled quantity cancelled.");
    } catch (e) {
      if (e instanceof Unauthorized) expire();
      else
        setMessage("Cancellation unconfirmed. Check the latest order status.");
    } finally {
      setBusy(false);
      refresh();
      setAttempt((n) => n + 1);
    }
  }
  const [orders, setOrders] = useState<Order[]>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    request<Order[]>(account, "/orders")
      .then((rows) => {
        if (!Array.isArray(rows)) throw new Error();
        if (active) {
          setOrders(rows);
          setError(false);
        }
      })
      .catch((e) => {
        if (active) {
          if (e instanceof Unauthorized) expire();
          else setError(true);
        }
      });
    return () => {
      active = false;
    };
  }, [account, expire, attempt, change, revision]);
  return (
    <>
      {message && (
        <p role="status" className="trade-meta">
          {message}
        </p>
      )}
      {pending && <OpenOrders pending={pending} cancel={cancel} busy={busy} />}
      <section className="trade-box">
        <h2>Order history</h2>
        <p className="trade-meta">
          Executions from your latest 50 paper orders
        </p>
        {orders
          ?.filter((o) => o.status === "CANCELLED")
          .map((o) => (
            <p className="trade-meta" key={o.id}>
              {o.stock.symbol} · {o.side} · {o.remaining} of {o.quantity}{" "}
              cancelled
              {o.stopPriceCents && (
                <> · Stop {dollars(BigInt(o.stopPriceCents))}</>
              )}
              {o.limitPriceCents && (
                <> · Limit {dollars(BigInt(o.limitPriceCents))}</>
              )}
              {o.cancelReason && <> · {o.cancelReason}</>}
            </p>
          ))}
        {error ? (
          <p role="alert">
            Couldn’t load activity.{" "}
            <button
              onClick={() => {
                setError(false);
                setAttempt((n) => n + 1);
              }}
            >
              Retry
            </button>
          </p>
        ) : !orders ? (
          <p>Loading orders…</p>
        ) : !orders.some((o) => o.trades.length) ? (
          <p className="trade-empty">
            Your first filled order will appear here.
          </p>
        ) : (
          <div className="trade-list">
            <div className="labels">
              <span>Stock</span>
              <span>Side</span>
              <span>Shares</span>
              <span>Fill price</span>
              <span>Total</span>
              <span>Filled at</span>
            </div>
            {orders.flatMap((o) =>
              o.trades.map((t) => (
                <button key={t.id} onClick={() => open(o.stock.symbol)}>
                  <strong>{o.stock.symbol}</strong>
                  <span data-label="Side">
                    {o.side === "BUY" ? (
                      <>
                        <ArrowDownLeft size={15} /> Buy
                      </>
                    ) : (
                      <>
                        <ArrowUpRight size={15} /> Sell
                      </>
                    )}
                    <small>
                      {o.stopPriceCents
                        ? o.limitPriceCents
                          ? "Stop Limit"
                          : "Stop"
                        : o.limitPriceCents
                          ? "Limit"
                          : "Market"}
                    </small>
                  </span>
                  <span data-label="Shares">{t.quantity}</span>
                  <span data-label="Fill price">
                    {dollars(BigInt(t.priceCents))}
                  </span>
                  <span data-label="Total">
                    {dollars(BigInt(t.priceCents) * BigInt(t.quantity))}
                  </span>
                  <time data-label="Filled at" dateTime={t.executedAt}>
                    {new Date(t.executedAt).toLocaleString("en-US", {
                      month: "short",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </time>
                </button>
              )),
            )}
          </div>
        )}
      </section>
    </>
  );
}
