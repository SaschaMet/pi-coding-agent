import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TSX = path.join(REPO_ROOT, "node_modules/.bin/tsx");
const SMOKE_SCRIPT = path.join(REPO_ROOT, "scripts/smoke.ts");

// Each smoke run is a full tsx subprocess (extension imports + skill discovery),
// so the spawn and the test share one generous timeout.
const SMOKE_TEST_TIMEOUT = 120_000;

const DRIFT_AGGREGATE =
    "1 extension file(s) out of sync with the global copy — run npm run pi:sync-global.";
const COMPAT_AGGREGATE_PREFIX = "1 extension(s) incompatible with pi SDK ";

const tmpRoots: string[] = [];

// The cases run at once, so cleanup waits until all of them are done.
afterAll(() => {
    for (const root of tmpRoots) {
        fs.rmSync(root, { recursive: true, force: true });
    }
    tmpRoots.length = 0;
});

// The fake global tree lives in a tmp dir and PI_CODING_AGENT_DIR points at it,
// so no run ever depends on the real ~/.pi/agent state (test/AGENTS.md contract).
function makeAgentDir(prefix: string): string {
    const root = fs.mkdtempSync(
        path.join(process.env.TMPDIR ?? "/tmp", prefix),
    );
    tmpRoots.push(root);
    fs.cpSync(
        path.join(REPO_ROOT, ".pi", "extensions"),
        path.join(root, "extensions"),
        { recursive: true },
    );
    // The required-package check looks in the global install root; the fixture gets
    // the package so only the case that tests its absence fails on it.
    fs.mkdirSync(
        path.join(root, "npm", "node_modules", "@tintinweb", "pi-subagents"),
        { recursive: true },
    );
    return root;
}

// One edited file yields exactly one "differ" drift entry: tools.ts.
function makeStaleAgentDir(): string {
    const root = makeAgentDir("smoke-stale-");
    fs.appendFileSync(path.join(root, "extensions", "tools.ts"), "\n// drift\n");
    return root;
}

// The installed SDK is 1.5.x, so a <1.0.0 host peer range is unsatisfiable and
// checkExtensionCompat must flag the package (it scans @scope/pkg one level down).
function addIncompatiblePackage(agentDir: string): void {
    const pkgPath = path.join(
        agentDir,
        "npm",
        "node_modules",
        "@stale",
        "legacy",
        "package.json",
    );
    fs.mkdirSync(path.dirname(pkgPath), { recursive: true });
    fs.writeFileSync(
        pkgPath,
        JSON.stringify(
            {
                name: "@stale/legacy",
                version: "0.0.1",
                peerDependencies: {
                    "@earendil-works/pi-coding-agent": "<1.0.0",
                },
            },
            null,
            2,
        ),
    );
}

interface SmokeResult {
    status: number | null;
    stdout: string;
    stderr: string;
}

