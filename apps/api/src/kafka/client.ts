import { log } from "../lib/logger.ts";
import "../lib/env.ts";
import { Kafka, logLevel, type KafkaConfig } from "kafkajs";

export const topics = {
  orders: "dime.orders.v1",
  trades: "dime.trades.v1",
  smoke: "dime.smoke.v1",
} as const;

// No broker connection until a script or worker explicitly connects.
export function createKafka(clientId: string, options: Pick<KafkaConfig, "retry" | "connectionTimeout" | "requestTimeout"> = {}) {
  const brokers = (process.env.KAFKA_BROKERS ?? "127.0.0.1:9092")
    .split(",").map(host => host.trim()).filter(Boolean);
  if (!brokers.length) throw new Error("KAFKA_BROKERS must include a broker");
  return new Kafka({
    clientId, brokers, retry: { retries: 4 }, ...options,
    // KafkaJS messages and extra fields may include raw broker errors.
    logLevel: logLevel.WARN,
    logCreator: () => ({ namespace, level, log: entry }) => {
      const severity = level === logLevel.ERROR ? "error" : "warn";
      log[severity]({ clientId, namespace, retryCount: typeof entry.retryCount === "number"
        ? entry.retryCount : undefined }, "kafka.client");
    },
  });
}
