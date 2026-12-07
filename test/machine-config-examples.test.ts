import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import * as mandateFile from "../.pi/extensions/lib/mandate-file.ts";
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

describe("machine-config orchestrator mandate example", () => {
    const MANDATE_EXAMPLE = path.join(ROOT, "examples/machine-config/pi/orchestrator-mandate.json");

    // parseRoots checks the roots on disk, so `~` resolves against a temp home that
    // carries a Projects folder; the real home is never touched.
    function tempHome(): { home: string; cleanup: () => void } {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mandate-example-"));
        fs.mkdirSync(path.join(home, "Projects"), { recursive: true });
        return { home, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
    }

    it("parses with the mandate loader", () => {
        const { home, cleanup } = tempHome();
        try {
            const parsed = mandateFile.parseMandate(fs.readFileSync(MANDATE_EXAMPLE, "utf8"), { home });
            expect(parsed).toHaveProperty("mandate");
        } finally {
            cleanup();
        }
    });

    it("names no real path, repo or owner", () => {
        const raw = JSON.parse(fs.readFileSync(MANDATE_EXAMPLE, "utf8")) as {
            roots: string[];
            repos: { path: string; github: string }[];
        };
        for (const value of [...raw.roots, ...raw.repos.map((repo) => repo.path)]) {
            const rest = value.slice("~/Projects".length);
            expect(rest === "" || rest.startsWith("/example-")).toBe(true);
        }
        for (const repo of raw.repos) {
            expect(repo.github).toMatch(/^example-[^/\s]+\/example-[^/\s]+$/);
        }
    });

    it("is listed in the examples README with its target path", () => {
        const readme = fs.readFileSync(README, "utf8");
        expect(readme).toContain("`pi/orchestrator-mandate.json`");
        expect(readme).toContain("~/.config/pi/orchestrator-mandate.json");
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
