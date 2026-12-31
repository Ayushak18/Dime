import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { commands } from "../../../../../packages/command-intake/dist/index.js";
import { LedgerEngine } from "../../../../../packages/execution-ledger/dist/engine.js";
import { topics } from "../../../../../packages/event-contracts/dist/index.js";
import { OrderBooks } from "../../../../../packages/trading-domain/dist/index.js";
import { saveSnapshot, loadSnapshot } from "../../../../../packages/execution-ledger/dist/index.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("rehearse V1 genesis, shadow matching, tick execution and rollback reconciliation", async (t) => {
  assert.match(process.env.PGPASSWORD ?? "", /^[a-f0-9]{48}$/);
  process.env.DATABASE_URL = "postgresql://postgres:" + process.env.PGPASSWORD + "@127.0.0.1:15438/postgres";
  const cwd = fileURLToPath(new URL("../../../", import.meta.url));
  execFileSync(
    process.execPath,
    ["node_modules/prisma/build/index.js", "migrate", "deploy", "--config", "prisma7.config.ts"],
    { cwd, env: { ...process.env, NODE_OPTIONS: "" } },
  );
  const { default: db } = await import("../../../src/lib/prisma.ts");
  t.after(() => db.$disconnect());
  const { archive, importGenesis } = await import("../genesis.mjs");
  const { executeOrder, matchQuote, cancelOrder } = await import("../../../src/services/order.service.ts");
  await db.stock.create({ data: { id: "stock", symbol: "AAPL", name: "Apple", priceCents: 100 } });
  for (const id of ["a", "b"])
    await db.user.create({
      data: {
        id,
        email: id + "@example.test",
        passwordHash: "unused",
        wallet: { create: { balanceCents: 100000n } },
      },
    });
  const trade = (userId, key, side, quantity, extra = {}) =>
    executeOrder(userId, { symbol: "AAPL", key, side, quantity, ...extra });
  await trade("a", "stock", "BUY", 20);
  await trade("a", "ask", "SELL", 7, { limitPriceCents: 110 });
  await trade("b", "partial", "BUY", 2, { limitPriceCents: 110 });
  const bid = await trade("b", "bid", "BUY", 5, { limitPriceCents: 80 });
  await trade("b", "stop", "BUY", 3, { stopPriceCents: 120 });
  const frozen = await archive(db);
  const { state, keys } = importGenesis(frozen);
  assert.equal(keys.size, 5);
  assert.throws(() => importGenesis({ ...frozen, checksum: "corrupt" }));
  const dir = await mkdtemp(join(tmpdir(), "genesis-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Keep the versioned V1 archive separate from runtime checkpoints.
  assert.equal(state.book.wallets.get("a").orders.size, 1);
  const tx = {
    send: async () => [{ topicName: topics.ledger, partition: 0, errorCode: 0, baseOffset: "0" }],
    sendOffsets: async () => {},
    commit: async () => {},
    abort: async () => {},
  };
  const engine = new LedgerEngine({ transaction: async () => tx }, 60000, state);
  let i = 0;
  const apply = (c) =>
    engine.process(
      { offset: String(i++), key: Buffer.from(c.commandId), value: Buffer.from(JSON.stringify(c)) },
      () => true,
    );
  async function compare() {
    const live = importGenesis(await archive(db)).state;
    const expected = new OrderBooks(live.book);
    for (const id of ["a", "b"]) assert.deepEqual(engine.read(id, "AAPL"), expected.read(id, "AAPL"));
    const normalized = (book) =>
      Object.values(book).map((rows) => rows.map(({ orderId, sequence, ...row }) => row));
    assert.deepEqual(normalized(engine.snapshot("AAPL")), normalized(expected.snapshot("AAPL")));
  }
  await compare();
  const conflict = await apply(
    commands.place("a", "stock", { symbol: "AAPL", quantity: 20, side: "BUY", terms: { kind: "MARKET" } }),
  );
  assert.equal(conflict.events[0].payload.reason, "IDEMPOTENCY_CONFLICT");
  await compare();
  const shadow = await apply(
    commands.place("b", "take", {
      symbol: "AAPL",
      quantity: 3,
      side: "BUY",
      terms: { kind: "LIMIT", limitPriceCents: 110 },
    }),
  );
  const v1 = await trade("b", "take", "BUY", 3, { limitPriceCents: 110 });
  const leg = shadow.events.find((e) => e.type === "TradeExecuted" && e.payload.userId === "b").payload;
  assert.equal(leg.priceCents, v1.order.trades[0].priceCents);
  assert.equal(leg.quantity, v1.order.trades[0].quantity);
  await compare();
  await apply(
    commands.quote(randomUUID(), { symbol: "AAPL", priceCents: 125, quotedAt: new Date().toISOString() }),
  );
  await db.$transaction(async (tx) => {
    await tx.stock.update({ where: { id: "stock" }, data: { priceCents: 125 } });
    await matchQuote(tx, "stock", 125);
  });
  await compare();
  // Freeze V1. After a V2-only change the old copy must fail reconciliation.
  await apply(commands.cancel("b", "undo", bid.order.id));
  await assert.rejects(compare);
  await cancelOrder("b", bid.order.id);
  await compare();
  await saveSnapshot(dir, "rehearsal", engine.exportState());
  const restored = await loadSnapshot(dir, "rehearsal", 3n);
  assert.deepEqual(restored.book, engine.exportState().book);
});

