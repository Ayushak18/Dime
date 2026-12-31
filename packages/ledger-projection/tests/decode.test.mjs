import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { commands } from "@dime/command-intake";
import { decode, projectBatch } from "../dist/project.js";

const payload = { creditId: "credit", userId: "user", amountCents: "1" };
const command = commands.credit("key", payload);
const record = {
  version: 1,
  command,
  commandOffset: "12",
  decidedAt: new Date().toISOString(),
  events: [{ type: "WalletCredited", payload, eventId: randomUUID() }],
};
const msg = {
  key: Buffer.from(command.commandId),
  offset: "9007199254740994",
  value: Buffer.from(JSON.stringify(record)),
};

test("preserves 64-bit ledger offsets and fingerprints original bytes", () => {
  assert.equal(decode(msg).offset, msg.offset);
  assert.equal(decode(msg).digest, decode(msg).digest);
  assert.notEqual(
    decode(msg).digest,
    decode({ ...msg, value: Buffer.from(JSON.stringify(record) + " ") }).digest,
  );
});
test("invalid metadata, UTF-8 and tombstones are rejected before SQL", async () => {
  for (const change of [
    { key: null },
    { offset: "-1" },
    { offset: "1.5" },
    { value: null },
    { value: Buffer.from([0xff]) },
  ]) {
    await assert.rejects(projectBatch({}, "cluster", [msg, { ...msg, ...change }]), /ledger|encoded/i);
  }
});
test("invalid credit decisions cannot reach SQL", () => {
  assert.throws(() => decode({ ...msg, value: Buffer.from(JSON.stringify({ ...record, events: [] })) }));
});
