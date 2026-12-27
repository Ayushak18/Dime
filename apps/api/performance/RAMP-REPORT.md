# Dime gradual concurrency ramp · 26 December 2026

One isolated k6 run completed 485,156 mixed reads in 216.5 seconds (2,241 requests/s overall). Zero failed requests. The first measured hold over the 500 ms p95 budget was 750 clients. The hard failure point is unknown because the run reached its 3,000-client ceiling.

| Clients | Hold samples | Median ms | P95 ms | P99 ms |
|---:|---:|---:|---:|---:|
| 250 | 14444 | 95.7 | 345.7 | 503.1 |
| 500 | 17832 | 175.2 | 360.1 | 521.1 |
| 750 | 18550 | 252.8 | 510.9 | 551.2 |
| 1000 | 16197 | 369.3 | 813.9 | 1040.3 |
| 1250 | 17726 | 425.6 | 852.7 | 950.7 |
| 1500 | 17049 | 526.1 | 1042.1 | 1078.9 |
| 1750 | 16672 | 620.3 | 1271.8 | 1347.1 |
| 2000 | 16498 | 708.5 | 1428.6 | 1505.6 |
| 2250 | 14405 | 861.6 | 1910.3 | 2122.8 |
| 2500 | 15959 | 877.4 | 1762.9 | 1787.0 |
| 2750 | 14498 | 1089.1 | 2191.4 | 2229.7 |
| 3000 | 15683 | 1033.5 | 2059.7 | 2075.6 |

Starting at 10 clients, k6 ramped to each target over 10 seconds and held it for eight seconds. Each client immediately requested the next endpoint after a response, rotating through stocks, wallet, portfolio and orders. The run would stop on a timeout (five seconds), non-200 response or invalid result. Timing covers HTTP duration for requests started and finished during the same hold, excluding connection setup. Excluding requests that crossed a boundary can understate tail latency. Overall totals include ramps and draining requests.

The API and simulator ran locally with disposable PostgreSQL and Redis, three stocks and 25 shared test accounts. No orders were seeded, so order histories were empty. The previous benchmark included prior purchases. These short samples do not establish sustained capacity, a precise latency crossover or production user counts.
