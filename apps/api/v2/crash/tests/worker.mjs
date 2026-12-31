import pg from "pg";
import kafkaJS from "kafkajs";
import { startSandbox } from "../../runtime.mjs";

if (!process.send || !process.env.PGPASSWORD) throw new Error("Only run inside the crash fixture");
const sandbox = await startSandbox({
  pool: new pg.Pool({
    host: "127.0.0.1",
    port: 15438,
    user: "postgres",
    database: "postgres",
    password: process.env.PGPASSWORD,
  }),
  kafka: new kafkaJS.Kafka({
    clientId: "crash-fixture",
    brokers: ["127.0.0.1:19095"],
    logLevel: kafkaJS.logLevel.ERROR,
  }),
  port: 0,
  snapshotDir: process.argv[2],
  lineage: "crash-fixture",
  origin: "http://localhost:3000",
  monitor: false,
});
process.send(sandbox.port);
process.once("message", async () => {
  await sandbox.close();
  process.exit(0);
});
if (process.env.DIME_SAMPLE === "1") {
  setInterval(() => process.send(sandbox.metrics()), 5000).unref();
}
