# Dime dashboard

Run `npm run dev` from the repository root to start the dashboard with V2. Use the root command `npm run dev:v1` for V1. Open http://localhost:3000. Guests can explore fixed demo data without the API by running `npm run dev` from this directory.

Sign in to load up to 1,200 stored simulator ticks per symbol and subscribe to live updates. The 5m, 15m and 1H chart windows end at the latest observed tick. Reloading restores the available history. Longer ranges and volume use demo data only. Signed-in watchlists use PostgreSQL and import previously saved account stars on first load. Demo stars stay in this browser.

Development defaults to `http://localhost:4000/api/v1`. Production defaults to same-origin `/api/v1` with WebSockets on the same host. To change it, set `NEXT_PUBLIC_API_URL` before building, including the version path without a trailing slash. Set the API’s `WEB_ORIGIN` to the web origin. Use the same hostname for both services so cookies reach the WebSocket.

## Development checks

Run these commands in `apps/web`.

- `npm run storybook` opens isolated component examples on port 6006.
- `npm run build-storybook` builds the static examples.
- `npm run lint` and `npm run typecheck` check the source.
- Install Chromium once with `npx playwright install --only-shell chromium`. Run `npm run build` followed by `npm run test:e2e`. Playwright starts a local production server on port 3137 and mocks the API and WebSocket. Desktop and mobile screenshots go into `test-results`.

## Visual checks

From `apps/web`, start Docker and run the following commands after installing dependencies.

```sh
npm run build-storybook
npm run test:visual:linux -- --update-snapshots=none
```

GitHub Actions uses this same command on Ubuntu. The script runs Linux x64 Chromium from the Playwright image matching the installed test package. The first run downloads the image. Apple Silicon uses emulation, so allow extra time. Playwright serves the static files offline without binding a local port. A fixed clock, locale and viewport keep the results repeatable.

Inspect any differences under `test-results/visual` or in the CI artifact `storybook-differences`. For an intentional change, rebuild Storybook, then update just the affected story, for example with `npm run test:visual:linux -- --update-snapshots=all -g markets-stock-card--selected`. Review the PNGs in `visual/baselines` before committing. CI never updates them.

For a quick rendering check without Docker or image comparisons, install local Chromium as above and run `npm run test:visual -- --ignore-snapshots`.
