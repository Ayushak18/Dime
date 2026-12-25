import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { Unauthorized } from "../markets/use-market";
import { dollars, Rejected, request, type Order, type Ticket } from "./account";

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
  const total = whole ? BigInt(count) * price : BigInt(0);
  const after = buy ? cash - total : cash + total;
  const problem = !live
    ? "Waiting for a live price."
    : !whole
      ? "Enter a positive whole number of shares."
      : after < 0
        ? "Insufficient cash for this order."
        : !buy && count > held
          ? "You don’t own enough shares."
          : "";
  async function confirm() {
    if (lock.current || (!unknown && problem)) return;
    if (!review) {
      setReview({ ...draft, quantity: count, key: crypto.randomUUID() });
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
      const fill = order.trades[0];
      filled(
        (buy ? "Bought " : "Sold ") +
          fill.quantity +
          " " +
          draft.symbol +
          " at " +
          dollars(BigInt(fill.priceCents)) +
          " per share.",
      );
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
          "Fill unconfirmed. Retry this same order safely, or check Activity before placing another order.",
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
      <small>Paper trading · Market order</small>
      <h2 id="ticket-title">
        {action} {draft.symbol}
      </h2>
      <p>
        {dollars(cash)} available · {held} shares held
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void confirm();
        }}
      >
        <label>
          Whole shares
          <input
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
          Price per share<strong>{dollars(price)}</strong>
        </div>
        <div>
          Estimated total<strong>{whole ? dollars(total) : "—"}</strong>
        </div>
        <div>
          Estimated cash after trade
          <strong>{whole ? dollars(after) : "—"}</strong>
        </div>
        <p>Simulated prices can change before your order fills.</p>
        {(error || problem) && <p role="alert">{error || problem}</p>}
        <button className="primary" disabled={busy || (!unknown && !!problem)}>
          {busy
            ? "Submitting…"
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
