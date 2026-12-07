import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as agentPolicy from "../.pi/extensions/lib/agent-policy.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import * as modelRoles from "../.pi/extensions/lib/model-roles.ts";

// The examples are copied by hand onto a second machine, so they must stay valid
// against the loader that reads them, and fail closed until the human edits them.

const ROOT = path.resolve(import.meta.dirname, "..");
const EXAMPLE = path.join(ROOT, "examples/machine-config/pi-delegations/example.json");
const README = path.join(ROOT, "examples/machine-config/README.md");

describe("machine-config delegation example", () => {
    const raw = JSON.parse(fs.readFileSync(EXAMPLE, "utf8")) as Record<string, unknown>;

    it("grants nothing until the expires placeholder is replaced", () => {
        expect(delegations.parseDelegationEntry(raw, EXAMPLE)).toHaveProperty("error");
    });

    it("parses once the placeholders are filled in", () => {
        const filled = { ...raw, expires: "2099-01-01T00:00:00Z" };
        const parsed = delegations.parseDelegationEntry(filled, EXAMPLE);
        expect(parsed).toHaveProperty("entry");
    });

    it("delegates no command that runs agent-editable code", () => {
        const commands = [...((raw.exactCommands as string[]) ?? []), ...((raw.commandPrefixes as string[]) ?? [])];
        for (const command of commands) {
            expect(command).not.toMatch(/^(bash|sh|node|python3?|npm|npx|make|tsx)\b/);
        }
    });

    it("is listed in the examples README with its target path", () => {
        const readme = fs.readFileSync(README, "utf8");
        expect(readme).toContain("`pi-delegations/example.json`");
        expect(readme).toContain("~/.config/pi/delegations/");
    });
});

describe("machine-config workflow-gate delegation example", () => {
    const GATE_EXAMPLE = path.join(ROOT, "examples/machine-config/pi-delegations/workflow-gates/factory.json");

    const raw = JSON.parse(fs.readFileSync(GATE_EXAMPLE, "utf8")) as Record<string, unknown>;

    it("grants nothing until the placeholders are replaced", () => {
        expect(delegations.parseDelegationEntry(raw, GATE_EXAMPLE)).toHaveProperty("error");
    });

    it("parses once the placeholders are filled in", () => {
        const filled = {
            ...raw,
            expires: "2099-01-01T00:00:00Z",
            commandPrefixes: ["npm --prefix /factory run --silent factory -- gate --run"],
            cwdRoots: ["/factory"],
        };
        const parsed = delegations.parseDelegationEntry(filled, GATE_EXAMPLE);
        expect(parsed).toHaveProperty("entry");
        if ("entry" in parsed) {
            expect(parsed.entry.cwdRoots.length).toBeGreaterThan(0);
            expect(parsed.entry.subagents).toBe(false);
        }
    });
});

