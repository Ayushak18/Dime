import "../src/lib/env.ts";
import { Pool } from "pg";
import kafkaJS from "kafkajs";
import { readFile } from "node:fs/promises";
import { startSandbox } from "./runtime.mjs";
if (process.env.NODE_ENV === "production" || !process.env.JWT_SECRET)
  throw new Error("V2 requires a local development JWT_SECRET");
const path = new URL("../.v2/", import.meta.url);
const password = (await readFile(new URL("password", path), "utf8")).trim();
const pool = new Pool({ host: "127.0.0.1", port: 15439, user: "postgres", database: "postgres", password });
const kafka = new kafkaJS.Kafka({
  clientId: "dime-v2-dev",
  brokers: ["127.0.0.1:19096"],
  logLevel: kafkaJS.logLevel.ERROR,
});
const sandbox = await startSandbox({
  pool,
  kafka,
  lineage: "sandbox-1",
  snapshotDir: new URL("snapshots", path).pathname,
  origin: process.env.WEB_ORIGIN ?? "http://localhost:3000",
});
console.log("V2 ready at http://localhost:3000");
async function stop() {
  try {
    await sandbox.close();
  } finally {
    await pool.end();
  }
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
