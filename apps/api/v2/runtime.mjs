import { attachPriceFeed } from "../src/ws/price-feed.ts";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { topics } from "../../../packages/event-contracts/dist/index.js";
import { startWorker } from "../../../packages/execution-ledger/dist/index.js";
import { installSchema, startProjection } from "../../../packages/ledger-projection/dist/index.js";
import { openIntake, commands } from "../../../packages/command-intake/dist/index.js";

import { nextPrice } from "../src/services/price.ts";
import { metricsServer, startMetrics } from "../src/metrics/server.ts";
import { createV2 } from "./api.mjs";

export async function startSandbox({
  kafka,
  pool,
  snapshotDir,
  lineage,
  origin,
  port = 4100,
  host = "127.0.0.1",
  monitor = true,
}) {
  const cleanup = [];
  let closing = false,
    fault,
    timer,
    tick;
  async function close() {
    if (closing) return;
    closing = true;
    clearTimeout(timer);
    await tick;
    const failures = [];
    for (const stop of cleanup.reverse())
      try {
        await stop();
      } catch (error) {
        failures.push(error);
      }
    if (failures.length) throw new AggregateError(failures);
  }
  try {
    const admin = kafka.admin();
    await admin.connect();
    cleanup.push(() => admin.disconnect());
    const existing = await admin.listTopics();
    const missing = [topics.commands, topics.ledger].filter((topic) => !existing.includes(topic));
    if (missing.length === 1) throw new Error("Refusing partial V2 history");
    if (missing.length)
      await admin.createTopics({
        topics: missing.map((topic) => ({
          topic,
          numPartitions: 1,
          replicationFactor: 1,
          configEntries: [{ name: "retention.ms", value: "-1" }],
        })),
        waitForLeaders: true,
      });
    await installSchema(pool);
    const engine = await startWorker(kafka, 15000, { snapshotDir, lineage, checkpointEvery: 50000 });
    cleanup.push(() => engine.close());
    let feed;
    const notify = (userId, id) => feed?.notify(userId, id);
    const projection = await startProjection(kafka, pool, ({ prices, alerts }) => {
      if (prices.length)
        feed?.publish(
          prices.map((p) => ({
            symbol: p.symbol,
            price: p.priceCents / 100,
            updatedAt: new Date(p.quotedAt),
          })),
        );
      for (const alert of alerts) notify(alert.userId, alert.id);
    });
    cleanup.push(() => projection.close());
    const intake = await openIntake(kafka);
    cleanup.push(() => intake.close());
    const prices = new Map([
      ["AAPL", 22752],
      ["MSFT", 51114],
      ["GOOGL", 16832],
    ]);
    for (const row of (await pool.query("SELECT * FROM dime_v2.quotes")).rows)
      prices.set(row.symbol, row.price_cents);
    let commandLag = 0,
      projectionLag = 0;
    const healthy = () =>
      !closing && !fault && !engine.fault && !projection.fault && commandLag < 1000 && projectionLag < 2000;
    const metrics = () => ({
      ...engine.metrics(),
      heap_bytes: process.memoryUsage().heapUsed,
      rss_bytes: process.memoryUsage().rss,
      command_lag_offsets: commandLag,
      projection_lag_offsets: projectionLag,
      ready: Number(healthy()),
    });
    async function update() {
      const [cmd, led, state] = await Promise.all([
        admin.fetchTopicOffsets(topics.commands),
        admin.fetchTopicOffsets(topics.ledger),
        pool.query("SELECT next_offset FROM dime_v2.checkpoint"),
      ]);
      commandLag = Math.max(0, Number(BigInt(cmd[0].high) - BigInt(engine.metrics().lastOffset) - 1n));
      projectionLag = Math.max(0, Number(BigInt(led[0].high) - BigInt(state.rows[0].next_offset)));
      if (!healthy()) return;
      const quotedAt = new Date().toISOString();
      await Promise.all(
        [...prices].map(async ([symbol, current]) => {
          const priceCents = nextPrice(current, "normal");
          await intake.submit(commands.quote(randomUUID(), { symbol, priceCents, quotedAt }));
          prices.set(symbol, priceCents);
        }),
      );
    }
    function schedule() {
      if (closing) return;
      tick = update()
        .then(() => {
          if (!closing) timer = setTimeout(schedule, 3000);
        })
        .catch((error) => {
          fault = error;
          console.error("V2 tick paused", error.name);
        });
    }
    await update();
    timer = setTimeout(schedule, 3000);
    const { app, registry, refresh } = createV2({ pool, intake, origin, healthy, metrics, notify });
    let metricsPort;
    if (monitor && port === 0) {
      const exporter = metricsServer(registry, refresh);
      exporter.listen(0, "127.0.0.1");
      await once(exporter, "listening");
      metricsPort = exporter.address().port;
      cleanup.push(() => exporter.close());
    } else if (monitor) {
      const exporter = startMetrics(registry, 9412, refresh);
      cleanup.push(() => exporter?.close());
    }
    const server = app.listen(port, host);
    await once(server, "listening");
    cleanup.push(() => new Promise((resolve) => server.close(resolve)));
    feed = attachPriceFeed(server, "/api/v2/ws", origin);
    cleanup.push(() => feed.close());
    return {
      close,
      metrics,
      metricsPort,
      port: server.address().port,
      get fault() {
        return fault ?? engine.fault ?? projection.fault;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
