import { createServer } from "node:http";
import app from "./app.ts";
import prisma from "./lib/prisma.ts";
import { redis } from "./lib/redis.ts";
import { subscribePrices } from "./services/price-bus.ts";
import { attachPriceFeed } from "./ws/price-feed.ts";

const port = Number(process.env.PORT ?? 4000);
const server = createServer(app);
const feed = attachPriceFeed(server);

await redis.connect();
const subscriber = await subscribePrices(feed);
server.listen(port, () => console.log(`API server running on http://localhost:${port}`));

function shutdown() {
  subscriber.disconnect();
  feed.close();
  server.close(async () => {
    redis.disconnect();
    await prisma.$disconnect();
  });
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
