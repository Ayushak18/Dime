import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  use: { baseURL: "http://localhost:3137", browserName: "chromium" },
  webServer: {
    command: "npm run start -- -p 3137",
    url: "http://localhost:3137",
  },
});
