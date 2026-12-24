import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { execFileSync } from "node:child_process";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

let db: StartedPostgreSqlContainer;
let prisma: typeof import("../src/lib/prisma.ts").default;
let app: typeof import("../src/app.ts").default;
let simulator: typeof import("../src/services/simulator.service.ts");

beforeAll(async () => {
  db = await new PostgreSqlContainer("postgres:16").withDatabase("dime_test").start();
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
    await db?.stop();
  }
}, 30_000);

beforeEach(async () => {
  await prisma.user.deleteMany();
  await prisma.stock.deleteMany();
  simulator.setMode("normal");
});

const api = "/api/v1";
const auth = api + "/auth";
const modeUrl = api + "/simulator/mode";
const credentials = { email: "user@example.test", password: "test-password" };

it("reports health", async () => {
  await request(app).get(api + "/health").expect(200, { status: "ok" });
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
  simulator.setMode("crash");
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
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  try {
    simulator.setMode("crash");
    const quotes = await simulator.tick();
    expect(quotes).toEqual([{ symbol: "B", price: 199, updatedAt: expect.any(Date) }]);
    expect(log).toHaveBeenCalledWith("Price update failed for A:", expect.anything());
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
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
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
