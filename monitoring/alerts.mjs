import { parseEnv } from "node:util";

export function webhook(contents) {
  const value = parseEnv(contents).DISCORD_WEBHOOK_URL ?? "";
  if (value && !/^https:\/\/discord\.com\/api\/webhooks\/\d+\/[a-zA-Z0-9._-]+$/.test(value)) {
    throw new Error("Check DISCORD_WEBHOOK_URL in monitoring/.env. Use the URL copied from Discord.");
  }
  return value;
}

// Each query returns one value per affected service, dependency or group.
// Allow time for Grafana to load the contact point on first startup.
const checks = [
  ["process", "Metrics endpoint unreachable", 'up{job="dime"}', "lt", 1, "1m", "critical"],
  ["dependency", "Dependency or worker unhealthy", 'dime_dependency_up{component!="kafka"}', "lt", 1, "1m", "critical"],
  ["kafka", "Kafka unavailable", 'dime_dependency_up{component="kafka"}', "lt", 1, "1m", "critical"],
  ["collector", "Backlog or lag collector unavailable", "dime_collector_up", "lt", 1, "1m", "warning"],
  ["latency", "API p95 latency above 500 ms",
    "(histogram_quantile(0.95, sum by (le) (rate(dime_http_request_duration_seconds_bucket[5m]))) and (sum(rate(dime_http_request_duration_seconds_count[5m])) > 0)) or vector(0)",
    "gt", 0.5, "2m", "warning"],
  ["errors", "API 5xx rate above 5%",
    '(sum(increase(dime_http_requests_total{status=~"5.."}[5m])) or vector(0)) / clamp_min(sum(increase(dime_http_requests_total[5m])) or vector(0), 1)',
    "gt", 0.05, "2m", "critical"],
  ["lag", "Consumer lag above 100 messages", "sum by (group, topic) (dime_kafka_consumer_lag)", "gt", 100, "2m", "warning"],
  ["cpu", "CPU above 80% of one core", 'rate(process_cpu_seconds_total{job="dime"}[5m])', "gt", 0.8, "5m", "warning"],
  ["failed", "Unresolved delivery failures", 'dime_event_backlog{queue="failed"}', "gt", 0, "5m", "warning"],
];

const receiver = "dime-discord";
export function provisioning(enabled) {
  const rules = checks.map(([id, title, expr, type, threshold, duration, severity]) => ({
    uid: "dime-" + id, title, condition: "B", for: duration,
    labels: { app: "dime", severity }, annotations: { summary: title },
    noDataState: id === "process" ? "Alerting" : "OK", execErrState: "Error",
    isPaused: !enabled,
    ...(enabled && { notification_settings: {
      receiver, group_by: ["grafana_folder", "alertname"], group_wait: "10s",
      group_interval: "1m", repeat_interval: "4h",
    } }),
    data: [
      { refId: "A", datasourceUid: "dime-prometheus", relativeTimeRange: { from: 600, to: 0 },
        model: { refId: "A", expr, instant: true, range: false, intervalMs: 10000, maxDataPoints: 600 } },
      { refId: "B", datasourceUid: "__expr__", relativeTimeRange: { from: 0, to: 0 },
        model: { refId: "B", type: "threshold", expression: "A",
          conditions: [{ type: "query", evaluator: { type, params: [threshold] },
            operator: { type: "and" }, query: { params: ["B"] }, reducer: { type: "last", params: [] } }] } },
    ],
  }));
  return {
    apiVersion: 1,
    groups: [{ orgId: 1, name: "Dime health", folder: "Dime", interval: "10s", rules }],
    contactPoints: enabled ? [{ orgId: 1, name: receiver, receivers: [{
      uid: "dime-discord", type: "discord", disableResolveMessage: false,
      settings: { url: "$DISCORD_WEBHOOK_URL", use_discord_username: true,
        title: '{{ .Status | toUpper }} · {{ .CommonLabels.severity }} · {{ .CommonLabels.alertname }}',
        message: '{{ range .Alerts }}{{ .Annotations.summary }} {{ .Labels.SortedPairs }}\n{{ end }}' },
    }] }] : [],
  };
}
