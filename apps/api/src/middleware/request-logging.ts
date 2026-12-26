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
    log[level]({
      requestId, method: req.method, status,
      route: typeof path === "string" ? (req.baseUrl + path).replace(/\/$/, "") : "unmatched",
      durationMs: Math.round((performance.now() - start) * 100) / 100,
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
