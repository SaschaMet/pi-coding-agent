import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

/**
 * Vitest `setupFiles` entry: `npm test` must not depend on the
 * developer's real `~/.pi/agent` or `~/.config/pi/agent-policy.json`. With
 * `isolate: true`, each test file gets a fresh run of this module, so the
 * module scope here brackets exactly one test file — a fresh, empty
 * `PI_CODING_AGENT_DIR` per file, and `PI_AGENT_POLICY` pointed at a missing
 * file inside it, restored (and removed) afterwards. The env is set at module
 * scope, not in a hook: setup files are evaluated before the test file, so a
 * test file that captures the env at its own top level (test/agent-policy.test.ts)
 * sees the isolated value, never the developer's real one. Tests that set
 * their own `PI_CODING_AGENT_DIR` (see `test/extension-dedup.test.ts`) or
 * `PI_AGENT_POLICY` (see `test/agent-policy.test.ts`) still work: they capture
 * whatever value is current in their own `beforeEach`/`afterEach` and restore
 * that, regardless of what this file set it to.
 */
let previousAgentDir: string | undefined;
let isolatedAgentDir: string | undefined;
let previousPolicyFile: string | undefined;

previousAgentDir = process.env.PI_CODING_AGENT_DIR;
isolatedAgentDir = fs.mkdtempSync(
   path.join(os.tmpdir(), "pi-test-agent-dir-"),
);
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
// The policy file lives in the isolated dir and is never created, so every
// suite reads the silent "no file" state, never the developer's real policy.
previousPolicyFile = process.env.PI_AGENT_POLICY;
process.env.PI_AGENT_POLICY = path.join(isolatedAgentDir, "agent-policy.json");

afterAll(() => {
   if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
   else process.env.PI_CODING_AGENT_DIR = previousAgentDir;

   if (previousPolicyFile === undefined) delete process.env.PI_AGENT_POLICY;
   else process.env.PI_AGENT_POLICY = previousPolicyFile;

   if (isolatedAgentDir) fs.rmSync(isolatedAgentDir, { recursive: true, force: true });
   isolatedAgentDir = undefined;
});
