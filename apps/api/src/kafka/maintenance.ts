import type { Admin } from "kafkajs";
import type { PrismaClient } from "../generated/prisma/client.ts";
import { topics } from "./client.ts";
import { groups } from "./recovery.ts";

export function lag(low: string, high: string, committed: string) {
  const start = BigInt(low), end = BigInt(high), offset = BigInt(committed);
  const next = offset < start ? start : offset;
  return {
    lag: String(end > next ? end - next : 0n),
    state: offset < 0n ? "uninitialized" : offset < start ? "expired offsets"
      : offset > end ? "offset ahead" : "tracked",
  };
}

export async function consumerLag(admin: Admin) {
  const { groups: descriptions } = await admin.describeGroups(Object.values(groups));
  const rows = [];
  for (const groupId of Object.values(groups)) {
    const group = descriptions.find(row => row.groupId === groupId);
    const names = groupId === groups.activity ? [topics.orders, topics.trades] : [topics.orders];
    const offsets = await admin.fetchOffsets({ groupId, topics: names });
    for (const topic of names) {
      const saved = offsets.find(row => row.topic === topic)?.partitions;
      for (const { partition, low, high } of await admin.fetchTopicOffsets(topic)) {
        const committed = saved?.find(row => row.partition === partition)?.offset ?? "-1";
        rows.push({ groupId, members: group?.members.length ?? 0, topic, partition,
          committed, low, high, ...lag(low, high, committed) });
      }
    }
  }
  return rows;
}

// Retain unpublished events, incomplete projections and pending recovery records.
// Keep both consumers' deduplication keys independently of outbox retention.
export async function cleanOutbox(db: PrismaClient, apply = false) {
  return db.$transaction(async tx => {
    const rows = await tx.$queryRaw<{ sequence: bigint }[]>`
      SELECT o.sequence FROM "OutboxEvent" o
      JOIN "TradingActivity" a ON a."eventId" = o."eventId"
      WHERE o."publishedAt" < NOW() - INTERVAL '7 days'
        AND NOT EXISTS (SELECT 1 FROM "FailedDelivery" f
          WHERE f."eventId" = o."eventId" AND f."resolvedAt" IS NULL)
        AND (o.type = 'TradeExecuted'
          OR (o.type = 'OrderPlaced' AND o.payload->>'status' IN ('OPEN','WAITING'))
          OR EXISTS (SELECT 1 FROM "Notification" n WHERE n.id = o."eventId"))
      ORDER BY o."publishedAt", o.sequence LIMIT 500 FOR UPDATE OF o SKIP LOCKED
    `;
    if (!apply || !rows.length) return rows.length;
    const result = await tx.outboxEvent.deleteMany({
      where: { sequence: { in: rows.map(row => row.sequence) }, publishedAt: { not: null } },
    });
    return result.count;
  });
}
