import { WebSocket } from "ws";
import { once } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import kafkaJS from "kafkajs";
import { startSandbox } from "../runtime.mjs";
import { signAccessToken } from "../../src/services/auth.service.ts";

test(
  "authenticated paper trading, receipt isolation and snapshot restart",
  { timeout: 120000 },
  async (t) => {
    const pool = new pg.Pool({
      user: "postgres",
      database: "postgres",
      password: process.env.PGPASSWORD,
      host: "127.0.0.1",
      port: 15438,
    });
    const snapshotDir = await mkdtemp(join(tmpdir(), "dime-sandbox-"));
    const kafka = new kafkaJS.Kafka({
      clientId: "v2-api-test",
      brokers: ["127.0.0.1:19095"],
      logLevel: kafkaJS.logLevel.ERROR,
    });
    const origin = "http://localhost:3000";
    const start = () =>
      startSandbox({ pool, kafka, port: 0, lineage: "test", snapshotDir, origin, monitor: true });
    let sandbox;
    t.after(async () => {
      await sandbox?.close();
      await pool.end();
      await rm(snapshotDir, { recursive: true, force: true });
    });
    sandbox = await start();
    const request = (path, user = "u", body, method = body ? "POST" : "GET", key = randomUUID()) =>
      fetch("http://127.0.0.1:" + sandbox.port + "/api/v2" + path, {
        method,
        headers: {
          origin,
          "Content-Type": "application/json",
          cookie: user ? "accessToken=" + signAccessToken(user) : "",
          "Idempotency-Key": key,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    const execute = async (path, body, method, key) => {
      const res = await request(path, "u", body, method, key);
      assert.equal(res.status, 202, JSON.stringify(sandbox.fault));
      const { commandId } = await res.json();
      for (let i = 0; i < 150; i++) {
        const r = await request("/commands/" + commandId);
        if (r.ok) return r.json();
        if (sandbox.fault) throw sandbox.fault;
        await wait(100);
      }
      assert.fail("missing receipt");
    };
    assert.equal((await request("/account", "")).status, 401);
    await execute("/sandbox", {});
    const read = async (path, user = "u") => {
      const res = await request(path, user);
      assert.equal(res.status, 200, path);
      return (await res.json()).data;
    };
    const sockets = [];
    const messages = [[], []];
    for (const [index, user] of ["u", "other"].entries()) {
      const socket = new WebSocket("ws://127.0.0.1:" + sandbox.port + "/api/v2/ws", {
        origin,
        headers: { cookie: "accessToken=" + signAccessToken(user) },
      });
      socket.on("message", (raw) => messages[index].push(JSON.parse(raw.toString())));
      await once(socket, "open");
      socket.send(JSON.stringify({ type: "subscribe", symbols: ["AAPL"] }));
      sockets.push(socket);
    }
    const body = { side: "BUY", symbol: "AAPL", quantity: 2, terms: { kind: "MARKET" } };
    assert.equal((await request("/orders", "u", { ...body, userId: "victim" })).status, 400);
    const trade = await execute("/orders", body, "POST", "same");
    assert.equal(trade.status, "ACCEPTED");
    assert.equal((await request("/commands/" + trade.commandId, "other")).status, 404);
    const filled = await read("/orders/" + trade.orderId);
    assert.equal(filled.trades.length, 1);
    assert.equal(filled.status, "FILLED");
    assert.equal((await request("/orders/" + trade.orderId, "other")).status, 404);
    for (let i = 0; i < 80 && !messages[0].some((m) => m.type === "prices"); i++) await wait(100);
    assert.ok(messages[0].some((m) => m.type === "prices" && m.data[0].symbol === "AAPL"));
    assert.ok((await read("/stocks/history")).find((s) => s.symbol === "AAPL").points.length >= 2);
    const inbox = await read("/notifications");
    assert.equal(inbox.unread, 1);
    assert.equal(inbox.items[0].kind, "FILLED");
    assert.ok(messages[0].some((m) => m.id === inbox.items[0].id));
    assert.equal(
      messages[1].some((m) => m.type === "notifications"),
      false,
    );
    assert.equal((await read("/notifications", "other")).items.length, 0);
    await request("/notifications/all/read", "u", undefined, "PATCH");
    assert.equal((await read("/notifications")).unread, 0);
    for (const socket of sockets) socket.close();
    const bid = await execute("/orders", { ...body, terms: { kind: "LIMIT", limitPriceCents: 1 } });
    const held = await read("/portfolio");
    assert.equal(held.reservedCashCents, "2");
    assert.equal(held.realizedPnlCents, "0");
    assert.equal(held.openOrders[0].id, bid.orderId);
    assert.equal(sandbox.metrics().fills, 1);
    const text = await (await fetch("http://127.0.0.1:" + sandbox.metricsPort + "/metrics")).text();
    assert.match(text, /dime_v2_fills 1/);
    assert.match(text, /dime_v2_intake_seconds_count/);
    await sandbox.close();
    sandbox = await start();
    assert.equal((await execute("/orders", body, "POST", "same")).orderId, trade.orderId);
    assert.equal((await execute("/orders/" + bid.orderId, undefined, "DELETE")).status, "ACCEPTED");
    const state = await (await request("/account")).json();
    assert.equal(state.positions[0].quantity, 2);
    assert.equal(state.wallet.reserved_cents, "0");
    assert.equal(state.orders.length, 2);
    assert.equal(sandbox.metrics().replays, 1);
    const sale = await execute("/orders", { ...body, side: "SELL", quantity: 1 });
    const page = await read("/orders?limit=2");
    assert.deepEqual(page.items.map(o => o.id), [sale.orderId, bid.orderId]);
    assert.equal(page.next, bid.orderId);
    const path = "/orders?limit=2&before=" + encodeURIComponent(page.next);
    const last = await read(path);
    assert.deepEqual(last.items.map(o => o.id), [trade.orderId]);
    assert.equal(last.next, null);
    assert.deepEqual((await (await request(path, "other")).json()).data.items, []);
    assert.equal((await request("/orders?limit=51")).status, 400);
    assert.equal((await request("/orders?limit=0")).status, 400);
    const sold = await read("/orders/" + sale.orderId);
    const portfolio = await read("/portfolio");
    assert.equal(portfolio.realizedPnlCents, String(sold.trades[0].priceCents - filled.trades[0].priceCents));
    assert.equal(portfolio.positions[0].quantity, 1);
    assert.equal(portfolio.reservedCashCents, "0");
    assert.equal((await read("/notifications")).unread, 2);
  },
);
