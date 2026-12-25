import { useLayoutEffect, useRef, useState } from "react";
import { change, money, type Point, type Stock } from "./prices";
import { demoSeries, demoVolume, periods, type Period } from "./demo";

function Plot({
  points,
  period,
  live,
}: {
  points: Point[];
  period: Period | "Live";
  live: boolean;
}) {
  const [cursor, setCursor] = useState<number | null>(null);
  const values = points.map((p) => p.price);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const padding = Math.max((high - low) * 0.13, 0.02);
  const max = high + padding;
  const span = high - low + padding * 2;
  const y = (v: number) => ((max - v) / span) * 100;
  const x = (i: number) =>
    points.length === 1 ? 100 : (i / (points.length - 1)) * 100;
  const coords = values.map((v, i) => x(i) * 10 + "," + y(v) * 3).join(" ");
  const last = points.length - 1;
  const target = y(values[last]);
  const marker = useRef<HTMLSpanElement>(null);
  const line = useRef<SVGPolylineElement>(null);
  const area = useRef<SVGPolygonElement>(null);
  const position = useRef(target);

  // Move the marker, guide and final SVG vertex together without redrawing the
  // entire price history on every frame. The label always shows the real quote.
  useLayoutEffect(() => {
    const dot = marker.current;
    if (!dot) return;
    const tip = line.current?.points.getItem(last);
    const fillTip = area.current?.points.getItem(last + 1);
    const start = position.current;
    const move = (top: number) => {
      position.current = top;
      dot.style.top = top + "%";
      if (tip) tip.y = top * 3;
      if (fillTip) fillTip.y = top * 3;
    };
    if (
      !live ||
      start === target ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      move(target);
      return;
    }
    move(start);
    let began: number | undefined;
    let frame: number;
    function animate(now: number) {
      began ??= now;
      const t = Math.min(1, (now - began) / 380);
      move(target + (start - target) * (1 - t) ** 3);
      if (t < 1) frame = requestAnimationFrame(animate);
    }
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [target, last, live, coords]);

  const index = Math.min(cursor ?? last, last);
  const format = new Intl.DateTimeFormat(
    "en-US",
    period === "Live"
      ? { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }
      : period === "1D"
        ? { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" }
        : {
            month: "short",
            day: "numeric",
            timeZone: "UTC",
            year: period === "All" ? "2-digit" : undefined,
          },
  );
  const label = (i: number) => format.format(points[i].time);

  return (
    <div className="graph">
      <div
        className="plot"
        role="slider"
        tabIndex={0}
        aria-label="Price history"
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={index}
        aria-valuetext={label(index) + " " + money(values[index])}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            setCursor(
              Math.max(
                0,
                Math.min(last, index + (event.key === "ArrowRight" ? 1 : -1)),
              ),
            );
          } else if (event.key === "Escape") setCursor(null);
        }}
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          setCursor(
            Math.max(
              0,
              Math.round(((event.clientX - box.left) / box.width) * last),
            ),
          );
        }}
        onPointerLeave={() => setCursor(null)}
        onBlur={() => setCursor(null)}
      >
        {[0, 1, 2, 3, 4].map((i) => {
          const v = max - (span * i) / 4;
          return (
            <span className="gridline" key={i} style={{ top: i * 25 + "%" }}>
              {Math.abs(y(values[last]) - i * 25) > 9 && (
                <span>{v.toFixed(2)}</span>
              )}
            </span>
          );
        })}
        {last > 0 ? (
          <svg
            className="trace"
            viewBox="0 0 1000 300"
            preserveAspectRatio="none"
            aria-hidden
          >
            <defs>
              <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
                <stop stopColor="currentColor" stopOpacity=".24" />
                <stop offset="1" stopColor="currentColor" stopOpacity=".012" />
              </linearGradient>
            </defs>
            <polygon
              ref={area}
              points={"0,300 " + coords + " 1000,300"}
              fill="url(#fade)"
            />
            <polyline
              ref={line}
              points={coords}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.7"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
        ) : (
          <span className="waiting">Waiting for another price…</span>
        )}
        <span
          ref={marker}
          className="last"
          data-live={live}
          style={{ top: target + "%" }}
        >
          <b>{values[last].toFixed(2)}</b>
        </span>
        {cursor !== null && (
          <span className="cursor" style={{ left: x(index) + "%" }}>
            <i style={{ top: y(values[index]) + "%" }} />
            <span
              className="tooltip"
              style={{ transform: "translateX(-" + x(index) + "%)" }}
            >
              {label(index)} · {money(values[index])}
            </span>
          </span>
        )}
        <div className="axis">
          {Array.from(
            { length: Math.min(last + 1, period === "1D" ? 7 : 5) },
            (_, i) => {
              const steps = Math.min(last, period === "1D" ? 6 : 4);
              return (
                <span key={i}>
                  {label(steps ? Math.round((i * last) / steps) : 0)}
                </span>
              );
            },
          )}
        </div>
      </div>
    </div>
  );
}

export function PriceChart({
  stock,
  demoIndex,
  actions,
  live = false,
}: {
  stock: Stock;
  actions?: React.ReactNode;
  demoIndex?: number;
  live?: boolean;
}) {
  const [range, setRange] = useState<Period>("1D");
  const [minutes, setMinutes] = useState(60);
  const demo = demoIndex !== undefined;
  const cutoff = stock.points[stock.points.length - 1].time - minutes * 60_000;
  const points = demo
    ? demoSeries(demoIndex, range)
    : stock.points.filter((p) => p.time >= cutoff);
  const values = points.map((p) => p.price);
  const movement = change(points);
  const stats = [
    [demo ? "Open" : "First price", money(values[0])],
    ["High", money(Math.max(...values))],
    ["Low", money(Math.min(...values))],
    demo && range === "1D"
      ? ["Volume", demoVolume[demoIndex]]
      : ["Samples", String(points.length)],
    ["Change", movement.amount],
  ];
  return (
    <section className="details" aria-label={stock.symbol + " price details"}>
      <div className="history">
        <div className="chart-head">
          <h2>
            {stock.name} <span>{stock.symbol}</span>
          </h2>
          {demo ? (
            <div className="ranges">
              {periods.map((p) => (
                <button
                  key={p}
                  onClick={() => setRange(p)}
                  aria-pressed={range === p}
                >
                  {p}
                </button>
              ))}
            </div>
          ) : (
            <div
              className="ranges"
              aria-label="Price history range"
              role="group"
            >
              {[5, 15, 60].map((value) => (
                <button
                  key={value}
                  aria-pressed={minutes === value}
                  onClick={() => setMinutes(value)}
                >
                  {value === 60 ? "1H" : value + "m"}
                </button>
              ))}
            </div>
          )}
        </div>
        {actions}
        <Plot
          key={stock.symbol + range + minutes}
          points={points}
          live={live}
          period={demo ? range : "Live"}
        />
      </div>
      <aside>
        <h3>
          {demo && range === "1D"
            ? "Session stats"
            : demo
              ? "Period stats"
              : "Observed prices"}
        </h3>
        <dl>
          {stats.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd className={key === "Change" ? movement.tone : ""}>{value}</dd>
            </div>
          ))}
        </dl>
      </aside>
    </section>
  );
}
