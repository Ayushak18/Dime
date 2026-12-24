import { Star } from "lucide-react";
import { change, latest, money, type Stock } from "./prices";

function CompanyMark({ symbol }: { symbol: string }) {
  if (symbol === "AAPL")
    return (
      <svg width="31" height="34" viewBox="0 0 32 34" aria-hidden>
        <path
          fill="#121b2b"
          d="M16 9C10 5 3 9 3 17c0 6 5 15 9 15 2 0 3-1.5 5-1.5 2.5 0 3.5 1.5 5 1.5 3 0 6-5 7-8-6-3-7-10-1-13-2-3-6-5-12-2ZM16 7c4 0 7-3 7-7-4 0-7 3-7 7Z"
        />
      </svg>
    );
  if (symbol === "MSFT")
    return (
      <svg width="28" height="28" viewBox="0 0 21 21" aria-hidden>
        {["#f35325", "#81bc06", "#05a6f0", "#ffba08"].map((c, i) => (
          <rect
            key={c}
            x={(i % 2) * 11}
            y={Math.floor(i / 2) * 11}
            width="10"
            height="10"
            fill={c}
          />
        ))}
      </svg>
    );
  if (symbol === "GOOGL")
    return (
      <svg width="30" height="30" viewBox="0 0 24 24" aria-hidden>
        <path
          fill="#4285f4"
          d="M23 12.3c0-.8-.1-1.6-.2-2.3H12v4.4h6.2a5.3 5.3 0 0 1-2.3 3.5v2.9h3.8c2.2-2 3.3-5 3.3-8.5"
        />
        <path
          fill="#34a853"
          d="M12 23.3c3.1 0 5.7-1 7.7-2.5l-3.8-2.9C12 20.2 7 18.4 5.5 14H1.6v3A11.5 11.5 0 0 0 12 23.3"
        />
        <path
          fill="#fbbc05"
          d="M5.5 14a7 7 0 0 1 0-4V7H1.6a11.5 11.5 0 0 0 0 10Z"
        />
        <path
          fill="#ea4335"
          d="M5.5 10C7 5.4 12 3.2 16.5 7l3.4-3.3C14-1.8 5.4.5 1.6 7Z"
        />
      </svg>
    );
  return <b>{symbol[0]}</b>;
}

type Props = {
  stock: Stock;
  selected: boolean;
  saved: boolean;
  saveDisabled?: boolean;
  onSelect: () => void;
  onSave: () => void;
};

export function StockCard({
  stock,
  selected,
  saved,
  saveDisabled,
  onSelect,
  onSave,
}: Props) {
  const { symbol, name, points } = stock;
  const values = points.map((p) => p.price);
  const low = Math.min(...values);
  const span = Math.max(...values) - low;
  const movement = change(points);
  const path = values
    .map((v, i) =>
      [
        (i / Math.max(1, values.length - 1)) * 120,
        span ? 54 - ((v - low) / span) * 50 : 29,
      ].join(","),
    )
    .join(" ");
  return (
    <article className={selected ? "stock selected" : "stock"}>
      <button className="quote" onClick={onSelect} aria-pressed={selected}>
        <span className="identity">
          <span className="mark">
            <CompanyMark symbol={symbol} />
          </span>
          <span>
            <strong>{symbol}</strong>
            <small>{name}</small>
          </span>
        </span>
        <span className="figures">
          {money(latest(stock).price)}
          <span className={movement.tone}>{movement.percent}</span>
        </span>
        <svg
          aria-hidden
          className={"spark " + movement.tone}
          viewBox="0 0 120 60"
          preserveAspectRatio="none"
        >
          <polyline
            points={path}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </button>
      <button
        className="star"
        disabled={saveDisabled}
        aria-label={
          (saved ? "Remove " : "Add ") +
          symbol +
          (saved ? " from" : " to") +
          " watchlist"
        }
        aria-pressed={saved}
        onClick={onSave}
      >
        <Star size={17} fill={saved ? "currentColor" : "none"} />
      </button>
    </article>
  );
}
