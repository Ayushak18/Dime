import app from "./app.ts";
import { startSimulator } from "./schedulers/simulator.scheduler.ts";
import { tick } from "./services/simulator.service.ts";

const PORT = 4000;
const SIMULATOR_TICK_INTERVAL_MS = 3000;

app.listen(PORT, () => {
  console.log(`API server running on http://localhost:${PORT}`);

  startSimulator(tick, SIMULATOR_TICK_INTERVAL_MS);
});
