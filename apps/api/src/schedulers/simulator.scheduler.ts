export function startSimulator(runTick: () => Promise<void>, intervalMs: number) {
  let running = false;

  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runTick();
    } catch (error) {
      console.error("Simulator tick failed:", error);
    } finally {
      running = false;
    }
  }, intervalMs);

  return () => clearInterval(timer);
}
