import { expect, test } from "@playwright/test";

for (const width of [1440, 390]) {
  test(
    "trade, retry and track live returns at " + width + "px",
    async ({ page }) => {
      await page.setViewportSize({ width, height: 880 });
      await page.addInitScript(() =>
        localStorage.setItem("dime:signed-in", "1"),
      );
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const keys: string[] = [];
      let tick: (price: number) => void;
      const now = Date.now();
      let time = now;
      let price = 100;
      const orders = new Map();
      let held = 0,
        cash = 10000000,
        realized = 0;
      let rejectSale = true;
      await page.routeWebSocket("**/api/v1/ws", (ws) => {
        tick = (next: number) => {
          price = next;
          time += 3000;
          ws.send(
            JSON.stringify({
              type: "prices",
              data: [
                {
                  symbol: "AAPL",
                  price,
                  updatedAt: new Date(time).toISOString(),
                },
              ],
            }),
          );
        };
        ws.onMessage(() => tick(100));
      });
      await page.route("**/api/v1/**", (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        const ok = (data: unknown, status = 200) =>
          route.fulfill({ status, json: { status: "ok", data } });
        if (path.endsWith("/auth/me"))
          return ok({ id: "tester", email: "trading@example.test" });
        if (path.endsWith("/watchlist")) return ok([]);
        if (path.endsWith("/stocks/history"))
          return ok(
            ["AAPL", "MSFT", "GOOGL"].map((symbol, i) => ({
              symbol,
              name: ["Apple Inc.", "Microsoft", "Alphabet"][i],
              points: Array.from({ length: 60 }, (_, n) => ({
                price: 99 + Math.sin(n / 3) * 0.25 + n / 60,
                time: now - (60 - n) * 3000,
              })),
            })),
          );
        if (path.endsWith("/portfolio"))
          return ok({
            cashCents: String(cash),
            openingBalanceCents: "10000000",
            realizedPnlCents: String(realized),
            positions: held
              ? [
                  {
                    symbol: "AAPL",
                    quantity: held,
                    costBasisCents: String(held * 10000),
                    priceCents: String(price * 100),
                    averagePriceCents: "10000",
                    quoteUpdatedAt: new Date(time).toISOString(),
                  },
                ]
              : [],
          });
        if (path.endsWith("/orders") && req.method() === "GET")
          return ok([...orders.values()].reverse());
        if (path.endsWith("/orders")) {
          const key = req.headers()["idempotency-key"];
          keys.push(key);
          const { side, quantity, symbol } = req.postDataJSON();
          expect(req.postDataJSON()).toEqual({
            side,
            quantity,
            symbol: "AAPL",
          });
          if (orders.has(key)) return ok(orders.get(key));
          if (side === "SELL" && rejectSale) {
            rejectSale = false;
            return route.fulfill({
              status: 409,
              json: { message: "Insufficient shares" },
            });
          }
          const delta = side === "BUY" ? quantity : -quantity;
          held += delta;
          cash -= delta * price * 100;
          if (delta < 0) realized += (price - 100) * quantity * 100;
          const order = {
            id: key,
            stock: { symbol },
            side,
            quantity,
            trades: [
              {
                id: key,
                priceCents: price * 100,
                quantity,
                executedAt: new Date(time).toISOString(),
              },
            ],
          };
          orders.set(key, order);
          if (side === "BUY") return route.abort();
          return ok(order, 201);
        }
        return route.abort();
      });
      await page.goto("/");
      const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
      const summary = page.getByRole("region", { name: "Account summary" });
      await expect(summary).toContainText("$100,000.00");
      await expect(button("Sell")).toBeDisabled();
      const fits = async () =>
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
      await fits();
      await button("Buy").click();
      const quantity = page.getByLabel("Whole shares");
      await quantity.fill("1001");
      await expect(button("Review order")).toBeDisabled();
      await quantity.fill("2");
      await button("Review order").click();
      await expect(page.getByRole("dialog")).toContainText("$99,800.00");
      await button("Edit quantity").click();
      expect(keys).toHaveLength(0);
      await button("Review order").click();
      const bounds = await page.getByRole("dialog").boundingBox();
      if (width === 390) {
        expect(bounds!.y).toBeGreaterThan(100);
        expect(bounds!.y + bounds!.height).toBeCloseTo(880, 0);
      } else {
        expect(bounds!.x + bounds!.width).toBeCloseTo(width, 0);
      }
      await button("Confirm buy").click();
      await button("Retry same order").click();
      await expect(page.getByText(/Bought 2 AAPL/)).toBeVisible();
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBe(keys[0]);
      await expect(summary).toContainText("$99,800.00");
      tick!(110);
      await expect(summary).toContainText("+$20.00");
      await button("Portfolio").click();
      await expect(page.getByText("10.00%", { exact: true })).toBeVisible();
      await fits();
      await page.locator(".trade-list button").click();
      await button("Sell").click();
      await button("Limit").click();
      await expect(
        page.getByLabel("Limit price (USD)"),
      ).toHaveAccessibleDescription(
        /at or above it, your order can fill right away/,
      );
      await button("Market").click();
      await expect(page.locator("#order-info")).toContainText("Sell now");
      await button("Stop").click();
      await expect(page.locator("#order-info")).toContainText("market sell");
      await page.getByLabel("Stop price (USD)").fill("111");
      await expect(button("Review order")).toBeDisabled();
      await button("Stop Limit").click();
      await expect(page.locator("#order-info")).toContainText("sell limit");
      await button("Market").click();
      await quantity.fill("3");
      await expect(button("Review order")).toBeDisabled();
      await quantity.fill("1");
      await button("Review order").click();
      await button("Confirm sell").click();
      await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
        "Insufficient shares",
      );
      await button("Review order").click();
      await button("Confirm sell").click();
      await expect(summary).toContainText("$99,910.00");
      await expect(summary.getByText("+$10.00")).toHaveCount(2);
      await button("View activity").click();
      await expect(page.locator(".trade-list button")).toHaveCount(2);
      await fits();
      expect(errors).toEqual([]);
    },
  );
}

