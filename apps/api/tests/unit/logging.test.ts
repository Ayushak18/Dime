import { expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, fileOutput, log } from "../../src/lib/logger.ts";
import { requestError, requestLogging } from "../../src/middleware/request-logging.ts";

it("writes searchable redacted JSON to the service log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dime-logs-"));
  try {
    const file = fileOutput(dir, "api");
    const finished = once(file, "finish");
    createLogger("api", "info", file).info({
      requestId: "example", body: { password: "canary" }, token: "canary",
    }, "http.completed");
    file.end();
    await finished;
    const line = readFileSync(join(dir, "api.jsonl"), "utf8");
    expect(line).not.toContain("canary");
    expect(JSON.parse(line)).toMatchObject({ service: "api", requestId: "example", level: "info" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("emits JSON with service and level while suppressing secrets and raw errors", () => {
  const output: string[] = [];
  const logger = createLogger("publisher", "info", { write: line => output.push(line) });
  logger.debug("filtered");
  logger.error({
    password: "canary", accessToken: "canary", refreshToken: "canary",
    headers: { authorization: "canary" }, body: { email: "canary" },
    req: { cookie: "canary", body: "canary", headers: { cookie: "canary" } },
    eventId: "test-id", err: Object.assign(new Error("canary"), { code: "ECONNREFUSED" }),
  }, "outbox.send.failed");
  expect(output).toHaveLength(1);
  expect(output[0]).not.toContain("canary");
  expect(JSON.parse(output[0])).toMatchObject({
    level: "error", service: "publisher", eventId: "test-id",
    err: { errorType: "Error", errorCode: "ECONNREFUSED" },
  });
});

it("correlates responses with route templates and omits client input and exceptions", async () => {
  const app = express();
  app.use(requestLogging);
  app.use(express.json());
  const router = express.Router();
  router.post("/:id", (_req, res) => { res.sendStatus(201); });
  router.get("/fail", () => { throw new Error("canary"); });
  app.use("/test", router);
  app.use(requestError);
  const info = vi.spyOn(log, "info");
  const warn = vi.spyOn(log, "warn");
  const error = vi.spyOn(log, "error");
  try {
    const response = await request(app).post("/test/canary?token=canary")
      .set("Authorization", "Bearer canary").set("Cookie", "accessToken=canary")
      .set("X-Request-Id", "canary").send({ password: "canary" }).expect(201);
    const requestId = response.headers["x-request-id"];
    expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({
      requestId, method: "POST", status: 201, route: "/test/:id", durationMs: expect.any(Number),
    }), "http.completed");
    const bad = await request(app).post("/test/invalid").type("json").send("{canary").expect(400);
    expect(bad.headers["x-request-id"]).not.toBe(requestId);
    await request(app).get("/canary").expect(404);
    expect(warn).toHaveBeenCalledTimes(2);
    const failure = await request(app).get("/test/fail").expect(500);
    expect(failure.text).not.toContain("canary");
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ status: 500, errorType: "Error" }), "http.completed");
    expect(JSON.stringify([info.mock.calls, warn.mock.calls, error.mock.calls])).not.toContain("canary");
  } finally {
    vi.restoreAllMocks();
  }
});
