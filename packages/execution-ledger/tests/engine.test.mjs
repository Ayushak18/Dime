import test from "node:test";
import assert from "node:assert/strict";
import { commands } from "@dime/command-intake";
import { topics } from "@dime/event-contracts";
import { LedgerEngine, groupId } from "../dist/engine.js";

const credit = (userId = "buyer") =>
  commands.credit("fund", { userId, creditId: userId, amountCents: "1000" });
const quote = (time = new Date().toISOString()) =>
  commands.quote("tick", { symbol: "AAPL", priceCents: 100, quotedAt: time });
const buy = (key, quantity = 1) =>
  commands.place("buyer", key, { side: "BUY", symbol: "AAPL", quantity, terms: { kind: "MARKET" } });
const input = (c, offset) => ({
  offset: String(offset),
  key: Buffer.from(c.commandId),
  value: Buffer.from(JSON.stringify(c)),
});
function setup(overrides = {}) {
  const log = [];
  const tx = {
    async send(request) {
      log.push(request);
      return [{ topicName: topics.ledger, partition: 0, errorCode: 0, baseOffset: "1" }];
    },
    async sendOffsets(offsets) {
      log.push(offsets);
    },
    async commit() {
      log.push("commit");
    },
    async abort() {
      log.push("abort");
    },
    ...overrides,
  };
  const engine = new LedgerEngine({ transaction: async () => tx }, 10000);
  let offset = 0;
  return { engine, log, tx, submit: (c) => engine.process(input(c, offset++), () => true) };
}

test("publishes only after broker commit and preserves bigint positions across gaps", async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { engine, log } = setup({
    commit: async () => {
      started.resolve();
      await gate.promise;
    },
  });
  const pending = engine.process(input(credit(), "9007199254740997"), () => true);
  await started.promise;
  assert.equal(engine.read("buyer", "AAPL"), undefined);
  await assert.rejects(
    engine.process(input(quote(), "9007199254740998"), () => true),
    /busy/,
  );
  assert.deepEqual(log[1], {
    consumerGroupId: groupId,
    topics: [{ topic: topics.commands, partitions: [{ partition: 0, offset: "9007199254740998" }] }],
  });
  gate.resolve();
  await pending;
  assert.equal(engine.read("buyer", "AAPL").balanceCents, 1000n);
});

test("an offset failure aborts both sides of a trade and halts", async () => {
  const { engine, tx, submit, log } = setup();
  await submit(credit());
  await submit(quote());
  tx.sendOffsets = async () => {
    throw new Error("offset failed");
  };
  await assert.rejects(submit(buy("trade")), /offset failed/);
  assert.equal(log.at(-1), "abort");
  assert.equal(engine.read("buyer", "AAPL").balanceCents, 1000n);
  await assert.rejects(submit(buy("trade")), /halted/);
});

test("lost commit response never attempts an abort or a second decision", async () => {
  const { engine, log, submit } = setup({
    commit: async () => {
      throw new Error("lost reply");
    },
  });
  await assert.rejects(submit(credit()), /lost reply/);
  assert.ok(!log.includes("abort"));
  assert.equal(engine.read("buyer", "AAPL"), undefined);
  assert.equal(engine.halted, true);
});

test("retry aliases, changed economic intent, credit dedup and terminal rejections", async () => {
  const { engine, submit } = setup();
  await submit(credit());
  const otherKey = await submit({ ...credit(), idempotencyKey: "second" });
  assert.equal(otherKey.events[0].payload.reason, "DUPLICATE_CREDIT");
  const rejected = await submit(buy("early"));
  assert.equal(rejected.events[0].payload.reason, "UNKNOWN_SYMBOL");
  await submit(quote());
  assert.equal((await submit(buy("early"))).originalCommandId, rejected.command.commandId);
  const original = await submit(buy("once"));
  const retry = await submit(buy("once"));
  assert.equal(retry.originalCommandId, original.command.commandId);
  assert.equal(retry.events, undefined);
  const conflict = await submit(buy("once", 2));
  assert.equal(conflict.events[0].payload.reason, "IDEMPOTENCY_CONFLICT");
  assert.equal(engine.read("buyer", "AAPL").balanceCents, 900n);
});