describe("machine-config agent policy example", () => {
    const POLICY_EXAMPLE = path.join(ROOT, "examples/machine-config/pi/agent-policy.json");

    // parseAgentPolicy checks the project keys on disk, so `~` resolves against
    // a temp home that carries the example's project folders; the real home is
    // never touched. The agent dir is a separate temp folder no editPath can reach.
    function tempHome(): { home: string; agentDir: string; cleanup: () => void } {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-policy-example-"));
        const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-policy-agentdir-"));
        return { home, agentDir, cleanup: () => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(agentDir, { recursive: true, force: true }); } };
    }

    // The example's project keys must exist on disk for the parse; create each
    // one under the temp home after reading the raw file.
    function fillProjectFolders(home: string, raw: { projects?: Record<string, unknown> }): void {
        for (const key of Object.keys(raw.projects ?? {})) {
            fs.mkdirSync(key.replace(/^~/, home), { recursive: true });
        }
    }

    it("grants nothing until the expires placeholder is replaced", () => {
        const { home, agentDir, cleanup } = tempHome();
        try {
            const raw = JSON.parse(fs.readFileSync(POLICY_EXAMPLE, "utf8")) as { projects?: Record<string, unknown> };
            fillProjectFolders(home, raw);
            const parsed = agentPolicy.parseAgentPolicy(fs.readFileSync(POLICY_EXAMPLE, "utf8"), { home, agentDir });
            // The placeholder expires makes the whole file invalid: fail closed,
            // so an unedited copy grants nothing.
            expect(parsed.ok).toBe(false);
        } finally {
            cleanup();
        }
    });

    it("parses once the placeholder is filled in", () => {
        const { home, agentDir, cleanup } = tempHome();
        try {
            const raw = JSON.parse(fs.readFileSync(POLICY_EXAMPLE, "utf8")) as {
                projects?: Record<string, { commands?: { expires?: string } }>;
            };
            fillProjectFolders(home, raw);
            for (const project of Object.values(raw.projects ?? {})) {
                if (project?.commands) project.commands.expires = "2099-01-01T00:00:00Z";
            }
            const parsed = agentPolicy.parseAgentPolicy(JSON.stringify(raw), { home, agentDir });
            expect(parsed).toHaveProperty("ok", true);
        } finally {
            cleanup();
        }
    });

    it("names no real path, repo or owner", () => {
        const raw = JSON.parse(fs.readFileSync(POLICY_EXAMPLE, "utf8")) as {
            projects: Record<string, { github?: string; editPaths?: string[] }>;
        };
        for (const [key, project] of Object.entries(raw.projects)) {
            const rest = key.slice("~/Projects".length);
            expect(rest === "" || rest.startsWith("/example-")).toBe(true);
            for (const editPath of project.editPaths ?? []) {
                const editRest = editPath.slice("~/Projects".length);
                expect(editRest === "" || editRest.startsWith("/example-")).toBe(true);
            }
            if (project.github !== undefined) {
                expect(project.github).toMatch(/^example-[^/\s]+\/example-[^/\s]+$/);
            }
        }
    });

    it("the old orchestrator-mandate example is gone", () => {
        // The loader no longer reads it; a stale example misleads.
        expect(fs.existsSync(path.join(ROOT, "examples/machine-config/pi/orchestrator-mandate.json"))).toBe(false);
    });

    it("is listed in the examples README with its target path", () => {
        const readme = fs.readFileSync(README, "utf8");
        expect(readme).toContain("`pi/agent-policy.json`");
        expect(readme).toContain("~/.config/pi/agent-policy.json");
        expect(readme).not.toContain("`pi/orchestrator-mandate.json`");
    });
});

describe("machine-config local model-roles example", () => {
    const ROLES_EXAMPLE = path.join(ROOT, "examples/machine-config/pi/model-roles.local.json");
    const SHARED = path.join(ROOT, ".pi/model-roles.json");

    // The loader refuses a group/other-writable local file, and a checkout may carry
    // any mode, so the example is judged from a private copy with the mode the docs ask for.
    function privateCopy(): { file: string; cleanup: () => void } {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-roles-example-"));
        const file = path.join(dir, "model-roles.local.json");
        fs.copyFileSync(ROLES_EXAMPLE, file);
        fs.chmodSync(file, 0o600);
        return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
    }

    it("replaces research with a level-list object role and keeps exactly one bare-array role elsewhere", () => {
        const text = fs.readFileSync(ROLES_EXAMPLE, "utf8");
        // the old alias must not survive in the example people copy by hand
        expect(text).not.toContain('"fallback"');
        const raw = JSON.parse(text) as { roles: Record<string, unknown> };
        expect(Object.keys(raw.roles).sort()).toEqual(expect.arrayContaining(["research", "writer"]));
        // research must allow the medium level the documented research guidance asks for
        const research = raw.roles.research as { description?: unknown; thinking?: unknown; alternatives?: unknown };
        expect(research.thinking).toEqual(["low", "medium"]);
        expect(typeof research.description).toBe("string");
        expect((research.description as string).length).toBeGreaterThan(0);
        expect(Array.isArray(research.alternatives)).toBe(true);
        expect((research.alternatives as unknown[]).length).toBeGreaterThan(0);
        // the old bare-array form survives on exactly one role, never on research
        const arrays = Object.entries(raw.roles).filter(([, entry]) => Array.isArray(entry));
        expect(arrays).toHaveLength(1);
        expect(arrays[0][0]).not.toBe("research");
    });

    it("research resolves at medium on top of the shared file, as the guidance for documents needs", () => {
        const { file, cleanup } = privateCopy();
        try {
            const merged = modelRoles.loadModelRoles(SHARED, file);
            expect(modelRoles.roleRef(merged, "research", { thinking: "medium" })).toMatch(/:medium$/);
        } finally {
            cleanup();
        }
    });

    it("copywriter carries a placeholder systemPrompt and loads over the shared file", () => {
        const { file, cleanup } = privateCopy();
        try {
            const merged = modelRoles.loadModelRoles(SHARED, file);
            const copywriter = merged.roles.copywriter;
            expect(copywriter).toBeDefined();
            // a placeholder under ~/Projects/example-, never a real path
            expect(copywriter?.systemPrompt).toMatch(/^~\/Projects\/example-/);
            expect(copywriter?.systemPrompt).toMatch(/\.md$/);
        } finally {
            cleanup();
        }
    });

    it("the README names the systemPrompt key", () => {
        const readme = fs.readFileSync(README, "utf8");
        expect(readme).toContain("systemPrompt");
    });

    it("loads on top of the shared roles file, local wins", () => {
        const { file, cleanup } = privateCopy();
        try {
            const merged = modelRoles.loadModelRoles(SHARED, file);
            const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { roles: Record<string, { model: string } | { model: string }[]> };
            const primary = (role: string): string => {
                const entry = raw.roles[role];
                return Array.isArray(entry) ? entry[0].model : entry.model;
            };
            expect(modelRoles.roleChain(merged, "writer")[0]).toMatch(new RegExp(`^${primary("writer").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`));
            expect(modelRoles.roleChain(merged, "research")[0]).toMatch(new RegExp(`^${primary("research").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`));
            expect(modelRoles.roleChain(merged, "lead")).toEqual(modelRoles.roleChain(modelRoles.loadModelRoles(SHARED, null), "lead"));
        } finally {
            cleanup();
        }
    });

    it("is listed in the examples README with its target path", () => {
        const readme = fs.readFileSync(README, "utf8");
        expect(readme).toContain("`pi/model-roles.local.json`");
        expect(readme).toContain("~/.config/pi/model-roles.local.json");
    });
});

