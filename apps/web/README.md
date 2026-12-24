# Dime dashboard

Run `npm run dev` from the repository root to start the web app and API. Open http://localhost:3000. Guests can explore fixed demo data without the API by running `npm run dev` from this directory.

Sign in to load up to 1,200 stored simulator ticks per symbol and subscribe to live updates. The 5m, 15m and 1H chart windows end at the latest observed tick. Reloading restores the available history. Longer ranges and volume use demo data only. Signed-in watchlists use PostgreSQL and import previously saved account stars on first load. Demo stars stay in this browser.

The default API is `http://localhost:4000/api/v1`. To change it, set `NEXT_PUBLIC_API_URL` before building, including the version path without a trailing slash. Set the API’s `WEB_ORIGIN` to the web origin. Use the same hostname for both services so cookies reach the WebSocket.

## Development checks

Run these commands in `apps/web`.

- `npm run storybook` opens isolated component examples on port 6006.
- `npm run build-storybook` builds the static examples.
- `npm run lint` and `npm run typecheck` check the source.
- Install Chromium once with `npx playwright install --only-shell chromium`. Run `npm run build` followed by `npm run test:e2e`. Playwright starts a local production server on port 3137 and mocks the API and WebSocket. Desktop and mobile screenshots go into `test-results`.

## Visual checks

Run `npm run build-storybook` followed by `npm run test:visual` in `apps/web`. The tests use Python 3 to serve the static build on loopback port 6137. Playwright opens each story in Chromium and compares selected views with the PNGs in `visual/baselines`. The date, timezone, language and viewport are fixed for repeatability.

The baselines were captured on Apple Silicon macOS. GitHub Actions uses a macOS runner for these checks. Other platforms can still check rendering with `npm run test:visual -- --ignore-snapshots`.

When an image changes, inspect the expected, actual and difference images in `test-results/visual` or the CI artifact `storybook-differences`. For intentional changes, rebuild Storybook and regenerate only the affected story on macOS, for example with `npm run test:visual -- --update-snapshots -g markets-stock-card--selected`. Review the image before committing it. CI never updates the reference images.
