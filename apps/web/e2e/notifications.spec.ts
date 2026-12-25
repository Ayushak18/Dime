import { test, expect } from "@playwright/test";

for (const width of [390, 1440]) {
  test(
    "recover and read trade notifications at " + width,
    async ({ page }, info) => {
      await page.setViewportSize({ width, height: 860 });
      await page.addInitScript(() =>
        localStorage.setItem("dime:signed-in", "1"),
      );
      const at = new Date().toISOString();
      const items = [
        {
          id: "a",
          kind: "TRIGGERED",
          message: "AAPL · Stop reached. Your limit order is open.",
          occurredAt: at,
          readAt: null as string | null,
        },
      ];
      let publish: (id?: string) => void;
      let portfolioReads = 0;
      await page.routeWebSocket("**/api/v1/ws", (ws) => {
        publish = (id) =>
          ws.send(JSON.stringify({ type: "notifications", id }));
        ws.onMessage(() =>
          ws.send(
            JSON.stringify({
              type: "prices",
              data: [{ symbol: "AAPL", price: 150, updatedAt: at }],
            }),
          ),
        );
      });
      await page.route("**/api/v1/**", (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        const ok = (data: unknown) =>
          route.fulfill({ json: { status: "ok", data } });
        if (path.endsWith("/auth/me"))
          return ok({ id: "tester", email: "tester@example.test" });
        if (path.endsWith("/watchlist")) return ok([]);
        if (path.endsWith("/stocks/history"))
          return ok([
            {
              symbol: "AAPL",
              name: "Apple Inc.",
              points: [{ time: Date.now(), price: 150 }],
            },
          ]);
        if (path.endsWith("/portfolio")) {
          portfolioReads++;
          return ok({
            cashCents: "10000000",
            openingBalanceCents: "10000000",
            realizedPnlCents: "0",
            positions: [],
          });
        }
        if (path.endsWith("/notifications"))
          return ok({ items, unread: items.filter((i) => !i.readAt).length });
        if (path.endsWith("/read") && req.method() === "PATCH") {
          const id = path.split("/").at(-2);
          for (const item of items)
            if (id === "all" || id === item.id) item.readAt = at;
          return ok({ updated: 1 });
        }
        return route.abort();
      });
      await page.goto("/");
      const bell = (count: number) =>
        page.getByRole("button", {
          name: "Notifications, " + count + " unread",
        });
      await expect(bell(1)).toBeVisible();
      await expect(page.getByText("Simulator live")).toBeVisible();
      await expect(page.locator(".alert-toast")).toHaveCount(0);
      const before = portfolioReads;
      items.unshift({
        id: "b",
        kind: "FILLED",
        message: "Bought 2 AAPL at $150.00 avg",
        occurredAt: at,
        readAt: null,
      });
      publish!("b");
      await expect(page.locator(".alert-toast")).toContainText("Order filled");
      await expect.poll(() => portfolioReads).toBeGreaterThan(before);
      await bell(2).click();
      const panel = page.getByRole("region", { name: "Trade notifications" });
      await expect(panel).toContainText("Stop triggered");
      await expect(panel).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: info.outputPath("inbox.png") });
      await panel.getByRole("button", { name: /Mark as read: Bought/ }).click();
      await expect(bell(1)).toBeVisible();
      await panel.getByRole("button", { name: "Mark all as read" }).click();
      await expect(bell(0)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(panel).toBeHidden();
      await page.reload();
      await bell(0).click();
      await expect(panel).toContainText("Bought 2 AAPL");
      await expect(panel.getByRole("button", { name: /Mark/ })).toHaveCount(0);
    },
  );
}
