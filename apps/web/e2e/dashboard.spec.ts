import { test, expect } from "@playwright/test";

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
  await page.routeWebSocket("**/api/v1/ws", (ws) => {
    ws.onMessage((message) => {
      expect(JSON.parse(String(message))).toEqual({
        type: "subscribe",
        symbols: ["AAPL"],
      });
      ws.send(
        JSON.stringify({
          type: "prices",
          data: [
            {
              symbol: "AAPL",
              price: 101,
              updatedAt: new Date(Date.now() + 3000).toISOString(),
            },
          ],
        }),
      );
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
