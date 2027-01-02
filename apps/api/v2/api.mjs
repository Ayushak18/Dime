import authRouter from "../src/routes/auth.routes.ts";
import watchlistRouter from "../src/routes/watchlist.routes.ts";
import { dashboardRoutes } from "./dashboard.mjs";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { createHash } from "node:crypto";
import { Gauge, Histogram, Registry } from "@prometheus-io/client";
import { requireAuth } from "../src/middleware/requireAuth.ts";
import {
  commands,
  AppendUnconfirmed,
  IntakeUnavailable,
} from "../../../packages/command-intake/dist/index.js";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function createV2({ pool, intake, origin, healthy, metrics, notify }) {
  const app = express();
  const registry = new Registry();
  const latency = new Histogram({
    name: "dime_v2_intake_seconds",
    help: "Validated submission to broker acknowledgement",
    registers: [registry],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 5],
  });
  const gauges = new Map();
  function refresh() {
    for (const [name, value] of Object.entries(metrics())) {
      if (!gauges.has(name))
        gauges.set(name, new Gauge({ name: "dime_v2_" + name, help: "V2 " + name, registers: [registry] }));
      gauges.get(name).set(Number(value));
    }
  }
  app.disable("x-powered-by");
  app.get("/api/v2/ready", (_req, res) => res.sendStatus(healthy() ? 200 : 503));
  app.use(cors({ origin, credentials: true }), express.json({ limit: "8kb" }), cookieParser());
  app.use("/api/v1", (req, res, next) => {
    if (req.method !== "GET" && req.get("origin") !== origin) return res.sendStatus(403);
    next();
  });
  app.use("/api/v1", authRouter);
  app.use("/api/v1/watchlist", watchlistRouter);
  app.use("/api/v2", requireAuth, (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (req.method !== "GET" && req.get("origin") !== origin) return res.sendStatus(403);
    if (!healthy()) return res.status(503).json({ message: "Trading paused" });
    next();
  });
  dashboardRoutes(app, pool, notify);
  const limits = new Map();
  let window = 0;
  async function submit(req, res, create) {
    const now = Math.floor(Date.now() / 1000);
    if (now !== window) {
      limits.clear();
      window = now;
    }
    const count = limits.get(req.userId) ?? 0;
    if (count >= 20) return res.set("Retry-After", "1").status(429).json({ message: "Please slow down" });
    limits.set(req.userId, count + 1);
    let prepared;
    try {
      prepared = create(req.get("Idempotency-Key"));
    } catch {
      return res.status(400).json({ message: "Check order details and idempotency key" });
    }
    const finish = latency.startTimer();
    try {
      const receipt = await intake.submit(prepared);
      res.status(202).json(receipt);
    } catch (error) {
      if (error instanceof AppendUnconfirmed)
        return res.status(503).json({
          commandId: error.commandId,
          status: "UNKNOWN",
          message: "Confirmation unavailable. Retry with the same key.",
        });
      if (error instanceof IntakeUnavailable)
        return res.status(503).json({ message: "Trading paused. Retry with the same key." });
      throw error;
    } finally {
      finish();
    }
  }
  app.post("/api/v2/sandbox", async (req, res) => {
    // One isolated paper balance per authenticated identity. No client-supplied funds.
    const creditId = createHash("sha256")
      .update("sandbox:" + req.userId)
      .digest("hex");
    await submit(req, res, () =>
      commands.credit(creditId, { userId: req.userId, creditId, amountCents: "10000000" }),
    );
  });
  app.post("/api/v2/orders", (req, res) =>
    submit(req, res, (key) => commands.place(req.userId, key, req.body)),
  );
  app.delete("/api/v2/orders/:id", (req, res) =>
    submit(req, res, (key) => commands.cancel(req.userId, key, req.params.id)),
  );
  app.get("/api/v2/commands/:id", async (req, res) => {
    if (!uuid.test(req.params.id)) return res.sendStatus(400);
    const result = await pool.query(
      'SELECT command_id AS "commandId", order_id AS "orderId", ledger_offset AS "ledgerOffset",status,reason FROM dime_v2.receipts WHERE command_id=$1 AND actor=$2',
      [req.params.id, req.userId],
    );
    if (!result.rowCount) return res.status(404).json({ message: "Receipt unavailable" });
    res.json(result.rows[0]);
  });
  app.get("/api/v2/account", async (req, res) => {
    const { rows } = await pool.query(
      `SELECT next_offset AS "nextOffset",
      (SELECT row_to_json(w) FROM (SELECT balance_cents::text,available_cents::text,reserved_cents::text FROM dime_v2.available_cash WHERE user_id=$1) w) AS wallet,
      (SELECT json_agg(p) FROM (SELECT symbol,quantity,available_shares,cost_basis_cents::text FROM dime_v2.available_positions WHERE user_id=$1 ORDER BY symbol) p) AS positions,
      (SELECT json_agg(o) FROM (SELECT order_id,symbol,side,terms,status,remaining,quantity FROM dime_v2.orders WHERE user_id=$1 ORDER BY (remaining>0) DESC,priority DESC LIMIT 100) o) AS orders,
      (SELECT json_agg(q ORDER BY symbol) FROM dime_v2.quotes q) AS quotes
      FROM dime_v2.checkpoint WHERE singleton`,
      [req.userId],
    );
    res.json(rows[0]);
  });
  app.use((error, _req, res, _next) =>
    res.status(error.status === 400 ? 400 : 503).json({ message: "Request unavailable" }),
  );
  return { app, registry, refresh };
}
