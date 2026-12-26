import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { provisioning, webhook } from "./alerts.mjs";
import { execFileSync } from "node:child_process";

mkdirSync("apps/api/.logs", { recursive: true, mode: 0o700 });
try {
  writeFileSync("monitoring/.grafana-password", randomBytes(24).toString("base64url"), {
    flag: "wx", mode: 0o600,
  });
} catch (error) {
  if (error.code !== "EEXIST") throw error;
}
const url = webhook(existsSync("monitoring/.env") ? readFileSync("monitoring/.env", "utf8") : "");
mkdirSync("monitoring/.alerting", { recursive: true, mode: 0o700 });
// Leave the actual credential out of the generated provisioning file.
const rules = JSON.stringify(provisioning(Boolean(url)), null, 2);
writeFileSync("monitoring/.alerting/dime.yaml", rules, { mode: 0o600 });
// Grafana loads file provisioning at startup. Recreate it if only the rules changed.
const revision = createHash("sha256").update(rules).digest("hex");
execFileSync("docker", ["compose", "--profile", "monitoring", "up", "-d",
  "prometheus", "loki", "alloy", "grafana"], {
  stdio: "inherit",
  env: { ...process.env, DISCORD_WEBHOOK_URL: url, DIME_RULES_REVISION: revision },
});
console.log(url ? "Discord alerting enabled" : "Alerting paused. Configure monitoring/.env to enable Discord.");
console.log("Grafana: http://127.0.0.1:3001 — admin, initial password in monitoring/.grafana-password");
