import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, cp, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import kafkaJS from "kafkajs";
const api = fileURLToPath(new URL("../../../", import.meta.url));
const web = join(api, "../web");
const requireWeb = createRequire(join(web, "package.json"));
const { chromium, expect } = requireWeb("@playwright/test");

test("original dashboard trades through the V2 ledger", { timeout: 150000 }, async (t) => {
  assert.match(process.env.PGPASSWORD ?? "", /^[a-f0-9]{48}$/);
  process.env.DATABASE_URL = "postgresql://postgres:" + process.env.PGPASSWORD + "@127.0.0.1:15438/postgres";
  const origin = "http://localhost:3138";
  process.env.WEB_ORIGIN = origin;
  execFileSync(
    process.execPath,
    ["node_modules/prisma/build/index.js", "migrate", "deploy", "--config", "prisma7.config.ts"],
    { cwd: api, env: { ...process.env, NODE_OPTIONS: "" } },
  );
  const { default: prisma } = await import("../../../src/lib/prisma.ts");
  const { startSandbox } = await import("../../runtime.mjs");
  await prisma.stock.create({ data: { symbol: "AAPL", name: "Apple", priceCents: 22752 } });
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const kafka = new kafkaJS.Kafka({
    clientId: "dashboard-test",
    brokers: ["127.0.0.1:19095"],
    logLevel: kafkaJS.logLevel.ERROR,
  });
  const sandbox = await startSandbox({
    pool,
    kafka,
    origin,
    port: 0,
    lineage: "dashboard-test",
    monitor: false,
  });
  const work = await mkdtemp(join(tmpdir(), "dime-web-"));
  let server, browser;
  t.after(async () => {
    await browser?.close();
    server?.kill("SIGTERM");
    await sandbox.close();
    await pool.end();
    await prisma.$disconnect();
    await rm(work, { recursive: true, force: true });
  });
  // Run a separate Next dev server so existing local builds and user data stay untouched.
  for (const file of ["package.json", "tsconfig.json", "next.config.ts", "postcss.config.mjs", "src"])
    await cp(join(web, file), join(work, file), { recursive: true });
  await symlink(join(web, "node_modules"), join(work, "node_modules"), "dir");
  const url = "http://localhost:" + sandbox.port;
  server = spawn(
    process.execPath,
    [requireWeb.resolve("next/dist/bin/next"), "dev", "--webpack", "-p", "3138", "-H", "127.0.0.1"],
    {
      cwd: work,
      stdio: "inherit",
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        NEXT_TELEMETRY_DISABLED: "1",
        NEXT_PUBLIC_DIME_ENGINE: "v2",
        NEXT_PUBLIC_DIME_V2_ORIGIN: url,
      },
    },
  );
  for (let i = 0; i < 150; i++) {
    if (server.exitCode !== null) throw new Error("Next server exited");
    if (
      await fetch(origin).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await wait(200);
  }
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => {
    if (r.status() >= 400) console.log(r.status(), new URL(r.url()).pathname);
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  // Hold scripts to exercise the server-rendered page before React hydrates.
  const ready = Promise.withResolvers();
  const holdScripts = async route => {
    if (route.request().resourceType() === "script") await ready.promise;
    await route.continue();
  };
  const trace = page.context().tracing;
  await trace.start({ screenshots: true, snapshots: true });
  try {
    await page.route("**/*", holdScripts);
    try {
      await page.goto(origin, { waitUntil: "commit" });
      await expect(button("Sign in")).toBeDisabled();
    } finally {
      ready.resolve();
      await page.unrouteAll({ behavior: "wait" });
    }
    await expect(button("Sign in")).toBeEnabled({ timeout: 20000 });
    await button("Sign in").click();
    const dialog = page.getByRole("dialog", { name: "Sign in to Dime" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Create an account" }).click();
    await expect(page.getByRole("dialog", { name: "Create your account" })).toBeVisible();
  } catch (error) {
    const dir = process.env.DIME_DIAGNOSTICS ?? await mkdtemp(join(tmpdir(), "dime-signin-"));
    await mkdir(dir, { recursive: true });
    console.error("Sign-in diagnostics", dir, errors);
    await Promise.allSettled([
      page.screenshot({ path: join(dir, "signin.png") }),
      trace.stop({ path: join(dir, "signin.zip") }),
    ]);
    throw error;
  }
  // Stop recording before entering credentials or receiving session cookies.
  await trace.stop();
  await page.getByLabel("Email").fill("dashboard@example.test");
  await page.getByLabel("Password").fill("test-passphrase-2027");
  await button("Create account").click();
  await expect(page.getByRole("region", { name: "Account summary" })).toContainText("$100,000.00", {
    timeout: 15000,
  });
  await button("Add AAPL to watchlist").click();
  await expect(button("Remove AAPL from watchlist")).toBeVisible();
  await button("Buy").click();
  await page.getByLabel("Whole shares").fill("2");
  await button("Review order").click();
  await button("Confirm buy").click();
  await expect(page.getByText(/Bought 2 AAPL/)).toBeVisible();
  await expect(button("Notifications, 1 unread")).toBeVisible();
  await button("Buy").click();
  await button("Limit").click();
  await page.getByLabel("Whole shares").fill("3");
  await page.getByLabel("Limit price (USD)").fill("0.01");
  await button("Review order").click();
  await button("Confirm buy").click();
  await expect(page.getByText("$0.03 reserved")).toBeVisible();
  await button("View activity").click();
  await button("Cancel order").click();
  await expect(page.getByText("No pending orders")).toBeVisible();
  await expect(page.getByText(/3 of 3 cancelled/)).toBeVisible();
  await page.reload();
  await expect(button("Sell")).toBeEnabled({ timeout: 15000 });
  await expect(button("Remove AAPL from watchlist")).toBeVisible();
  await button("Sell").click();
  await button("Review order").click();
  await button("Confirm sell").click();
  await expect(page.getByText(/Sold 1 AAPL/)).toBeVisible();
  await button("Portfolio").click();
  await expect(page.getByText("AAPL", { exact: true }).first()).toBeVisible();
  assert.equal((await pool.query("SELECT quantity FROM dime_v2.positions")).rows[0].quantity, 1);
  assert.equal((await pool.query("SELECT count(*) FROM dime_v2.trades")).rows[0].count, "2");
  assert.equal(await prisma.order.count(), 0);
  // Use a smaller real API page to exercise pagination with the three orders above.
  await page.route("**/api/v2/orders?*", async (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set("limit", "2");
    await route.continue({ url: url.href });
  });
  await button("Activity").click();
  await button("Older").click();
  await expect(page.getByText("Order history · Page 2")).toBeVisible();
  await expect(button("Older")).toBeDisabled();
  await expect(page.getByText(/3 of 3 cancelled/)).toHaveCount(0);
  await button("Newer").click();
  await expect(page.getByText(/3 of 3 cancelled/)).toBeVisible();
  assert.deepEqual(errors, []);
});
