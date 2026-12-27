# Dime performance testing

Run from the repository root with Docker Desktop running, k6 on PATH and the usual API dependencies and Prisma client installed.

```sh
npm run bench
npm run bench -- --stress
```

The first command exercises stocks, login, trading, WebSockets and mixed reads. The second repeats trading and compares bursts with a gradual ramp, followed by a recovery check and a longer paced run. Both intentionally generate high local load. Each creates disposable PostgreSQL and Redis containers, deploys migrations, seeds three symbols, and starts a compiled API and simulator on separate test infrastructure. No running Dime stack is required.

k6 prints one JSON summary per workload. The wrapper continues after a threshold failure to capture recovery and the final database audit, then exits nonzero. Redirect stdout to save results separately from stderr. A burst can generate substantial error logs. Do not commit raw logs or temporary credentials.

- Read workloads rotate equally through stocks, wallet, portfolio and orders. Paced clients wait 500 ms after each request. Other HTTP scenarios send the next request as soon as the previous one finishes.
- Each order client buys one AAPL share ten times with unique idempotency keys. Login uses two attempts per client. WebSocket clients subscribe to AAPL for 15.5 seconds and must receive at least four price frames each.
- All checks must pass. HTTP scenarios also require zero failed requests and p95 under 500 ms. These are initial local budgets. If requests fail before reaching HTTP, use the successful read timing and count transport errors separately.
- See [the benchmark report](REPORT.md) for results and limitations.
