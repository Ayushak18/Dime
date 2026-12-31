import { useEffect, useEffectEvent, useState } from "react";
import { appendQuotes, type Stock } from "./prices";

export const v2 = process.env.NEXT_PUBLIC_DIME_ENGINE === "v2";
export const v2Base =
  process.env.NEXT_PUBLIC_DIME_V2_ORIGIN ?? "http://localhost:4100";
export const api = v2
  ? v2Base + "/api/v1"
  : (process.env.NEXT_PUBLIC_API_URL ??
    (process.env.NODE_ENV === "production"
      ? "/api/v1"
      : "http://localhost:4000/api/v1"));
export const tradingApi = v2 ? v2Base + "/api/v2" : api;
export type Account = { id: string; email: string };
export type Connection =
  "Connecting" | "Live" | "Reconnecting" | "Delayed" | "Offline" | "Feed error";

export class Unauthorized extends Error {}

export async function auth(
  action: "me" | "login" | "signup" | "logout" | "refresh",
  credentials?: { email: string; password: string },
) {
  const response = await fetch(api + "/auth/" + action, {
    credentials: "include",
    method: action === "me" ? "GET" : "POST",
    headers: credentials ? { "Content-Type": "application/json" } : undefined,
    body: credentials ? JSON.stringify(credentials) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const result = await response.json();
  if (response.status === 401) throw new Unauthorized(result.message);
  if (!response.ok) throw new Error(result.message ?? "Please try again.");
  return result.data as Account | undefined;
}

let refresh: Promise<Account | undefined> | undefined;
export async function currentUser() {
  try {
    return await auth("me");
  } catch (error) {
    if (!(error instanceof Unauthorized)) throw error;
    refresh ??= auth("refresh").finally(() => {
      refresh = undefined;
    });
    await refresh;
    return auth("me");
  }
}

// A single socket serves all cards. Keep sample history separate from live rows.
export function useMarket(
  account: Account | null,
  expire: () => void,
  onNotifications: (id?: string) => void,
) {
  const syncNotifications = useEffectEvent(onNotifications);
  const [stocks, setStocks] = useState<Stock[]>([]);
  const [status, setStatus] = useState<Connection>("Connecting");
  useEffect(() => {
    if (!account) return;
    let stopped = false;
    let ws: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout>;
    let failures = 0;
    let lastTick = 0;
    const watchdog = setInterval(() => {
      if (lastTick && Date.now() - lastTick > 12000) setStatus("Delayed");
    }, 3000);

    function reconnect(reason: Connection = "Reconnecting") {
      if (stopped) return;
      lastTick = 0;
      setStatus(navigator.onLine ? reason : "Offline");
      retry = setTimeout(connect, Math.min(30000, 1000 * 2 ** failures++));
    }

    async function connect() {
      try {
        const response = await fetch(tradingApi + "/stocks/history", {
          credentials: "include",
          signal: AbortSignal.timeout(8000),
        });
        if (response.status === 401 && v2) {
          if ((await currentUser())?.id !== account?.id)
            throw new Unauthorized();
          return reconnect();
        }
        if (!response.ok) throw new Error();
        const { data }: { data: Stock[] } = await response.json();
        if (stopped) return;
        if (!data.length) return reconnect("Feed error");
        // Re-fetch on reconnect to recover ticks missed during the disconnect.
        setStocks(data);
        const endpoint = new URL(tradingApi + "/ws", window.location.origin);
        endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
        const socket = new WebSocket(endpoint);
        ws = socket;
        socket.onopen = () => {
          if (stopped) return;
          syncNotifications();
          lastTick = Date.now();
          socket.send(
            JSON.stringify({
              type: "subscribe",
              symbols: data.map((s) => s.symbol),
            }),
          );
        };
        socket.onmessage = ({ data }) => {
          if (stopped) return;
          const message = JSON.parse(data);
          if (message.type === "notifications") syncNotifications(message.id);
          if (message.type === "prices") {
            failures = 0;
            lastTick = Date.now();
            setStatus("Live");
            setStocks((current) => appendQuotes(current, message.data));
          }
        };
        socket.onclose = async (event) => {
          if (stopped) return;
          if (event.code === 4001 || event.code === 1006) {
            try {
              await currentUser();
            } catch (error) {
              if (!stopped && error instanceof Unauthorized) {
                expire();
                return;
              }
            }
          }
          reconnect();
        };
      } catch (error) {
        if (error instanceof Unauthorized) {
          if (!stopped) expire();
          return;
        }
        reconnect("Feed error");
      }
    }
    void connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(watchdog);
      ws?.close();
    };
  }, [account, expire]);
  return { stocks, status };
}
