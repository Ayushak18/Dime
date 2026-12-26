import assert from "node:assert/strict";
import test from "node:test";
import { provisioning, webhook } from "./alerts.mjs";

test("only accepts a Discord webhook and never echoes invalid input", () => {
  const url = "https://discord.com/api/webhooks/123/example-token";
  assert.equal(webhook("DISCORD_WEBHOOK_URL=" + url), url);
  for (const value of ["https://example.org/example-token", url + "?secret=example-token", "http:" + url.slice(6)]) {
    assert.throws(() => webhook("DISCORD_WEBHOOK_URL=" + value),
      error => !error.message.includes("example-token") && error.message.includes("DISCORD_WEBHOOK_URL"));
  }
});

test("an empty configuration pauses every rule and provisions no destinations", () => {
  const config = provisioning(webhook("DISCORD_WEBHOOK_URL="));
  assert.deepEqual(config.contactPoints, []);
  assert.ok(config.groups[0].rules.every(rule => rule.isPaused && !rule.notification_settings));
});

test("all enabled rules share a grouped Discord receiver with recovery messages", () => {
  const config = provisioning(true);
  const [contact] = config.contactPoints;
  assert.equal(contact.receivers[0].disableResolveMessage, false);
  assert.equal(contact.receivers[0].settings.url, "$DISCORD_WEBHOOK_URL");
  const rules = config.groups[0].rules;
  assert.equal(new Set(rules.map(rule => rule.uid)).size, 9);
  for (const rule of rules) {
    assert.equal(rule.isPaused, false);
    assert.equal(rule.notification_settings.receiver, contact.name);
    assert.equal(rule.notification_settings.repeat_interval, "4h");
    assert.equal(rule.data[0].datasourceUid, "dime-prometheus");
    assert.equal(rule.data[1].refId, rule.condition);
  }
});
