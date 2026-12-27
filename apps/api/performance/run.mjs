import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { GenericContainer } from "testcontainers";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const tmp = mkdtempSync(join(tmpdir(), "dime-k6-"));
const children = [];
let db, redis, prisma;
try {
  db = await new PostgreSqlContainer("postgres:16")
    .withDatabase("dime_bench")
    .start();
  redis = await new GenericContainer("redis:7-alpine")
    .withExposedPorts(6379)
    .start();
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  probe.close();
  Object.assign(process.env, {
    DATABASE_URL: db.getConnectionUri(),
    REDIS_URL: "redis://" + redis.getHost() + ":" + redis.getMappedPort(6379),
    JWT_SECRET: randomUUID(),
    JWT_EXPIRES_IN: "30m",
    METRICS_PORT: "0",
    LOG_FILES: "off",
    LOG_LEVEL: "info",
    PORT: String(port),
  });
  execFileSync(process.execPath, [
    "node_modules/prisma/build/index.js",
    "migrate",
    "deploy",
    "--config",
    "prisma7.config.ts",
  ]);
  prisma = (await import("../dist/lib/prisma.js")).default;
  execFileSync("npm", ["run", "db:seed"]);
  for (const [file, ready] of [
    ["server", "api.listening"],
    ["worker", "simulator.ready"],
  ]) {
    const child = spawn(process.execPath, ["dist/" + file + ".js"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(child);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("startup timeout " + file)),
        15000,
      );
      child.stdout.on("data", (b) => {
        if (b.includes(ready)) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on("exit", () => {
        clearTimeout(timer);
        reject(Error(file + " exited"));
      });
    });
  }
  const tokens = [];
  for (let i = 1; i <= 25; i++) {
    for (const action of ["signup", "login"]) {
      const r = await fetch(
        "http://127.0.0.1:" + port + "/api/v1/auth/" + action,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "bench" + i + "@example.test",
            password: "test-password",
          }),
        },
      );
      if (!r.ok) throw Error(action + " " + r.status);
      if (action === "login")
        tokens.push(
          r.headers.get("set-cookie").match(/accessToken=([^;]+)/)[1],
        );
      await r.text();
    }
  }
  const path = join(tmp, "tokens.json");
  writeFileSync(path, JSON.stringify(tokens), { mode: 0o600 });
  const profile = process.argv.includes("--stress")
    ? [
        ["orders", 25],
        ["mixed", 100],
        ["mixed", 250],
        ["ramp", 250],
        ["mixed", 25],
        ["paced", 100, "60s"],
      ]
    : [
        ["stocks", 5],
        ["login", 5],
        ["orders", 25],
        ["sockets", 100],
        ["paced", 100, "30s"],
        ["mixed", 25],
        ["mixed", 100],
        ["mixed", 250],
        ["mixed", 25],
      ];
  for (const [mode, users, duration = "10s"] of profile) {
    const child = spawn(
      "k6",
      [
        "run",
        "--quiet",
        "--log-output=stderr",
        "--log-format=raw",
        "--no-usage-report",
        "--address=",
        "-e",
        "TOKENS=" + path,
        "-e",
        "MODE=" + mode,
        "-e",
        "USERS=" + users,
        "-e",
        "PORT=" + port,
        "-e",
        "DURATION=" + duration,
        "performance/workload.js",
      ],
      { stdio: "inherit" },
    );
    const [code] = await once(child, "exit");
    if (code === 99) process.exitCode = 1;
    else if (code !== 0) throw Error("k6 exit " + code);
    await wait(500);
  }
  const wallets = await prisma.wallet.findMany();
  let differences = 0;
  for (const wallet of wallets) {
    const ledger = await prisma.walletTransaction.aggregate({
      where: { userId: wallet.userId },
      _sum: { amountCents: true },
    });
    if (
      ledger._sum.amountCents !== wallet.balanceCents ||
      wallet.balanceCents < 0n
    )
      differences++;
  }
  const audit = {
    wallets: wallets.length,
    differences,
    orders: await prisma.order.count(),
    fills: await prisma.order.count({ where: { status: "FILLED" } }),
    trades: await prisma.trade.count(),
    shares: (await prisma.holding.aggregate({ _sum: { quantity: true } }))._sum
      .quantity,
    outbox: await prisma.outboxEvent.count(),
  };
  console.log(JSON.stringify(audit));
  if (
    differences ||
    audit.fills !== 250 ||
    audit.shares !== 250 ||
    audit.orders !== 250 ||
    audit.trades !== 250
  )
    process.exitCode = 1;
} finally {
  for (const child of children) child.kill();
  await prisma?.$disconnect();
  rmSync(tmp, { recursive: true, force: true });
  await Promise.all([db?.stop(), redis?.stop()]);
}
