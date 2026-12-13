import { defineConfig } from "vitest/config";

// Sandbox-only tests: the nono sandbox, its runner, the mandate fence, the nono profile,
// seatbelt limits, the docker guard and the mandate system. They exercise behaviour that only
// changes with the sandbox, so a plain `npm test` skips them. scripts/test-run.ts sets
// PI_TEST_SANDBOX_GATE=1 for a full-suite run; PI_TEST_SANDBOX=1 opts a run in. Targeted runs
// and coverage never set the gate, so they always see every test.
const SANDBOX_TEST_GLOBS = [
  "test/sandbox*.test.ts",
  "test/run-outside-sandbox.test.ts",
  "test/nono-profile.test.ts",
  "test/seatbelt-rule-limit.test.ts",
  "test/docker*.test.ts",
  "test/mandate*.test.ts",
];
const sandboxGateActive = process.env.PI_TEST_SANDBOX_GATE === "1";

export default defineConfig({
  // Tests never take values from a dotenv file; reading one is denied in the bash sandbox and stops vitest at start.
  envDir: false,
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Only when the runner gated a full-suite run: drop the sandbox files from the set.
    ...(sandboxGateActive ? { exclude: SANDBOX_TEST_GLOBS } : {}),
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
