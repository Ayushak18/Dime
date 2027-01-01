import { parentPort, workerData } from "node:worker_threads";
import { saveSnapshot } from "./recovery.js";
import type { State } from "./state.js";
import type { Header, Part } from "./checkpoint.js";

const port = parentPort!;
const { dir, source, ...header } = workerData as Header;
const state: State = {
  ...header,
  keys: new Map(),
  receipts: new Map(),
  orders: new Set(),
  legacy: new Set(),
};
port.on("message", async (part: Part) => {
  switch (part.type) {
    case "receipts":
      for (const [id, row] of part.rows) state.receipts.set(id, row);
      break;
    case "keys":
      for (const id of part.rows) {
        const row = state.receipts.get(id);
        if (!row) throw Error("Missing checkpoint receipt");
        state.keys.set(row.scope, row);
      }
      break;
    case "finish":
      await saveSnapshot(dir, source, state);
      break;
    default:
      for (const id of part.rows) state[part.type].add(id);
  }
  port.postMessage("ok");
});
