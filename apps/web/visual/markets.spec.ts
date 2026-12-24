import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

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
