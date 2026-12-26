import "./env.ts";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createStream } from "rotating-file-stream";
import { basename } from "node:path";
import { pino, type DestinationStream } from "pino";

function serviceName() {
  switch (basename(process.argv[1] ?? "").replace(/\.(ts|js)$/, "")) {
    case "server": return "api";
    case "worker": return "simulator";
    case "publisher": return "publisher";
    case "consumer": return process.argv.includes("--notifications") ? "notifications" : "activity";
    default: return "dime";
  }
}

// Only report error categories and codes. Driver messages can embed SQL and input.
export function failure(error: unknown) {
  const errorType = error instanceof Error && /^[a-zA-Z][a-zA-Z0-9]*Error$/.test(error.name)
    ? error.name : "Error";
  const errorCode = error instanceof Error && "code" in error && typeof error.code === "string"
    && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : undefined;
  return { errorType, errorCode };
}

export function createLogger(service: string, level: string, destination?: DestinationStream) {
  const sensitive = ["password", "passwordHash", "authorization", "cookie", "accessToken",
    "refreshToken", "token", "secret", "headers", "body", "payload", "query", "stack"];
  return pino({
    base: { service, pid: process.pid },
    level,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: label => ({ level: label }) },
    serializers: { err: failure, error: failure },
    redact: { paths: sensitive.flatMap(key => [key, "*." + key]), remove: true },
  }, destination);
}

export function fileOutput(directory: string, service: string) {
  const file = createStream(service + ".jsonl", {
    path: directory, mode: 0o600, size: "10M", interval: "1d", maxFiles: 3,
  });
  // A full disk must not interrupt trading or suppress terminal output.
  const warn = () => process.stderr.write("Dime log file unavailable. Check local log storage.\n");
  file.on("error", warn);
  file.on("warning", warn);
  return file;
}

function output(service: string) {
  const directory = fileURLToPath(new URL("../../.logs/", import.meta.url));
  if (service === "dime" || process.env.NODE_ENV === "test" ||
    process.env.LOG_FILES === "off" || !existsSync(directory)) return;
  const file = fileOutput(directory, service);
  // Pino redacts and serializes once before the two destinations diverge.
  return pino.multistream([{ level: "trace", stream: process.stdout },
    { level: "trace", stream: file }]);
}

const service = serviceName();
export const log = createLogger(service,
  process.env.LOG_LEVEL ?? (process.env.NODE_ENV === "test" ? "silent" : "info"), output(service));