describe("machine-config zshenv telemetry snippet", () => {
    const SNIPPET = path.join(ROOT, "examples/machine-config/zshenv.snippet");
    const SETUP = path.join(ROOT, "docs/setup.md");
    // Classify by what a key is NOT, not by a pattern over switch names: a pattern over words
    // like TELEMETRY or SENTRY misses the plausible eighth switch, and an unnoticed eighth
    // switch is exactly the drift the snippet must not have.
    const notSwitches = ["npm_config_cache", "NPM_CONFIG_CACHE", "PLAYWRIGHT_BROWSERS_PATH", "GRAPHIFY_SKIP_HOOK"];

    function snippetExports(): Map<string, string> {
        const out = new Map<string, string>();
        for (const m of fs.readFileSync(SNIPPET, "utf8").matchAll(/^export ([A-Z0-9_]+)=(.*)$/gm)) {
            out.set(m[1] as string, m[2] as string);
        }
        return out;
    }

    function sandboxSwitches(): string[] {
        const profile = JSON.parse(fs.readFileSync(path.join(ROOT, ".pi/nono/pi-bash.json"), "utf8")) as {
            environment?: { set_vars?: Record<string, string> };
        };
        return Object.keys(profile.environment?.set_vars ?? {}).filter((k) => !notSwitches.includes(k));
    }

    it("exports exactly the sandbox telemetry switches and nothing else", () => {
        const exports = snippetExports();
        expect([...exports.keys()].sort()).toEqual(sandboxSwitches().sort());
        for (const [name, value] of exports) expect(value, name).toBe("1");
    });

    it("lists the zshenv snippet in the examples README with its target path", () => {
        const readme = fs.readFileSync(README, "utf8");
        expect(readme).toContain("`zshenv.snippet`");
        expect(readme).toContain("~/.zshenv");
    });

    // A human following a stale step gets seven exports and only two launchctl lines, so the
    // Dock-started apps keep reporting while the shell looks switched off.
    it("gives a launchctl line for every export in the zshenv snippet", () => {
        const setup = fs.readFileSync(SETUP, "utf8");
        const step = setup.slice(setup.indexOf("### 6.12"));
        const block = step.slice(step.indexOf("```bash"), step.indexOf("```", step.indexOf("```bash") + 7));
        const names = [...block.matchAll(/^launchctl setenv (\S+) /gm)].map((m) => m[1] as string);
        expect(names.sort()).toEqual([...snippetExports().keys()].sort());
    });
});
