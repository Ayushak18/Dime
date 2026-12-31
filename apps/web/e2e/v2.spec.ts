import { test, expect } from "@playwright/test";

for (const width of [390, 1280]) {
  test("V2 pending receipt and rejection at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    await page.route("**/api/v1/auth/me", (route) =>
      route.fulfill({
        json: { data: { id: "paper", email: "paper@example.com" } },
      }),
    );
    let requests = 0;
    await page.route("**/api/v2/**", async (route) => {
      const request = route.request();
      const headers = {
        "Access-Control-Allow-Origin": "http://localhost:3137",
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Headers": "Idempotency-Key,Content-Type",
        "Access-Control-Allow-Methods": "GET,POST,DELETE",
      };
      if (request.method() === "OPTIONS")
        return route.fulfill({ status: 204, headers });
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/account"))
        return route.fulfill({
          headers,
          json: {
            wallet: {
              balance_cents: "10000",
              available_cents: "10000",
              reserved_cents: "0",
            },
            quotes: [{ symbol: "AAPL", price_cents: 100 }],
            nextOffset: "1",
          },
        });
      if (path.endsWith("/orders")) {
        expect(request.headers()["idempotency-key"]).toBeTruthy();
        expect(request.postDataJSON().terms).toEqual({
          kind: "LIMIT",
          limitPriceCents: 95,
        });
        return route.fulfill({
          headers,
          status: 202,
          json: { commandId: "id", status: "PENDING" },
        });
      }
      if (!requests++) return route.fulfill({ headers, status: 404 });
      return route.fulfill({
        headers,
        json: { status: "REJECTED", reason: "INSUFFICIENT_FUNDS" },
      });
    });
    await page.goto("/v2");
    await page.getByLabel("Order type").selectOption("LIMIT");
    await page.getByLabel("Limit price").fill("0.95");
    const button = page.getByRole("button", { name: "Buy AAPL" });
    await button.click();
    await expect(page.getByRole("status")).toContainText("Pending");
    await expect(button).toBeDisabled();
    await expect(page.getByRole("status")).toContainText("insufficient funds");
    await expect(button).toBeEnabled();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}
