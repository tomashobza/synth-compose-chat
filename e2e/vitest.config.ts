import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.e2e.test.ts"],
    globalSetup: ["src/global-setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
