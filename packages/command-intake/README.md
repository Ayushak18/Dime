# Dime V2 Kafka command intake · Phase 12.5

This internal producer is isolated from V1. The V2 API, account provisioner and simulator call it from
trusted adapters. Only the ingress should have Kafka write credentials.
Never forward an arbitrary request envelope to submit.

From the repository root on Node 22.17 or later:

```sh
npm ci --prefix packages/event-contracts
npm test --prefix packages/event-contracts
npm ci --prefix packages/command-intake
npm test --prefix packages/command-intake
npm run test:broker --prefix packages/command-intake
```

The broker test requires Docker and a free loopback port 19095. It starts
a disposable single-node Kafka 4.4.0 container and removes it on exit.
It never connects to the existing development broker.

## Using the producer

Provision dime.commands.v1 with exactly one partition before opening intake.
For local development with the repository's running Compose broker:

```sh
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:29092 --create --if-not-exists --topic dime.commands.v1 --partitions 1 --replication-factor 1
```

A single broker cannot tolerate host failure. Keep partition count fixed,
limit admin permissions and provision replication, minimum in-sync replicas
and retention separately before production.

```ts
import { commands, openIntake } from "@dime/command-intake";

const intake = await openIntake(kafka); // once per writer, with a configured KafkaJS client
const prepared = commands.place(session.userId, idempotencyKey, requestBody);
const receipt = await intake.submit(prepared);
// After stopping admission at shutdown
await intake.close();
```

Use commands.cancel for an authenticated owner. Only trusted service code
may call commands.credit and commands.quote. Construct once per attempt
and preserve the prepared command for transport retries. Keep the original
idempotency key on client retries. PENDING confirms only the Kafka append.
Kafka producer idempotence does not deduplicate separate submit calls.
The decision engine must deduplicate business effects before trading goes live.

Admission defaults to 512 pending commands per writer, at most 4 KiB each.
One batch of up to 64 commands is sent at a time. IntakeUnavailable means
the command was not sent by that call. AppendUnconfirmed means the batch
may have reached Kafka. Halt and reconcile using the original identity
before restarting the writer. Never infer a rejected trade from a timeout.
The pause/resume hooks support future lag-based admission control. Actual
consumer lag monitoring and per-user API rate limits are not wired here.
