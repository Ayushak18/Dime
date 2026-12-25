"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CalendarDays, Search, Star } from "lucide-react";
import { Activity, BalanceStrip, Holdings } from "../trading/portfolio";
import { quote, valuation, type usePortfolio } from "../trading/account";
import { OrderTicket, type Draft } from "../trading/order-ticket";
import { previewStocks } from "./demo";
import { PriceChart } from "./price-chart";
import { StockCard } from "./stock-card";
import type { Stock } from "./prices";
import type { Connection } from "./use-market";

type Status = Connection | "Demo data";

export function ConnectionIndicator({ status }: { status: Status }) {
  const tone =
    status === "Live" ? "online" : status === "Demo data" ? "demo" : "pending";
  return (
    <span role="status" className={"status " + tone}>
      {status === "Live" ? "Simulator live" : status}
    </span>
  );
}

type Props = {
  trading?: ReturnType<typeof usePortfolio>;
  watchlist?: ReturnType<typeof import("./use-watchlist").useWatchlist>;
  stocks?: Stock[];
  status?: Status;
  accountId?: string;
  accountControl?: React.ReactNode;
};

function subscribe(listener: () => void) {
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}

function readSaved(key: string) {
  try {
    return localStorage.getItem(key) ?? "[]";
  } catch {
    return "[]";
  }
}

