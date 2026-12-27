import { log as logger } from "../src/lib/logger.ts";
import { deliver, groups, replay } from "../src/kafka/recovery.ts";
import { cleanOutbox } from "../src/kafka/maintenance.ts";
import { tradingEventV1 } from "../src/kafka/trading.events.ts";
import { consumeActivity, saveActivity } from "../src/kafka/activity.ts";
import { publishNext } from "../src/kafka/outbox.ts";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { execFileSync } from "node:child_process";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import type { Redis } from "ioredis";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

let cache: StartedTestContainer;
let redis: Redis;
let db: StartedPostgreSqlContainer;
let prisma: typeof import("../src/lib/prisma.ts").default;
let app: typeof import("../src/app.ts").default;
let simulator: typeof import("../src/services/simulator.service.ts");

beforeAll(async () => {
  db = await new PostgreSqlContainer("postgres:16").withDatabase("dime_test").start();
  cache = await new GenericContainer("redis:7-alpine").withExposedPorts(6379).start();
  vi.stubEnv("REDIS_URL", `redis://${cache.getHost()}:${cache.getMappedPort(6379)}`);
  redis = (await import("../src/lib/redis.ts")).redis;
  await redis.connect();
  vi.stubEnv("DATABASE_URL", db.getConnectionUri());
  vi.stubEnv("WEB_ORIGIN", "http://localhost:3000");
  execFileSync(process.execPath, [
    "node_modules/prisma/build/index.js", "migrate", "deploy", "--config", "prisma7.config.ts",
  ]);
  // Import only after configuring the URL because Prisma captures it on first load.
  prisma = (await import("../src/lib/prisma.ts")).default;
  const [connection] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  expect(connection.name).toBe("dime_test");
  app = (await import("../src/app.ts")).default;
  simulator = await import("../src/services/simulator.service.ts");
}, 120_000);

afterAll(async () => {
  try {
    await prisma?.$disconnect();
  } finally {
    vi.unstubAllEnvs();
    redis?.disconnect();
    await Promise.all([db?.stop(), cache?.stop()]);
  }
}, 30_000);

beforeEach(async () => {
  await prisma.failedDelivery.deleteMany();
  await prisma.tradingActivity.deleteMany();
  await prisma.rejectedTradingEvent.deleteMany();
  await prisma.outboxEvent.deleteMany();
  await prisma.user.deleteMany();
  await prisma.stock.deleteMany();
  await simulator.setMode("normal");
});

const api = "/api/v1";
const auth = api + "/auth";
const modeUrl = api + "/simulator/mode";

it("rejects cross-origin writes and keeps production simulator controls private", async () => {
  const { client } = await login();
  try {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("WEB_ORIGIN", "https://dime.example");
    await client.post(auth + "/logout").expect(403);
    await client.post(auth + "/logout").set("Origin", "https://other.example").expect(403);
    await client.post(modeUrl).set("Origin", "https://dime.example").send({ mode: "crash" }).expect(403);
    expect(await simulator.getMode()).toBe("normal");
    await client.post(auth + "/logout").set("Origin", "https://dime.example").expect(200);
  } finally {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("WEB_ORIGIN", "http://localhost:3000");
  }
});
const credentials = { email: "user@example.test", password: "test-password" };

it("reports health", async () => {
  await request(app).get(api + "/health").expect(200, { status: "ok" });
});

it("checks live PostgreSQL and Redis without requiring Kafka for readiness", async () => {
  await request(app).get(api + "/health/ready").expect(200, {
    status: "ok", checks: { postgres: "up", redis: "up" },
  });
});

it("lists stocks in dollars and handles an empty market", async () => {
  await request(app).get(api + "/stocks").expect(200, { status: "ok", data: [] });
  await prisma.stock.create({ data: { name: "Example", symbol: "EX", priceCents: 1234 } });
  await request(app).get(api + "/stocks").expect(200, {
    status: "ok", data: [{ name: "Example", symbol: "EX", price: 12.34 }],
  });
});

async function login() {
  const client = request.agent(app);
  const signup = await client.post(auth + "/signup").send(credentials).expect(201);
  const response = await client.post(auth + "/login").send(credentials).expect(200);
  expect(response.body.data).toEqual(signup.body.data);
  return { client, response };
}

function refreshCookie(response: request.Response) {
  const cookies = response.get("Set-Cookie") ?? [];
  const cookie = cookies.find(value => value.startsWith("refreshToken="));
  if (!cookie) throw new Error("Missing refresh cookie");
  return cookie.split(";")[0];
}

it("rejects missing credentials and unknown accounts", async () => {
  await request(app).post(auth + "/signup").send({}).expect(400);
  await request(app).post(auth + "/login").send({}).expect(400);
  await request(app).post(auth + "/login").send(credentials).expect(401);
});

it("returns only public signup fields and rejects duplicate signup and wrong passwords", async () => {
  const result = await request(app).post(auth + "/signup").send(credentials).expect(201);
  expect(result.body.data).toEqual({ id: expect.any(String), email: credentials.email });
  await request(app).post(auth + "/signup").send(credentials).expect(409);
  await request(app).post(auth + "/login").send({ ...credentials, password: "wrong" }).expect(401);
});

it("sets HttpOnly cookies and identifies the signed-in user", async () => {
  const { client, response } = await login();
  expect(response.get("Set-Cookie")).toEqual(expect.arrayContaining([
    expect.stringMatching(/^accessToken=.+; Path=\/;.*HttpOnly/),
    expect.stringMatching(/^refreshToken=.+; Path=\/api\/v1\/auth;.*HttpOnly/),
  ]));
  await client.get(auth + "/me").expect(200, response.body);
});

it("rejects missing and malformed cookies", async () => {
  await request(app).get(auth + "/me").expect(401);
  await request(app).get(auth + "/me").set("Cookie", "accessToken=invalid").expect(401);
  await request(app).post(auth + "/refresh").expect(401);
  await request(app).post(auth + "/refresh").set("Cookie", "refreshToken=invalid").expect(401);
});

it("rejects a correctly signed but expired access token", async () => {
  const token = jwt.sign({ userId: "test-user" }, process.env.JWT_SECRET!, { expiresIn: -1 });
  await request(app).get(auth + "/me").set("Cookie", "accessToken=" + token).expect(401);
});

it("rotates the refresh cookie and rejects reuse of the previous token", async () => {
  const { client, response } = await login();
  const original = refreshCookie(response);
  const renewed = await client.post(auth + "/refresh").expect(200);
  expect(refreshCookie(renewed)).not.toBe(original);
  await request(app).post(auth + "/refresh").set("Cookie", original).expect(401);
  await client.post(auth + "/refresh").expect(200);
  expect(await prisma.refreshToken.count()).toBe(1);
});

it("rejects expired refresh tokens", async () => {
  const { client } = await login();
  await prisma.refreshToken.updateMany({ data: { expiresAt: new Date(0) } });
  await client.post(auth + "/refresh").expect(401);
});

it("clears cookies and revokes the refresh token on logout", async () => {
  const { client, response } = await login();
  await client.post(auth + "/logout").expect(200);
  await client.get(auth + "/me").expect(401);
  await request(app).post(auth + "/refresh").set("Cookie", refreshCookie(response)).expect(401);
  await client.post(auth + "/logout").expect(200);
});

it("allows public mode reads but requires login for updates", async () => {
  await request(app).post(modeUrl).send({ mode: "crash" }).expect(401);
  await request(app).get(modeUrl).expect(200, { status: "ok", data: { mode: "normal" } });
});

it("switches modes and keeps the last valid mode on invalid input", async () => {
  const { client } = await login();
  for (const mode of ["high-volatility", "crash", "normal"]) {
    const expected = { status: "ok", data: { mode } };
    await client.post(modeUrl).send({ mode }).expect(200, expected);
    await client.post(modeUrl).send({ mode: "invalid" }).expect(400);
    await client.get(modeUrl).expect(200, expected);
  }
});

it("persists the result of a crash tick for every stock", async () => {
  await prisma.stock.createMany({ data: [
    { symbol: "A", name: "Alpha", priceCents: 10000 },
    { symbol: "B", name: "Beta", priceCents: 20000 },
  ] });
  await simulator.setMode("crash");
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  try {
    await simulator.tick();
  } finally {
    random.mockRestore();
  }
  const stocks = await prisma.stock.findMany({ orderBy: { symbol: "asc" } });
  expect(stocks.map(stock => stock.priceCents)).toEqual([9950, 19900]);
});

