import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import kafkaJS from "kafkajs";
import { commands, openIntake } from "@dime/command-intake";
import { topics } from "@dime/event-contracts";
import { startFreshWorker } from "@dime/execution-ledger";
import { installSchema, startProjection, groupId } from "../dist/index.js";
import { projectBatch } from "../dist/project.js";

function message(offset, record) {
  return {
    offset: String(offset),
    key: Buffer.from(record.command.commandId),
    value: Buffer.from(JSON.stringify(record)),
  };
}
function credit(i, eventId = randomUUID()) {
  const payload = { userId: "test", creditId: "credit" + i, amountCents: "9007199254740993" };
  return message(i, {
    version: 1,
    command: commands.credit("test" + i, payload),
    commandOffset: String(i),
    decidedAt: new Date().toISOString(),
    events: [{ type: "WalletCredited", eventId, payload }],
  });
}

test("SQL projection integrates with committed Kafka decisions", { timeout: 90000 }, async (t) => {
  assert.ok(process.env.PGPASSWORD);
  const pool = new pg.Pool({
    host: "127.0.0.1",
    port: 15438,
    database: "postgres",
    user: "postgres",
    password: process.env.PGPASSWORD,
  });
  t.after(() => pool.end());
  const kafka = new kafkaJS.Kafka({
    clientId: "projection-test",
    brokers: ["127.0.0.1:19095"],
    logLevel: kafkaJS.logLevel.ERROR,
  });
  const admin = kafka.admin();
  await admin.connect();
  t.after(() => admin.disconnect());
  await admin.createTopics({
    topics: [topics.commands, topics.ledger].map((topic) => ({
      topic,
      numPartitions: 1,
      replicationFactor: 1,
    })),
    waitForLeaders: true,
  });
  await installSchema(pool);
  await installSchema(pool);
  const row = async (sql, params = []) => (await pool.query(sql, params)).rows[0];
  const engine = await startFreshWorker(kafka, 60000);
  t.after(() => engine.close());
  const intake = await openIntake(kafka);
  t.after(() => intake.close());
  let worker = await startProjection(kafka, pool);
  t.after(() => worker?.close());
  const checkpoint = () => row("SELECT * FROM dime_v2.checkpoint");
  const synced = async (count) => {
    for (let i = 0; i < 300; i++) {
      if (worker.fault || engine.fault) throw worker.fault || engine.fault;
      const state = await checkpoint();
      if (state.last_command_offset === String(count - 1)) {
        const group = await admin.fetchOffsets({ groupId, topics: [topics.ledger] });
        if (group[0].partitions[0].offset === state.next_offset) return;
      }
      await wait(100);
    }
    assert.fail("Projection did not catch up: " + JSON.stringify(await checkpoint()));
  };
  const place = (u, key, side, quantity, price) =>
    commands.place(u, key, {
      symbol: "AAPL",
      side,
      quantity,
      terms: price ? { kind: "LIMIT", limitPriceCents: price } : { kind: "MARKET" },
    });
  const ask = place("seller", "ask", "SELL", 4, 95);
  const order = place("buyer", "buy", "BUY", 2);
  const alias = place("buyer", "buy", "BUY", 2);
  const bid = place("buyer", "bid", "BUY", 2, 85);
  const rejected = place("buyer", "bad", "BUY", 100);
  const inputs = [
    ...["seller", "buyer"].map((userId) =>
      commands.credit("fund", { userId, creditId: userId, amountCents: "1000" }),
    ),
    commands.quote("tick", { symbol: "AAPL", priceCents: 100, quotedAt: new Date().toISOString() }),
    place("seller", "seed", "BUY", 5),
    ask,
    order,
    order,
    alias,
    bid,
    rejected,
  ];
  await Promise.all(inputs.map((c) => intake.submit(c)));
  await synced(inputs.length);
  async function compare() {
    for (const user of ["buyer", "seller"]) {
      const account = engine.read(user, "AAPL");
      const cash = await row("SELECT * FROM dime_v2.available_cash WHERE user_id=$1", [user]);
      const pos = await row("SELECT * FROM dime_v2.available_positions WHERE user_id=$1", [user]);
      assert.equal(BigInt(cash.balance_cents), account.balanceCents);
      assert.equal(BigInt(cash.available_cents), account.availableCents);
      assert.equal(pos.quantity, account.position.quantity);
      assert.equal(BigInt(pos.cost_basis_cents), account.position.costBasisCents);
      assert.equal(Number(pos.available_shares), account.availableShares);
    }
  }
  await compare();
  assert.equal((await row("SELECT count(*) FROM dime_v2.trades")).count, "3");
  assert.equal(
    (await row("SELECT * FROM dime_v2.receipts WHERE command_id=$1", [alias.commandId])).order_id,
    order.payload.orderId,
  );
  assert.equal(
    (await row("SELECT * FROM dime_v2.receipts WHERE command_id=$1", [rejected.commandId])).reason,
    "INSUFFICIENT_FUNDS",
  );
  assert.equal((await row("SELECT price_cents FROM dime_v2.quotes")).price_cents, 100);
  await worker.close();
  worker = undefined;
  // Simulate a lost Kafka acknowledgement after a successful SQL commit.
  await admin.setOffsets({ groupId, topic: topics.ledger, partitions: [{ partition: 0, offset: "0" }] });
  await intake.submit(commands.cancel("seller", "cancel", ask.payload.orderId));
  await intake.submit(commands.cancel("buyer", "cancel", bid.payload.orderId));
  worker = await startProjection(kafka, pool);
  await synced(inputs.length + 2);
  await compare();
  assert.equal((await row("SELECT count(*) FROM dime_v2.orders WHERE status='CANCELLED'")).count, "2");
  await intake.submit(place("seller", "close", "SELL", 3));
  await synced(inputs.length + 3);
  assert.equal(await row("SELECT * FROM dime_v2.positions WHERE user_id='seller'"), undefined);
  assert.equal(
    BigInt((await row("SELECT balance_cents FROM dime_v2.wallets WHERE user_id='seller'")).balance_cents),
    engine.read("seller", "AAPL").balanceCents,
  );
  await worker.close();
  worker = undefined;

  await t.test("duplicate delivery, offset gaps, SQL rollback and retry", async () => {
    const state = await checkpoint();
    const n = Number(state.next_offset) + 100;
    const id = randomUUID();
    const first = credit(n, id);
    const apply = (...messages) => projectBatch(pool, state.cluster_id, messages);
    await apply(first);
    await apply(first);
    await assert.rejects(apply(credit(n)), /Conflicting ledger history/);
    await assert.rejects(apply(credit(n + 1), credit(n + 3, id)), { code: "23505" });
    assert.equal((await checkpoint()).next_offset, String(n + 1));
    const balance = async () =>
      BigInt((await row("SELECT balance_cents FROM dime_v2.wallets WHERE user_id='test'")).balance_cents);
    assert.equal(await balance(), 9007199254740993n);
    await apply(credit(n + 1), credit(n + 3));
    assert.equal(await balance(), 27021597764222979n);
    await assert.rejects(startProjection(kafka, pool), /history unavailable/);
  });
});
