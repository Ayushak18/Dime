import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
const seconds = Number(process.env.DIME_SECONDS ?? 1800);
if (!Number.isInteger(seconds) || seconds < 8 || seconds > 7200) throw Error("Invalid duration");
import { setTimeout as wait } from "node:timers/promises";
import { signAccessToken } from "../../../src/services/auth.service.ts";
import { openIntake, commands } from "../../../../../packages/command-intake/dist/index.js";
import pg from "pg";
import kafkaJS from "kafkajs";
import assert from "node:assert/strict";
import test from "node:test";

test("multi-account sustained paper trading", { timeout: (seconds + 180) * 1000 }, async (t) => {
  const pool = new pg.Pool({
    host: "127.0.0.1",
    port: 15438,
    options: "-c max_parallel_workers_per_gather=0",
    user: "postgres",
    database: "postgres",
    password: process.env.PGPASSWORD,
  });
  const origin = "http://localhost:3000";
  const kafka = new kafkaJS.Kafka({
    clientId: "dime-smoke",
    brokers: ["127.0.0.1:19095"],
    logLevel: kafkaJS.logLevel.NOTHING,
  });
  const dir = await mkdtemp(join(tmpdir(), "dime-endurance-"));
  const child = fork(new URL("../../crash/tests/worker.mjs", import.meta.url), [dir], { execArgv: [] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.send("close");
      await done;
    }
    await pool.end();
    await rm(dir, { recursive: true, force: true });
  });
  const [port] = await Promise.race([
    once(child, "message"),
    once(child, "exit").then(() => {
      throw Error("Worker exited before listening");
    }),
  ]);
  const actors = Array.from({ length: 1000 }, (_, i) => "paper" + i);
  const intake = await openIntake(kafka);
  try {
    for (let i = 0; i < actors.length; i += 32)
      await Promise.all(
        actors
          .slice(i, i + 32)
          .map((userId) =>
            intake.submit(commands.credit("open", { userId, creditId: userId, amountCents: "10000000" })),
          ),
      );
  } finally {
    await intake.close();
  }
  const count = async (table) =>
    Number((await pool.query("SELECT count(*) FROM dime_v2." + table)).rows[0].count);
  for (let i = 0; i < 600 && (await count("wallets")) !== actors.length; i++) await wait(100);
  assert.equal(await count("wallets"), actors.length);
  let tokens = actors.map((id) => "accessToken=" + signAccessToken(id));
  const base = "http://127.0.0.1:" + port + "/api/v2";
  const symbols = process.env.MIXED === "1" ? ["AAPL", "MSFT", "GOOGL"] : ["AAPL"];
  const times = [],
    confirmed = [],
    results = [];
  let errors = 0;
  const failures = {};
  let latest;
  child.on("message", (m) => {
    latest = m;
  });
  async function order(i) {
    const started = performance.now();
    const body = JSON.stringify({
      symbol: symbols[(i % actors.length) % symbols.length],
      side: Math.floor(i / actors.length) % 2 ? "SELL" : "BUY",
      quantity: 1,
      terms: { kind: "MARKET" },
    });
    const headers = {
      origin,
      cookie: tokens[i % tokens.length],
      "Content-Type": "application/json",
      "Idempotency-Key": "smoke" + i,
    };
    let phase = "POST";
    try {
      const r = await fetch(base + "/orders", {
        method: "POST",
        body,
        headers,
        signal: AbortSignal.timeout(5000),
      });
      const result = await r.json();
      if (r.status !== 202) throw new Error("POST " + r.status);
      phase = "receipt";
      times.push(performance.now() - started);
      while (performance.now() - started < 15000) {
        await wait(100);
        const status = await fetch(base + "/commands/" + result.commandId, {
          headers,
          signal: AbortSignal.timeout(4000),
        });
        const data = await status.json();
        if (status.status === 404) continue;
        if (data.status !== "ACCEPTED")
          throw new Error("receipt " + status.status + " " + data.status + " " + data.reason);
        confirmed.push(performance.now() - started);
        return;
      }
      throw new Error("timeout");
    } catch (err) {
      errors++;
      const message = phase + " " + (err.cause?.code ?? err.message);
      failures[message] = (failures[message] ?? 0) + 1;
      if (errors <= 10) console.log({ i, message });
    }
  }
  const stats = (arr) => {
    const sorted = arr.slice().sort((a, b) => a - b);
    return [0.95, 0.99, 1].map((p) => Math.round(sorted[Math.ceil(p * sorted.length) - 1]));
  };
  const report = () =>
    console.log(
      JSON.stringify({
        seconds: Math.round((performance.now() - start) / 1000),
        submitted: results.length,
        ack: times.length,
        confirmed: confirmed.length,
        failures,
        admission: stats(times),
        receipt: stats(confirmed),
        latest,
      }),
    );
  const start = performance.now();
  for (let i = 0; i < seconds * 250; i++) {
    if (i && i % 15000 === 0) report();
    if (i && i % 120000 === 0) tokens = actors.map((id) => "accessToken=" + signAccessToken(id));
    const delay = start + i * 4 - performance.now();
    if (delay > 0) await wait(delay);
    if (errors > 100 || performance.now() - start - i * 4 > 1000) break;
    results.push(order(i));
  }
  await Promise.all(results);
  report();

  const {
    rows: [summary],
  } = await pool.query(`
    WITH trades AS (
      SELECT user_id, sum(case side when 'BUY' then -1 else 1 end * quantity::bigint * price_cents) cash,
      sum(case side when 'BUY' then 1 else -1 end * quantity) shares FROM dime_v2.trades GROUP BY user_id
    ), holdings AS (SELECT user_id,sum(quantity) shares_held FROM dime_v2.positions GROUP BY user_id)
    SELECT count(*) accounts, count(*) FILTER (WHERE balance_cents <> 10000000+cash OR shares <> coalesce(shares_held,0) OR cash IS NULL) mismatches,
    (SELECT count(*) FROM dime_v2.trades) trades,
    (SELECT count(distinct order_id) FROM dime_v2.trades) orders
    FROM dime_v2.wallets LEFT JOIN trades USING(user_id) LEFT JOIN holdings USING(user_id)`);
  console.log(summary);
  assert.equal(summary.accounts, "1000");
  assert.equal(summary.mismatches, "0");
  assert.equal(Number(summary.trades), seconds * 250);
  assert.equal(summary.orders, summary.trades);
  assert.equal(errors, 0);
  assert.equal(confirmed.length, seconds * 250);
});