it("keeps a rejected stock at its previous price while persisting other updates", async () => {
  await prisma.stock.createMany({ data: [
    { symbol: "A", name: "Alpha", priceCents: 10000 },
    { symbol: "B", name: "Beta", priceCents: 20000 },
  ] });
  // Reject changes to A only in this disposable test database.
  await prisma.$executeRaw`ALTER TABLE "Stock" ADD CONSTRAINT freeze_a CHECK ("symbol" <> 'A' OR "priceCents" = 10000)`;
  const log = vi.spyOn(logger, "error").mockImplementation(() => {});
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  try {
    await simulator.setMode("crash");
    const quotes = await simulator.tick();
    expect(quotes).toEqual([{ symbol: "B", price: 199, updatedAt: expect.any(Date) }]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ symbol: "A" }), "simulator.price.failed");
    const stocks = await prisma.stock.findMany({ orderBy: { symbol: "asc" } });
    expect(stocks.map(stock => stock.priceCents)).toEqual([10000, 19900]);
  } finally {
    random.mockRestore();
    log.mockRestore();
    await prisma.$executeRaw`ALTER TABLE "Stock" DROP CONSTRAINT freeze_a`;
  }
});

async function startFeed() {
  const { attachPriceFeed } = await import("../src/ws/price-feed.ts");
  const server = createServer(app);
  const feed = attachPriceFeed(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return {
    url: `ws://127.0.0.1:${address.port}/api/v1/ws`,
    feed,
    publish: feed.publish,
    close() {
      feed.close();
      server.close();
    },
  };
}

async function readMessage(socket: WebSocket) {
  const [data] = await once(socket, "message", { signal: AbortSignal.timeout(2000) });
  return JSON.parse(data.toString());
}

it("rejects missing or invalid login cookies and unexpected browser origins", async () => {
  const feed = await startFeed();
  try {
    for (const [cookie, origin, status] of [
      ["", "http://localhost:3000", 401],
      ["accessToken=bad", "http://localhost:3000", 401],
      ["", "https://untrusted.example", 403],
    ] as const) {
      const socket = new WebSocket(feed.url, { headers: { cookie, origin } });
      const [error] = await once(socket, "error");
      expect(error.message).toContain(String(status));
    }
  } finally {
    feed.close();
  }
});

it("streams saved prices to each subscriber and honors unsubscribe on a live connection", async () => {
  const { response } = await login();
  const cookie = response.get("Set-Cookie")?.find(c => c.startsWith("accessToken="))?.split(";")[0];
  if (!cookie) throw new Error("Missing login cookie");
  await prisma.stock.createMany({ data: [
    { symbol: "AAPL", name: "Apple", priceCents: 10000 },
    { symbol: "MSFT", name: "Microsoft", priceCents: 20000 },
  ] });
  const feed = await startFeed();
  const connect = () => new WebSocket(feed.url, { headers: { cookie, origin: "http://localhost:3000" } });
  const first = connect();
  const second = connect();
  try {
    await Promise.all([once(first, "open"), once(second, "open")]);
    first.send("invalid");
    expect(await readMessage(first)).toMatchObject({ type: "error" });
    first.send(JSON.stringify({ type: "subscribe", symbols: ["AAPL", "AAPL"] }));
    second.send(JSON.stringify({ type: "subscribe", symbols: ["MSFT"] }));
    expect(await Promise.all([readMessage(first), readMessage(second)])).toEqual([
      { type: "subscriptions", symbols: ["AAPL"] },
      { type: "subscriptions", symbols: ["MSFT"] },
    ]);

    const quotes = await simulator.tick();
    feed.publish(quotes);
    const messages = await Promise.all([readMessage(first), readMessage(second)]);
    for (const [index, symbol] of ["AAPL", "MSFT"].entries()) {
      const row = await prisma.stock.findUniqueOrThrow({ where: { symbol } });
      expect(messages[index]).toEqual({
        type: "prices", data: [{ symbol, price: row.priceCents / 100, updatedAt: row.updatedAt.toISOString() }],
      });
    }

    first.send(JSON.stringify({ type: "unsubscribe", symbols: ["AAPL"] }));
    expect(await readMessage(first)).toEqual({ type: "subscriptions", symbols: [] });
    feed.publish(quotes);
    // The next frame must be the acknowledgement, with no pending price frame.
    first.send(JSON.stringify({ type: "subscribe", symbols: ["MSFT"] }));
    expect(await readMessage(first)).toEqual({ type: "subscriptions", symbols: ["MSFT"] });
  } finally {
    first.terminate();
    second.terminate();
    feed.close();
  }
});

it("closes a live session when its access token expires", async () => {
  const token = jwt.sign({ userId: "test" }, process.env.JWT_SECRET!, { expiresIn: 60 });
  const feed = await startFeed();
  const socket = new WebSocket(feed.url, { headers: { cookie: "accessToken=" + token } });
  try {
    await once(socket, "open");
    const closed = once(socket, "close");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      feed.publish([]);
    } finally {
      now.mockRestore();
    }
    expect((await closed)[0]).toBe(4001);
  } finally {
    socket.terminate();
    feed.close();
  }
});

