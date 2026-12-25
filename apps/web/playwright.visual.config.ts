import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./visual",
  snapshotPathTemplate: "{testDir}/baselines/{arg}{ext}",
  outputDir: "test-results/visual",
  workers: 2,
  use: {
    baseURL: "http://127.0.0.1:6137",
    timezoneId: "UTC",
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
  },
});
