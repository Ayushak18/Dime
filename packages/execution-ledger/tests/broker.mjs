import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import kafkaJS from "kafkajs";
import { commands, openIntake } from "@dime/command-intake";
import { topics, ledgerRecord } from "@dime/event-contracts";
import { startWorker, startFreshWorker } from "../dist/index.js";
import { LedgerEngine, groupId } from "../dist/engine.js";

test("transactional ledger and consumer offset advance together", { timeout: 60000 }, async (t) => {
  const snapshotDir = await mkdtemp(join(tmpdir(), "dime-background-"));
  t.after(() => rm(snapshotDir, { recursive: true, force: true }));
  const kafka = new kafkaJS.Kafka({
    clientId: "ledger-test",
    brokers: ["127.0.0.1:19095"],
    logLevel: kafkaJS.logLevel.ERROR,
  });
  const admin = kafka.admin();
  await admin.connect();
  try {
    await admin.createTopics({
      topics: [topics.commands, topics.ledger].map((topic) => ({
        topic,
        numPartitions: 1,
        replicationFactor: 1,
      })),
      waitForLeaders: true,
    });
    const intake = await openIntake(kafka);
    const order = commands.place("u", "buy", {
      side: "BUY",
      symbol: "AAPL",
      terms: { kind: "MARKET" },
      quantity: 2,
    });
    const inputs = [
      commands.credit("fund", { userId: "u", creditId: "initial", amountCents: "500" }),
      commands.quote("tick", { symbol: "AAPL", priceCents: 100, quotedAt: new Date().toISOString() }),
      order,
      order,
    ];
    try {
      await Promise.all(inputs.map((c) => intake.submit(c)));
    } finally {
      await intake.close();
    }
    const offset = async () =>
      (await admin.fetchOffsets({ groupId, topics: [topics.commands] }))[0].partitions[0].offset;
    const worker = await startWorker(kafka, 60000, {
      lineage: "integration",
      snapshotDir,
      checkpointEvery: 1,
    });
    try {
      for (let i = 0; i < 200 && !worker.fault && (await offset()) !== "4"; i++) await wait(100);
      if (worker.fault) throw worker.fault;
      assert.equal(await offset(), "4");
      assert.equal(worker.read("u", "AAPL").balanceCents, 300n);
    } finally {
      await worker.close();
    }
    assert.ok((await readdir(snapshotDir)).some((name) => name.endsWith(".snapshot")));
    await assert.rejects(startFreshWorker(kafka, 60000), /recovery/);

    const restored = await startWorker(kafka, 60000, { lineage: "integration" });
    try {
      assert.equal(restored.read("u", "AAPL").balanceCents, 300n);
    } finally {
      await restored.close();
    }
    const producer = kafka.producer({
      transactionalId: "test-abort",
      maxInFlightRequests: 1,
      idempotent: true,
    });
    await producer.connect();
    try {
      const engine = new LedgerEngine(producer, 60000);
      const credit = commands.credit("abort", { userId: "other", amountCents: "50", creditId: "abort" });
      const writer = await openIntake(kafka);
      try {
        await writer.submit(credit);
      } finally {
        await writer.close();
      }
      let checks = 0;
      await assert.rejects(
        engine.process(
          { offset: "4", key: Buffer.from(credit.commandId), value: Buffer.from(JSON.stringify(credit)) },
          () => ++checks === 1,
        ),
        /Lost partition/,
      );
      assert.equal(engine.read("other", "AAPL"), undefined);
      assert.equal(await offset(), "4");
    } finally {
      await producer.disconnect();
    }

    const reader = kafka.consumer({ groupId: "ledger-read", readUncommitted: false });
    await reader.connect();
    try {
      const seen = [];
      await reader.subscribe({ topic: topics.ledger, fromBeginning: true });
      await reader.run({
        eachMessage: async ({ message }) => {
          seen.push(JSON.parse(message.value.toString()));
        },
      });
      for (let i = 0; i < 100 && seen.length < 4; i++) await wait(100);
      await wait(300);
      assert.equal(seen.length, 4);
      const records = seen.map((row) => ledgerRecord.parse(row));
      assert.deepEqual(
        records.map((r) => r.commandOffset),
        ["0", "1", "2", "3"],
      );
      assert.equal(records[3].type, "CommandReplay");
      assert.equal(records[2].events[1].type, "TradeExecuted");
    } finally {
      await reader.disconnect();
    }
  } finally {
    await admin.disconnect();
  }
});
