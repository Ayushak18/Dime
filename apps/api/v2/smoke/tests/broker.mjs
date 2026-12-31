import { setTimeout as wait } from "node:timers/promises";
import { signAccessToken } from "../../../src/services/auth.service.ts";
import { startSandbox } from "../../runtime.mjs";
import { openIntake, commands } from "../../../../../packages/command-intake/dist/index.js";
import pg from "pg";
import kafkaJS from "kafkajs";
import assert from "node:assert/strict";
import test from "node:test";

test("local paced paper order diagnostic", { timeout: 180000 }, async (t) => {
  const pool = new pg.Pool({
    host: "127.0.0.1",
    port: 15438,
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
  const runtime = await startSandbox({ kafka, pool, origin, port: 0, lineage: "smoke", monitor: false });
  t.after(async () => {
    await runtime.close();
    await pool.end();
  });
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
  const tokens = actors.map((id) => "accessToken=" + signAccessToken(id));
  const base = "http://127.0.0.1:" + runtime.port + "/api/v2";
  const symbols = process.env.MIXED === "1" ? ["AAPL", "MSFT", "GOOGL"] : ["AAPL"];
  const times = [],
    confirmed = [],
    results = [];
  let errors = 0;
  async function order(i) {
    const started = performance.now();
    const body = JSON.stringify({
      symbol: symbols[i % symbols.length],
      side: "BUY",
      quantity: 1,
      terms: { kind: "MARKET" },
    });
    const headers = {
      origin,
      cookie: tokens[i % tokens.length],
      "Content-Type": "application/json",
      "Idempotency-Key": "smoke" + i,
    };
    try {
      const r = await fetch(base + "/orders", {
        method: "POST",
        body,
        headers,
        signal: AbortSignal.timeout(5000),
      });
      const result = await r.json();
      if (r.status !== 202) throw new Error("admission");
      times.push(performance.now() - started);
      while (performance.now() - started < 15000) {
        await wait(100);
        const status = await fetch(base + "/commands/" + result.commandId, {
          headers,
          signal: AbortSignal.timeout(4000),
        });
        const data = await status.json();
        if (status.status === 404) continue;
        if (data.status !== "ACCEPTED") throw new Error("receipt");
        confirmed.push(performance.now() - started);
        return;
      }
      throw new Error("timeout");
    } catch {
      errors++;
    }
  }
  const start = performance.now(),
    seconds = 12;
  for (let i = 0; i < seconds * 250; i++) {
    const delay = start + i * 4 - performance.now();
    if (delay > 0) await wait(delay);
    if (runtime.fault || errors > 100 || performance.now() - start - i * 4 > 1000) break;
    results.push(order(i));
  }
  if (results.length === seconds * 250) await wait(Math.max(0, start + 1000 * seconds - performance.now()));
  const duration = (performance.now() - start) / 1000,
    atEnd = runtime.metrics();
  await Promise.all(results);
  const p95 = (arr) => Math.round(arr.sort((a, b) => a - b)[Math.ceil(arr.length * 0.95) - 1]);
  const reconciled =
    await pool.query(`SELECT count(*) FROM dime_v2.wallets w LEFT JOIN (SELECT user_id,sum(quantity) quantity,sum(cost_basis_cents) cost_basis_cents FROM dime_v2.positions GROUP BY user_id) p USING(user_id)
 LEFT JOIN (SELECT user_id,sum(quantity) qty,sum(quantity::bigint*price_cents) cost FROM dime_v2.trades GROUP BY user_id) t USING(user_id)
 WHERE w.balance_cents<>10000000-coalesce(cost,0) OR coalesce(p.quantity,0)<>coalesce(qty,0) OR coalesce(p.cost_basis_cents,0)<>coalesce(cost,0)`);
  console.log(
    JSON.stringify({
      symbols,
      duration,
      offered: results.length,
      acknowledged: times.length,
      confirmed: confirmed.length,
      errors,
      committed: atEnd.fills,
      rate: atEnd.fills / duration,
      intakeP95: p95(times),
      confirmationP95: p95(confirmed),
      trades: await count("trades"),
      mismatches: reconciled.rows[0].count,
      metrics: runtime.metrics(),
    }),
  );
  assert.equal(reconciled.rows[0].count, "0");
  assert.equal(await count("trades"), times.length);
  assert.equal(errors, 0);
  assert.equal(confirmed.length, seconds * 250);
});
