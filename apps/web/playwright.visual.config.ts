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
  webServer: {
    command:
      "python3 -m http.server 6137 --bind 127.0.0.1 --directory storybook-static",
    url: "http://127.0.0.1:6137/index.json",
    stderr: "ignore",
  },
});
