import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile, rename, mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { serialize, deserialize } from "node:v8";
import type { Kafka } from "kafkajs";
import { topics, ledgerRecord } from "@dime/event-contracts";
import { OrderBooks } from "@dime/trading-domain";
import { emptyState, replay, type State } from "./state.js";

const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
export async function saveSnapshot(dir: string, source: string, state: State) {
  const data = serialize({ version: 1, source, state });
  const digest = hash(data);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = state.ledger.toString().padStart(20, "0") + "-" + digest + "-" + hash(Buffer.from(source));
  const temp = join(dir, randomUUID() + ".tmp");
  await writeFile(temp, data, { mode: 0o600, flush: true });
  await rename(temp, join(dir, name + ".snapshot"));
  // Only prune files belonging to this ledger. Leave legacy and foreign files intact.
  const suffix = "-" + hash(Buffer.from(source)) + ".snapshot";
  const own = (await readdir(dir)).filter(
    (n) => /^\d{20}-[a-f0-9]{64}-[a-f0-9]{64}\.snapshot$/.test(n) && n.endsWith(suffix),
  );
  for (const old of own.sort().reverse().slice(3)) await unlink(join(dir, old));
}
export async function loadSnapshot(dir: string, source: string, target: bigint) {
  const names = await readdir(dir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names.sort().reverse()) {
    if (!/^\d{20}-[a-f0-9]{64}(?:-[a-f0-9]{64})?\.snapshot$/.test(name)) continue;
    if (name.length > 94 && !name.endsWith("-" + hash(Buffer.from(source)) + ".snapshot")) continue;
    const data = await readFile(join(dir, name));
    if (hash(data) !== name.slice(21, 85)) continue;
    try {
      const image = deserialize(data);
      if (image.version !== 1 || image.source !== source || image.state.last > target) continue;
      new OrderBooks(image.state.book);
      return image.state as State;
    } catch {
      continue;
    }
  }
  return emptyState();
}

export async function recover(
  kafka: Kafka,
  source: string,
  target: bigint,
  low: bigint,
  high: bigint,
  dir?: string,
) {
  const state = dir ? await loadSnapshot(dir, source, target) : emptyState();
  if (state.ledger + 1n < low || state.ledger >= high) throw new Error("Missing ledger history");
  if (state.last === target) return state;
  const reader = kafka.consumer({
    sessionTimeout: 10_000,
    heartbeatInterval: 2_500,
    groupId: "dime.recover." + randomUUID(),
    readUncommitted: false,
    allowAutoTopicCreation: false,
  });
  const done = Promise.withResolvers<void>();
  let stopped = false;
  reader.on(reader.events.CRASH, (e) => done.reject(e.payload.error));
  await reader.connect();
  try {
    await reader.subscribe({ topic: topics.ledger, fromBeginning: true });
    await reader.run({
      autoCommit: false,
      eachBatchAutoResolve: false,
      eachBatch: async ({ batch, resolveOffset, heartbeat, isStale }) => {
        try {
          for (const m of batch.messages) {
            if (stopped || isStale()) return;
            if (BigInt(m.offset) > state.ledger) {
              if (!m.value || BigInt(m.offset) >= high) throw new Error("Invalid recovery boundary");
              const r = ledgerRecord.parse(
                JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(m.value)),
              );
              if (m.key?.toString() !== r.command.commandId || BigInt(r.commandOffset) > target)
                throw new Error("Recovery mismatch");
              replay(state, r, BigInt(m.offset));
            }
            resolveOffset(m.offset);
            if (state.last === target) {
              stopped = true;
              done.resolve();
              return;
            }
          }
          await heartbeat();
        } catch (error) {
          stopped = true;
          done.reject(error);
        }
      },
    });
    if (state.ledger >= 0n)
      reader.seek({ topic: topics.ledger, partition: 0, offset: String(state.ledger + 1n) });
    const timer = setTimeout(() => done.reject(new Error("Incomplete ledger replay")), 120000);
    try {
      await done.promise;
    } finally {
      clearTimeout(timer);
    }
    return state;
  } finally {
    stopped = true;
    await reader.disconnect();
  }
}
