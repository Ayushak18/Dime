# Phase 15 · Dell Ubuntu Server staging plan

The next deployment target is the existing Dell laptop with an i5-7200U, 12 GB RAM and a 1 TB HDD. Its throughput is unknown. The Mac results are a comparison point only. Start with private staging and synthetic paper balances. Keep the existing Mac history on the Mac.

## Preparation

1. Back up the laptop before installing Ubuntu Server. Confirm the target disk and retain the option to restore it. Check disk health, free space, temperatures, cooling, AC power and lid suspend settings. Use wired Ethernet and reserve a LAN address.
2. Set up an unprivileged deployment account, key-based administration, OS updates and a firewall. Test a second login before restricting access. Keep Kafka, database and telemetry ports private. Leave router port forwarding off.
3. Install Docker Engine and Compose. Check capacity for the OS, identity database, V2 PostgreSQL, Kafka, three rotating snapshots and backup staging. Measure HDD write latency and swap activity. Use the Mac for the load generator and browser.
4. Prepare a V2-specific deployment profile. The existing deploy/compose.yaml targets V1. The local V2 launcher uses loopback URLs and rejects production mode. Do not expose the development server or bypass its environment guard.
5. Build versioned API and web images, configure V2 at web build time, and route HTTPS, API calls and WebSocket upgrades through one trusted origin. Validate cookie handling, allowed origins, login and cross-account isolation. Run one execution owner. Provision separate secrets and persistent volumes for identity, Kafka and projections.
6. Check startup readiness, graceful shutdown, restart after power loss and disk alerts. Back up identity data, Kafka history and recovery metadata off the laptop. Restore into an empty environment and reconcile orders, balances and reservations before considering public access.

## Acceptance

- Start with smoke orders. Run 50, 100 and 250 orders/sec in separate trials with the same account rotation and polling cadence. Use an authenticated external load generator designed for this private staging host. The Phase 14 harness starts its own disposable local services.
- At each level record attempts, admissions, distinct confirmed trades, 429s, transport failures, p95/p99, CPU, memory, swap, HDD latency, disk growth and Kafka lag. Stop on inconsistent balances, sustained backlog, overheating or low disk space.
- After the shorter trials pass, repeat the Mac baseline on the Dell with 1,000 paper accounts at 250 orders/sec for 15 minutes. Verify 225,000 distinct trades, zero failed submissions and no cash or holdings discrepancies. Test recovery under load and check for duplicate reservations.
- Defer the 60-minute run until the Dell results have been reviewed. At 250 orders/sec this adds 900,000 orders. Check disk headroom, memory growth, snapshot time and thermal stability first. A single laptop remains a single point of failure.
