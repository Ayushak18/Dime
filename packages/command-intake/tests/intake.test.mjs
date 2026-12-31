import test from "node:test";
import assert from "node:assert/strict";
import { topics } from "@dime/event-contracts";
import { commands, openIntake, AppendUnconfirmed, IntakeUnavailable } from "../dist/index.js";

const body = { symbol: "AAPL", quantity: 3, side: "BUY", terms: { kind: "LIMIT", limitPriceCents: 100 } };
const topic = topics.commands;
const ack = [{ topicName: topic, partition: 0, errorCode: 0, baseOffset: "0" }];

function fake(send, partitions = 1) {
  const calls = [];
  const client = {
    admin: () => ({
      connect: async () => {},
      disconnect: async () => calls.push("admin closed"),
      listTopics: async () => [topic],
      fetchTopicMetadata: async () => ({
        topics: [
          {
            name: topic,
            partitions: Array.from({ length: partitions }, (_, partitionId) => ({ partitionId })),
          },
        ],
      }),
    }),
    producer: (options) => {
      assert.equal(options.idempotent, true);
      assert.equal(options.maxInFlightRequests, 1);
      assert.equal(options.allowAutoTopicCreation, false);
      return {
        connect: async () => calls.push("connected"),
        disconnect: async () => calls.push("closed"),
        send,
      };
    },
  };
  return { client, calls };
}

test("only trusted adapters assign identities, sources and order IDs", () => {
  for (const extra of [{ userId: "x" }, { orderId: "x" }, { source: "accounts" }, { quantity: 0 }])
    assert.throws(() => commands.place("u", "key", { ...body, ...extra }));
  assert.throws(() => commands.cancel("u", "", "order"));
  const order = commands.place("u", "key", body);
  assert.equal(order.payload.userId, "u");
  assert.ok(order.payload.orderId);
  assert.throws(() => {
    order.payload.terms.limitPriceCents = 1;
  });
  assert.equal(commands.cancel("u", "cancel", order.payload.orderId).source, "api");
  assert.equal(
    commands.credit("credit", { creditId: "c", userId: "u", amountCents: "100" }).source,
    "accounts",
  );
  assert.equal(
    commands.quote("quote", { symbol: "AAPL", priceCents: 1, quotedAt: order.receivedAt }).source,
    "simulator",
  );
});

test("refuse multiple partitions and release admin connection", async () => {
  const { client, calls } = fake(null, 3);
  await assert.rejects(openIntake(client), /exactly one/);
  assert.deepEqual(calls, ["admin closed"]);
});

test("reject invalid envelopes before sending and preserve retry identity", async () => {
  const sent = [];
  const { client } = fake(async (request) => {
    sent.push(request);
    return ack;
  });
  const intake = await openIntake(client);
  const order = commands.place("u", "key", body);
  await assert.rejects(intake.submit({ ...order, source: "accounts" }));
  await assert.rejects(intake.submit({ ...order, version: 2 }));
  await intake.submit(order);
  await intake.submit(order);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(sent[0], {
    topic,
    acks: -1,
    timeout: 5000,
    messages: [{ partition: 0, key: order.commandId, value: JSON.stringify(order) }],
  });
  await intake.close();
});

test("bound in-flight work, pause admission and drain before shutdown", async () => {
  const gate = Promise.withResolvers();
  const { client, calls } = fake(() => gate.promise);
  const intake = await openIntake(client, 1);
  const order = commands.place("u", "key", body);
  intake.pause();
  await assert.rejects(intake.submit(order), IntakeUnavailable);
  intake.resume();
  let acknowledged = false;
  const result = intake.submit(order).then((value) => {
    acknowledged = true;
    return value;
  });
  await assert.rejects(intake.submit(order), IntakeUnavailable);
  const closed = intake.close();
  assert.equal(acknowledged, false);
  assert.ok(!calls.includes("closed"));
  gate.resolve(ack);
  assert.deepEqual(await result, { status: "PENDING", commandId: order.commandId });
  await closed;
  await assert.rejects(intake.submit(order), IntakeUnavailable);
  assert.equal(calls.at(-1), "closed");
});

test("ambiguous failure halts the writer and distinguishes unsent commands", async () => {
  const gate = Promise.withResolvers();
  const { client } = fake(() => gate.promise);
  const intake = await openIntake(client);
  const order = commands.place("u", "key", body);
  const first = intake.submit(order);
  await Promise.resolve();
  const next = intake.submit(commands.cancel("u", "cancel", order.payload.orderId));
  gate.reject(new Error("timeout"));
  await assert.rejects(first, (e) => e instanceof AppendUnconfirmed && e.commandId === order.commandId);
  await assert.rejects(next, IntakeUnavailable);
  intake.resume();
  await assert.rejects(intake.submit(order), IntakeUnavailable);
  await intake.close();
});

test("broker response without a usable offset cannot yield a receipt", async () => {
  const { client } = fake(async () => [{ ...ack[0], baseOffset: "-1" }]);
  const intake = await openIntake(client);
  await assert.rejects(intake.submit(commands.place("u", "key", body)), AppendUnconfirmed);
  await intake.close();
});
