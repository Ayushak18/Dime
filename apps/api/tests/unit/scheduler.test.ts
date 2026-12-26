import { log as logger } from "../../src/lib/logger.ts";
import { afterEach, expect, it, vi } from "vitest";
import { startSimulator } from "../../src/schedulers/simulator.scheduler.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("skips busy intervals without queuing them and resumes on the next interval", async () => {
  vi.useFakeTimers();
  const tick = vi.fn(() => new Promise<void>(resolve => setTimeout(resolve, 10000)));
  const stop = startSimulator(tick, 3000);
  await vi.advanceTimersByTimeAsync(14000);
  expect(tick).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(tick).toHaveBeenCalledTimes(2);
  stop();
  await vi.advanceTimersByTimeAsync(15000);
  expect(tick).toHaveBeenCalledTimes(2);
});

it("releases the lock after a rejected tick", async () => {
  vi.useFakeTimers();
  const error = new Error("read failed");
  const log = vi.spyOn(logger, "error").mockImplementation(() => {});
  const tick = vi.fn(async () => {}).mockRejectedValueOnce(error);
  const stop = startSimulator(tick, 3000);
  await vi.advanceTimersByTimeAsync(6000);
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ errorType: "Error" }), "simulator.tick.failed");
  expect(tick).toHaveBeenCalledTimes(2);
  stop();
});
