import express from "express";
import request from "supertest";
import { afterEach, expect, it, vi } from "vitest";
import { requestLogging } from "../../src/middleware/request-logging.ts";
import { apiMetrics, consumerMetrics, deliveries, publisherMetrics, simulatorMetrics } from "../../src/metrics/registry.ts";
import { metricsServer } from "../../src/metrics/server.ts";

afterEach(() => {
  for (const registry of [apiMetrics, consumerMetrics, publisherMetrics, simulatorMetrics])
    registry.resetMetrics();
});

it("groups HTTP observations by template without including credentials or IDs", async () => {
  const app = express();
  app.use(requestLogging);
  app.get("/orders/:id", (_req, res) => res.sendStatus(200));
  for (const id of ["canary-one", "canary-two"]) {
    await request(app).get("/orders/" + id + "?token=canary").set("Cookie", "accessToken=canary").expect(200);
  }
  await request(app).get("/canary").expect(404);
  await request(app).get("/metrics").expect(404);
  const metrics = request(metricsServer(apiMetrics));
  const { text } = await metrics.get("/metrics").expect(200).expect("Content-Type", /text\/plain/);
  expect(text).not.toContain("canary");
  expect(text).toContain('dime_http_requests_total{method="GET",route="/orders/:id",status="200"} 2');
  expect(text).toContain('dime_http_request_duration_seconds_count{method="GET",route="/orders/:id"} 2');
  expect(text).toContain('route="unmatched",status="404"} 2');
  await metrics.post("/metrics").expect(404);
  await metrics.get("/api/v1/health").expect(404);
});

it("isolates service registries and handles a failed collection without disclosing details", async () => {
  deliveries.inc({ result: "retry" });
  const collect = vi.fn().mockRejectedValueOnce(new Error("canary")).mockResolvedValue(undefined);
  const metrics = request(metricsServer(consumerMetrics, collect));
  const failed = await metrics.get("/metrics").expect(503);
  expect(failed.text).not.toContain("canary");
  const result = await metrics.get("/metrics").expect(200);
  expect(result.text).toContain('dime_consumer_attempts_total{result="retry"} 1');
  expect(result.text).not.toContain("dime_http");
  expect(await apiMetrics.metrics()).not.toContain("dime_consumer");
});