it("disconnects a client that does not answer a heartbeat", async () => {
  const token = jwt.sign({ userId: "test" }, process.env.JWT_SECRET!, { expiresIn: 300 });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const feed = await startFeed();
    const socket = new WebSocket(feed.url, {
      headers: { cookie: "accessToken=" + token }, autoPong: false,
    });
    try {
      await once(socket, "open");
      const ping = once(socket, "ping");
      vi.advanceTimersByTime(30_000);
      await ping;
      const closed = once(socket, "close");
      vi.advanceTimersByTime(30_000);
      expect((await closed)[0]).toBe(1006);
    } finally {
      socket.terminate();
      feed.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("returns bounded chronological history and rejects unsupported windows", async () => {
  const stock = await prisma.stock.create({ data: { symbol: "X", name: "Example", priceCents: 10000 } });
  const path = api + "/stocks/history";
  await request(app).get(path + "?minutes=0").expect(400);
  const initial = await request(app).get(path).expect(200);
  expect(initial.body.data[0].points).toEqual([{ price: 100, time: stock.updatedAt.getTime() }]);
  const older = new Date(Date.now() - 600_000);
  await prisma.stockPrice.create({ data: { stockId: stock.id, recordedAt: older, priceCents: 9999 } });
  const [quote] = await simulator.tick();
  const point = { time: quote.updatedAt.getTime(), price: quote.price };
  const short = await request(app).get(path + "?minutes=5").expect(200);
  expect(short.body.data[0].points).toEqual([point]);
  const longer = await request(app).get(path + "?minutes=15").expect(200);
  expect(longer.body.data[0].points).toEqual([{ price: 99.99, time: older.getTime() }, point]);
});

it("rolls back a quote when its history write fails", async () => {
  const stock = await prisma.stock.create({ data: { symbol: "X", name: "Example", priceCents: 10000 } });
  await prisma.$executeRaw`ALTER TABLE "StockPrice" ADD CONSTRAINT no_prices CHECK (false)`;
  const log = vi.spyOn(logger, "error").mockImplementation(() => {});
  try {
    expect(await simulator.tick()).toEqual([]);
    expect(await prisma.stock.findUnique({ where: { id: stock.id } })).toEqual(stock);
  } finally {
    log.mockRestore();
    await prisma.$executeRaw`ALTER TABLE "StockPrice" DROP CONSTRAINT no_prices`;
  }
});

it("isolates watchlists and makes repeated saves and removals safe", async () => {
  const path = api + "/watchlist";
  await request(app).get(path).expect(401);
  await request(app).put(path + "/X").expect(401);
  await request(app).delete(path + "/X").expect(401);
  await prisma.stock.create({ data: { symbol: "X", name: "Example", priceCents: 10000 } });
  const { client } = await login();
  await client.put(path + "/UNKNOWN").expect(404);
  await client.put(path + "/X").expect(204);
  await client.put(path + "/X").expect(204);
  const other = request.agent(app);
  const second = { ...credentials, email: "other@example.test" };
  await other.post(auth + "/signup").send(second).expect(201);
  await other.post(auth + "/login").send(second).expect(200);
  await other.get(path).expect(200, { status: "ok", data: [] });
  await other.delete(path + "/X").expect(204);
  await client.get(path).expect(200, { status: "ok", data: ["X"] });
  await client.delete(path + "/X").expect(204);
  await client.delete(path + "/X").expect(204);
  await client.get(path).expect(200, { status: "ok", data: [] });
});

it("fans one committed tick out to two API servers and recovers a dropped subscriber", async () => {
  const { createProducer, subscribePrices } = await import("../src/services/price-bus.ts");
  const { createRedis } = await import("../src/lib/redis.ts");
  const first = await startFeed();
  const second = await startFeed();
  const publisher = createRedis();
  const backup = createRedis();
  const sockets: WebSocket[] = [];
  const subscribers: Redis[] = [];
  const token = jwt.sign({ userId: "test" }, process.env.JWT_SECRET!, { expiresIn: 60 });
  async function connect(url: string) {
    const ws = new WebSocket(url, { headers: { cookie: "accessToken=" + token } });
    sockets.push(ws);
    await once(ws, "open");
    ws.send(JSON.stringify({ type: "subscribe", symbols: ["AAPL"] }));
    expect(await readMessage(ws)).toEqual({ type: "subscriptions", symbols: ["AAPL"] });
    return ws;
  }
  try {
    await prisma.stock.create({ data: { symbol: "AAPL", name: "Apple", priceCents: 10000 } });
    await Promise.all([publisher.connect(), backup.connect()]);
    subscribers.push(await subscribePrices(first.feed));
    subscribers.push(await subscribePrices(second.feed));
    const a = await connect(first.url);
    const b = await connect(second.url);
    await simulator.setMode("crash");
    expect(await simulator.getMode(publisher)).toBe("crash");
    const primaryTick = createProducer(publisher);
    const backupTick = createProducer(backup);
    const frames = Promise.all([readMessage(a), readMessage(b)]);
    await primaryTick();
    await backupTick();
    const [one, two] = await frames;
    expect(one).toEqual(two);
    const rows = await prisma.stockPrice.findMany();
    expect(rows).toHaveLength(1);
    expect(one).toEqual({ type: "prices", data: [{
      symbol: "AAPL", price: rows[0].priceCents / 100, updatedAt: rows[0].recordedAt.toISOString(),
    }] });

    const closed = once(b, "close", { signal: AbortSignal.timeout(3000) });
    subscribers[1].disconnect(true);
    expect((await closed)[0]).toBe(1012);
    const reconnected = await connect(second.url);
    // Simulate a stopped leader without waiting for the full 12-second lease.
    await redis.pexpire("dime:simulator:owner", 1);
    await vi.waitFor(async () => expect(await redis.exists("dime:simulator:owner")).toBe(0));
    const resumed = Promise.all([readMessage(a), readMessage(reconnected)]);
    await backupTick();
    await primaryTick();
    const [next, recovered] = await resumed;
    expect(recovered).toEqual(next);
    expect(await prisma.stockPrice.count()).toBe(2);
  } finally {
    for (const ws of sockets) ws.terminate();
    for (const subscriber of subscribers) subscriber.disconnect();
    publisher.disconnect();
    backup.disconnect();
    first.close();
    second.close();
  }
}, 15_000);

it("reports mode storage failures without pretending a mode was saved", async () => {
  const { client } = await login();
  const write = vi.spyOn(redis, "set").mockRejectedValueOnce(new Error("Redis offline"));
  try {
    await client.post(modeUrl).send({ mode: "crash" }).expect(503);
    await client.get(modeUrl).expect(200, { status: "ok", data: { mode: "normal" } });
  } finally {
    write.mockRestore();
  }
});

const walletPath = api + "/wallet";
const transactionsPath = walletPath + "/transactions";

it("requires authentication to read wallet data", async () => {
  const ownerless = jwt.sign({}, process.env.JWT_SECRET!, { expiresIn: 60 });
  for (const path of [walletPath, transactionsPath]) {
    await request(app).get(path).set("Cookie", "accessToken=" + ownerless).expect(401);
    await request(app).get(path).expect(401);
    await request(app).get(path).set("Cookie", "accessToken=invalid").expect(401);
  }
});

it("creates a single opening credit and never funds a wallet on login or read", async () => {
  const { client, response } = await login();
  const userId = response.body.data.id;
  const expected = { status: "ok", data: { currency: "USD", balanceCents: "10000000" } };
  await client.get(walletPath).expect("Cache-Control", "private, no-store").expect(200, expected);
  await client.post(auth + "/login").send(credentials).expect(200);
  await client.get(walletPath).expect(200, expected);
  const result = await client.get(transactionsPath).expect(200);
  expect(result.body.data).toEqual([{
    id: expect.stringMatching(/^\d+$/),
    type: "OPENING_CREDIT",
    amountCents: "10000000",
    createdAt: expect.any(String),
  }]);
  const ledger = await prisma.walletTransaction.aggregate({ where: { userId }, _sum: { amountCents: true } });
  expect(ledger._sum.amountCents).toBe(BigInt(expected.data.balanceCents));
  await expect(prisma.walletTransaction.create({
    data: { userId, type: "OPENING_CREDIT", amountCents: 1n },
  })).rejects.toMatchObject({ code: "P2002" });
  await expect(prisma.wallet.update({
    where: { userId }, data: { balanceCents: -1n },
  })).rejects.toThrow();
  await client.get(walletPath).expect(200, expected);
});

it("uses the authenticated owner even if a different userId is supplied", async () => {
  const { client } = await login();
  const other = await request(app).post(auth + "/signup")
    .send({ ...credentials, email: "second@example.test" }).expect(201);
  const userId = other.body.data.id;
  await prisma.wallet.update({ where: { userId }, data: { balanceCents: 999n } });
  const balance = await client.get(walletPath).query({ userId }).expect(200);
  expect(balance.body.data.balanceCents).toBe("10000000");
  const history = await client.get(transactionsPath).query({ userId }).expect(200);
  const entry = await prisma.walletTransaction.findFirstOrThrow({ where: { userId } });
  expect(history.body.data).toHaveLength(1);
  expect(history.body.data[0].id).not.toBe(entry.id.toString());
});

it("rolls back account and wallet creation if the ledger rejects funding", async () => {
  const { signup } = await import("../src/services/auth.service.ts");
  await prisma.$executeRaw`ALTER TABLE "WalletTransaction" ADD CONSTRAINT reject_credit CHECK (false)`;
  try {
    await expect(signup(credentials.email, credentials.password)).rejects.toThrow();
    expect(await prisma.user.count()).toBe(0);
    expect(await prisma.wallet.count()).toBe(0);
    expect(await prisma.walletTransaction.count()).toBe(0);
  } finally {
    await prisma.$executeRaw`ALTER TABLE "WalletTransaction" DROP CONSTRAINT reject_credit`;
  }
});

it("backfills a pre-existing user once and preserves a changed balance on retry", async () => {
  // Rehearse the migration in a separate schema inside the disposable container.
  const sql = readFileSync("prisma/migrations/20261225000000_virtual_wallet/migration.sql", "utf8");
  const backfill = sql.slice(sql.indexOf("WITH funded"), sql.indexOf("COMMIT;"));
  const result = await db.exec(["psql", "-U", db.getUsername(), "-d", db.getDatabase(),
    "-v", "ON_ERROR_STOP=1", "-Atq", "-c", `
      CREATE SCHEMA wallet_upgrade;
      SET search_path TO wallet_upgrade;
      CREATE TABLE "User" ("id" TEXT PRIMARY KEY);
      INSERT INTO "User" VALUES ('existing');
      ${sql}
      SELECT "balanceCents" FROM "Wallet";
      UPDATE "Wallet" SET "balanceCents" = 1234;
      ${backfill}
      SELECT "balanceCents" FROM "Wallet";
      SELECT "amountCents" FROM "WalletTransaction";
    `]);
  expect(result.exitCode, result.output).toBe(0);
  expect(result.output.trim().split(/\s+/)).toEqual(["10000000", "1234", "10000000"]);
});

const ordersUrl = api + "/orders";
const tradesUrl = api + "/trades";
const holdingsUrl = api + "/holdings";
const buy = { symbol: "AAPL", side: "BUY", quantity: 2 };
const sell = { ...buy, side: "SELL" };

async function tradingAccount(priceCents = 15000) {
  const { client } = await login();
  const stock = await prisma.stock.create({ data: { symbol: "AAPL", name: "Apple", priceCents } });
  const submit = (key: string, body: object) =>
    client.post(ordersUrl).set("Idempotency-Key", key).send(body);
  const quote = (priceCents: number) =>
    prisma.stock.update({ where: { id: stock.id }, data: { priceCents } });
  return { client, submit, quote };
}

it("buys at the stored quote and maintains weighted costs through partial and full sales", async () => {
  const { client, submit, quote } = await tradingAccount();
  const first = await submit("first", buy).expect(201);
  const trade = first.body.data.trades[0];
  expect(trade).toMatchObject({ priceCents: 15000, quantity: 2 });
  expect((await client.get(walletPath)).body.data.balanceCents).toBe("9970000");
  await quote(18001);
  await submit("second", { ...buy, quantity: 1 }).expect(201);
  await quote(20000);
  await submit("third", { ...sell, quantity: 1 }).expect(201);
  expect((await client.get(holdingsUrl)).body.data).toEqual([
    { symbol: "AAPL", quantity: 2, costBasisCents: "32001", averagePriceCents: "16001" },
  ]);
  await submit("fourth", sell).expect(201);
  await client.get(holdingsUrl).expect(200, { status: "ok", data: [] });
  expect((await client.get(walletPath)).body.data.balanceCents).toBe("10011999");
  const history = (await client.get(transactionsPath)).body.data;
  expect(history.map((row: { amountCents: string }) => row.amountCents))
    .toEqual(["40000", "20000", "-18001", "-30000", "10000000"]);
  expect(history[3].tradeId).toBe(trade.id);
  expect((await client.get(ordersUrl)).body.data).toHaveLength(4);
  expect((await client.get(tradesUrl)).body.data).toContainEqual(expect.objectContaining({
    id: trade.id, orderId: first.body.data.id, priceCents: 15000,
  }));
});

it("executes concurrent retries once and replays the original price after a tick", async () => {
  const { submit, quote } = await tradingAccount();
  const responses = await Promise.all([submit("repeat", buy), submit("repeat", buy)]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 201]);
  expect(responses[0].body).toEqual(responses[1].body);
  await quote(30000);
  await submit("repeat", buy).expect(200, responses[0].body);
  await submit("repeat", sell).expect(409);
  const events = await prisma.outboxEvent.findMany({ orderBy: { sequence: "asc" } });
  const { id, trades } = responses[0].body.data;
  expect(events).toMatchObject([
    { orderId: id, type: "OrderPlaced", topic: "dime.orders.v1", version: 1,
      payload: { status: "FILLED", side: "BUY", quantity: 2, remaining: 0 } },
    { orderId: id, type: "TradeExecuted", topic: "dime.trades.v1", version: 1,
      payload: { tradeId: trades[0].id, priceCents: 15000, quantity: 2 } },
  ]);
  expect(events[0].payload).not.toHaveProperty("key");
  expect(await prisma.trade.count()).toBe(1);
  expect(await prisma.walletTransaction.count()).toBe(2);
});

it("serializes competing buys and sells without overspending or short selling", async () => {
  const { submit, client } = await tradingAccount(5000000);
  for (const order of [buy, sell]) {
    const pair = await Promise.all([submit(order.side + "-1", order), submit(order.side + "-2", order)]);
    expect(pair.map(r => r.status).sort()).toEqual([201, 409]);
    expect((await client.get(walletPath)).body.data.balanceCents)
      .toBe(order.side === "BUY" ? "0" : "10000000");
  }
  expect(await prisma.order.count()).toBe(2);
  expect(await prisma.trade.count()).toBe(2);
  expect(await prisma.holding.count()).toBe(0);
  expect(await prisma.walletTransaction.count()).toBe(3);
});

it("rejects invalid orders, client prices and anonymous requests", async () => {
  const { submit, client } = await tradingAccount();
  for (const path of [ordersUrl, tradesUrl, holdingsUrl]) await request(app).get(path).expect(401);
  await request(app).post(ordersUrl).send(buy).expect(401);
  await client.post(ordersUrl).send(buy).expect(400);
  for (const change of [{ priceCents: 1 }, { side: "SHORT" }, { quantity: 0 }, { quantity: -1 },
    { quantity: 1.2 }, { quantity: "1" }, { quantity: 2147483648 }, { userId: "other" }]) {
    await submit("bad", { ...buy, ...change }).expect(400);
  }
  await submit("unknown", { ...buy, symbol: "NONE" }).expect(404);
  await submit("expensive", { ...buy, quantity: 2147483647 }).expect(409);
  await submit("short", sell).expect(409);
  expect(await prisma.order.count()).toBe(0);
  expect(await prisma.walletTransaction.count()).toBe(1);
});

it("scopes order keys, positions and history to authenticated users", async () => {
  const { submit } = await tradingAccount();
  await submit("same", buy).expect(201);
  const other = request.agent(app);
  const account = { ...credentials, email: "another@example.test" };
  await other.post(auth + "/signup").send(account).expect(201);
  await other.post(auth + "/login").send(account).expect(200);
  for (const path of [ordersUrl, tradesUrl, holdingsUrl]) {
    await other.get(path).expect(200, { status: "ok", data: [] });
  }
  await other.post(ordersUrl).set("Idempotency-Key", "same").send(buy).expect(201);
  expect(await prisma.order.count()).toBe(2);
});

it("rolls back wallet, position, order and fill if the ledger fails", async () => {
  const { executeOrder } = await import("../src/services/order.service.ts");
  const { submit } = await tradingAccount();
  const wallet = await prisma.wallet.findFirstOrThrow();
  await prisma.$executeRaw`ALTER TABLE "WalletTransaction" ADD CONSTRAINT reject_trade CHECK ("tradeId" IS NULL)`;
  try {
    await expect(executeOrder(wallet.userId, { ...buy, side: "BUY", key: "rollback" })).rejects.toThrow();
    expect(await prisma.outboxEvent.count()).toBe(0);
    expect(await prisma.wallet.findFirst()).toEqual(wallet);
    expect(await prisma.holding.count()).toBe(0);
    expect(await prisma.order.count()).toBe(0);
    expect(await prisma.trade.count()).toBe(0);
    expect(await prisma.walletTransaction.count()).toBe(1);
  } finally {
    await prisma.$executeRaw`ALTER TABLE "WalletTransaction" DROP CONSTRAINT reject_trade`;
  }
  await submit("rollback", buy).expect(201);
});

const portfolioUrl = api + "/portfolio";

it("protects portfolios and shows an empty account even when another user has positions", async () => {
  await request(app).get(portfolioUrl).expect(401);
  const { submit } = await tradingAccount();
  await submit("first", buy).expect(201);
  const other = request.agent(app);
  const account = { ...credentials, email: "portfolio@example.test" };
  await other.post(auth + "/signup").send(account).expect(201);
  await other.post(auth + "/login").send(account).expect(200);
  const owner = await prisma.wallet.findFirstOrThrow({ where: { holdings: { some: {} } } });
  const result = await other.get(portfolioUrl).query({ userId: owner.userId })
    .expect("Cache-Control", "private, no-store").expect(200);
  expect(result.body.data).toEqual({
    currency: "USD", openingBalanceCents: "10000000", cashCents: "10000000",
    availableCashCents: "10000000", reservedCashCents: "0", openOrders: [],
    investedCents: "0", marketValueCents: "0", portfolioValueCents: "10000000",
    realizedPnlCents: "0", unrealizedPnlCents: "0", totalPnlCents: "0",
    openReturnPercent: null, accountReturnPercent: "0.00", positions: [],
  });
});

it("separates open returns from account returns and retains realized P&L after closing", async () => {
  const { client, submit, quote } = await tradingAccount();
  const snapshot = async () => (await client.get(portfolioUrl).expect(200)).body.data;
  await submit("buy", { ...buy, quantity: 10 }).expect(201);
  await quote(18000);
  expect(await snapshot()).toMatchObject({
    cashCents: "9850000", investedCents: "150000", marketValueCents: "180000",
    portfolioValueCents: "10030000", totalPnlCents: "30000", realizedPnlCents: "0",
    unrealizedPnlCents: "30000", openReturnPercent: "20.00", accountReturnPercent: "0.30",
    positions: [{ symbol: "AAPL", quantity: 10, priceCents: "18000", averagePriceCents: "15000",
      quoteUpdatedAt: expect.any(String), returnPercent: "20.00" }],
  });
  await submit("partial", { ...sell, quantity: 4 }).expect(201);
  await quote(12000);
  expect(await snapshot()).toMatchObject({
    cashCents: "9922000", investedCents: "90000", marketValueCents: "72000",
    realizedPnlCents: "12000", unrealizedPnlCents: "-18000", totalPnlCents: "-6000",
    openReturnPercent: "-20.00", accountReturnPercent: "-0.06",
  });
  await submit("close", { ...sell, quantity: 6 }).expect(201);
  await quote(20000);
  expect(await snapshot()).toMatchObject({
    realizedPnlCents: "-6000", unrealizedPnlCents: "0", totalPnlCents: "-6000",
    portfolioValueCents: "9994000", openReturnPercent: null, positions: [],
  });
});

it("weights multiple symbols by cost and keeps partial-sale rounding in the cost basis", async () => {
  const { client, submit, quote } = await tradingAccount(10000);
  await submit("a", buy).expect(201);
  await quote(10001);
  await submit("b", { ...buy, quantity: 1 }).expect(201);
  await submit("c", { ...sell, quantity: 1 }).expect(201);
  await prisma.stock.create({ data: { name: "Microsoft", symbol: "MSFT", priceCents: 20000 } });
  await submit("d", { ...buy, symbol: "MSFT", quantity: 1 }).expect(201);
  await prisma.stock.update({ where: { symbol: "MSFT" }, data: { priceCents: 19999 } });
  await quote(11000);
  const result = await client.get(portfolioUrl).expect(200);
  expect(result.body.data).toMatchObject({
    investedCents: "40001", marketValueCents: "41999", realizedPnlCents: "1",
    unrealizedPnlCents: "1998", totalPnlCents: "1999", openReturnPercent: "4.99",
    positions: [
      { symbol: "AAPL", costBasisCents: "20001", unrealizedPnlCents: "1999", returnPercent: "9.99" },
      { symbol: "MSFT", costBasisCents: "20000", unrealizedPnlCents: "-1", returnPercent: "-0.01" },
    ],
  });
});

it("keeps portfolio value exact when market value exceeds the safe integer range", async () => {
  const { client, submit, quote } = await tradingAccount(1);
  await submit("large", { ...buy, quantity: 9999999 }).expect(201);
  await quote(2147483647);
  const result = await client.get(portfolioUrl).expect(200);
  const value = 9999999n * 2147483647n;
  expect(result.body.data.marketValueCents).toBe(value.toString());
  expect(result.body.data.portfolioValueCents).toBe((value + 1n).toString());
});

async function secondTrader() {
  const client = request.agent(app);
  const account = { ...credentials, email: "counterparty@example.test" };
  await client.post(auth + "/signup").send(account).expect(201);
  await client.post(auth + "/login").send(account).expect(200);
  return {
    client,
    submit: (key: string, body: object) => client.post(ordersUrl).set("Idempotency-Key", key).send(body),
  };
}

it("reserves cash across symbols, replays only matching requests and releases once on cancellation", async () => {
  const { client, submit } = await tradingAccount(10000);
  await prisma.stock.create({ data: { symbol: "MSFT", name: "Microsoft", priceCents: 20000 } });
  const resting = { ...buy, quantity: 1000, limitPriceCents: 9999 };
  const [a,b] = await Promise.all([submit("reserve", resting), submit("reserve", resting)]);
  expect([a.status,b.status].sort()).toEqual([200,201]);
  expect(a.body).toEqual(b.body);
  const id = a.body.data.id;
  expect(a.body.data).toMatchObject({ status: "OPEN", remaining: 1000, trades: [] });
  await submit("reserve", { ...resting, limitPriceCents: 9998 }).expect(409);
  await submit("other", { ...buy, symbol: "MSFT" }).expect(409);
  expect((await client.get(portfolioUrl)).body.data).toMatchObject({
    reservedCashCents: "9999000", availableCashCents: "1000", portfolioValueCents: "10000000",
  });
  const other = await secondTrader();
  const url = ordersUrl + "/" + id;
  await request(app).delete(url).expect(401);
  await other.client.delete(url).expect(404);
  const cancelled = await client.delete(url).expect(200);
  expect(cancelled.body.data.status).toBe("CANCELLED");
  await client.delete(url).expect(200, cancelled.body);
  await submit("reserve", resting).expect(200, cancelled.body);
  await submit("other", { ...buy, symbol: "MSFT" }).expect(201);
  expect((await client.get(ordersUrl + "?status=open")).body.data).toEqual([]);
});

it("matches multiple sellers' price levels in order, settles both wallets and releases unsold shares", async () => {
  const seller = await tradingAccount(10000);
  const buyer = await secondTrader();
  await seller.submit("own", { ...buy, quantity: 5 }).expect(201);
  const high = await seller.submit("high", { ...sell, quantity: 3, limitPriceCents: 12000 }).expect(201);
  await seller.submit("cheap", { ...sell, limitPriceCents: 11000 }).expect(201);
  await seller.submit("sell-again", sell).expect(409);
  await seller.submit("self", { ...buy, limitPriceCents: 13000 }).expect(409);
  const order = await buyer.submit("take", { ...buy, quantity: 3, limitPriceCents: 12500 }).expect(201);
  expect(order.body.data.status).toBe("FILLED");
  expect(order.body.data.trades.map((t: { priceCents: number }) => t.priceCents).sort()).toEqual([11000,12000]);
  const open = (await seller.client.get(ordersUrl + "?status=open")).body.data;
  expect(open).toMatchObject([{ id: high.body.data.id, status: "PARTIALLY_FILLED", remaining: 2 }]);
  const snapshot = (await seller.client.get(portfolioUrl)).body.data;
  expect(snapshot.positions[0]).toMatchObject({ quantity: 2, availableQuantity: 0 });
  expect(snapshot.cashCents).toBe("9984000");
  expect((await buyer.client.get(walletPath)).body.data.balanceCents).toBe("9966000");
  expect((await buyer.client.get(holdingsUrl)).body.data[0].costBasisCents).toBe("34000");
  await seller.client.delete(ordersUrl + "/" + high.body.data.id).expect(200);
  await seller.submit("sell-again", sell).expect(201);
  await buyer.client.delete(ordersUrl + "/" + order.body.data.id).expect(409);
});

it("fills eligible orders on ticks in FIFO order with bounded liquidity and price improvement", async () => {
  const { client, submit, quote } = await tradingAccount(12000);
  const data = { ...buy, quantity: 75, limitPriceCents: 11000 };
  await submit("first", data).expect(201);
  const second = await submit("second", data).expect(201);
  await simulator.tick();
  expect(await prisma.trade.count()).toBe(0);
  await quote(10000);
  await simulator.tick();
  const active = (await client.get(ordersUrl + "?status=open")).body.data;
  expect(active).toMatchObject([{ id: second.body.data.id, remaining: 50, status: "PARTIALLY_FILLED" }]);
  expect((await client.get(portfolioUrl)).body.data.reservedCashCents).toBe("550000");
  await simulator.tick();
  expect(await prisma.trade.count()).toBe(3);
  expect((await client.get(holdingsUrl)).body.data[0].quantity).toBe(150);
  expect((await client.get(portfolioUrl)).body.data.reservedCashCents).toBe("0");
});

it("serializes a cancellation racing a market fill and never double settles", async () => {
  const seller = await tradingAccount();
  const buyer = await secondTrader();
  await seller.submit("initial", buy).expect(201);
  const pending = await seller.submit("pending", { ...sell, limitPriceCents: 14900 }).expect(201);
  const [cancelled, filled] = await Promise.all([
    seller.client.delete(ordersUrl + "/" + pending.body.data.id),
    buyer.submit("race", buy),
  ]);
  expect(filled.status).toBe(201);
  expect([200,409]).toContain(cancelled.status);
  const won = cancelled.status === 200;
  expect(filled.body.data.trades[0].priceCents).toBe(won ? 15000 : 14900);
  expect(await prisma.trade.count()).toBe(won ? 2 : 3);
  expect(await prisma.order.count({where: {status: "OPEN"}})).toBe(0);
});

it("rejects invalid limits and rolls back both sides when settlement fails", async () => {
  const seller = await tradingAccount();
  const buyer = await secondTrader();
  for (const limitPriceCents of [0,-1,1.5,"12",null,2147483648]) {
    await buyer.submit("bad", { ...buy, limitPriceCents }).expect(400);
  }
  await seller.submit("initial", buy).expect(201);
  await seller.submit("pending", { ...sell, limitPriceCents: 16000 }).expect(201);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: "counterparty@example.test" } });
  const { executeOrder } = await import("../src/services/order.service.ts");
  await prisma.$executeRaw`ALTER TABLE "WalletTransaction" ADD CONSTRAINT block_debit CHECK ("type" <> 'BUY') NOT VALID`;
  try {
    await expect(executeOrder(user.id, { ...buy, side: "BUY", key: "take", limitPriceCents: 16000 })).rejects.toThrow();
    expect(await prisma.trade.count()).toBe(1);
    expect(await prisma.order.count()).toBe(2);
    expect((await seller.client.get(holdingsUrl)).body.data[0].quantity).toBe(2);
    expect((await seller.client.get(ordersUrl + "?status=open")).body.data[0].remaining).toBe(2);
  } finally {
    await prisma.$executeRaw`ALTER TABLE "WalletTransaction" DROP CONSTRAINT block_debit`;
  }
});