test("maker legs, intermediate holdings and partial cancellation agree with the book", async () => {
  const { engine, submit } = setup();
  await submit(credit());
  await submit(credit("seller"));
  await submit(quote());
  await submit(
    commands.place("seller", "seed", { side: "BUY", symbol: "AAPL", quantity: 5, terms: { kind: "MARKET" } }),
  );
  const ask = (key, quantity, limitPriceCents) =>
    commands.place("seller", key, {
      side: "SELL",
      symbol: "AAPL",
      quantity,
      terms: { kind: "LIMIT", limitPriceCents },
    });
  await submit(ask("first", 1, 90));
  const second = ask("second", 4, 95);
  await submit(second);
  const record = await submit(buy("cross", 3));
  const facts = (type) => record.events.filter((e) => e.type === type).map((e) => e.payload);
  assert.deepEqual(
    facts("HoldingUpdated").map((h) => h.quantity),
    [1, 4, 3, 2],
  );
  assert.deepEqual(
    facts("OrderFillUpdated").map((o) => o.remaining),
    [0, 2],
  );
  assert.deepEqual(
    facts("SharesReleased").map((s) => s.quantity),
    [1, 2],
  );
  assert.equal(engine.read("buyer", "AAPL").balanceCents, 720n);
  assert.equal(engine.read("seller", "AAPL").reservedShares, 2);
  const cancelled = await submit(commands.cancel("seller", "cancel", second.payload.orderId));
  assert.equal(cancelled.events[1].payload.quantity, 2);
  assert.equal(engine.snapshot("AAPL").asks.length, 0);
  assert.equal(engine.read("seller", "AAPL").reservedShares, 0);
});

test("stale quotes are rejected and reserved cash releases exactly once", async () => {
  const { submit, engine } = setup();
  await submit(credit());
  assert.equal((await submit(quote("2020-01-01T00:00:00.000Z"))).events[0].payload.reason, "STALE_QUOTE");
  await submit({ ...quote(), idempotencyKey: "fresh" });
  const bid = commands.place("buyer", "limit", {
    symbol: "AAPL",
    side: "BUY",
    terms: { kind: "LIMIT", limitPriceCents: 80 },
    quantity: 5,
  });
  assert.equal((await submit(bid)).events[1].payload.amountCents, "400");
  assert.equal(
    (await submit(commands.cancel("buyer", "cancel", bid.payload.orderId))).events[1].payload.amountCents,
    "400",
  );
  assert.equal(
    (await submit(commands.cancel("buyer", "again", bid.payload.orderId))).events[0].payload.reason,
    "NOT_CANCELLABLE",
  );
  assert.equal(engine.read("buyer", "AAPL").availableCents, 1000n);
});

test("corrupt input halts before starting a transaction", async () => {
  const { engine, log } = setup();
  await assert.rejects(
    engine.process({ ...input(credit(), 0), key: null }, () => true),
    /key/,
  );
  assert.equal(engine.halted, true);
  assert.deepEqual(log, []);
});

test("quote activates stops, fills limits in price order and replays facts", async () => {
  const { emptyState, replay } = await import("../dist/index.js");
  const { engine, submit } = setup();
  const state = emptyState();
  let offset = 0n;
  async function apply(c) {
    const row = await submit(c);
    replay(state, row, offset++);
    assert.deepEqual(state.book, engine.exportState().book);
    return row;
  }
  await apply(credit());
  await apply(quote());
  const place = (key, terms, quantity = 1) =>
    commands.place("buyer", key, { side: "BUY", symbol: "AAPL", quantity, terms });
  await apply(place("limit", { kind: "LIMIT", limitPriceCents: 85 }));
  await apply(place("stop", { kind: "STOP", stopPriceCents: 110 }));
  await apply(place("sl", { kind: "STOP_LIMIT", stopPriceCents: 110, limitPriceCents: 112 }));
  const tick = (priceCents) =>
    commands.quote("tick" + priceCents, { symbol: "AAPL", priceCents, quotedAt: new Date().toISOString() });
  const triggered = await apply(tick(115));
  assert.equal(triggered.events.filter((e) => e.type === "OrderTriggered").length, 2);
  assert.equal(engine.read("buyer", "AAPL").reservedCents, 197n);
  await apply(tick(80));
  assert.equal(engine.read("buyer", "AAPL").balanceCents, 725n);
  assert.equal(engine.read("buyer", "AAPL").reservedCents, 0n);
  await apply(place("tooMuch", { kind: "STOP", stopPriceCents: 90 }, 8));
  const gap = await apply(tick(150));
  assert.equal(gap.events[1].payload.reason, "TRIGGER_REJECTED");
  assert.equal(engine.read("buyer", "AAPL").reservedCents, 0n);
});

