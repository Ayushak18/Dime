import { test, expect } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/v1/portfolio", (route) =>
    route.fulfill({
      json: {
        data: {
          cashCents: "10000000",
          openingBalanceCents: "10000000",
          realizedPnlCents: "0",
          positions: [],
        },
      },
    }),
  );
});

test("inspect a stock and persist a filtered watchlist", async ({
  page,
}, info) => {
  await page.goto("/");
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: info.outputPath("dashboard.png"),
    fullPage: true,
  });
  await expect(page.getByText("Demo data")).toBeVisible();
  const selectedLine = page.locator(
    ".quote[aria-pressed=true] .spark polyline",
  );
  await expect(selectedLine).toHaveCSS("stroke", "rgb(0, 130, 96)");
  await page.getByRole("button", { name: /MSFT Microsoft/ }).click();
  await expect(selectedLine).toHaveCSS("stroke", "rgb(211, 54, 89)");
  await expect(page.getByRole("heading", { name: /Microsoft/ })).toBeVisible();
  await page.getByRole("button", { name: "1W" }).click();
  await expect(page.getByText("Period stats")).toBeVisible();
  await page.getByRole("slider").press("ArrowLeft");
  await expect(page.getByRole("slider")).toHaveAttribute(
    "aria-valuenow",
    "155",
  );
  await page.getByRole("button", { name: "Add MSFT to watchlist" }).click();
  await page.reload();
  await page.getByRole("button", { name: "Watchlist", exact: true }).click();
  await expect(page.getByRole("article")).toHaveCount(1);
  await page
    .getByRole("button", { name: "Remove MSFT from watchlist" })
    .click();
  await expect(page.getByText("Your watchlist is empty")).toBeVisible();
});

test("mobile search and signup controls fit the viewport", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto("/");
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: info.outputPath("dashboard.png"),
    fullPage: true,
  });
  await page.getByRole("searchbox").fill("alphabet");
  await expect(page.getByRole("article")).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Create an account" }).click();
  await expect(page.getByRole("dialog")).toHaveAccessibleName(
    "Create your account",
  );
});