async function triggerQuote(priceCents: number) {
  const { matchQuote } = await import("../src/services/order.service.ts");
  return prisma.$transaction(async tx => {
    const stock = await tx.stock.update({ where: { symbol: "AAPL" }, data: { priceCents } });
    await matchQuote(tx, stock.id, priceCents);
  });
}

it("keeps a buy stop off the book until the trigger and replays the same market fill", async () => {
  const { client, submit } = await tradingAccount(23000);
  const stop = { ...buy, stopPriceCents: 25000 };
  const pending = await submit("breakout", stop).expect(201);
  expect(pending.body.data).toMatchObject({status:"WAITING", remaining:2, trades:[]});
  await submit("breakout", { ...stop, stopPriceCents: 26000 }).expect(409);
  await submit("breakout", { ...stop, limitPriceCents: 25500 }).expect(409);
  const snapshot = (await client.get(portfolioUrl)).body.data;
  expect(snapshot.reservedCashCents).toBe("50000");
  expect(snapshot.openOrders[0].stopPriceCents).toBe(25000);
  await triggerQuote(24999);
  expect(await prisma.trade.count()).toBe(0);
  await triggerQuote(26000);
  await triggerQuote(27000);
  const replay = await submit("breakout", stop).expect(200);
  expect(replay.body.data).toMatchObject({id:pending.body.data.id,status:"FILLED",remaining:0,
    triggeredAt:expect.any(String),trades:[{quantity:2,priceCents:26000}]});
  expect(await prisma.trade.count()).toBe(1);
  expect((await client.get(portfolioUrl)).body.data.availableCashCents).toBe("9948000");
});

