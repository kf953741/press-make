import { defineConfig } from "vitest/config";

const isCi = Boolean(process.env.CI);
const isWindowsCi = isCi && process.platform === "win32";
const envMaxWorkers = Number(process.env.PRESSMAKE_VITEST_MAX_WORKERS);
// Cap concurrent workers so multiple headless Chromium/WebGL suites do not starve
// frame rendering on CI VMs or multi-core local runs (e.g. studio-host visual gates).
const maxWorkers =
  Number.isInteger(envMaxWorkers) && envMaxWorkers > 0
    ? envMaxWorkers
    : isWindowsCi
      ? 1
      : isCi
        ? 2
        : 4;

export default defineConfig({
  test: {
    include: [
      "packages/**/*.test.ts",
      "apps/**/*.test.ts",
      "cli/**/*.test.ts",
      "evals/**/*.test.ts",
      ".github/scripts/**/*.test.ts",
    ],
    environment: "node",
    testTimeout: 30_000,
    maxWorkers,
    // Prevent concurrent headless Chromium browsers from starving 2-core software-rendered Windows CI VMs
    ...(isWindowsCi ? { fileParallelism: false, hookTimeout: 30_000 } : {}),
  },
});
