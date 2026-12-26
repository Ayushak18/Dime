import { Counter, Gauge, Histogram, Registry } from "@prometheus-io/client";

// Each process exposes only its own role's instruments.
export const apiMetrics = new Registry();
export const simulatorMetrics = new Registry();
export const publisherMetrics = new Registry();
export const consumerMetrics = new Registry();

export const requests = new Counter({
  name: "dime_http_requests_total", help: "Completed or aborted HTTP requests.",
  labelNames: ["method", "route", "status"], registers: [apiMetrics],
});
export const latency = new Histogram({
  name: "dime_http_request_duration_seconds", help: "HTTP time through response close.",
  labelNames: ["method", "route"], registers: [apiMetrics],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
});
export const sockets = new Gauge({
  name: "dime_websocket_connections", help: "Open authenticated connections.", registers: [apiMetrics],
});
export const frames = new Counter({
  name: "dime_websocket_messages_total", help: "Outgoing messages queued for WebSocket clients.",
  labelNames: ["type"], registers: [apiMetrics],
});
export const ticks = new Histogram({
  name: "dime_simulator_tick_duration_seconds", help: "Scheduled worker runs including lease acquisition.",
  labelNames: ["result"], registers: [simulatorMetrics],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10],
});
export const skipped = new Counter({
  name: "dime_simulator_skipped_total", help: "Intervals skipped because the prior tick was busy.",
  registers: [simulatorMetrics],
});
export const quotes = new Counter({
  name: "dime_simulator_quotes_total", help: "Stock writes by transaction outcome.",
  labelNames: ["result"], registers: [simulatorMetrics],
});
export const publishes = new Counter({
  name: "dime_outbox_sends_total", help: "Kafka sends by outcome, including retries.",
  labelNames: ["result"], registers: [publisherMetrics],
});
export const deliveries = new Counter({
  name: "dime_consumer_attempts_total", help: "Handler attempts and invalid records.",
  labelNames: ["result"], registers: [consumerMetrics],
});
export const orderEvents = new Counter({
  name: "dime_order_events_total", help: "Distinct order snapshots inserted into trading activity.",
  labelNames: ["status"], registers: [consumerMetrics],
});
