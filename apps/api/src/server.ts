import { createServer } from "node:http";
import app from "./app.ts";
import { startSimulator } from "./schedulers/simulator.scheduler.ts";
import { tick } from "./services/simulator.service.ts";
import { attachPriceFeed } from "./ws/price-feed.ts";

const PORT = 4000;
const SIMULATOR_TICK_INTERVAL_MS = 3000;

const server = createServer(app);
const feed = attachPriceFeed(server);

server.listen(PORT, () => {
  console.log(`API server running on http://localhost:${PORT}`);

  startSimulator(async () => {
    feed.publish(await tick());
  }, SIMULATOR_TICK_INTERVAL_MS);
});
