import { publishes } from "../metrics/registry.ts";
import { log, failure } from "../lib/logger.ts";
import type { Producer } from "kafkajs";
import type { OutboxEvent, PrismaClient } from "../generated/prisma/client.ts";

// Claim in a single statement. No transaction stays open during network I/O.
// An earlier unpublished event blocks only its own order, even during retries.
export async function publishNext(db: PrismaClient, producer: Pick<Producer, "send">) {
  const [event] = await db.$queryRaw<OutboxEvent[]>`
    WITH candidate AS (
      SELECT e.sequence FROM "OutboxEvent" e
      WHERE e."publishedAt" IS NULL AND e."availableAt" <= NOW()
        AND NOT EXISTS (
          SELECT 1 FROM "OutboxEvent" prior
          WHERE prior."orderId" = e."orderId" AND prior."publishedAt" IS NULL
            AND prior.sequence < e.sequence
        )
      ORDER BY e.sequence LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE "OutboxEvent" o
    SET attempts = o.attempts + 1, "availableAt" = NOW() + INTERVAL '60 seconds'
    FROM candidate WHERE o.sequence = candidate.sequence
    RETURNING o.*
  `;
  if (!event) return false;

  const { eventId, type, version, occurredAt, orderId, payload, topic, attempts } = event;
  const value = JSON.stringify({ eventId, type, version, occurredAt, orderId, payload });
  // A late worker cannot acknowledge or reschedule a newer claim.
  const where = { eventId, attempts, publishedAt: null };
  try {
    await producer.send({ topic, acks: -1, messages: [{ key: orderId, value }] });
    publishes.inc({ result: "acknowledged" });
  } catch (error) {
    publishes.inc({ result: "failed" });
    const delay = Math.min(60, 2 ** (attempts - 1));
    await db.outboxEvent.updateMany({
      where, data: { availableAt: new Date(Date.now() + delay * 1000) },
    });
    log.warn({ topic, orderId, eventId, attempts, retrySeconds: delay, ...failure(error) }, "outbox.send.failed");
    throw error;
  }
  await db.outboxEvent.updateMany({ where, data: { publishedAt: new Date() } });
  log.debug({ topic, orderId, eventId, attempts }, "outbox.sent");
  return true;
}