test("verified snapshot fallback and independent restart retain reservations and aliases", async (t) => {
  const { mkdtemp, rm, readdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { saveSnapshot, loadSnapshot } = await import("../dist/index.js");
  const dir = await mkdtemp(join(tmpdir(), "dime-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { engine, submit, tx } = setup();
  await submit(credit());
  await submit(quote());
  const bid = commands.place("buyer", "bid", {
    side: "BUY",
    symbol: "AAPL",
    quantity: 2,
    terms: { kind: "LIMIT", limitPriceCents: 90 },
  });
  await submit(bid);
  const snapshot = engine.exportState();
  await saveSnapshot(dir, "test", snapshot);
  const [name] = await readdir(dir);
  await writeFile(join(dir, "99999999999999999999" + name.slice(20)), "bad");
  const state = await loadSnapshot(dir, "test", 2n);
  const recovered = new LedgerEngine({ transaction: async () => tx }, 10000, state);
  assert.equal(recovered.read("buyer", "AAPL").reservedCents, 180n);
  assert.equal((await recovered.process(input(bid, 3), () => true)).type, "CommandReplay");
  assert.equal((await loadSnapshot(dir, "other", 2n)).last, -1n);
});

test("competing orders and retries share one atomic batch", async () => {
  const { engine, log } = setup();
  const bid = buy("one", 8);
  const records = await engine.processBatch(
    [credit(), quote(), bid, bid, buy("two", 8)].map(input),
    () => true,
  );
  assert.equal(log.filter((e) => e === "commit").length, 1);
  assert.equal(records[3].type, "CommandReplay");
  assert.equal(records[4].events[0].payload.reason, "INSUFFICIENT_FUNDS");
  assert.equal(engine.read("buyer", "AAPL").balanceCents, 200n);
});

test("snapshot rotation retains three per source, legacy files and a valid fallback", async (t) => {
  const { mkdtemp, rm, readdir, writeFile, copyFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadSnapshot } = await import("../dist/index.js");
  const dir = await mkdtemp(join(tmpdir(), "dime-rotation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let ledger = 0;
  const { engine, submit } = setup({
    async send() {
      return [{ topicName: topics.ledger, partition: 0, errorCode: 0, baseOffset: String(ledger++) }];
    },
  });
  await submit(credit());
  await engine.persist(dir, "first");
  const [first] = await readdir(dir);
  const legacy = first.slice(0, 85) + ".snapshot";
  await copyFile(join(dir, first), join(dir, legacy));
  await engine.persist(dir, "second");
  await submit(quote());
  for (let i = 0; i < 5; i++) {
    await submit(buy("test-" + i));
    await engine.persist(dir, "first");
  }
  const names = (await readdir(dir)).sort();
  assert.equal(names.length, 5);
  assert.ok(names.includes(legacy));
  assert.equal((await loadSnapshot(dir, "first", 0n)).last, 0n);
  assert.equal((await loadSnapshot(dir, "second", 6n)).last, 0n);
  await writeFile(join(dir, names.at(-1)), "corrupt");
  assert.equal((await loadSnapshot(dir, "first", 6n)).last, 5n);
});

test("background checkpoint excludes later commits and reports disk errors", async (t) => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadSnapshot } = await import("../dist/index.js");
  const dir = await mkdtemp(join(tmpdir(), "dime-boundary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { engine, submit } = setup();
  await submit(credit());
  await submit(quote());
  await submit(buy("early"));
  await submit(buy("early"));
  const boundary = engine.exportState();
  const saved = engine.persist(dir, "test");
  await submit(buy("late"));
  await saved;
  assert.deepEqual(await loadSnapshot(dir, "test", 4n), boundary);
  assert.equal(engine.read("buyer", "AAPL").balanceCents, 800n);
  const file = join(dir, "blocked");
  await writeFile(file, "");
  await assert.rejects(engine.persist(file, "test"), /EEXIST|ENOTDIR/);
  assert.deepEqual(await loadSnapshot(dir, "test", 4n), boundary);
});
