import "dotenv/config";
import { Kafka } from "kafkajs";

export const topics = {
  orders: "dime.orders.v1",
  trades: "dime.trades.v1",
  smoke: "dime.smoke.v1",
} as const;

// No broker connection until a script or worker explicitly connects.
export function createKafka(clientId: string) {
  const brokers = (process.env.KAFKA_BROKERS ?? "127.0.0.1:9092")
    .split(",").map(host => host.trim()).filter(Boolean);
  if (!brokers.length) throw new Error("KAFKA_BROKERS must include a broker");
  return new Kafka({ clientId, brokers, retry: { retries: 4 } });
}
