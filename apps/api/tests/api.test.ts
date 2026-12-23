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
    await simulator.tick();
    expect(log).toHaveBeenCalledWith("Price update failed for A:", expect.anything());
    const stocks = await prisma.stock.findMany({ orderBy: { symbol: "asc" } });
    expect(stocks.map(stock => stock.priceCents)).toEqual([10000, 19900]);
  } finally {
    random.mockRestore();
    log.mockRestore();
    await prisma.$executeRaw`ALTER TABLE "Stock" DROP CONSTRAINT freeze_a`;
  }
});
