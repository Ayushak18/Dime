import "./env.ts";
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

export const log = createLogger(serviceName(),
  process.env.LOG_LEVEL ?? (process.env.NODE_ENV === "test" ? "silent" : "info"));