test("sign in, subscribe and replace the demo with live quotes", async ({
  page,
}) => {
  const email = "test.dashboard.notifications@example.test";
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/portfolio")) return route.fallback();
    if (path.endsWith("/watchlist"))
      return route.fulfill({ json: { data: [] } });
    const data = path.endsWith("/stocks/history")
      ? [
          {
            symbol: "AAPL",
            name: "Apple Inc.",
            points: [{ time: Date.now(), price: 100 }],
          },
        ]
      : { id: "test", email };
    return route.fulfill({ json: { status: "ok", data } });
  });
  let sendTick: (price: number, time: number) => void;
  await page.routeWebSocket("**/api/v1/ws", (ws) => {
    sendTick = (price, time) =>
      ws.send(
        JSON.stringify({
          type: "prices",
          data: [
            { symbol: "AAPL", price, updatedAt: new Date(time).toISOString() },
          ],
        }),
      );
    ws.onMessage((message) => {
      expect(JSON.parse(String(message))).toEqual({
        type: "subscribe",
        symbols: ["AAPL"],
      });
      sendTick(101, Date.now() + 3000);
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Sign in" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByLabel("Password").fill("test-password");
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Simulator live")).toBeVisible();
  await expect(page.getByRole("article")).toContainText("$101.00");
  await expect(page.getByText("Volume")).toHaveCount(0);
  const marker = page.locator(".plot .last");
  const pulse = () =>
    marker.evaluate((el) => getComputedStyle(el, "::after").animationName);
  await expect.poll(pulse).toBe("price-pulse");
  expect(
    await marker.evaluate((el) => {
      const dot = getComputedStyle(el, "::before");
      return [dot.opacity, dot.backgroundColor, dot.animationName];
    }),
  ).toEqual(["1", "rgb(36, 94, 255)", "none"]);
  const top = () => marker.evaluate((el) => parseFloat(el.style.top));
  await expect.poll(top).toBeLessThan(11);
  // Record the first intermediate frame and check the SVG endpoint stays attached.
  const movement = marker.evaluate(
    (el) =>
      new Promise<boolean>((resolve) => {
        const deadline = performance.now() + 2000;
        function sample() {
          const y = parseFloat(el.style.top);
          if (y > 12 && y < 89) {
            const line =
              document.querySelector<SVGPolylineElement>(".trace polyline")!;
            const tip = line.points.getItem(line.points.numberOfItems - 1);
            resolve(Math.abs(tip.y / 3 - y) < 0.01);
          } else if (performance.now() > deadline) resolve(false);
          else requestAnimationFrame(sample);
        }
        sample();
      }),
  );
  sendTick!(99, Date.now() + 6000);
  expect(await movement).toBe(true);
  await expect.poll(top).toBeGreaterThan(89);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(pulse).toBe("none");
  sendTick!(102, Date.now() + 9000);
  await expect(marker).toHaveText("102.00");
  expect(await top()).toBeLessThan(11);
  await page.getByLabel("Account", { exact: true }).click();
  const address = page.getByText(email, { exact: true });
  await expect(address).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  expect(await address.evaluate((el) => el.getClientRects().length)).toBe(1);
  await page.setViewportSize({ width: 320, height: 640 });
  await expect(address).toBeInViewport({ ratio: 1 });
  expect(await address.evaluate((el) => el.getClientRects().length)).toBe(2);
  await page.getByText("Sign out").click();
  await expect(page.getByText("Demo data")).toBeVisible();
});

test("retry a failed market snapshot without losing the account", async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem("dime:signed-in", "1"));
  await page.route("**/api/v1/auth/me", (route) =>
    route.fulfill({
      json: { data: { id: "test", email: "test@example.test" } },
    }),
  );
  await page.route("**/api/v1/watchlist", (route) =>
    route.fulfill({ json: { data: [] } }),
  );
  let available = false;
  await page.route("**/api/v1/stocks/history", (route) =>
    available
      ? route.fulfill({
          json: {
            data: [
              {
                symbol: "AAPL",
                name: "Apple Inc.",
                points: [{ time: Date.now(), price: 100 }],
              },
            ],
          },
        })
      : route.fulfill({ status: 503 }),
  );
  await page.routeWebSocket("**/api/v1/ws", (ws) => {
    ws.onMessage(() =>
      ws.send(
        JSON.stringify({
          type: "prices",
          data: [
            {
              symbol: "AAPL",
              price: 102,
              updatedAt: new Date(Date.now() + 3000).toISOString(),
            },
          ],
        }),
      ),
    );
  });
  await page.goto("/");
  await expect(page.getByText("Prices unavailable")).toBeVisible();
  available = true;
  await expect(page.getByText("Simulator live")).toBeVisible();
  await expect(page.getByRole("article")).toContainText("$102.00");
});

test("restore account stars and filter stored ticks after reload", async ({
  page,
}) => {
  const now = Date.now();
  let saved = false;
  await page.addInitScript(() => localStorage.setItem("dime:signed-in", "1"));
  await page.route("**/api/v1/auth/me", (route) =>
    route.fulfill({ json: { data: { id: "user", email: "me@example.test" } } }),
  );
  await page.route("**/api/v1/stocks/history", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            symbol: "AAPL",
            name: "Apple Inc.",
            points: [30, 10, 1].map((age) => ({
              time: now - age * 60000,
              price: 100 + age,
            })),
          },
        ],
      },
    }),
  );
  await page.route("**/api/v1/watchlist", (route) =>
    route.fulfill({ json: { data: saved ? ["AAPL"] : [] } }),
  );
  await page.route("**/api/v1/watchlist/AAPL", (route) => {
    saved = route.request().method() === "PUT";
    return route.fulfill({ status: 204 });
  });
  await page.routeWebSocket("**/api/v1/ws", (ws) => {
    ws.onMessage(() =>
      ws.send(
        JSON.stringify({
          type: "prices",
          data: [
            {
              symbol: "AAPL",
              price: 105,
              updatedAt: new Date(now).toISOString(),
            },
          ],
        }),
      ),
    );
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Add AAPL to watchlist" }).click();
  await expect(
    page.getByRole("button", { name: "Remove AAPL from watchlist" }),
  ).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Watchlist", exact: true }).click();
  const plot = page.getByRole("slider");
  await expect(plot).toHaveAttribute("aria-valuemax", "3");
  await page.getByRole("button", { name: "15m" }).click();
  await expect(plot).toHaveAttribute("aria-valuemax", "2");
  await page.getByRole("button", { name: "5m", exact: true }).click();
  await expect(plot).toHaveAttribute("aria-valuemax", "1");
  await page
    .getByRole("button", { name: "Remove AAPL from watchlist" })
    .click();
  await expect(page.getByText("Your watchlist is empty")).toBeVisible();
});