it("activates a stop limit once and waits through a gap until a qualifying price", async () => {
  const {client,submit} = await tradingAccount(23000);
  await submit("gap",{...buy,stopPriceCents:25000,limitPriceCents:25200}).expect(201);
  await triggerQuote(24000);
  expect(await prisma.trade.count()).toBe(0);
  await triggerQuote(26000);
  const active = (await client.get(ordersUrl+"?status=open")).body.data[0];
  expect(active).toMatchObject({status:"OPEN",triggeredAt:expect.any(String),remaining:2,trades:[]});
  await triggerQuote(25500);
  await triggerQuote(24900);
  const filled = (await client.get(ordersUrl)).body.data[0];
  expect(filled).toMatchObject({status:"FILLED",triggeredAt:active.triggeredAt,trades:[{priceCents:24900}]});
});

it("reserves sell stops, supports cancellation and triggers on equality", async () => {
  const {client,submit} = await tradingAccount(15000);
  await submit("own",buy).expect(201);
  const stop = {...sell,stopPriceCents:14000};
  const first = await submit("cancel",stop).expect(201);
  await submit("double",sell).expect(409);
  await client.delete(ordersUrl+"/"+first.body.data.id).expect(200);
  await submit("exit",stop).expect(201);
  await triggerQuote(14001);
  expect(await prisma.holding.count()).toBe(1);
  await triggerQuote(14000);
  expect(await prisma.holding.count()).toBe(0);
  expect(await prisma.trade.count()).toBe(2);
  expect((await client.get(portfolioUrl)).body.data.realizedPnlCents).toBe("-2000");
});