test("compare the five-command pattern on V1 and V2 with 100 accounts", { timeout: 120000 }, async (t) => {
  const { default: db } = await import("../../../src/lib/prisma.ts");
  const { executeOrder } = await import("../../../src/services/order.service.ts");
  const { default: pg } = await import("pg");
  const { default: kafkaJS } = await import("kafkajs");
  const { openIntake } = await import("../../../../../packages/command-intake/dist/index.js");
  const { startWorker } = await import("../../../../../packages/execution-ledger/dist/index.js");
  const { installSchema, startProjection } =
    await import("../../../../../packages/ledger-projection/dist/index.js");
  const url = process.env.DATABASE_URL;
  assert.ok(url?.endsWith("@127.0.0.1:15438/postgres") && process.env.PGPASSWORD);
  const pool = new pg.Pool({ connectionString: url });
  t.after(async () => {
    await pool.end();
    await db.$disconnect();
  });
  const users = Array.from({ length: 100 }, (_, i) => "trader" + i);
  const kafka = new kafkaJS.Kafka({
    clientId: "shadow",
    brokers: ["127.0.0.1:19095"],
    logLevel: kafkaJS.logLevel.NOTHING,
  });
  const admin = kafka.admin();
  await admin.connect();
  try {
    await admin.createTopics({
      topics: [topics.ledger, topics.commands].map((topic) => ({
        topic,
        numPartitions: 1,
        replicationFactor: 1,
      })),
      waitForLeaders: true,
    });
  } finally {
    await admin.disconnect();
  }
  await installSchema(pool);
  const engine = await startWorker(kafka, 120000, { lineage: "compare" });
  const projection = await startProjection(kafka, pool);
  const intake = await openIntake(kafka);
  try {
    await db.stock.create({ data: { id: "fixed", symbol: "FIXED", name: "Fixed", priceCents: 22752 } });
    await db.user.createMany({
      data: users.map((id) => ({ id, email: id + "@example.test", passwordHash: "unused" })),
    });
    await db.wallet.createMany({ data: users.map((userId) => ({ userId, balanceCents: 10000000n })) });
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    async function pattern(run) {
      const latencies = [];
      let failed = 0;
      await Promise.all(
        users.map(async (userId, index) => {
          await wait(index * 10);
          for (const [i, side] of ["BUY", "SELL", "BUY", "SELL", "BUY"].entries()) {
            const start = performance.now();
            try {
              await run(userId, { symbol: "FIXED", quantity: 1, side, key: "order" + i });
            } catch {
              failed++;
            }
            latencies.push(performance.now() - start);
            if (i < 4) await wait(1000);
          }
        }),
      );
      return {
        failed,
        completed: latencies.length - failed,
        p95: Math.round(latencies.sort((a, b) => a - b)[474]),
      };
    }
    const v1 = await pattern((id, data) => executeOrder(id, data));
    await Promise.all(
      users.map((userId) =>
        intake.submit(commands.credit("fund", { userId, creditId: userId, amountCents: "10000000" })),
      ),
    );
    await intake.submit(
      commands.quote("tick", { symbol: "FIXED", priceCents: 22752, quotedAt: new Date().toISOString() }),
    );
    const v2 = await pattern(async (userId, { key, ...input }) => {
      const { commandId } = await intake.submit(
        commands.place(userId, key, { ...input, terms: { kind: "MARKET" } }),
      );
      for (let i = 0; i < 200; i++) {
        await wait(25);
        const row = (await pool.query("SELECT status FROM dime_v2.receipts WHERE command_id=$1", [commandId]))
          .rows[0];
        if (row?.status === "ACCEPTED") return;
        if (row || engine.fault || projection.fault) break;
      }
      throw new Error("Unconfirmed trade");
    });
    console.log(JSON.stringify({ v1, v2 }));
    assert.equal(v2.completed, 500);
    const check =
      await pool.query(`SELECT count(*) FROM dime_v2.wallets w JOIN dime_v2.positions p USING(user_id)
 WHERE quantity=1 AND cost_basis_cents=22752 AND balance_cents=9977248`);
    assert.equal(check.rows[0].count, "100");
    if (!v1.failed) {
      const same =
        await pool.query(`SELECT count(*) FROM "Wallet" v JOIN dime_v2.wallets w ON w.user_id=v."userId"
     JOIN "Holding" h ON h."userId"=w.user_id JOIN dime_v2.positions p ON p.user_id=w.user_id
     WHERE w.balance_cents=v."balanceCents" AND h.quantity=p.quantity AND h."costBasisCents"=p.cost_basis_cents`);
      assert.equal(same.rows[0].count, "100");
    }
  } finally {
    await intake.close();
    await projection.close();
    await engine.close();
  }
});
