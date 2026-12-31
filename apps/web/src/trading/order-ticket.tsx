import { useEffect, useRef, useState } from "react";
import { Info, X } from "lucide-react";
import { v2, Unauthorized } from "../markets/use-market";
import { dollars, Rejected, request, type Order, type Ticket } from "./account";

const kinds = ["Market", "Limit", "Stop", "Stop Limit"] as const;
type Kind = (typeof kinds)[number];

function parsePrice(value: string) {
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(value)) return 0;
  const [units, fraction = ""] = value.split(".");
  const cents = Number(units) * 100 + Number(fraction.padEnd(2, "0"));
  return cents <= 2147483647 ? cents : 0;
}

function explanation(kind: Kind, buy: boolean) {
  switch (kind) {
    case "Market":
      return buy
        ? "Buy now at the available price. The final price may differ from the estimate."
        : "Sell now at the available price. The final price may differ from the estimate.";
    case "Limit":
      return buy
        ? "Your limit is the most you’ll pay per share. If the price is already at or below it, your order can fill right away."
        : "Your limit is the least you’ll accept per share. If the price is already at or above it, your order can fill right away.";
    case "Stop":
      return buy
        ? "When the price rises to or above your stop, a market buy is triggered. You may pay more than the stop price."
        : "When the price falls to or below your stop, a market sell is triggered. You may receive less than the stop price.";
    case "Stop Limit":
      return buy
        ? "At or above your stop, a buy limit becomes active. You’ll only buy at or below your limit, so the order may stay open."
        : "At or below your stop, a sell limit becomes active. You’ll only sell at or above your limit, so the order may stay open.";
  }
}

