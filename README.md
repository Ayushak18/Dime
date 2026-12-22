# Dime

A real-time stock market platform, built incrementally from a simple stock dashboard into an event-driven system — simulator, WebSockets, Redis, paper trading, a matching engine, and Kafka — each piece introduced only once a real problem calls for it.

## Status

Early-stage, actively being built. So far:

- REST API with a Postgres-backed stock list (`GET /api/v1/stocks`)
- Full auth flow: signup, login, logout, and refresh-token rotation, using `httpOnly` cookies
- Next.js frontend scaffolded, not yet wired to the API

Not yet built: market simulator, WebSockets, Redis, paper trading, matching engine, Kafka, deployment.

## Tech stack

- **API** — Node, Express 5, TypeScript (native ESM), Prisma, PostgreSQL
- **Web** — Next.js (App Router), React Compiler, Tailwind
- **Infra (local)** — Docker Compose (Postgres)
- **Auth** — JWT access tokens + rotating refresh tokens, both as `httpOnly` cookies

## Architecture at a glance

```
apps/
  api/   Express API — routes -> services -> Prisma -> Postgres
  web/   Next.js frontend (not yet connected to the API)
```

The API is versioned under `/api/v1`. `app.ts` builds and exports the configured Express app; `server.ts` only starts it listening — kept separate so the app can be tested without binding a port.

## Getting started

This is a monorepo without npm workspaces, so dependencies are installed per app.

**1. Start Postgres:**
```bash
docker compose up -d
```

**2. Install dependencies:**
```bash
npm install                 # root (just concurrently, for running both apps)
cd apps/api && npm install
cd ../web && npm install
```

**3. Configure environment variables:**
```bash
cp .env.example .env                  # root — Postgres credentials for Docker Compose
cp apps/api/.env.example apps/api/.env  # API — DATABASE_URL, JWT_SECRET, etc.
```

**4. Apply migrations and seed data:**
```bash
cd apps/api
npx prisma migrate dev
npm run db:seed
```

**5. Run both apps:**
```bash
# from the repo root
npm run dev
```

API runs on `http://localhost:4000`, web on `http://localhost:3000`.

## API tests

Start Docker, then run these commands from the repository root. The first two commands prepare a fresh checkout.

```bash
npm ci --prefix apps/api
npm run db:generate --prefix apps/api
npm test
npm run test:coverage
```

Vitest and Supertest exercise the Express app directly. Testcontainers starts a disposable PostgreSQL 16 database, applies the Prisma migrations and removes the container after the suite. You can leave the development server and Compose database stopped.

- Run price calculation tests without Docker with `npm run test:unit --prefix apps/api`.
- Type-check the API and tests with `npm run test:types --prefix apps/api`.
- Open `apps/api/coverage/index.html` after a coverage run. Coverage excludes generated Prisma code and `server.ts`. Tests invoke simulator ticks directly, so they do not exercise the timer.

Initial API coverage baseline (17 tests) — 97.18% lines, 86.66% branches, 100% functions.

## CI and delivery

[GitHub Actions](.github/workflows/ci.yml) runs **Test and build** on pushes and pull requests. It installs locked dependencies, generates the Prisma client, lints and type-checks both apps, runs the API suite against disposable PostgreSQL and builds both apps. Download the HTML coverage report from the workflow run under **Artifacts** for seven days.

Open a pull request when a branch is ready for review. The workflow has read-only repository permissions and never opens or merges a pull request. To block failing changes, require **Test and build** in the branch rules for `main`.

After a successful push to `main`, the [packaging script](.github/package.sh) checks the compiled API health endpoint and the standalone web homepage before publishing `dime-<commit SHA>` as a workflow artifact for 14 days. A merge into `main` also triggers this step. No hosting target is configured.

The archive targets Linux x64 with Node 22. Extract `dime.tar.gz` and supply runtime configuration separately. Apply migrations to the target database before starting the API. Run `node dist/server.js` from `api/` and `node server.js` from `web/`. The packaging check loads the API without starting its background simulator.

## API

| Method | Route | Description |
|---|---|---|
| GET | `/api/v1/health` | Health check |
| GET | `/api/v1/stocks` | List stocks |
| POST | `/api/v1/auth/signup` | Create an account |
| POST | `/api/v1/auth/login` | Log in, sets auth cookies |
| POST | `/api/v1/auth/refresh` | Rotate the refresh token, issue a new access token |
| POST | `/api/v1/auth/logout` | Invalidate the refresh token, clear cookies |

A ready-to-import Postman collection is at [`postman/Dime.postman_collection.json`](postman/Dime.postman_collection.json).

## Roadmap

1. **Live dashboard** — DB-backed stocks (done) → auth (done) → market simulator → testing and CI/CD (Phase 3.5) → WebSocket price feed → Redis pub/sub → frontend with Storybook → deploy
2. **Paper trading** — orders, holdings, P&L, an in-memory matching engine
3. **Kafka + alerts** — event-driven fan-out once there are real producers/consumers
4. **Proof** — load testing, metrics, a full architecture write-up

### Phase 3.5 — Testing and CI/CD

After the simulator is complete and before WebSockets, work through this checklist.

- [x] Set up Vitest, Supertest and an isolated PostgreSQL database with Testcontainers.
- [x] Write and run tests for existing auth flows, stock data and simulator behaviour. Fix regressions and record baseline coverage.
- [x] Configure lint, type checks, API tests, coverage and builds for pushes and pull requests.
- [x] Package and smoke-test successful builds from `main` for continuous delivery.
- [ ] Require the passing **Test and build** check before merging into `main`.
- [ ] Connect deployment when hosting is ready and verify each release with a health check.
- [ ] Verify the pipeline on a test branch by introducing a failing test, confirming it blocks merging, then fixing it and checking the successful run.

From this phase onward, include relevant tests with every feature and a regression test with each bug fix. Add component and browser tests as the dashboard takes shape.

### Phase 5 — Dashboard and Storybook

- [ ] **5.1** Set up Storybook in `apps/web` with the dashboard’s shared styles, typography and colours.
- [ ] **5.2** Build stock cards, charts, the watchlist and the connection indicator in isolation. Use fixed sample data to preview rising and falling prices, loading, empty, error and offline states.
- [ ] **5.3** Connect the dashboard to the API and WebSocket feed. Keep stories independent of the running backend.
- [ ] **5.4** Run Storybook builds and visual regression checks in CI. Add Playwright tests for key dashboard flows.

## License

ISC
