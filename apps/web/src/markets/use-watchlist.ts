import { useEffect, useState } from "react";
import { api, currentUser, Unauthorized } from "./use-market";

async function request(accountId: string, method = "GET", symbol?: string) {
  const path =
    api + "/watchlist" + (symbol ? "/" + encodeURIComponent(symbol) : "");
  const send = () =>
    fetch(path, {
      method,
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
  let response = await send();
  if (response.status === 401) {
    if ((await currentUser())?.id !== accountId) throw new Unauthorized();
    response = await send();
  }
  if (!response.ok) throw new Error("Watchlist request failed");
  return response;
}

async function load(accountId: string) {
  const result = await (await request(accountId)).json();
  if (!Array.isArray(result.data)) throw new Error("Invalid watchlist");
  const saved = new Set<string>(result.data);

  // Import the signed-in dashboard's previous local stars once per browser.
  const key = "dime:watchlist:" + accountId;
  let legacy: unknown;
  try {
    legacy = JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return [...saved];
  }
  if (Array.isArray(legacy)) {
    for (const symbol of legacy) {
      if (typeof symbol !== "string" || saved.has(symbol)) continue;
      await request(accountId, "PUT", symbol);
      saved.add(symbol);
    }
    localStorage.removeItem(key);
  }
  return [...saved];
}

export function useWatchlist(accountId: string) {
  const [symbols, setSymbols] = useState<string[]>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    load(accountId)
      .then((list) => {
        if (active) {
          setSymbols(list);
          setError("");
        }
      })
      .catch(() => {
        if (active) setError("Couldn’t load your watchlist.");
      });
    return () => {
      active = false;
    };
  }, [accountId, attempt]);

  async function toggle(symbol: string) {
    if (!symbols || saving) return;
    const remove = symbols.includes(symbol);
    setSaving(true);
    try {
      await request(accountId, remove ? "DELETE" : "PUT", symbol);
      setSymbols(
        remove
          ? symbols.filter((item) => item !== symbol)
          : [...symbols, symbol],
      );
      setError("");
    } catch {
      setError("Couldn’t confirm your change.");
    } finally {
      setSaving(false);
    }
  }

  return {
    symbols,
    toggle,
    error,
    saving,
    retry: () => {
      setSymbols(undefined);
      setError("");
      setAttempt((previous) => previous + 1);
    },
  };
}
