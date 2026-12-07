import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as overlay from "../.pi/extensions/lib/overlay.ts";

// The overlay store library: the overlay.json schema and its fail-closed
// validation, the pin, the active-overlay resolution for a cwd, and the theme
// rule. Every fixture lives under os.tmpdir() with a temp home and a temp
// agent dir; no test reads or writes the real ~/.pi or ~/.config.

let base: string;
let home: string;
let agentDir: string;
let repoA: string;
let repoB: string;
let elsewhere: string;
let overlayDir: string;

function make(dir: string): string {
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    return fs.realpathSync(dir);
}

// A linked package folder: the path validation and the global-link reader both
// require a package.json, so every overlay fixture ships one.
function makeOverlay(dir: string): string {
    make(dir);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "overlay" }));
    return fs.realpathSync(dir);
}

const COMPLETE_CONFIG = {
    version: 1,
    roles: {
        "notes-writer": {
            model: "zai/glm-5.3",
            thinking: "high",
            alternatives: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "high" }],
        },
    },
    settings: { theme: "dark" },
    piSettings: { mateRepo: "~/Projects/mate", dashboards: ["work"], workflows: ["daily"] },
};

function writeOverlayConfig(dir: string, config: unknown): string {
    const text = typeof config === "string" ? config : JSON.stringify(config);
    fs.writeFileSync(path.join(dir, "overlay.json"), text);
    return text;
}

beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "overlay-lib-"));
    home = make(path.join(base, "home"));
    agentDir = make(path.join(base, "agent"));
    repoA = make(path.join(base, "repo-a"));
    repoB = make(path.join(base, "repo-b"));
    elsewhere = make(path.join(base, "elsewhere"));
    overlayDir = makeOverlay(path.join(base, "overlay"));
});

afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
});

describe("overlay config parsing", () => {
    const parse = (config: unknown) =>
        overlay.parseOverlayConfig(
            typeof config === "string" ? config : JSON.stringify(config),
            { home, file: path.join(overlayDir, "overlay.json") },
        );

    it("parses a complete overlay config", () => {
        // AC 7: roles, settings.theme and piSettings all come back typed.
        const parsed = parse(COMPLETE_CONFIG);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) throw new Error(parsed.reason);
        expect(parsed.config.settings?.theme).toBe("dark");
        expect(parsed.config.piSettings).toEqual({
            mateRepo: "~/Projects/mate",
            dashboards: ["work"],
            workflows: ["daily"],
        });
        expect(parsed.config.roles?.["notes-writer"]).toBeDefined();
    });

    // AC 8 and AC 9 share this table: every key outside the closed sets
    // (version, roles, settings, piSettings) rejects the whole file and names
    // the key. settings.defaultModel is the AC 9 row.
    const forbidden: [string, Record<string, unknown>, string][] = [
        ["top-level mcpServers", { mcpServers: [] }, "mcpServers"],
        ["top-level defaultModel", { defaultModel: "some/model" }, "defaultModel"],
        ["top-level defaultProvider", { defaultProvider: "zai" }, "defaultProvider"],
        ["top-level enabledModels", { enabledModels: ["some/model"] }, "enabledModels"],
        ["settings.defaultModel", { settings: { defaultModel: "some/model" } }, "defaultModel"],
        ["piSettings.mcpServers", { piSettings: { mcpServers: [] } }, "mcpServers"],
        ["an unknown top-level key", { extra: true }, "extra"],
    ];
    it.each(forbidden)("rejects a forbidden key: %s", (_label, mutation, expected) => {
        const parsed = parse({ version: 1, ...mutation });
        expect(parsed.ok).toBe(false);
        if (parsed.ok) throw new Error("expected the config rejected");
        expect(parsed.reason).toContain(expected);
    });

    it("rejects a malformed role model id", () => {
        // AC 10: one bad role value rejects the whole file.
        const parsed = parse({
            version: 1,
            roles: { "notes-writer": { model: "not a model id", thinking: "high" } },
        });
        expect(parsed.ok).toBe(false);
        if (parsed.ok) throw new Error("expected the config rejected");
        expect(parsed.reason).toMatch(/model/i);
    });

    it("rejects a role a Claude Code session cannot run", () => {
        // AC 11: no claude-bridge model and no claude-bridge alternative, the
        // same rule the shared roles file applies.
        const parsed = parse({
            version: 1,
            roles: { "notes-writer": { model: "zai/glm-5.3", thinking: "high" } },
        });
        expect(parsed.ok).toBe(false);
        if (parsed.ok) throw new Error("expected the config rejected");
        expect(parsed.reason).toContain("claude-bridge");
    });

    it("accepts an overlay role without a description", () => {
        // AC 12: the shared file's mandatory-description rule does not reach an
        // overlay layer.
        const parsed = parse({
            version: 1,
            roles: { "notes-writer": { model: "claude-bridge/claude-opus-5-5", thinking: "medium" } },
        });
        expect(parsed.ok).toBe(true);
    });

    it("rejects a theme that is a path", () => {
        // AC 13: the theme is a NAME resolved against pi's catalogue, never a
        // path.
        const parsed = parse({ version: 1, settings: { theme: "../../etc/passwd" } });
        expect(parsed.ok).toBe(false);
        if (parsed.ok) throw new Error("expected the config rejected");
        expect(parsed.reason).toContain("theme");
    });

    it("rejects a piSettings path outside the home", () => {
        // AC 14: mateRepo must resolve strictly inside the home.
        const parsed = parse({ version: 1, piSettings: { mateRepo: "/usr/local/share" } });
        expect(parsed.ok).toBe(false);
        if (parsed.ok) throw new Error("expected the config rejected");
        expect(parsed.reason).toMatch(/mateRepo|home/i);
    });
});

