import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

mkdirSync("apps/api/.logs", { recursive: true, mode: 0o700 });
try {
  writeFileSync("monitoring/.grafana-password", randomBytes(24).toString("base64url"), {
    flag: "wx", mode: 0o600,
  });
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}
execFileSync("docker", ["compose", "--profile", "monitoring", "up", "-d",
  "prometheus", "loki", "alloy", "grafana"], { stdio: "inherit" });
console.log("Grafana: http://127.0.0.1:3001 — admin, initial password in monitoring/.grafana-password");