export type Draft = Pick<Ticket, "symbol" | "side">;
type Props = {
  submitOrder?: (ticket: Ticket) => Promise<Order>;
  draft: Draft;
  account: string;
  cash: bigint;
  held: number;
  price: bigint;
  live: boolean;
  close: () => void;
  filled: (message: string) => void;
  expire: () => void;
  refresh: () => void;
};
export function OrderTicket({
  draft,
  account,
  cash,
  held,
  price,
  live,
  close,
  filled,
  expire,
  refresh,
  submitOrder,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [quantity, setQuantity] = useState("1");
  const [kind, setKind] = useState<Kind>("Market");
  const stop = kind === "Stop" || kind === "Stop Limit";
  const limit = kind === "Limit" || kind === "Stop Limit";
  const [trigger, setTrigger] = useState("");
  const [amount, setAmount] = useState(() => (Number(price) / 100).toFixed(2));
  const [review, setReview] = useState<Ticket>();
  const [busy, setBusy] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const buy = draft.side === "BUY",
    action = buy ? "Buy" : "Sell";
  const count = Number(quantity);
  const whole = Number.isInteger(count) && count > 0 && count <= 2147483647;
  const cents = parsePrice(amount);
  const stopCents = parsePrice(trigger);
  const validPrices = (!limit || !!cents) && (!stop || !!stopCents);
  const estimate = limit ? BigInt(cents) : stop ? BigInt(stopCents) : price;
  const total = whole ? BigInt(count) * estimate : BigInt(0);
  const after = buy ? cash - total : cash + total;
  function validate() {
    if (!live) return "Waiting for a live price.";
    if (stop && !stopCents)
      return "Enter a positive stop price with up to two decimal places.";
    if (stop && (buy ? BigInt(stopCents) <= price : BigInt(stopCents) >= price))
      return buy
        ? "Set your buy stop above the current price."
        : "Set your sell stop below the current price.";
    if (limit && !cents)
      return "Enter a positive limit with up to two decimal places.";
    if (!whole) return "Enter a positive whole number of shares.";
    if (after < 0) return "Insufficient cash for this order.";
    if (!buy && count > held) return "You don’t own enough shares.";
    return "";
  }
  const problem = validate();
  async function confirm() {
    if (lock.current || (!unknown && problem)) return;
    if (!review) {
      setReview({
        ...draft,
        quantity: count,
        key: crypto.randomUUID(),
        limitPriceCents: limit ? cents : undefined,
        stopPriceCents: stop ? stopCents : undefined,
      });
      setError("");
      return;
    }
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const order = await (submitOrder
        ? submitOrder(review)
        : request<Order>(account, "/orders", review));
      if (order.status === "CANCELLED") filled("Order already cancelled.");
      else if (order.status === "WAITING")
        filled(
          draft.symbol +
            " " +
            kind.toLowerCase() +
            " placed with a trigger of " +
            dollars(BigInt(order.stopPriceCents!)) +
            ".",
        );
      else if (order.remaining)
        filled(
          draft.symbol +
            " limit accepted. " +
            (order.quantity - order.remaining) +
            " of " +
            order.quantity +
            " shares filled.",
        );
      else {
        const details =
          order.trades.length === 1
            ? " at " +
              dollars(BigInt(order.trades[0].priceCents)) +
              " per share"
            : " across " + order.trades.length + " fills";
        filled(
          (buy ? "Bought " : "Sold ") +
            order.quantity +
            " " +
            draft.symbol +
            details +
            ".",
        );
      }
    } catch (e) {
      if (e instanceof Unauthorized) {
        expire();
        return;
      }
      if (e instanceof Rejected) {
        setReview(undefined);
        setUnknown(false);
        setError(e.message);
        refresh();
      } else {
        setUnknown(true);
        setError(
          "Order unconfirmed. Retry this same order safely, or check Activity before placing another order.",
        );
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <dialog
      className="order-ticket"
      ref={dialog}
      aria-labelledby="ticket-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <button
        className="close"
        aria-label="Close order"
        disabled={busy}
        onClick={close}
      >
        <X size={20} />
      </button>
      <small>Paper trading · {kind} order</small>
      <h2 id="ticket-title">
        {action} {draft.symbol}
      </h2>
      <p>
        {dollars(cash)} available · {held} shares available
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void confirm();
        }}
      >
        <div className="order-kind" role="group" aria-label="Order type">
          {kinds.map((label) => (
            <button
              type="button"
              key={label}
              disabled={!!review}
              aria-pressed={kind === label}
              onClick={() => {
                setKind(label);
                setError("");
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <p id="order-info" className="order-info" aria-live="polite">
          <Info size={16} aria-hidden="true" />
          {explanation(kind, buy)}
        </p>
        {(stop || limit) && (
          <section className="order-prices">
            {stop && (
              <label>
                Stop price (USD)
                <input
                  aria-describedby="order-info"
                  inputMode="decimal"
                  maxLength={11}
                  required
                  readOnly={!!review}
                  placeholder={
                    buy ? "Above current price" : "Below current price"
                  }
                  value={trigger}
                  onChange={(e) => {
                    setTrigger(e.target.value);
                    setError("");
                  }}
                />
              </label>
            )}
            {limit && (
              <label>
                Limit price (USD)
                <input
                  aria-describedby="order-info"
                  inputMode="decimal"
                  maxLength={11}
                  required
                  readOnly={!!review}
                  value={amount}
                  onChange={(e) => {
                    setAmount(e.target.value);
                    setError("");
                  }}
                />
              </label>
            )}
          </section>
        )}
        <label>
          Whole shares
          <input
            aria-describedby="order-info"
            type="number"
            inputMode="numeric"
            min="1"
            step="1"
            max="2147483647"
            required
            value={quantity}
            readOnly={!!review}
            onChange={(e) => {
              setQuantity(e.target.value);
              setError("");
            }}
          />
        </label>
        <div>
          Current price<strong>{dollars(price)}</strong>
        </div>
        <div>
          {limit
            ? buy
              ? "Maximum cost"
              : "Minimum proceeds"
            : stop
              ? "Total at stop"
              : "Estimated total"}
          <strong>{whole && validPrices ? dollars(total) : "—"}</strong>
        </div>
        <div>
          {limit
            ? "Cash if filled at limit"
            : stop
              ? "Cash if filled at stop"
              : "Estimated cash after trade"}
          <strong>{whole && validPrices ? dollars(after) : "—"}</strong>
        </div>
        {(limit || stop) && (
          <p>
            {buy
              ? limit
                ? "Cash is reserved at your limit until filled or cancelled."
                : "Cash is reserved at your stop. If the fill would exceed available funds, the order is cancelled."
              : "Shares are reserved until filled or cancelled."}
          </p>
        )}
        {(error || (problem && (!stop || trigger))) && (
          <p role="alert">{error || problem}</p>
        )}
        <button className="primary" disabled={busy || (!unknown && !!problem)}>
          {busy
            ? v2
              ? "Pending confirmation…"
              : "Submitting…"
            : unknown
              ? "Retry same order"
              : review
                ? "Confirm " + action.toLowerCase()
                : "Review order"}
        </button>
        {review && !unknown && (
          <button
            type="button"
            className="switch"
            disabled={busy}
            onClick={() => setReview(undefined)}
          >
            Edit quantity
          </button>
        )}
      </form>
    </dialog>
  );
}