describe("the pin", () => {
    it("a pinned config applies", () => {
        // AC 19: the pin hash matches the file's bytes, so the config applies.
        const text = writeOverlayConfig(overlayDir, COMPLETE_CONFIG);
        overlay.writeOverlayPin(agentDir, overlayDir, text);
        const loaded = overlay.loadOverlayConfig(overlayDir, { agentDir, home });
        expect(loaded.problems).toEqual([]);
        expect(loaded.config?.settings?.theme).toBe("dark");
    });

    it("a changed config is ignored until re-link", () => {
        // AC 20: the file changed after linking, so the config is ignored and
        // the problem names the re-link.
        const text = writeOverlayConfig(overlayDir, COMPLETE_CONFIG);
        overlay.writeOverlayPin(agentDir, overlayDir, text);
        writeOverlayConfig(overlayDir, { ...COMPLETE_CONFIG, settings: { theme: "light" } });
        const loaded = overlay.loadOverlayConfig(overlayDir, { agentDir, home });
        expect(loaded.config).toBeUndefined();
        expect(loaded.problems).toHaveLength(1);
        expect(loaded.problems[0]).toMatch(/changed/i);
        expect(loaded.problems[0]).toMatch(/link/i);
    });

    it("an unpinned config is ignored", () => {
        // AC 21: no pin file, so the config is ignored and the problem names
        // /overlay link.
        writeOverlayConfig(overlayDir, COMPLETE_CONFIG);
        const loaded = overlay.loadOverlayConfig(overlayDir, { agentDir, home });
        expect(loaded.config).toBeUndefined();
        expect(loaded.problems).toHaveLength(1);
        expect(loaded.problems[0]).toMatch(/not linked|\/overlay link/i);
    });

    it("the unpinned hint names the link's scope", () => {
        // The hint must name the scope the link actually has: a GLOBAL link
        // told to run --project writes the project policy file for an overlay
        // the human linked machine-wide.
        writeOverlayConfig(overlayDir, COMPLETE_CONFIG);
        const global = overlay.loadOverlayConfig(overlayDir, { agentDir, home, scope: "global" });
        expect(global.problems[0]).toMatch(/--global/);
        expect(global.problems[0]).not.toMatch(/--project/);
        const project = overlay.loadOverlayConfig(overlayDir, { agentDir, home, scope: "project" });
        expect(project.problems[0]).toMatch(/--project/);
    });

    it("an overlay without a config needs no pin", () => {
        // AC 22: no overlay.json at all contributes nothing and reports
        // nothing; its skills still load (the skill-root side is the gate's
        // test, not this one).
        const loaded = overlay.loadOverlayConfig(overlayDir, { agentDir, home });
        expect(loaded.config).toBeUndefined();
        expect(loaded.problems).toEqual([]);
    });
});