it("cancels a stop that gaps beyond free cash without spending other reservations", async () => {
  const {client,submit} = await tradingAccount(10000);
  await submit("other",{...buy,limitPriceCents:5000,quantity:500}).expect(201);
  await submit("gap",{...buy,stopPriceCents:15000,quantity:500}).expect(201);
  await triggerQuote(15001);
  const order = (await client.get(ordersUrl)).body.data.find((o:{stopPriceCents:number})=>o.stopPriceCents);
  expect(order).toMatchObject({status:"CANCELLED",cancelReason:"Insufficient funds",trades:[]});
  expect((await client.get(portfolioUrl)).body.data.availableCashCents).toBe("7500000");
  expect(await prisma.trade.count()).toBe(0);
});

it("validates stop prices on the server and prevents execution before activation", async () => {
  const {submit}=await tradingAccount(10000);
  for(const stopPriceCents of [0,1.2,null,"11000",9999,10000,2147483648]){
    await submit("invalid",{...buy,stopPriceCents}).expect(400);
  }
  await submit("wrong-side",{...sell,stopPriceCents:10100}).expect(400);
  await submit("wait",{...buy,stopPriceCents:12000,limitPriceCents:12200}).expect(201);
  const other=await secondTrader();
  await other.submit("buy",buy).expect(201);
  await other.submit("offer",{...sell,limitPriceCents:11500}).expect(201);
  expect(await prisma.trade.count()).toBe(1);
  await triggerQuote(12000);
  expect(await prisma.trade.count()).toBe(3);
  expect(await prisma.trade.count({where:{priceCents:11500}})).toBe(2);
});

it("keeps a triggered sell limit active after a gap down, including partial cancellation",async()=>{
  const {client,submit}=await tradingAccount(15000);
  await submit("own",{...buy,quantity:110}).expect(201);
  const result=await submit("stop-limit",{...sell,quantity:110,stopPriceCents:14000,limitPriceCents:13900}).expect(201);
  await triggerQuote(13800);
  expect(await prisma.trade.count()).toBe(1);
  await triggerQuote(13900);
  const partial=(await client.get(ordersUrl+"?status=open")).body.data[0];
  expect(partial).toMatchObject({remaining:10,status:"PARTIALLY_FILLED"});
  await client.delete(ordersUrl+"/"+result.body.data.id).expect(200);
  await triggerQuote(14500);
  await client.delete(ordersUrl + "/" + result.body.data.id).expect(200);
  const events = await prisma.outboxEvent.findMany({
    where: { orderId: result.body.data.id }, orderBy: { sequence: "asc" },
  });
  expect(events).toMatchObject([
    { type: "OrderPlaced", payload: { status: "WAITING" } },
    { type: "OrderTriggered", payload: { status: "OPEN" } },
    { type: "TradeExecuted", payload: { quantity: 100, priceCents: 13900 } },
    { type: "OrderFillUpdated", payload: { status: "PARTIALLY_FILLED", remaining: 10 } },
    { type: "OrderCancelled", payload: { status: "CANCELLED", remaining: 10 } },
  ]);
  expect((await client.get(portfolioUrl)).body.data.positions[0].availableQuantity).toBe(10);
});

it("rolls back settlement and the placement event if the trade event cannot be saved", async () => {
  const { executeOrder } = await import("../src/services/order.service.ts");
  await tradingAccount();
  const wallet = await prisma.wallet.findFirstOrThrow();
  await prisma.$executeRaw`ALTER TABLE "OutboxEvent" ADD CONSTRAINT reject_fill CHECK ("type" <> 'TradeExecuted')`;
  try {
    await expect(executeOrder(wallet.userId, { ...buy, side: "BUY", key: "fail" })).rejects.toThrow();
    expect(await prisma.wallet.findFirst()).toEqual(wallet);
    expect(await prisma.walletTransaction.count()).toBe(1);
    expect(await prisma.holding.count()).toBe(0);
    expect(await prisma.order.count()).toBe(0);
    expect(await prisma.trade.count()).toBe(0);
    expect(await prisma.outboxEvent.count()).toBe(0);
  } finally {
    await prisma.$executeRaw`ALTER TABLE "OutboxEvent" DROP CONSTRAINT reject_fill`;
  }
});

