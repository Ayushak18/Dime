import { Worker } from "node:worker_threads";

import type { Identity, State } from "./state.js";

export type Header = Pick<State, "book" | "quotes" | "last" | "ledger"> & { dir: string; source: string };
export type Part =
  | { type: "receipts"; rows: [string, Identity][] }
  | { type: "keys" | "orders" | "legacy"; rows: string[] }
  | { type: "finish" };

// These indexes only grow. A replay of an existing command preserves its identity.
// Capture every length before yielding so later commits cannot enter this image.
function* chunks<T>(items: Iterable<T>, count: number) {
  const iter = items[Symbol.iterator]();
  while (count > 0) {
    const rows: T[] = [];
    const size = Math.min(count, 512);
    for (let i = 0; i < size; i++) {
      const item = iter.next();
      if (item.done) throw Error("Checkpoint index changed");
      rows.push(item.value);
    }
    count -= size;
    yield rows;
  }
}

export async function writeCheckpoint(dir: string, source: string, state: State) {
  const { book, quotes, last, ledger, receipts, keys, legacy, orders } = state;
  const header: Header = { dir, source, book, quotes, last, ledger };
  const receiptParts = chunks(receipts, receipts.size);
  const keyParts = chunks(keys.values(), keys.size);
  const orderParts = chunks(orders, orders.size);
  const legacyParts = chunks(legacy, legacy.size);
  const worker = new Worker(new URL("./checkpoint-worker.js", import.meta.url), {
    workerData: header,
    execArgv: [],
    env: {},
  });
  // Acknowledge one chunk at a time to bound queued copies and yield to trading.
  let ack: PromiseWithResolvers<void> | undefined;
  let failure: Error | undefined;
  function fail(error: Error) {
    failure ??= error;
    ack?.reject(failure);
  }
  worker.on("error", (error) => fail(error as Error));
  worker.on("exit", () => fail(new Error("Checkpoint worker exited early")));
  worker.on("message", () => ack?.resolve());
  async function send(part: Part) {
    if (failure) throw failure;
    ack = Promise.withResolvers<void>();
    worker.postMessage(part);
    await ack.promise;
    ack = undefined;
  }
  try {
    for (const rows of receiptParts) await send({ type: "receipts", rows });
    for (const rows of keyParts) await send({ type: "keys", rows: rows.map((row) => row.commandId) });
    for (const rows of orderParts) await send({ type: "orders", rows });
    for (const rows of legacyParts) await send({ type: "legacy", rows });
    await send({ type: "finish" });
  } finally {
    await worker.terminate();
  }
}
