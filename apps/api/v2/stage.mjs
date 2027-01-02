import { Pool } from "pg";
import kafkaJS from "kafkajs";
import { startSandbox } from "./runtime.mjs";
import prisma from "../src/lib/prisma.ts";

const { WEB_ORIGIN, DATABASE_URL, PROJECTION_URL, JWT_SECRET } = process.env;
if (process.env.NODE_ENV !== "production" || WEB_ORIGIN !== "https://localhost:18443" ||
    !DATABASE_URL || !PROJECTION_URL || DATABASE_URL === PROJECTION_URL || !JWT_SECRET || JWT_SECRET.length < 32)
  throw new Error("Missing or invalid private staging configuration");

const pool = new Pool({ connectionString: PROJECTION_URL });
const kafka = new kafkaJS.Kafka({ clientId: "dime-stage", brokers: ["kafka:29092"] });
const runtime = await startSandbox({
  kafka, pool, snapshotDir: "/snapshots", lineage: "dell-stage-1",
  origin: WEB_ORIGIN, host: "0.0.0.0", monitor: false,
});
console.log("Private V2 staging ready");
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    await runtime.close();
  } finally {
    await Promise.all([pool.end(), prisma.$disconnect()]);
  }
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
