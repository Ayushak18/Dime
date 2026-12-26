import { requests, latency } from "../metrics/registry.ts";
import { randomUUID } from "node:crypto";
import type { RequestHandler, ErrorRequestHandler } from "express";
import { failure, log } from "../lib/logger.ts";

export const requestLogging: RequestHandler = (req, res, next) => {
  const start = performance.now();
  const requestId = randomUUID();
  res.set("X-Request-Id", requestId);
  // 'close' fires for both normal responses and interrupted connections.
  res.once("close", () => {
    const completed = res.writableFinished;
    const status = completed ? res.statusCode : 499;
    const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
    const path = req.route?.path;
    const route = typeof path === "string" ? (req.baseUrl + path).replace(/\/$/, "") : "unmatched";
    const method = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"].includes(req.method)
      ? req.method : "OTHER";
    const duration = performance.now() - start;
    requests.inc({ method, route, status: String(status) });
    latency.observe({ method, route }, duration / 1000);
    log[level]({
      requestId, method: req.method, status,
      route,
      durationMs: Math.round(duration * 100) / 100,
      orderId: res.locals.orderId, replay: res.locals.replay,
      ...res.locals.failure,
    }, completed ? "http.completed" : "http.aborted");
  });
  next();
};

// Avoid Express's default development stack trace and raw parser errors.
export const requestError: ErrorRequestHandler = (error, _req, res, next) => {
  res.locals.failure = failure(error);
  if (res.headersSent) return next(new Error("Response interrupted"));
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
    ? error.status : 500;
  res.status(status).json({ status: "error", message: status < 500 ? "Invalid request" : "Internal server error" });
};
