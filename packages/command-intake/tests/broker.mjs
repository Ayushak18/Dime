import test from "node:test";
import assert from "node:assert/strict";
import kafkaJS from "kafkajs";
import { topics } from "@dime/event-contracts";
import { commands, openIntake } from "../dist/index.js";

test(
  "a fresh consumer reads all acknowledged commands in order after producer shutdown",
  { timeout: 45000 },
  async () => {
    const kafka = new kafkaJS.Kafka({
      clientId: "intake-test",
      brokers: ["127.0.0.1:19095"],
      logLevel: kafkaJS.logLevel.ERROR,
    });
    const topic = topics.commands;
    await assert.rejects(openIntake(kafka), /Missing command topic/);
    const admin = kafka.admin();
    await admin.connect();
    try {
      await admin.createTopics({
        topics: [{ topic, numPartitions: 1, replicationFactor: 1 }],
        waitForLeaders: true,
      });
    } finally {
      await admin.disconnect();
    }
    const intake = await openIntake(kafka);
    const inputs = Array.from({ length: 130 }, (_, i) =>
      commands.place("u", String(i), { symbol: "AAPL", quantity: 1, side: "BUY", terms: { kind: "MARKET" } }),
    );
    try {
      const results = await Promise.all(inputs.map((c) => intake.submit(c)));
      assert.deepEqual(
        results,
        inputs.map((c) => ({ commandId: c.commandId, status: "PENDING" })),
      );
    } finally {
      await intake.close();
    }
    const consumer = kafka.consumer({ groupId: "verify", readUncommitted: false });
    await consumer.connect();
    try {
      await consumer.subscribe({ topic, fromBeginning: true });
      const seen = [];
      const done = Promise.withResolvers();
      await consumer.run({
        eachMessage: async ({ message, partition }) => {
          seen.push([partition, message.key.toString(), JSON.parse(message.value.toString())]);
          if (seen.length >= inputs.length) done.resolve();
        },
      });
      const timer = setTimeout(() => done.reject(new Error("Timed out waiting for commands")), 15000);
      try {
        await done.promise;
      } finally {
        clearTimeout(timer);
      }
      assert.deepEqual(
        seen,
        inputs.map((c) => [0, c.commandId, c]),
      );
    } finally {
      await consumer.disconnect();
    }
  },
);
