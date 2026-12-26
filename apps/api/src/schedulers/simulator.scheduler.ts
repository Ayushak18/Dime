import { log, failure } from "../lib/logger.ts";
export function startSimulator(runTick: () => Promise<void>, intervalMs: number) {
  let running = false;

  const timer = setInterval(async () => {
    if (running) {
      log.warn({ intervalMs }, "simulator.tick.skipped");
      return;
    }
    const start = performance.now();
    running = true;
    try {
      await runTick();
      log.debug({ durationMs: Math.round(performance.now() - start) }, "simulator.tick.completed");
    } catch (error) {
      log.error(failure(error), "simulator.tick.failed");
    } finally {
      running = false;
    }
  }, intervalMs);

  return () => clearInterval(timer);
}
