import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup/isolate-agent-dir.ts"],
    isolate: true,
    // Layer 1 of the load cap: unset keeps vitest defaults.
    ...(process.env.TEST_WORKERS ? { maxWorkers: Number(process.env.TEST_WORKERS) } : {}),
    restoreMocks: true,
    clearMocks: true,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      thresholds: {
        statements: 71.61,
        branches: 59.05,
        functions: 64.41,
        lines: 76.09,
      },
    },
  },
});
