# Dime dashboard

Run `npm run dev` from the repository root to start the web app and API. Open http://localhost:3000. Guests can explore fixed demo data without the API by running `npm run dev` from this directory.

Sign in or register to load the stock snapshot and subscribe to the simulator. Live charts keep the latest 1,200 observations per symbol in memory. Reloading starts a new chart. Historical ranges and volume are demo-only. Watchlists are saved in local storage separately for each account and the demo.

The default API is `http://localhost:4000/api/v1`. To change it, set `NEXT_PUBLIC_API_URL` before building, including the version path without a trailing slash. Set the API’s `WEB_ORIGIN` to the web origin. Use the same hostname for both services so cookies reach the WebSocket.

## Development checks

Run these commands in `apps/web`.

- `npm run storybook` opens isolated component examples on port 6006.
- `npm run build-storybook` builds the static examples.
- `npm run lint` and `npm run typecheck` check the source.
- Install Chromium once with `npx playwright install --only-shell chromium`. Run `npm run build` followed by `npm run test:e2e`. Playwright starts a local production server on port 3137 and mocks the API and WebSocket. Desktop and mobile screenshots go into `test-results`.
