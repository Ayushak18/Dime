import { expect, it, vi } from "vitest";
import { apiMetrics } from "../../src/metrics/registry.ts";
import { refreshDependencies } from "../../src/metrics/dependencies.ts";

const mocks = vi.hoisted(() => ({
  services: vi.fn(), lag: vi.fn(), pending: vi.fn(), failed: vi.fn(), disconnect: vi.fn(),
}));
vi.mock("../../src/services/health.ts", () => ({ services: mocks.services,
  probe: (fn: () => Promise<unknown>, fallback: unknown) => () => fn().catch(() => fallback),
}));
vi.mock("../../src/kafka/client.ts", () => ({
  createKafka: () => ({ admin: () => ({ connect: vi.fn(), disconnect: mocks.disconnect }) }),
}));
vi.mock("../../src/kafka/maintenance.ts", () => ({ consumerLag: mocks.lag }));
vi.mock("../../src/lib/prisma.ts", () => ({
  default: { outboxEvent: { count: mocks.pending }, failedDelivery: { count: mocks.failed } },
}));

it("drops stale lag, queue and unknown worker samples on dependency failures", async () => {
  mocks.services.mockResolvedValueOnce({ kafka: "up", activity: "up" })
    .mockResolvedValue({ kafka: "down", activity: "unknown" });
  mocks.lag.mockResolvedValueOnce([{ groupId: "activity", topic: "orders", partition: 0, lag: "4", state: "tracked" }])
    .mockRejectedValue(new Error("offline"));
  mocks.pending.mockResolvedValueOnce(3).mockRejectedValue(new Error("offline"));
  mocks.failed.mockResolvedValue(0);
  await refreshDependencies();
  const healthy = await apiMetrics.metrics();
  expect(healthy).toContain('dime_event_backlog{queue="outbox"} 3');
  expect(healthy).toContain('dime_kafka_consumer_lag{group="activity",topic="orders",partition="0",state="tracked"} 4');
  await refreshDependencies();
  const degraded = await apiMetrics.metrics();
  expect(degraded).toContain('dime_collector_up{collector="lag"} 0');
  expect(degraded).toContain('dime_collector_up{collector="backlog"} 0');
  expect(degraded).toContain('dime_dependency_up{component="kafka"} 0');
  expect(degraded).not.toContain('component="activity"');
  expect(degraded).not.toContain("dime_kafka_consumer_lag{");
  expect(degraded).not.toContain("dime_event_backlog{");
  expect(mocks.disconnect).toHaveBeenCalledTimes(2);
});