it("retries with the same event ID and lets unrelated orders pass a blocked order", async () => {
  const { submit } = await tradingAccount();
  const first = (await submit("first", buy).expect(201)).body.data.id;
  const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
  await expect(publishNext(prisma, { send })).rejects.toThrow("offline");
  const pending = await prisma.outboxEvent.findFirstOrThrow({ orderBy: { sequence: "asc" } });
  expect(pending).toMatchObject({ publishedAt: null, attempts: 1 });
  expect(pending.availableAt.getTime()).toBeGreaterThan(pending.occurredAt.getTime());
  await prisma.outboxEvent.update({
    where: { eventId: pending.eventId }, data: { availableAt: new Date(Date.now() + 60000) },
  });
  const second = (await submit("second", { ...buy, limitPriceCents: 100 }).expect(201)).body.data.id;
  expect(await publishNext(prisma, { send })).toBe(true);
  expect(send.mock.calls[1][0].messages[0].key).toBe(second);
  expect(await publishNext(prisma, { send })).toBe(false);
  await prisma.outboxEvent.update({
    where: { eventId: pending.eventId }, data: { availableAt: new Date(0) },
  });
  expect(await publishNext(prisma, { send })).toBe(true);
  expect(send.mock.calls[2]).toEqual(send.mock.calls[0]);
  const message = send.mock.calls[2][0].messages[0];
  expect(message.key).toBe(first);
  expect(JSON.parse(message.value)).toEqual({
    eventId: pending.eventId, orderId: first, type: "OrderPlaced", version: 1,
    occurredAt: pending.occurredAt.toISOString(), payload: pending.payload,
  });
  expect(await publishNext(prisma, { send })).toBe(true);
  expect(send.mock.calls[3][0].topic).toBe("dime.trades.v1");
  expect(await publishNext(prisma, { send })).toBe(false);
  expect(await prisma.outboxEvent.count({ where: { publishedAt: null } })).toBe(0);
});

it("allows only one claim and recovers an expired lease without accepting stale completion", async () => {
  const { submit } = await tradingAccount();
  await submit("one", { ...buy, limitPriceCents: 100 }).expect(201);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async () => { await gate; return []; });
  const first = publishNext(prisma, { send });
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(await publishNext(prisma, { send })).toBe(false);
    await prisma.outboxEvent.updateMany({ data: { availableAt: new Date(0) } });
    const offline = vi.fn().mockRejectedValue(new Error("timeout"));
    await expect(publishNext(prisma, { send: offline })).rejects.toThrow("timeout");
    expect(offline.mock.calls[0]).toEqual(send.mock.calls[0]);
  } finally {
    release();
    await first;
  }
  expect(await prisma.outboxEvent.findFirst()).toMatchObject({ attempts: 2, publishedAt: null });
});

async function activityMessages() {
  const { submit } = await tradingAccount();
  await submit("activity", buy).expect(201);
  const send = vi.fn().mockResolvedValue([]);
  await publishNext(prisma, { send });
  await publishNext(prisma, { send });
  return send.mock.calls.map(([{ topic, messages }]) => ({
    topic: String(topic), partition: 2,
    message: { offset: "9007199254740993", key: Buffer.from(messages[0].key), value: Buffer.from(messages[0].value) },
  }));
}

it("stores each order and trade once across concurrent duplicates and an offset commit failure", async () => {
  const [order, trade] = await activityMessages();
  const commitOffsets = vi.fn().mockRejectedValueOnce(new Error("lost acknowledgement")).mockResolvedValue(undefined);
  await expect(consumeActivity(prisma, { commitOffsets }, trade)).rejects.toThrow("lost acknowledgement");
  expect(await prisma.tradingActivity.count()).toBe(1);
  await Promise.all([trade, order, order].map(input => consumeActivity(prisma, { commitOffsets }, input)));
  expect(commitOffsets).toHaveBeenCalledWith([{ topic: trade.topic, partition: 2, offset: "9007199254740994" }]);
  const rows = await prisma.tradingActivity.findMany({ orderBy: { type: "asc" } });
  expect(rows).toMatchObject([
    { type: "OrderPlaced", orderId: order.message.key.toString(), payload: { status: "FILLED" } },
    { type: "TradeExecuted", payload: { priceCents: 15000, quantity: 2 } },
  ]);
  expect(rows[0].userId).toBe((await prisma.wallet.findFirstOrThrow()).userId);
  expect(await prisma.trade.count()).toBe(1);
});

it("leaves Kafka unacknowledged if neither activity nor the dead letter can be saved", async () => {
  const [order] = await activityMessages();
  const commitOffsets = vi.fn();
  await prisma.$executeRaw`ALTER TABLE "FailedDelivery" ADD CONSTRAINT fail_queue CHECK (false)`;
  await prisma.$executeRaw`ALTER TABLE "TradingActivity" ADD CONSTRAINT fail_activity CHECK (false)`;
  try {
    await expect(consumeActivity(prisma, { commitOffsets }, order)).rejects.toThrow();
    expect(commitOffsets).not.toHaveBeenCalled();
    expect(await prisma.rejectedTradingEvent.count()).toBe(0);
  } finally {
    await prisma.$executeRaw`ALTER TABLE "FailedDelivery" DROP CONSTRAINT fail_queue`;
    await prisma.$executeRaw`ALTER TABLE "TradingActivity" DROP CONSTRAINT fail_activity`;
  }
  await consumeActivity(prisma, { commitOffsets }, order);
  expect(commitOffsets).toHaveBeenCalledOnce();
});

it("quarantines invalid records once per Kafka position and continues with valid records", async () => {
  const [order, trade] = await activityMessages();
  const commitOffsets = vi.fn();
  const event = JSON.parse(order.message.value.toString());
  const invalid = [
    { value: Buffer.from("{") }, { value: null }, { key: Buffer.from("wrong") },
    { value: Buffer.from(JSON.stringify({ ...event, version: 2 })) },
    { value: Buffer.from(JSON.stringify({ ...event, payload: { ...event.payload, quantity: -1 } })) },
    { value: trade.message.value },
  ];
  for (const [i, fields] of invalid.entries()) {
    const input = { ...order, message: { ...order.message, ...fields, offset: String(i) } };
    await consumeActivity(prisma, { commitOffsets }, input);
  }
  await consumeActivity(prisma, { commitOffsets }, { ...order, message: { ...order.message, offset: "1", value: null } });
  await consumeActivity(prisma, { commitOffsets }, order);
  expect(await prisma.rejectedTradingEvent.count()).toBe(invalid.length);
  expect(await prisma.tradingActivity.count()).toBe(1);
  expect(commitOffsets).toHaveBeenCalledTimes(invalid.length + 2);
});

const notificationsUrl = api + "/notifications";

async function deliverNotifications(connection = redis) {
  const { consumeRecord } = await import("../src/kafka/activity.ts");
  const { saveNotification } = await import("../src/kafka/notifications.ts");
  const rows = await prisma.outboxEvent.findMany({ orderBy: { sequence: "asc" } });
  for (const { topic, sequence, eventId, type, version, occurredAt, orderId, payload } of rows) {
    const value = Buffer.from(JSON.stringify({ eventId, type, version, occurredAt, orderId, payload }));
    const message = { offset: String(sequence), key: Buffer.from(orderId), value };
    await consumeRecord(prisma, { commitOffsets: vi.fn() }, { topic, partition: 0, message },
      event => saveNotification(prisma, connection, event));
  }
}

