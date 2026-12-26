import { createServer } from "node:http";
import { collectDefaultMetrics, type Registry } from "@prometheus-io/client";
import { failure, log } from "../lib/logger.ts";

export function metricsServer(registry: Registry, refresh?: () => Promise<void>) {
  let scrape: Promise<string> | undefined;
  return createServer(async (req, res) => {
    if (req.method !== "GET" || req.url !== "/metrics") {
      res.writeHead(404).end();
      return;
    }
    try {
      scrape ??= Promise.resolve().then(refresh).then(() => registry.metrics())
        .finally(() => { scrape = undefined; });
      const body = await scrape;
      res.writeHead(200, { "Content-Type": registry.contentType, "Cache-Control": "no-store" }).end(body);
    } catch (error) {
      log.warn(failure(error), "metrics.scrape.failed");
      res.writeHead(503).end();
    }
  });
}

export function startMetrics(registry: Registry, defaultPort: number, refresh?: () => Promise<void>) {
  const port = Number(process.env.METRICS_PORT ?? defaultPort);
  if (port === 0) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    log.warn("metrics.port.invalid");
    return;
  }
  collectDefaultMetrics({ register: registry });
  const server = metricsServer(registry, refresh);
  server.on("error", error => log.warn({ port, ...failure(error) }, "metrics.listen.failed"));
  server.listen(port, "127.0.0.1", () => log.info({ port }, "metrics.listening"));
  server.unref();
  return server;
}
