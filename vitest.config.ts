import { defineConfig } from "vitest/config";

export default defineConfig({
  // Tests never take values from a dotenv file; reading one is denied in the bash sandbox and stops vitest at start.
  envDir: false,
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup/isolate-agent-dir.ts"],
    isolate: true,
    // Layer 1 of the load cap: unset keeps vitest defaults.
    ...(process.env.TEST_WORKERS ? { maxWorkers: Number(process.env.TEST_WORKERS) } : {}),
    // Concurrent suites (spawn-heavy files like smoke.test.ts) may run 8 cases at once, not 5.
    maxConcurrency: 8,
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
