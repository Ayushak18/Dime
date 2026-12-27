import http from "k6/http";
import ws from "k6/ws";
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";

const mode = __ENV.MODE;
const users = Number(__ENV.USERS);
const url = "http://127.0.0.1:" + __ENV.PORT + "/api/v1";
const tokens = JSON.parse(open(__ENV.TOKENS));
const transportErrors = new Counter("transport_errors");
const successful = new Trend("successful_read_ms", true);
const frames = new Counter("price_frames");
const lag = new Trend("quote_age", true);
const fixed = { login: 2, orders: 10, sockets: 1 };
export const options = {
  scenarios: {
    run:
      mode === "ramp"
        ? {
            executor: "ramping-vus",
            startVUs: 10,
            stages: [
              { target: users, duration: "15s" },
              { target: users, duration: "15s" },
            ],
          }
        : fixed[mode]
          ? {
              executor: "per-vu-iterations",
              vus: users,
              iterations: fixed[mode],
              maxDuration: "90s",
            }
          : {
              executor: "constant-vus",
              vus: users,
              duration: __ENV.DURATION,
              gracefulStop: "10s",
            },
  },
  thresholds: {
    checks: ["rate==1"],
    ...(mode === "sockets"
      ? {}
      : {
          http_req_failed: ["rate==0"],
          http_req_duration: ["p(95)<500"],
        }),
  },
  summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max"],
};
export default function () {
  const headers = {
    Cookie: "accessToken=" + tokens[(__VU - 1) % tokens.length],
    "Content-Type": "application/json",
  };
  if (mode === "sockets") {
    let count = 0,
      subscribed = false;
    const r = ws.connect(
      url.replace("http:", "ws:") + "/ws",
      { headers },
      (socket) => {
        socket.on("open", () =>
          socket.send(JSON.stringify({ type: "subscribe", symbols: ["AAPL"] })),
        );
        socket.on("message", (raw) => {
          const msg = JSON.parse(raw);
          if (msg.type === "subscriptions")
            subscribed = msg.symbols.includes("AAPL");
          if (msg.type === "prices" && msg.data[0]?.symbol === "AAPL") {
            count++;
            frames.add(1);
            lag.add(Date.now() - Date.parse(msg.data[0].updatedAt));
          }
        });
        socket.setTimeout(() => socket.close(), 15500);
      },
    );
    check(r, {
      connected: (x) => x?.status === 101,
      subscribed: () => subscribed,
      streaming: () => count >= 4,
    });
    return;
  }
  if (mode === "orders") {
    headers["Idempotency-Key"] = "bench-" + __VU + "-" + __ITER;
    const r = http.post(
      url + "/orders",
      JSON.stringify({ symbol: "AAPL", side: "BUY", quantity: 1 }),
      { headers },
    );
    check(r, {
      filled: (x) => x.status === 201 && x.json("data.status") === "FILLED",
    });
  } else if (mode === "login") {
    const r = http.post(
      url + "/auth/login",
      JSON.stringify({
        email: "bench" + __VU + "@example.test",
        password: "test-password",
      }),
      { headers },
    );
    check(r, { signedIn: (x) => x.status === 200 && !!x.cookies.accessToken });
  } else {
    const path =
      mode === "stocks"
        ? "/stocks"
        : ["/stocks", "/wallet", "/portfolio", "/orders"][(__VU + __ITER) % 4];
    const r = http.get(url + path, { headers, timeout: "5s" });
    if (r.status === 0) transportErrors.add(1);
    if (r.status === 200) successful.add(r.timings.duration);
    check(r, {
      ok: (x) =>
        x.status === 200 && x.json("status") === "ok" && x.json("data") != null,
    });
    if (mode === "paced") sleep(0.5);
  }
}
export function handleSummary(data) {
  const metrics = {};
  for (const key of [
    "transport_errors",
    "successful_read_ms",
    "checks",
    "http_reqs",
    "http_req_failed",
    "http_req_duration",
    "ws_sessions",
    "ws_connecting",
    "price_frames",
    "quote_age",
  ]) {
    if (data.metrics[key]) metrics[key] = data.metrics[key].values;
  }
  return {
    stdout:
      JSON.stringify({
        mode,
        users,
        seconds: data.state.testRunDurationMs / 1000,
        metrics,
      }) + "\n",
  };
}