it("persists each notification once, survives offline Redis and scopes read state to the owner", async () => {
  await request(app).get(notificationsUrl).expect(401);
  await request(app).patch(notificationsUrl + "/all/read").expect(401);
  const { client, submit } = await tradingAccount();
  const other = await secondTrader();
  await submit("a", buy).expect(201);
  await submit("b", sell).expect(201);
  const offline = (await import("../src/lib/redis.ts")).createRedis();
  offline.disconnect();
  await deliverNotifications(offline);
  await deliverNotifications();
  const inbox = await client.get(notificationsUrl).expect(200).expect("Cache-Control", /no-store/);
  expect(inbox.body.data.unread).toBe(2);
  expect(inbox.body.data.items).toHaveLength(2);
  expect(inbox.body.data.items).toContainEqual(expect.objectContaining({ kind: "FILLED", message: "Bought 2 AAPL at $150.00 avg" }));
  const path = notificationsUrl + "/" + inbox.body.data.items[0].id + "/read";
  await other.client.get(notificationsUrl).expect(200, { status: "ok", data: { items: [], unread: 0 } });
  expect((await other.client.patch(path).expect(200)).body.data.updated).toBe(0);
  expect((await other.client.patch(notificationsUrl + "/all/read")).body.data.updated).toBe(0);
  expect((await client.patch(path)).body.data.updated).toBe(1);
  expect((await client.patch(path)).body.data.updated).toBe(0);
  expect((await client.patch(notificationsUrl + "/all/read")).body.data.updated).toBe(1);
  await deliverNotifications();
  expect((await client.get(notificationsUrl)).body.data.unread).toBe(0);
});

it("notifies stop activation, partial fills, cancellation and failed stops without reporting waiting orders", async () => {
  const { client, submit } = await tradingAccount(10000);
  const stop = await submit("stop", { ...buy, quantity: 110, stopPriceCents: 12000, limitPriceCents: 12100 }).expect(201);
  await deliverNotifications();
  expect(await prisma.notification.count()).toBe(0);
  await triggerQuote(13000);
  await triggerQuote(12100);
  await client.delete(ordersUrl + "/" + stop.body.data.id).expect(200);
  await submit("gap", { ...buy, quantity: 500, stopPriceCents: 15000 }).expect(201);
  await triggerQuote(25000);
  await deliverNotifications();
  const rows = await prisma.notification.findMany();
  expect(rows).toHaveLength(4);
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "TRIGGERED" }),
    expect.objectContaining({ kind: "PARTIAL", message: "Bought 100 AAPL at $121.00 avg · 10 remaining" }),
    expect.objectContaining({ kind: "CANCELLED" }),
    expect.objectContaining({ kind: "FAILED", message: "AAPL · Insufficient funds" }),
  ]));
});

it("fans notifications and read changes to the owner's tabs across servers only", async () => {
  const { subscribePrices } = await import("../src/services/price-bus.ts");
  const { client, submit } = await tradingAccount();
  const { userId } = await prisma.wallet.findFirstOrThrow();
  const servers = [await startFeed(), await startFeed()];
  const subscribers: Redis[] = [];
  const sockets: WebSocket[] = [];
  async function connect(index: number, id: string) {
    const token = jwt.sign({ userId: id }, process.env.JWT_SECRET!, { expiresIn: 60 });
    const ws = new WebSocket(servers[index].url, { headers: { cookie: "accessToken=" + token } });
    sockets.push(ws);
    await once(ws, "open");
    return ws;
  }
  try {
    for (const server of servers) subscribers.push(await subscribePrices(server.feed));
    const a = await connect(0, userId);
    const b = await connect(1, userId);
    const other = await connect(1, "someone-else");
    const received = vi.fn();
    other.on("message", received);
    await submit("live", buy).expect(201);
    const alerts = Promise.all([readMessage(a), readMessage(b)]);
    await deliverNotifications();
    const { id } = await prisma.notification.findFirstOrThrow();
    expect(await alerts).toEqual(Array(2).fill({ type: "notifications", id }));
    const changes = Promise.all([readMessage(a), readMessage(b)]);
    await client.patch(notificationsUrl + "/all/read").expect(200);
    expect(await changes).toEqual(Array(2).fill({ type: "notifications" }));
    expect(received).not.toHaveBeenCalled();
  } finally {
    sockets.forEach(ws => ws.terminate());
    subscribers.forEach(sub => sub.disconnect());
    servers.forEach(server => server.close());
  }
});

it("backs off transient failures and isolates retries by consumer group", async () => {
  const [order] = await activityMessages();
  const event = tradingEventV1.parse(JSON.parse(order.message.value.toString()));
  const wait = vi.fn().mockResolvedValue(undefined);
  const broken = vi.fn().mockRejectedValue(new Error("sensitive detail"));
  await deliver(prisma, groups.notifications, event, broken, wait);
  expect(wait.mock.calls.flat()).toEqual([250, 500, 1000]);
  expect(broken).toHaveBeenCalledTimes(4);
  await deliver(prisma, groups.notifications, event, broken, wait);
  expect(broken).toHaveBeenCalledTimes(4);
  const transient = vi.fn().mockRejectedValueOnce(new Error("retry")).mockResolvedValue(undefined);
  await deliver(prisma, groups.activity, event, transient, wait);
  expect(transient).toHaveBeenCalledTimes(2);
  const failure = await prisma.failedDelivery.findFirstOrThrow();
  expect(failure).toMatchObject({ attempts: 4, reason: "Error", resolvedAt: null });
  const { saveNotification } = await import("../src/kafka/notifications.ts");
  const handlers = { [groups.activity]: broken, [groups.notifications]: (item: typeof event) =>
    saveNotification(prisma, redis, item) };
  await Promise.all([replay(prisma, failure.id, handlers), replay(prisma, failure.id, handlers)]);
  expect(await prisma.notification.count()).toBe(1);
  expect(await prisma.trade.count()).toBe(1);
  expect(broken).toHaveBeenCalledTimes(4);
});

it("parks a failing event before committing, processes the next and replays only the failed write", async () => {
  const [order, trade] = await activityMessages();
  const commitOffsets = vi.fn(async () => {
    expect(await prisma.failedDelivery.count()).toBe(1);
  });
  await prisma.$executeRaw`ALTER TABLE "TradingActivity" ADD CONSTRAINT fail_one CHECK ("type" <> 'OrderPlaced')`;
  const handlers = {
    [groups.activity]: saveActivity.bind(null, prisma),
    [groups.notifications]: vi.fn(),
  };
  try {
    await consumeActivity(prisma, { commitOffsets }, order);
    await consumeActivity(prisma, { commitOffsets }, trade);
    expect(commitOffsets).toHaveBeenCalledTimes(2);
    const failure = await prisma.failedDelivery.findFirstOrThrow();
    await expect(replay(prisma, failure.id, handlers)).rejects.toThrow();
    expect(await prisma.failedDelivery.findFirst()).toMatchObject({ attempts: 5, resolvedAt: null });
  } finally {
    await prisma.$executeRaw`ALTER TABLE "TradingActivity" DROP CONSTRAINT fail_one`;
  }
  const failure = await prisma.failedDelivery.findFirstOrThrow();
  expect(await replay(prisma, failure.id, handlers)).toBe("Resolved");
  expect(await replay(prisma, failure.id, handlers)).toBe("Already resolved");
  expect(await prisma.tradingActivity.count()).toBe(2);
  expect(handlers[groups.notifications]).not.toHaveBeenCalled();
  expect(await prisma.trade.count()).toBe(1);
});

it("previews cleanup and protects unpublished, recent, missing and failed deliveries", async () => {
  const [order, trade] = await activityMessages();
  const consumer = { commitOffsets: vi.fn() };
  await consumeActivity(prisma, consumer, trade);
  expect(await cleanOutbox(prisma, true)).toBe(0);
  await prisma.outboxEvent.updateMany({ data: { publishedAt: new Date(0) } });
  expect(await cleanOutbox(prisma)).toBe(1);
  expect(await prisma.outboxEvent.count()).toBe(2);
  await consumeActivity(prisma, consumer, order);
  expect(await cleanOutbox(prisma)).toBe(1);
  await deliverNotifications();
  expect(await cleanOutbox(prisma)).toBe(2);
  const event = tradingEventV1.parse(JSON.parse(order.message.value.toString()));
  await prisma.failedDelivery.create({ data: { groupId: groups.notifications,
    eventId: event.eventId, event, reason: "pending", attempts: 4 } });
  await prisma.outboxEvent.updateMany({ where: { type: "TradeExecuted" }, data: { publishedAt: null } });
  expect(await cleanOutbox(prisma, true)).toBe(0);
  await prisma.failedDelivery.updateMany({ data: { resolvedAt: new Date() } });
  expect(await cleanOutbox(prisma, true)).toBe(1);
  expect(await prisma.outboxEvent.findFirst()).toMatchObject({ publishedAt: null });
  expect(await prisma.tradingActivity.count()).toBe(2);
  expect(await prisma.notification.count()).toBe(1);
});
