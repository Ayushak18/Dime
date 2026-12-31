import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { signAccessToken } from "../../../src/services/auth.service.ts";

test(
  "SIGKILL recovery from ledger alone preserves cash, shares, orders and retry keys",
  { timeout: 150000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "dime-crash-"));
    let child, base;
    t.after(async () => {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await rm(dir, { recursive: true, force: true });
    });
    async function boot() {
      child = fork(new URL("./worker.mjs", import.meta.url), [dir], { execArgv: [] });
      const port = await Promise.race([
        once(child, "message").then(([port]) => port),
        once(child, "exit").then(() => {
          throw new Error("Worker exited during boot");
        }),
      ]);
      base = "http://127.0.0.1:" + port + "/api/v2";
    }
    const headers = {
      origin: "http://localhost:3000",
      cookie: "accessToken=" + signAccessToken("crash-test"),
      "Content-Type": "application/json",
    };
    async function get(path) {
      const res = await fetch(base + path, { headers, signal: AbortSignal.timeout(5000) });
      if (res.status === 404) return null;
      assert.ok(res.ok, String(res.status));
      return res.json();
    }
    async function submit(path, key, body) {
      const res = await fetch(base + path, {
        headers: { ...headers, "Idempotency-Key": key },
        method: body ? "POST" : "DELETE",
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      assert.equal(res.status, 202);
      const { commandId } = await res.json();
      for (let i = 0; i < 200; i++) {
        const receipt = await get("/commands/" + commandId);
        if (receipt) {
          assert.equal(receipt.status, "ACCEPTED", receipt.reason);
          return receipt.orderId;
        }
        await wait(100);
      }
      assert.fail("Unresolved receipt");
    }
    await boot();
    await submit("/sandbox", "fund", {});
    const buy = { symbol: "AAPL", quantity: 3, side: "BUY", terms: { kind: "MARKET" } };
    const trade = await submit("/orders", "market", buy);
    const bid = await submit("/orders", "limit", { ...buy, terms: { kind: "LIMIT", limitPriceCents: 1 } });
    const before = await get("/account");
    assert.equal(before.wallet.reserved_cents, "3");
    assert.equal(before.positions[0].quantity, 3);
    const exit = once(child, "exit");
    child.kill("SIGKILL");
    assert.equal((await exit)[1], "SIGKILL");
    assert.deepEqual(await readdir(dir), []);
    const started = performance.now();
    await boot();
    assert.equal(await submit("/orders", "market", buy), trade);
    t.diagnostic("Restart through confirmed retry: " + Math.round(performance.now() - started) + " ms");
    const after = await get("/account");
    for (const key of ["wallet", "positions", "orders"]) assert.deepEqual(after[key], before[key]);
    await submit("/orders/" + bid, "cancel");
    await submit("/orders", "sell", { ...buy, quantity: 1, side: "SELL" });
    const final = await get("/account");
    assert.equal(final.wallet.reserved_cents, "0");
    assert.equal(final.positions[0].quantity, 2);
    assert.equal(final.orders.length, 3);
    // Race a real process death against a burst. Retrying ambiguous writes
    // must not create a second order or reserve the same cash twice.
    const accounts = Array.from({ length: 64 }, (_, i) => "burst-" + i);
    async function post(user, path, body) {
      const res = await fetch(base + path, {
        method: "POST",
        headers: {
          ...headers,
          cookie: "accessToken=" + signAccessToken(user),
          "Idempotency-Key": "burst-" + user,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      assert.equal(res.status, 202);
      return (await res.json()).commandId;
    }
    async function confirm(user, commandId) {
      for (let i = 0; i < 100; i++) {
        const res = await fetch(base + "/commands/" + commandId, {
          headers: { ...headers, cookie: "accessToken=" + signAccessToken(user) },
          signal: AbortSignal.timeout(5000),
        });
        if (res.status === 404) {
          await wait(100);
          continue;
        }
        const receipt = await res.json();
        assert.equal(receipt.status, "ACCEPTED");
        return receipt.orderId;
      }
      assert.fail("Unresolved burst command");
    }
    await Promise.all(accounts.map(async (user) => confirm(user, await post(user, "/sandbox", {}))));
    const place = (user) => post(user, "/orders", { ...buy, terms: { kind: "LIMIT", limitPriceCents: 1 } });
    const requests = accounts.map(place);
    const outcomes = Promise.allSettled(requests);
    await Promise.any(requests);
    const crashed = once(child, "exit");
    child.kill("SIGKILL");
    await crashed;
    const attempts = await outcomes;
    const restart = performance.now();
    await boot();
    await Promise.all(
      accounts.map(async (user, i) => {
        const id = await confirm(user, await place(user));
        const previous = attempts[i];
        if (previous.status === "fulfilled") assert.equal(await confirm(user, previous.value), id);
        const account = await fetch(base + "/account", {
          headers: { ...headers, cookie: "accessToken=" + signAccessToken(user) },
        }).then((r) => r.json());
        assert.equal(account.orders.length, 1);
        assert.equal(account.orders[0].order_id, id);
        assert.equal(account.wallet.reserved_cents, "3");
        assert.equal(account.wallet.balance_cents, "10000000");
      }),
    );
    t.diagnostic(
      JSON.stringify({
        burst: accounts.length,
        acknowledgedBeforeCrash: attempts.filter((r) => r.status === "fulfilled").length,
        recoveryAndVerificationMs: Math.round(performance.now() - restart),
      }),
    );
    const closed = once(child, "exit");
    child.send("close");
    assert.equal((await closed)[0], 0);
  },
);
