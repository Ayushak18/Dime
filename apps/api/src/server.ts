import app from "./app.ts"
import { tick } from "./services/simulator.service.ts";

const PORT = 4000;
const SIMULATOR_TICK_INTERVAL_MS = 3000;

app.listen(PORT, () => {
  console.log(`API server running on http://localhost:${PORT}`);

  setInterval(() => {
    tick().catch((error) => console.error("Simulator tick failed:", error));
  }, SIMULATOR_TICK_INTERVAL_MS);
});