export function Dashboard({
  trading,
  watchlist,
  stocks = previewStocks,
  status = "Demo data",
  accountId,
  accountControl,
}: Props) {
  const [selected, setSelected] = useState("AAPL");
  const [tab, setTab] = useState("Overview");
  const watching = tab === "Watchlist";
  const markets = watching || tab === "Overview";
  const [draft, setDraft] = useState<Draft>();
  const [notice, setNotice] = useState("");
  const summary = trading?.portfolio
    ? valuation(trading.portfolio, stocks)
    : undefined;
  const ticketStock = stocks.find((s) => s.symbol === draft?.symbol);
  function openStock(symbol?: string) {
    if (symbol) setSelected(symbol);
    setTab("Overview");
    setQuery("");
    setNotice("");
  }
  const [query, setQuery] = useState("");
  const [fallback, setFallback] = useState<string[]>();
  const search = useRef<HTMLInputElement>(null);
  const key = "dime:watchlist:" + (accountId ?? "demo");
  const demo = !accountId;
  const stored = useSyncExternalStore(
    subscribe,
    () => readSaved(key),
    () => "[]",
  );
  const saved: string[] = watchlist
    ? (watchlist.symbols ?? [])
    : (fallback ??
      (() => {
        try {
          const list = JSON.parse(stored);
          return Array.isArray(list) ? list : [];
        } catch {
          return [];
        }
      })());
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        event.key === "/" &&
        document.activeElement !== search.current &&
        !document.querySelector("dialog[open]")
      ) {
        event.preventDefault();
        search.current?.focus();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [key]);

  function toggle(symbol: string) {
    if (watchlist) return watchlist.toggle(symbol);
    const next = saved.includes(symbol)
      ? saved.filter((s) => s !== symbol)
      : [...saved, symbol];
    try {
      localStorage.setItem(key, JSON.stringify(next));
      window.dispatchEvent(new Event("storage"));
    } catch {
      setFallback(next);
    }
  }
  const visible = stocks.filter(
    (stock) =>
      (!watching || saved.includes(stock.symbol)) &&
      (stock.symbol + " " + stock.name)
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const current = visible.find((s) => s.symbol === selected) ?? visible[0];
  const date = demo
    ? "Wednesday, Dec 23"
    : new Date().toLocaleDateString("en-US", {
        weekday: "long",
        month: "short",
        day: "numeric",
      });
  return (
    <div className={trading ? "market trading" : "market"}>
      <header>
        <div className="wrap bar">
          <div className="logo">
            <svg width="36" height="32" viewBox="0 0 36 32" aria-hidden>
              <path
                fill="currentColor"
                d="M6 2h14a14 14 0 0 1 0 28H3l5-9h12a5 5 0 0 0 0-10H1Z"
              />
            </svg>
            Dime
          </div>
          <nav>
            {(trading
              ? ["Overview", "Watchlist", "Portfolio", "Activity"]
              : ["Overview", "Watchlist"]
            ).map((name) => (
              <button
                key={name}
                aria-pressed={tab === name}
                onClick={() => {
                  setTab(name);
                  setNotice("");
                  setQuery("");
                }}
              >
                {name}
              </button>
            ))}
          </nav>
          {markets && (
            <label className="search">
              <Search size={17} />
              <input
                ref={search}
                type="search"
                aria-label="Search markets"
                value={query}
                placeholder="Search markets"
                onChange={(e) => setQuery(e.target.value)}
              />
              {!query && <kbd>/</kbd>}
            </label>
          )}
          <ConnectionIndicator status={status} />
          {accountControl}
        </div>
      </header>
      <main className="wrap">
        <div className="heading">
          <h1>{tab === "Overview" ? "Your markets" : tab}</h1>
          <span>
            <CalendarDays size={16} />
            {date} <i /> USD
          </span>
        </div>
        {notice && (
          <div role="status" className="fill-notice">
            {notice}
            <button
              onClick={() => {
                setNotice("");
                setTab("Activity");
              }}
            >
              View activity
            </button>
          </div>
        )}
        {trading &&
          (trading.error ? (
            <div role="alert" className="trade-box">
              Portfolio unavailable.{" "}
              <button onClick={trading.reload}>Retry</button>
            </div>
          ) : summary ? (
            <BalanceStrip data={summary} />
          ) : (
            <div className="trade-box">Loading portfolio…</div>
          ))}
        {trading && tab === "Activity" ? (
          <Activity
            revision={trading.revision}
            pending={trading.portfolio?.openOrders}
            refresh={trading.refresh}
            account={trading.account}
            expire={trading.expire}
            open={openStock}
          />
        ) : tab === "Portfolio" ? (
          summary &&
          !trading?.error && <Holdings data={summary} open={openStock} />
        ) : (
          <>
            {watchlist?.error && (
              <p role="alert">
                {watchlist.error}{" "}
                <button className="switch" onClick={watchlist.retry}>
                  Reload watchlist
                </button>
              </p>
            )}
            {watching && watchlist && !watchlist.symbols ? (
              <section className="empty">
                <h2>
                  {watchlist.error
                    ? "Watchlist unavailable"
                    : "Loading watchlist…"}
                </h2>
              </section>
            ) : current ? (
              <>
                <div className="cards">
                  {visible.map((stock) => (
                    <StockCard
                      key={stock.symbol}
                      stock={stock}
                      selected={stock === current}
                      saved={saved.includes(stock.symbol)}
                      saveDisabled={
                        !!watchlist && (!watchlist.symbols || watchlist.saving)
                      }
                      onSave={() => toggle(stock.symbol)}
                      onSelect={() => setSelected(stock.symbol)}
                    />
                  ))}
                </div>
                <PriceChart
                  key={current.symbol}
                  stock={current}
                  live={status === "Live"}
                  actions={
                    trading &&
                    summary &&
                    !trading.error && (
                      <div className="trade-actions">
                        <small>
                          {summary.positions.find(
                            (p) => p.symbol === current.symbol,
                          )?.quantity ?? 0}{" "}
                          shares held · Paper trading
                        </small>
                        <button
                          disabled={status !== "Live"}
                          onClick={() => {
                            setNotice("");
                            setDraft({ symbol: current.symbol, side: "BUY" });
                          }}
                        >
                          Buy
                        </button>
                        <button
                          disabled={
                            status !== "Live" ||
                            !summary.positions.some(
                              (p) =>
                                p.symbol === current.symbol && p.available > 0,
                            )
                          }
                          onClick={() => {
                            setNotice("");
                            setDraft({ symbol: current.symbol, side: "SELL" });
                          }}
                        >
                          Sell
                        </button>
                      </div>
                    )
                  }
                  demoIndex={demo ? stocks.indexOf(current) : undefined}
                />
              </>
            ) : (
              <section className="empty">
                {query ? (
                  <>
                    <Search />
                    <h2>No matching stocks</h2>
                    <button onClick={() => setQuery("")}>Clear search</button>
                  </>
                ) : watching ? (
                  <>
                    <Star />
                    <h2>Your watchlist is empty</h2>
                    <p>Star a stock in Overview to follow it here.</p>
                    <button onClick={() => openStock()}>Browse markets</button>
                  </>
                ) : status === "Offline" ? (
                  <>
                    <h2>You’re offline</h2>
                    <p>
                      We’ll retry automatically when your connection returns.
                    </p>
                  </>
                ) : status === "Feed error" ? (
                  <>
                    <h2>Prices unavailable</h2>
                    <p>
                      We couldn’t load stock prices. Retrying automatically.
                    </p>
                  </>
                ) : (
                  <>
                    <h2>
                      {status === "Reconnecting"
                        ? "Waiting for the simulator"
                        : "Loading prices…"}
                    </h2>
                    <p>Checking for a market snapshot.</p>
                  </>
                )}
              </section>
            )}
          </>
        )}
        {draft && trading && ticketStock && summary && (
          <OrderTicket
            account={trading.account}
            draft={draft}
            cash={summary.available}
            held={
              summary.positions.find((p) => p.symbol === draft.symbol)
                ?.available ?? 0
            }
            price={quote(ticketStock)}
            live={status === "Live" && !trading.error}
            close={() => {
              setDraft(undefined);
              trading.refresh();
            }}
            filled={(message) => {
              setDraft(undefined);
              setNotice(message);
              trading.reload();
            }}
            refresh={trading.refresh}
            expire={trading.expire}
          />
        )}
      </main>
    </div>
  );
}