describe("active overlays", () => {
    // The policy file with one project overlay linked for repo A.
    function writePolicy(overlays: string[]): void {
        const dir = path.join(home, ".config", "pi");
        fs.mkdirSync(dir, { mode: 0o700, recursive: true });
        fs.writeFileSync(
            path.join(dir, "agent-policy.json"),
            JSON.stringify({ version: 1, projects: { [repoA]: { overlays } } }),
            { mode: 0o600 },
        );
        fs.chmodSync(path.join(dir, "agent-policy.json"), 0o600);
    }

    const active = (cwd: string) =>
        overlay.activeOverlays(cwd, {
            agentDir,
            home,
            policyFile: path.join(home, ".config", "pi", "agent-policy.json"),
            writableRoots: [elsewhere],
        });

    it("a project overlay is active only in its repo", () => {
        // AC 24: linked for repo A, listed with cwd A and not with cwd B.
        writePolicy([overlayDir]);
        const inA = active(repoA);
        expect(inA.some((entry: { path: string; scope: string }) => entry.path === overlayDir && entry.scope === "project")).toBe(true);
        const inB = active(repoB);
        expect(inB.some((entry: { path: string }) => entry.path === overlayDir)).toBe(false);
    });

    it("a worktree inside the project matches its overlay", () => {
        // AC 25: a session in a worktree under repo A's folder still sees the
        // project overlay of A.
        writePolicy([overlayDir]);
        const worktree = make(path.join(repoA, ".worktrees", "wt"));
        const listed = active(worktree);
        expect(listed.some((entry: { path: string; scope: string }) => entry.path === overlayDir && entry.scope === "project")).toBe(true);
    });

    it("the overlay view applies the loader's drop rules", () => {
        // One resolver: the overlay view calls the policy loader's own entry
        // rules, so an entry the loader drops — inside a trust store — is
        // dropped here too, with the reason reported.
        const storeOverlay = makeOverlay(path.join(home, ".ssh", "overlay"));
        writePolicy([storeOverlay]);
        const listed = active(repoA);
        expect(listed.some((entry: { path: string }) => entry.path === storeOverlay)).toBe(false);
        expect(listed.some((entry: { problems: string[] }) => entry.problems.some((problem) => /trust store/.test(problem)))).toBe(true);
    });

    it("a global link's unpinned hint names --global", () => {
        // The active-overlay resolution knows each link's scope and passes it
        // through: a global link with no pin gets the --global hint, never
        // --project.
        fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [overlayDir] }));
        writeOverlayConfig(overlayDir, COMPLETE_CONFIG);
        const listed = active(repoA);
        const entry = listed.find((entry) => entry.path === overlayDir);
        expect(entry?.problems[0]).toMatch(/--global/);
    });
});

describe("the theme rule", () => {
    it("an overlay theme applies when the human has none", () => {
        // AC 40: no theme in the effective settings, so the overlay's theme is
        // applied with ctx.ui.setTheme.
        const setTheme = vi.fn();
        const report = vi.fn();
        overlay.applyOverlayTheme({
            effectiveTheme: undefined,
            overlayTheme: "dark",
            setTheme,
            report,
        });
        expect(setTheme).toHaveBeenCalledWith("dark");
        expect(report).not.toHaveBeenCalled();
    });

    it("the human's theme wins over an overlay theme", () => {
        // AC 41: the effective settings carry a theme, so setTheme is not
        // called at all.
        const setTheme = vi.fn();
        const report = vi.fn();
        overlay.applyOverlayTheme({
            effectiveTheme: "light",
            overlayTheme: "dark",
            setTheme,
            report,
        });
        expect(setTheme).not.toHaveBeenCalled();
    });

    it("an unknown theme is reported, not fatal", () => {
        // AC 42: a name pi does not know is reported and skipped; the call
        // never throws.
        const setTheme = vi.fn(() => {
            throw new Error("unknown theme: neon");
        });
        const report = vi.fn();
        expect(() =>
            overlay.applyOverlayTheme({
                effectiveTheme: undefined,
                overlayTheme: "neon",
                setTheme,
                report,
            }),
        ).not.toThrow();
        expect(report).toHaveBeenCalled();
    });
});