for (const width of [1440, 390]) {
  for (const kind of ["Limit", "Stop", "Stop Limit"]) {
    const stop = kind !== "Limit";
    const limit = kind !== "Stop";
    const prices = {
      ...(stop && { stopPriceCents: 10500 }),
      ...(limit && { limitPriceCents: stop ? 10600 : 9950 }),
    };
    const reserve = (prices.limitPriceCents ?? prices.stopPriceCents!) * 3;
    test(
      "place and cancel " + kind + " at " + width + "px",
      async ({ page }) => {
        await page.setViewportSize({ width, height: 880 });
        await page.addInitScript(() =>
          localStorage.setItem("dime:signed-in", "1"),
        );
        const order = {
          id: "pending",
          stock: { symbol: "AAPL" },
          symbol: "AAPL",
          side: "BUY",
          quantity: 3,
          remaining: 3,
          status: stop ? "WAITING" : "OPEN",
          ...prices,
          trades: [],
        };
        let sent = false,
          cancelled = false;
        await page.routeWebSocket("**/api/v1/ws", (ws) =>
          ws.onMessage(() =>
            ws.send(
              JSON.stringify({
                type: "prices",
                data: [
                  {
                    symbol: "AAPL",
                    price: 100,
                    updatedAt: new Date().toISOString(),
                  },
                ],
              }),
            ),
          ),
        );
        await page.route("**/api/v1/**", (route) => {
          const req = route.request(),
            path = new URL(req.url()).pathname;
          const ok = (data: unknown) =>
            route.fulfill({ json: { status: "ok", data } });
          if (path.endsWith("/auth/me"))
            return ok({ id: "limit", email: "limit@example.test" });
          if (path.endsWith("/watchlist")) return ok([]);
          if (path.endsWith("/stocks/history"))
            return ok([
              {
                symbol: "AAPL",
                name: "Apple",
                points: [{ time: Date.now() - 3000, price: 100 }],
              },
            ]);
          if (path.endsWith("/portfolio")) {
            const reserved = sent && !cancelled ? reserve : 0;
            return ok({
              cashCents: "10000000",
              openingBalanceCents: "10000000",
              availableCashCents: String(10000000 - reserved),
              reservedCashCents: String(reserved),
              openOrders: reserved ? [order] : [],
              positions: [],
              realizedPnlCents: "0",
            });
          }
          if (path.endsWith("/orders/pending") && req.method() === "DELETE") {
            cancelled = true;
            order.status = "CANCELLED";
            return ok(order);
          }
          if (path.endsWith("/orders") && req.method() === "POST") {
            expect(req.postDataJSON()).toEqual({
              symbol: "AAPL",
              quantity: 3,
              side: "BUY",
              ...prices,
            });
            expect(req.headers()["idempotency-key"]).toBeTruthy();
            sent = true;
            return ok(order);
          }
          if (path.endsWith("/orders")) return ok([order]);
          return route.abort();
        });
        await page.goto("/");
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        await button("Buy").click();
        await expect(page.locator("#order-info")).toContainText("Buy now");
        await button(kind).click();
        await page.getByLabel("Whole shares").fill("3");
        const trigger = page.getByLabel("Stop price (USD)");
        const price = page.getByLabel("Limit price (USD)");
        await expect(trigger).toHaveCount(stop ? 1 : 0);
        await expect(price).toHaveCount(limit ? 1 : 0);
        if (stop) {
          await expect(trigger).toHaveAccessibleDescription(
            limit ? /buy limit becomes active/ : /market buy is triggered/,
          );
          await trigger.fill("100");
          await expect(button("Review order")).toBeDisabled();
          await trigger.fill("105.00");
        }
        if (limit) {
          if (!stop)
            await expect(price).toHaveAccessibleDescription(
              /at or below it, your order can fill right away/,
            );
          await price.fill("99.555");
          await expect(button("Review order")).toBeDisabled();
          await price.fill(stop ? "106.00" : "99.50");
        }
        await button("Review order").click();
        if (limit) await expect(price).toHaveAttribute("readonly", "");
        if (stop) await expect(trigger).toHaveAttribute("readonly", "");
        expect(
          await page
            .getByRole("dialog")
            .evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
        await button("Confirm buy").click();
        await expect(
          page.getByText("$" + (reserve / 100).toFixed(2) + " reserved"),
        ).toBeVisible();
        await button("View activity").click();
        await expect(page.getByText("0 of 3 filled")).toBeVisible();
        if (stop)
          await expect(page.locator(".pending-row")).toContainText(
            "Waiting for $105.00",
          );
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        await button("Cancel order").click();
        await expect(page.getByText("No pending orders")).toBeVisible();
        await expect(page.getByText(/3 of 3 cancelled/)).toBeVisible();
        await expect(
          page.getByText("$100,000.00", { exact: true }),
        ).toHaveCount(2);
        expect(cancelled).toBe(true);
      },
    );
  }
}