// Async so the cases can overlap: each smoke run is ~3 s of its own subprocess, and the
// cases share nothing (each has its own agent dir and env; smoke.ts writes no files).
function runSmoke(
    agentDir: string,
    args: string[] = [],
    extraEnv: Record<string, string> = {},
): Promise<SmokeResult> {
    // The parent's drift flag would turn the strict cases red: each case sets its own.
    const { SMOKE_EXPECT_DRIFT: _drop, ...base } = process.env;
    return new Promise((resolve) => {
        const child = spawn(TSX, [SMOKE_SCRIPT, ...args], {
            cwd: REPO_ROOT,
            env: { ...base, PI_CODING_AGENT_DIR: agentDir, ...extraEnv },
            timeout: 120_000,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            stderr += chunk;
        });
        child.on("error", (error) => resolve({ status: null, stdout, stderr: `${stderr}${error.message}` }));
        child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
}

describe.concurrent("scripts/smoke.ts", () => {
    it(
        "strict drift: exit 1, drift lines and aggregate message, and later checks still print",
        { timeout: SMOKE_TEST_TIMEOUT },
        async ({ expect }) => {
            const agentDir = makeStaleAgentDir();
            const result = await runSmoke(agentDir);

            expect(result.status).toBe(1);
            expect(result.stderr).toContain(
                `Extension copy drift: tools.ts differs from the global copy at ${path.join(agentDir, "extensions")}`,
            );
            expect(result.stderr).toContain(DRIFT_AGGREGATE);
            // Drift must not hide the checks that run after it.
            expect(result.stdout).toContain("Codex skills discovered:");
            expect(result.stdout).not.toContain("Smoke check passed.");
        },
    );

    it(
        "strict drift plus an incompatible package: both aggregate messages in one run",
        { timeout: SMOKE_TEST_TIMEOUT },
        async ({ expect }) => {
            const agentDir = makeStaleAgentDir();
            addIncompatiblePackage(agentDir);
            const result = await runSmoke(agentDir);

            expect(result.status).toBe(1);
            expect(result.stderr).toContain(COMPAT_AGGREGATE_PREFIX);
            expect(result.stderr).toContain(DRIFT_AGGREGATE);
        },
    );

    it(
        "--expect-drift: exit 0 with a warning and Smoke check passed",
        { timeout: SMOKE_TEST_TIMEOUT },
        async ({ expect }) => {
            const agentDir = makeStaleAgentDir();
            const result = await runSmoke(agentDir, ["--expect-drift"]);

            expect(result.status).toBe(0);
            expect(result.stderr).toContain(
                `Warning (expected drift): ${DRIFT_AGGREGATE}`,
            );
            expect(result.stdout).toContain("Smoke check passed.");
        },
    );

    it(
        "SMOKE_EXPECT_DRIFT=1: exit 0, same output shape as --expect-drift",
        { timeout: SMOKE_TEST_TIMEOUT },
        async ({ expect }) => {
            const agentDir = makeStaleAgentDir();
            const result = await runSmoke(agentDir, [], {
                SMOKE_EXPECT_DRIFT: "1",
            });

            expect(result.status).toBe(0);
            expect(result.stderr).toContain(
                `Warning (expected drift): ${DRIFT_AGGREGATE}`,
            );
            expect(result.stdout).toContain("Smoke check passed.");
        },
    );

    it(
        "--expect-drift with an incompatible package: exit 1, only drift is softened",
        { timeout: SMOKE_TEST_TIMEOUT },
        async ({ expect }) => {
            const agentDir = makeStaleAgentDir();
            addIncompatiblePackage(agentDir);
            const result = await runSmoke(agentDir, ["--expect-drift"]);

            expect(result.status).toBe(1);
            expect(result.stderr).toContain("Warning (expected drift):");
            expect(result.stderr).toContain(COMPAT_AGGREGATE_PREFIX);
        },
    );

    it(
        "--bogus: unknown-argument error before any check result is claimed",
        { timeout: SMOKE_TEST_TIMEOUT },
        async ({ expect }) => {
            const agentDir = makeAgentDir("smoke-sync-");
            const result = await runSmoke(agentDir, ["--bogus"]);

            // Fail closed: a typo must not look like a passing strict run.
            expect(result.status).toBe(1);
            expect(result.stderr).toMatch(/Unknown (smoke )?argument/);
            expect(result.stderr).toContain("--bogus");
            expect(result.stdout).not.toContain("Extensions loaded:");
            expect(result.stdout).not.toContain("Smoke check passed.");
        },
    );

    it(
        "in sync: exit 0, Smoke check passed and no warning",
        { timeout: SMOKE_TEST_TIMEOUT },
        async ({ expect }) => {
            const agentDir = makeAgentDir("smoke-sync-");
            const result = await runSmoke(agentDir);

            expect(result.status).toBe(0);
            expect(result.stdout).toContain("Smoke check passed.");
            expect(result.stderr).not.toContain("Warning (expected drift):");
        },
    );

    // The package check must look where sessions actually load from — the global
    // agent dir — not the repo's own tree.
    it(
        "required-package check looks in the global install root",
        { timeout: SMOKE_TEST_TIMEOUT },
        async ({ expect }) => {
            // Built inline, not via makeAgentDir: that helper may grow a package stub
            // once the check moves, and this case needs the dir without one.
            const root = fs.mkdtempSync(
                path.join(process.env.TMPDIR ?? "/tmp", "smoke-nopkg-"),
            );
            tmpRoots.push(root);
            fs.cpSync(
                path.join(REPO_ROOT, ".pi", "extensions"),
                path.join(root, "extensions"),
                { recursive: true },
            );

            const result = await runSmoke(root);

            expect(result.status).toBe(1);
            expect(result.stderr).toContain("Missing required package");
            expect(result.stderr).toContain(
                path.join(root, "npm", "node_modules", "@tintinweb", "pi-subagents"),
            );
        },
    );
});
