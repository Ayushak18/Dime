import { afterEach, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(), mget: vi.fn(), connect: vi.fn(), disconnect: vi.fn(),
  metadata: vi.fn(), describe: vi.fn(),
}));
vi.mock("../../src/lib/prisma.ts", () => ({ default: { $queryRaw: mocks.query } }));
vi.mock("../../src/lib/redis.ts", () => ({ redis: { mget: mocks.mget } }));
vi.mock("../../src/kafka/client.ts", () => ({
  topics: { orders: "orders", trades: "trades" },
  createKafka: () => ({ admin: () => ({
    connect: mocks.connect, disconnect: mocks.disconnect,
    fetchTopicMetadata: mocks.metadata, describeGroups: mocks.describe,
  }) }),
}));

async function fixture() {
  mocks.query.mockResolvedValue([1]);
  mocks.mget.mockResolvedValue(["1", "1"]);
  mocks.metadata.mockResolvedValue({
    topics: ["orders", "trades"].map(name => ({ name, partitions: [{ leader: 1 }] })),
  });
  mocks.describe.mockResolvedValue({
    groups: ["dime-trading-activity-v1", "dime-notifications-v1"].map(groupId =>
      ({ groupId, state: "Stable", members: [{}] })),
  });
  const router = (await import("../../src/routes/health.routes.ts")).default;
  return request(express().use(router));
}

afterEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useRealTimers();
});

it("keeps liveness independent and shares successful probes", async () => {
  const client = await fixture();
  await client.get("/health").expect(200, { status: "ok" });
  expect(mocks.query).not.toHaveBeenCalled();
  await client.get("/health/ready").expect(200);
  expect(mocks.connect).not.toHaveBeenCalled();
  await client.get("/health/services").expect("Cache-Control", "no-store").expect(200, {
    status: "ok", checks: { postgres: "up", redis: "up", kafka: "up", simulator: "up",
      publisher: "up", activity: "up", notifications: "up" },
  });
  expect(mocks.query).toHaveBeenCalledOnce();
  expect(mocks.mget).toHaveBeenCalledOnce();
  expect(mocks.disconnect).toHaveBeenCalledOnce();
});

it("reports missing publisher and consumers without blocking the API", async () => {
  const client = await fixture();
  mocks.mget.mockResolvedValue(["1", null]);
  mocks.describe.mockResolvedValue({ groups: [] });
  const result = await client.get("/health/services").expect(503);
  expect(result.body.checks).toMatchObject({ kafka: "up", publisher: "down",
    simulator: "up", activity: "down", notifications: "down" });
  await client.get("/health/ready").expect(200);
});

it("reports missing topic leaders even with stable consumer membership", async () => {
  const client = await fixture();
  mocks.metadata.mockResolvedValue({ topics: [{ name: "orders", partitions: [{ leader: -1 }] }] });
  expect((await client.get("/health/services").expect(503)).body.checks.kafka).toBe("down");
});

it("keeps dependency errors private and marks unobservable workers unknown", async () => {
  const client = await fixture();
  const error = new Error("secret");
  mocks.connect.mockRejectedValue(error);
  mocks.mget.mockRejectedValue(error);
  mocks.query.mockRejectedValue(error);
  await client.get("/health/services").expect(503, {
    status: "degraded", checks: { postgres: "down", redis: "down", kafka: "down",
      publisher: "unknown", simulator: "unknown", activity: "unknown", notifications: "unknown" },
  });
  expect(mocks.disconnect).toHaveBeenCalledOnce();
  await client.get("/health/ready").expect(503);
  await client.get("/health").expect(200);
});

it("bounds wait time, coalesces stalled probes and recovers on refresh", async () => {
  const { probe } = await import("../../src/services/health.ts");
  vi.useFakeTimers();
  let resolve!: (status: string) => void;
  const run = vi.fn(() => new Promise<string>(done => { resolve = done; }));
  const check = probe(run, "down");
  const first = check();
  expect(check()).toBe(first);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await first).toBe("down");
  await vi.advanceTimersByTimeAsync(1100);
  expect(check()).toBe(first);
  expect(run).toHaveBeenCalledOnce();
  resolve("late");
  await vi.advanceTimersByTimeAsync(1);
  run.mockResolvedValueOnce("up");
  expect(await check()).toBe("up");
  expect(run).toHaveBeenCalledTimes(2);
});
