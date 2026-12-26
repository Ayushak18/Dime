import { ticks, skipped } from "../metrics/registry.ts";
import { log, failure } from "../lib/logger.ts";
export function startSimulator(runTick: () => Promise<void>, intervalMs: number) {
  let running = false;

  const timer = setInterval(async () => {
    if (running) {
      skipped.inc();
      log.warn({ intervalMs }, "simulator.tick.skipped");
      return;
    }
    const start = performance.now();
    running = true;
    try {
      await runTick();
      ticks.observe({ result: "ok" }, (performance.now() - start) / 1000);
      log.debug({ durationMs: Math.round(performance.now() - start) }, "simulator.tick.completed");
    } catch (error) {
      ticks.observe({ result: "error" }, (performance.now() - start) / 1000);
      log.error(failure(error), "simulator.tick.failed");
    } finally {
      running = false;
    }
  }, intervalMs);

  return () => clearInterval(timer);
}
