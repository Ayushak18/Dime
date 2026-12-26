import { deliveries, orderEvents } from "../metrics/registry.ts";
import { log } from "../lib/logger.ts";
import { deliver, groups } from "./recovery.ts";
import type { Consumer, KafkaMessage } from "kafkajs";
import type { PrismaClient } from "../generated/prisma/client.ts";
import { topics } from "./client.ts";
import { tradingEventV1, type TradingEventV1 } from "./trading.events.ts";

type RecordInput = {
  topic: string;
  partition: number;
  message: Pick<KafkaMessage, "offset" | "key" | "value">;
};

function decode({ topic, message }: RecordInput) {
  let json: unknown;
  if (!message.value) return "Missing value";
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(message.value));
  } catch {
    return "Invalid JSON or UTF-8";
  }
  const parsed = tradingEventV1.safeParse(json);
  if (!parsed.success) return "Invalid v1 event";
  const event = parsed.data;
  if (!message.key?.equals(Buffer.from(event.orderId))) return "Order key mismatch";
  const expected = event.type === "TradeExecuted" ? topics.trades : topics.orders;
  if (topic !== expected) return "Unexpected topic for event type";
  return event;
}

export async function consumeRecord(db: PrismaClient, consumer: Pick<Consumer, "commitOffsets">,
  input: RecordInput, handle: (event: TradingEventV1) => Promise<void>) {
  const { topic, partition, message } = input;
  const offset = BigInt(message.offset);
  const event = decode(input);
  if (typeof event === "string") {
    await db.rejectedTradingEvent.createMany({
      data: [{ topic, partition, offset, reason: event,
        messageKey: message.key && Uint8Array.from(message.key),
        value: message.value && Uint8Array.from(message.value),
      }],
      skipDuplicates: true,
    });
    deliveries.inc({ result: "malformed" });
    log.warn({ topic, partition, offset: message.offset, reason: event }, "delivery.malformed");
  } else {
    await handle(event);
  }
  // Kafka stores the NEXT offset. A failure here safely replays the durable write.
  await consumer.commitOffsets([{ topic, partition, offset: String(offset + 1n) }]);
}

export async function consumeActivity(db: PrismaClient, consumer: Pick<Consumer, "commitOffsets">,
  input: RecordInput) {
  return consumeRecord(db, consumer, input, event =>
    deliver(db, groups.activity, event, item => saveActivity(db, item)));
}

export async function saveActivity(db: PrismaClient, event: TradingEventV1) {
  const inserted = await db.tradingActivity.createMany({
    data: [{ ...event, userId: event.payload.userId, occurredAt: new Date(event.occurredAt) }],
    skipDuplicates: true,
  });
  if (inserted.count && event.type !== "TradeExecuted")
    orderEvents.inc({ status: event.payload.status });
}
