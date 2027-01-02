// Private staging only. Creates one synthetic account and submits one paper buy.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { createRequire } from "node:module";
const WebSocket = createRequire(new URL("../apps/api/package.json", import.meta.url))("ws");
const origin = "https://localhost:18443";
const headers = { origin, "Content-Type": "application/json" };
async function call(path, body, expected = 200) {
  const response = await fetch(origin + path, {
    method: body ? "POST" : "GET",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, expected, path + " returned " + response.status);
  if (path === "/api/v1/auth/login") {
    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 2);
    assert.ok(cookies.every(c => /; Secure/i.test(c) && /; HttpOnly/i.test(c)));
    headers.Cookie = cookies.map(c => c.split(";")[0]).join("; ");
  }
  return response.json();
}
const credentials = { email: randomUUID() + "@example.invalid", password: randomUUID() };
await call("/api/v1/auth/signup", credentials, 201);
await call("/api/v1/auth/login", credentials);
await call("/api/v1/auth/me");
console.log("HTTPS login and secure cookies passed");
await new Promise((resolve, reject) => {
  const socket = new WebSocket("wss://localhost:18443/api/v2/ws", { origin, headers: { Cookie: headers.Cookie } });
  const timeout = setTimeout(() => { socket.terminate(); reject(new Error("No live prices")); }, 15000);
  socket.on("error", reject);
  socket.on("open", () => socket.send(JSON.stringify({ type: "subscribe", symbols: ["AAPL"] })));
  socket.on("message", data => {
    if (JSON.parse(data).type === "prices") {
      clearTimeout(timeout);
      socket.close();
      resolve();
    }
  });
});
console.log("Authenticated WebSocket received prices");
async function until(check) {
  for (let n = 0; n < 40; n++) {
    if (await check(await call("/api/v2/account"))) return;
    await wait(250);
  }
  throw new Error("Projection did not catch up");
}
await call("/api/v2/sandbox", {}, 202);
await until(account => account.wallet);
await call("/api/v2/orders", { side: "BUY", symbol: "AAPL", quantity: 1, terms: { kind: "MARKET" } }, 202);
await until(account => account.positions?.some(p => p.symbol === "AAPL" && Number(p.quantity) === 1));
console.log("Paper order and projected holding passed");
