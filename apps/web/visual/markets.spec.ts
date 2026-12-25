import { expect, test } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";

const { entries } = JSON.parse(
  readFileSync("storybook-static/index.json", "utf8"),
);
const screenshots = new Set([
  "markets-dashboard--overview",
  "markets-dashboard--empty-watchlist",
  "markets-dashboard--feed-error",
  "markets-stock-card--selected",
  "markets-stock-card--falling",
  "markets-price-chart--first-quote",
]);

// Serve the compiled stories directly inside Playwright, including in offline Docker.
const assets = resolve("storybook-static");
test.beforeEach(async ({ page }) => {
  await page.route("http://127.0.0.1:6137/**", (route) => {
    const url = new URL(route.request().url());
    const path = resolve(assets, "." + decodeURIComponent(url.pathname));
    if (!path.startsWith(assets + sep) || !existsSync(path)) {
      return route.fulfill({ status: 404 });
    }
    return route.fulfill({ path });
  });
});

for (const id of Object.keys(entries)) {
  test(id, async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-12-23T16:00:00Z"));
    await page.goto(`/iframe.html?id=${id}&viewMode=story`);
    const root = page.locator("#storybook-root");
    await expect(root.locator(":scope > *").first()).toBeVisible();
    if (id.endsWith("--empty-watchlist")) {
      await expect(root.getByText("Your watchlist is empty")).toBeVisible();
    }
    if (id.endsWith("--no-results")) {
      await expect(root.getByText("No matching stocks")).toBeVisible();
    }
    if (!screenshots.has(id)) return;
    await page.evaluate(() => document.fonts.ready);
    await expect(root).toHaveScreenshot(`${id}.png`);
    if (id === "markets-dashboard--overview") {
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(root).toHaveScreenshot("dashboard-mobile.png");
    }
  });
}
