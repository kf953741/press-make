import { defineConfig } from "vitest/config";

const isWindowsCi = Boolean(process.env.CI) && process.platform === "win32";

export default defineConfig({
  test: {
    include: [
      "packages/**/*.test.ts",
      "apps/**/*.test.ts",
      "cli/**/*.test.ts",
      "evals/**/*.test.ts",
    ],
    environment: "node",
    testTimeout: 30_000,
    // Prevent 6 concurrent headless Chromium browsers from starving 2-core software-rendered Windows CI VMs
    ...(isWindowsCi ? { fileParallelism: false } : {}),
  },
});
