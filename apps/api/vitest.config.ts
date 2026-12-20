import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      NODE_ENV: "test",
      JWT_SECRET: "dime-test-only",
      JWT_EXPIRES_IN: "30m",
      // Fail closed if Prisma loads before the disposable database is ready.
      DATABASE_URL: "postgresql://localhost:1/unconfigured",
    },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/generated/**", "src/server.ts"],
      reporter: ["text", "html"],
    },
  },
});
