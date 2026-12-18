import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import overlayCommand from "../.pi/extensions/overlay.ts";
import * as agentPolicy from "../.pi/extensions/lib/agent-policy.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import * as overlayLib from "../.pi/extensions/lib/overlay.ts";
import { AGENT_SPAWNED_ENV } from "../.pi/extensions/lib/subagent-tag.ts";
import { asExtensionAPI, createFakePi, type FakePi } from "./helpers/fake-pi.ts";

// The /overlay command extension: the human-only gate, every refusal message,
// the policy-file write path and its six conditions, and the printed global
// command. Every fixture lives under os.tmpdir() with a temp home, a temp
// agent dir and a temp policy file; PI_CODING_AGENT_DIR and PI_AGENT_POLICY
// point into them, so no test reads or writes the real ~/.pi or ~/.config.

let base: string;
let home: string;
let agentDir: string;
let cwd: string;
let elsewhere: string;
let overlayDir: string;
let policyPath: string;

const savedEnv: Record<string, string | undefined> = {};

function make(dir: string): string {
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    return fs.realpathSync(dir);
}

function makeOverlay(dir: string): string {
    make(dir);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "overlay" }));
    return fs.realpathSync(dir);
}

// chmod after the write: creation modes are filtered by the umask.
function writePolicyText(text: string, mode = 0o600): string {
    fs.writeFileSync(policyPath, text, { mode });
    fs.chmodSync(policyPath, mode);
    return policyPath;
}

const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

interface Env {
    pi: FakePi & Record<string, any>;
    ctx: Record<string, unknown>;
    notifications: string[];
    confirm: ReturnType<typeof vi.fn>;
}

function setup(overrides: { hasUI?: boolean; confirm?: boolean; subagent?: boolean } = {}): Env {
    const pi = createFakePi();
    overlayCommand(asExtensionAPI(pi));
    const notifications: string[] = [];
    const confirm = vi.fn(async () => overrides.confirm ?? true);
    const ctx: Record<string, unknown> = {
        cwd,
        hasUI: overrides.hasUI ?? true,
        ui: {
            notify: (message: string) => notifications.push(message),
            confirm,
            select: vi.fn(async () => undefined),
            input: vi.fn(async () => undefined),
        },
        // A real pi session always carries a system prompt; without one the
        // human gate fails closed and reads "subagent".
        getSystemPrompt: () => "You are a coding agent running in a terminal.",
    };
    if (overrides.subagent) {
        // The tag pi-subagents writes into every child prompt decides the rest.
        ctx.getSystemPrompt = () => `<active_agent name="implementation">\nwork`;
    }
    return { pi, ctx, notifications, confirm };
}

// The output a refusal or a report reaches: the UI notifications plus the
// messages the extension sent (a session with no UI has no ctx.ui).
function output(env: Env): string {
    return [...env.notifications, ...env.pi.sentMessages.map((m: { message: unknown }) => String(m.message))].join("\n");
}

async function run(env: Env, args: string): Promise<string> {
    await env.pi.commands.get("overlay")!.handler(args, env.ctx);
    return output(env);
}

// A valid policy file: one project entry for the session cwd, with a github
// and an allow grant that a write must keep.
function validPolicyText(): string {
    return JSON.stringify({
        version: 1,
        projects: {
            [cwd]: { github: "example-org/example-repo", allow: ["pr-merge"] },
        },
    });
}

beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "overlay-cmd-"));
    home = make(path.join(base, "home"));
    agentDir = make(path.join(base, "agent"));
    // The project key must be a real folder strictly inside the home, and the
    // extension resolves the home through os.homedir(), which reads $HOME.
    cwd = make(path.join(home, "repo"));
    elsewhere = make(path.join(base, "elsewhere"));
    overlayDir = makeOverlay(path.join(base, "overlay"));
    make(path.join(home, ".config", "pi"));
    policyPath = path.join(home, ".config", "pi", "agent-policy.json");
    savedEnv.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
    savedEnv.PI_AGENT_POLICY = process.env.PI_AGENT_POLICY;
    savedEnv.PI_MODEL_ROLES_LOCAL = process.env.PI_MODEL_ROLES_LOCAL;
    savedEnv.CMUX_PI_HOOKS_DISABLED = process.env.CMUX_PI_HOOKS_DISABLED;
    savedEnv.PI_AGENT_SPAWNED = process.env.PI_AGENT_SPAWNED;
    savedEnv.CMUX_PI_LEAD = process.env.CMUX_PI_LEAD;
    savedEnv.HOME = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_AGENT_POLICY = policyPath;
    process.env.PI_MODEL_ROLES_LOCAL = path.join(base, "absent.local.json");
    delete process.env.CMUX_PI_HOOKS_DISABLED;
    delete process.env[AGENT_SPAWNED_ENV];
    delete process.env.CMUX_PI_LEAD;
    process.env.HOME = home;
    // The loader fills the roots itself from the delegations namespace; the
    // spy keeps the machine's real roots out of the list.
    vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([elsewhere]);
});

afterEach(() => {
    vi.restoreAllMocks();
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
});

describe("the human gate", () => {
    it("refuses a session with no UI", async () => {
        // AC 27: hasUI false refuses the link and writes nothing.
        writePolicyText(validPolicyText());
        const before = fs.readFileSync(policyPath, "utf8");
        const env = setup({ hasUI: false });
        delete env.ctx.ui;
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).not.toBe("");
        expect(fs.readFileSync(policyPath, "utf8")).toBe(before);
    });

    it("refuses a subagent", async () => {
        // AC 28: a subagent context is refused.
        writePolicyText(validPolicyText());
        const before = fs.readFileSync(policyPath, "utf8");
        const env = setup({ subagent: true });
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).not.toBe("");
        expect(fs.readFileSync(policyPath, "utf8")).toBe(before);
    });

    it("refuses a cmux session", async () => {
        // AC 29: CMUX_PI_HOOKS_DISABLED=1 covers both a cmux worker and a
        // cmux lead; both are refused.
        writePolicyText(validPolicyText());
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        const before = fs.readFileSync(policyPath, "utf8");
        const env = setup();
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).not.toBe("");
        expect(fs.readFileSync(policyPath, "utf8")).toBe(before);
    });

    it("refuses a session an agent tool started", async () => {
        // The spawn marker covers sessions an agent tool started even when they show a UI.
        process.env[AGENT_SPAWNED_ENV] = "1";
        writePolicyText(validPolicyText());
        const before = fs.readFileSync(policyPath, "utf8");
        const env = setup();
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).not.toBe("");
        expect(fs.readFileSync(policyPath, "utf8")).toBe(before);
    });

    it("a refused project link does not tell the human to install globally", async () => {
        // AC 30: the refusal branches on the scope: --project names the
        // policy-file edit, and never `pi install`, which would link the
        // overlay machine-wide.
        writePolicyText(validPolicyText());
        const env = setup({ hasUI: false });
        delete env.ctx.ui;
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).toMatch(/agent-policy\.json|overlays/);
        expect(text).not.toContain("pi install");
    });
});

describe("the policy write", () => {
    it("adds a project overlay and keeps every other key", async () => {
        // AC 31: the confirmed write adds only `overlays`, every other key
        // deep-equals its pre-write value, the file re-parses, and the mode
        // is 0600.
        writePolicyText(validPolicyText());
        const env = setup();
        await run(env, `link ${overlayDir} --project`);
        const text = fs.readFileSync(policyPath, "utf8");
        const after = JSON.parse(text);
        const project = after.projects[cwd];
        expect(project.overlays).toEqual([overlayDir]);
        const rest = { ...project } as Record<string, unknown>;
        delete rest.overlays;
        expect(rest).toEqual(JSON.parse(validPolicyText()).projects[cwd]);
        const reparsed = agentPolicy.parseAgentPolicy(text, { home, agentDir });
        expect(reparsed.ok).toBe(true);
        expect(fs.statSync(policyPath).mode & 0o777).toBe(0o600);
    });

    it("refuses to write an invalid policy file", async () => {
        // AC 32: a missing or invalid file is refused, and the message prints
        // the minimal file the human must create.
        const env = setup();
        const missing = await run(env, `link ${overlayDir} --project`);
        expect(missing).toMatch(/version/);
        expect(missing).toMatch(/projects/);
        expect(fs.existsSync(policyPath)).toBe(false);

        writePolicyText("{ not json\n");
        const invalid = await run(setup(), `link ${overlayDir} --project`);
        expect(invalid).not.toBe("");
        expect(fs.readFileSync(policyPath, "utf8")).toBe("{ not json\n");
    });

    it("refuses a policy file that fails the ownership gauntlet", async () => {
        // AC 33: a symlinked file, a foreign-owned file and a group-writable
        // file are all refused, and none is written.
        // Symlink: the target holds the valid content; the link is refused.
        const target = path.join(base, "policy-target.json");
        fs.writeFileSync(target, validPolicyText(), { mode: 0o600 });
        fs.symlinkSync(target, policyPath);
        const symlinked = await run(setup(), `link ${overlayDir} --project`);
        expect(symlinked).not.toBe("");
        expect(fs.readFileSync(target, "utf8")).toBe(validPolicyText());
        fs.unlinkSync(policyPath);

        // Group-writable: the same content with the wrong mode is refused.
        writePolicyText(validPolicyText(), 0o660);
        const groupWritable = await run(setup(), `link ${overlayDir} --project`);
        expect(groupWritable).not.toBe("");
        expect(JSON.parse(fs.readFileSync(policyPath, "utf8")).projects[cwd].overlays).toBeUndefined();

        // Foreign owner: a raised uid fakes a foreign owner without root.
        writePolicyText(validPolicyText());
        const realUid = process.getuid?.() ?? 0;
        const getuid = vi.spyOn(process, "getuid").mockReturnValue(realUid + 1);
        const foreign = await run(setup(), `link ${overlayDir} --project`);
        getuid.mockRestore();
        expect(foreign).not.toBe("");
        expect(JSON.parse(fs.readFileSync(policyPath, "utf8")).projects[cwd].overlays).toBeUndefined();
    });

    it("writes nothing when the dialog is declined", async () => {
        // AC 34: a declined confirm dialog leaves the file byte-identical.
        writePolicyText(validPolicyText());
        const before = fs.readFileSync(policyPath, "utf8");
        const env = setup({ confirm: false });
        await run(env, `link ${overlayDir} --project`);
        expect(fs.readFileSync(policyPath, "utf8")).toBe(before);
    });

    it("refuses a result that fails re-validation", async () => {
        // AC 35: a mutated result that does not re-validate is refused before
        // anything is written. The spy fails every parse whose text already
        // carries the overlays key — the load of the original file (no
        // overlays) passes, the re-validation of the mutated result fails.
        writePolicyText(validPolicyText());
        const before = fs.readFileSync(policyPath, "utf8");
        const realParse = agentPolicy.parseAgentPolicy;
        vi.spyOn(agentPolicy, "parseAgentPolicy").mockImplementation(((text: string, opts: unknown) => {
            if (text.includes('"overlays"')) return { ok: false, reason: "simulated re-validation failure" };
            return realParse(text, opts as never);
        }) as typeof agentPolicy.parseAgentPolicy);
        const env = setup();
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).not.toBe("");
        expect(fs.readFileSync(policyPath, "utf8")).toBe(before);
    });

    it("the confirm dialog shows each role's model and thinking", async () => {
        // The overlay's roles feed every guard that spawns an agent, so the
        // dialog must show the model and thinking level each role would run
        // at — the human approves a model change they can see, not a bare
        // role name.
        writePolicyText(validPolicyText());
        const configText = JSON.stringify({
            version: 1,
            roles: {
                "notes-writer": {
                    model: "claude-bridge/claude-opus-5-5",
                    thinking: "medium",
                    alternatives: [{ model: "zai/glm-5.3", thinking: "high" }],
                },
            },
        });
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), configText);
        const env = setup();
        await run(env, `link ${overlayDir} --project`);
        const dialog = String(env.confirm.mock.calls[0]?.[1] ?? "");
        expect(dialog).toContain("notes-writer");
        expect(dialog).toContain("claude-bridge/claude-opus-5-5");
        expect(dialog).toContain("medium");
        expect(dialog).toContain("zai/glm-5.3");
    });

    it("refuses a result whose entry the re-validation dropped", async () => {
        // The loader DROPS an overlay entry that fails its rules and the file
        // still parses, so a result that parses could still have lost the new
        // entry — the link would silently not exist. The re-validation must
        // confirm the entry SURVIVED, not just that the result parses.
        writePolicyText(validPolicyText());
        const before = fs.readFileSync(policyPath, "utf8");
        const realParse = agentPolicy.parseAgentPolicy;
        vi.spyOn(agentPolicy, "parseAgentPolicy").mockImplementation(((text: string, opts: unknown) => {
            const result = realParse(text, opts as never);
            if (!result.ok) return result;
            // Simulate the drop: the result parses, but the project's overlays
            // list lost the new entry.
            return {
                ok: true,
                policy: {
                    version: 1,
                    projects: { [cwd]: { allow: [], subagents: false } },
                },
                sha256: result.sha256,
                problems: [`project ${cwd}: overlay ${overlayDir} lies inside a trust store; dropped`],
            };
        }) as typeof agentPolicy.parseAgentPolicy);
        const env = setup();
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).toMatch(/dropped/);
        expect(fs.readFileSync(policyPath, "utf8")).toBe(before);
        expect(fs.existsSync(path.join(agentDir, "skill-audit", "linked"))).toBe(false);
    });

    it("unlink keeps a pin another link still needs", async () => {
        // AC 23: the overlay is linked both globally (settings.json packages)
        // and per project; the project unlink removes the project entry, and
        // the pin file SURVIVES because the global link still reads it.
        writePolicyText(JSON.stringify({ version: 1, projects: { [cwd]: { overlays: [overlayDir] } } }));
        fs.writeFileSync(
            path.join(agentDir, "settings.json"),
            JSON.stringify({ packages: [overlayDir] }),
        );
        const configText = JSON.stringify({ version: 1, settings: { theme: "dark" } });
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), configText);
        overlayLib.writeOverlayPin(agentDir, overlayDir, configText);
        const pinPath = overlayLib.overlayPinPath(agentDir, overlayDir);
        expect(fs.existsSync(pinPath)).toBe(true);

        const env = setup();
        await run(env, `unlink ${overlayDir} --project`);

        const after = JSON.parse(fs.readFileSync(policyPath, "utf8"));
        expect(after.projects[cwd].overlays ?? []).toEqual([]);
        expect(fs.existsSync(pinPath)).toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).packages).toEqual([overlayDir]);
    });

    it("refuses to create a project key", async () => {
        // No project key in the policy file matches the cwd, so the command
        // refuses instead of creating one: it reports the entry the human must
        // add, opens no dialog, and writes nothing.
        const otherRepo = make(path.join(home, "other-repo"));
        writePolicyText(JSON.stringify({
            version: 1,
            projects: { [otherRepo]: { github: "example-org/example-repo" } },
        }));
        const before = fs.readFileSync(policyPath, "utf8");
        const env = setup();
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).toContain(cwd);
        expect(text).toContain(overlayDir);
        expect(env.confirm).not.toHaveBeenCalled();
        expect(fs.readFileSync(policyPath, "utf8")).toBe(before);
        expect(fs.existsSync(path.join(agentDir, "skill-audit", "linked"))).toBe(false);
    });

    it("refuses when two project keys match", async () => {
        // AC 46: two nested project keys both contain the cwd. The command
        // refuses and names BOTH keys instead of guessing which one the entry
        // belongs to — picking one would write the overlay into a mandate root
        // the human never chose.
        const nested = make(path.join(cwd, "nested"));
        writePolicyText(JSON.stringify({
            version: 1,
            projects: {
                [cwd]: { github: "example-org/example-repo" },
                [nested]: { github: "example-org/nested-repo" },
            },
        }));
        const before = fs.readFileSync(policyPath, "utf8");
        const env = setup();
        env.ctx.cwd = nested;
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).toContain(`${cwd}, ${nested}`);
        expect(text).toMatch(/More than one project key/);
        expect(fs.readFileSync(policyPath, "utf8")).toBe(before);
        expect(fs.existsSync(path.join(agentDir, "skill-audit", "linked"))).toBe(false);
    });

    it("aborts when the policy file changed during the dialog", async () => {
        // AC 48: the confirm dialog is modal, and a human edit made while it is
        // open must not be overwritten by a lost update. The race check re-stats
        // dev/ino/size/mtimeMs and re-hashes immediately before the rename, so
        // the command aborts and the human's content survives byte-identical.
        writePolicyText(validPolicyText());
        const humanText = `${JSON.stringify({
            version: 1,
            note: "human edit while the dialog was open",
            projects: { [cwd]: { github: "example-org/example-repo", allow: ["pr-merge", "merged-cleanup"] } },
        }, null, 2)}\n`;
        const env = setup();
        env.ctx.ui = {
            ...(env.ctx.ui as Record<string, unknown>),
            confirm: vi.fn(async () => {
                fs.writeFileSync(policyPath, humanText);
                // Bump the mtime past the read's stat: a same-millisecond write
                // could otherwise hide behind an equal mtimeMs.
                fs.utimesSync(policyPath, new Date(), new Date(Date.now() + 5000));
                return true;
            }),
        };
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).toMatch(/changed while the dialog was open/);
        expect(fs.readFileSync(policyPath, "utf8")).toBe(humanText);
        expect(JSON.parse(fs.readFileSync(policyPath, "utf8")).projects[cwd].overlays).toBeUndefined();
        expect(fs.existsSync(path.join(agentDir, "skill-audit", "linked"))).toBe(false);
        // The O_EXCL temp is removed on abort: only the policy file is left.
        expect(fs.readdirSync(path.dirname(policyPath))).toEqual(["agent-policy.json"]);
    });

    it("a failed policy write leaves no pin", async () => {        // AC 49: the pin is written only AFTER the policy write succeeds, so a
        // policy write that fails leaves no pin pointing at a link that does
        // not exist. The rename breaks; the overlay carries an overlay.json,
        // so condition 8 would have run had the write succeeded.
        writePolicyText(validPolicyText());
        const configText = JSON.stringify({ version: 1, settings: { theme: "dark" } });
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), configText);
        const before = fs.readFileSync(policyPath, "utf8");
        const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => {
            throw new Error("simulated rename failure");
        });
        const env = setup();
        const text = await run(env, `link ${overlayDir} --project`);
        rename.mockRestore();
        expect(text).toMatch(/could not be written/);
        expect(fs.readFileSync(policyPath, "utf8")).toBe(before);
        expect(fs.existsSync(path.join(agentDir, "skill-audit", "linked"))).toBe(false);
    });

    it("the pin records the bytes the dialog showed, not a later edit", async () => {
        // The dialog reads overlay.json once and shows those bytes; an agent
        // working in the overlay can edit the file while the modal dialog is
        // open, and the pin must hash the shown bytes, never the edited ones.
        writePolicyText(validPolicyText());
        const configText = JSON.stringify({ version: 1, settings: { theme: "dark" } });
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), configText);
        const env = setup();
        env.ctx.ui = {
            ...(env.ctx.ui as Record<string, unknown>),
            confirm: vi.fn(async () => {
                fs.writeFileSync(
                    path.join(overlayDir, "overlay.json"),
                    JSON.stringify({ version: 1, settings: { theme: "light" } }),
                );
                return true;
            }),
        };
        await run(env, `link ${overlayDir} --project`);
        const pinPath = overlayLib.overlayPinPath(agentDir, overlayDir);
        expect(fs.existsSync(pinPath)).toBe(true);
        const pin = JSON.parse(fs.readFileSync(pinPath, "utf8"));
        expect(pin.configSha256).toBe(sha256(configText));
        // The edited file no longer matches the pin: the config stays inert.
        const loaded = overlayLib.loadOverlayConfig(overlayDir, { agentDir, home });
        expect(loaded.config).toBeUndefined();
        expect(loaded.problems[0]).toMatch(/changed/i);
    });

    it("an invalid project config is not pinned", async () => {
        // The dialog says "invalid, not pinned"; the pin must not exist, or a
        // config the human never saw would load.
        writePolicyText(validPolicyText());
        fs.writeFileSync(
            path.join(overlayDir, "overlay.json"),
            JSON.stringify({ version: 1, mcpServers: [] }),
        );
        const env = setup();
        const text = await run(env, `link ${overlayDir} --project`);
        expect(text).toMatch(/invalid, not pinned/);
        expect(fs.existsSync(path.join(agentDir, "skill-audit", "linked"))).toBe(false);
        // The link itself was still written: only the pin is withheld.
        expect(JSON.parse(fs.readFileSync(policyPath, "utf8")).projects[cwd].overlays).toEqual([overlayDir]);
    });

    it("an invalid global config is not pinned", async () => {
        // --global has no dialog: it reads and validates the config once, and
        // pins nothing when the config does not parse.
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), "{ not json\n");
        const env = setup();
        const text = await run(env, `link ${overlayDir} --global`);
        expect(text).toMatch(/invalid, not pinned/);
        expect(text).toContain("pi install");
        expect(fs.existsSync(path.join(agentDir, "skill-audit", "linked"))).toBe(false);
    });
});

describe("the global scope and the guards", () => {
    it("a global link prints the command and writes nothing", async () => {
        // AC 36: --global validates, writes nothing, and prints `pi install`.
        const env = setup();
        const text = await run(env, `link ${overlayDir} --global`);
        expect(text).toContain("pi install");
        expect(text).toContain(overlayDir);
        expect(fs.existsSync(path.join(agentDir, "settings.json"))).toBe(false);
    });

    it("requires a scope flag", async () => {
        // AC 37: a link without --project or --global is refused with usage.
        writePolicyText(validPolicyText());
        const env = setup();
        const text = await run(env, `link ${overlayDir}`);
        expect(text).toMatch(/--project/);
        expect(text).toMatch(/--global/);
        expect(fs.existsSync(path.join(agentDir, "settings.json"))).toBe(false);
    });

    it("refuses a folder the session can write", async () => {
        // AC 38: a path inside the session cwd or inside a root the session
        // can write is refused, in either scope.
        writePolicyText(validPolicyText());
        const inner = makeOverlay(path.join(cwd, "inner-overlay"));
        const inCwd = await run(setup(), `link ${inner} --project`);
        expect(inCwd).not.toBe("");
        const inRoot = await run(setup(), `link ${path.join(elsewhere, "overlay")} --global`);
        expect(inRoot).not.toBe("");
        expect(JSON.parse(fs.readFileSync(policyPath, "utf8")).projects[cwd].overlays ?? []).toEqual([]);
    });

    it("list reports and writes nothing", async () => {
        // AC 39: list reports the links, the pin state and the merged values,
        // and writes nothing — in any session.
        writePolicyText(JSON.stringify({ version: 1, projects: { [cwd]: { overlays: [overlayDir] } } }));
        fs.writeFileSync(
            path.join(agentDir, "settings.json"),
            JSON.stringify({ packages: [overlayDir] }),
        );
        const configText = JSON.stringify({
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
        });
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), configText);
        overlayLib.writeOverlayPin(agentDir, overlayDir, configText);

        const policyBefore = fs.readFileSync(policyPath, "utf8");
        const settingsBefore = fs.readFileSync(path.join(agentDir, "settings.json"), "utf8");
        const agentFilesBefore = listFiles(agentDir).sort();

        const env = setup({ hasUI: false });
        delete env.ctx.ui;
        const text = await run(env, "list");

        expect(text).toContain(overlayDir);
        expect(text).toMatch(/dark/);
        expect(text).toMatch(/notes-writer/);
        expect(text).toMatch(/mateRepo|piSettings/);
        expect(fs.readFileSync(policyPath, "utf8")).toBe(policyBefore);
        expect(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).toBe(settingsBefore);
        expect(listFiles(agentDir).sort()).toEqual(agentFilesBefore);
    });

    it("a global link pins its config and writes no settings", async () => {
        // AC 50: --global writes the pin and NOTHING else. Pi rewrites
        // settings.json from memory on every settings change, so the command
        // must leave it byte-identical and print `pi install <p>` instead.
        const configText = JSON.stringify({ version: 1, settings: { theme: "dark" } });
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), configText);
        const settingsPath = path.join(agentDir, "settings.json");
        const settingsBefore = `${JSON.stringify({ packages: [] }, null, 2)}\n`;
        fs.writeFileSync(settingsPath, settingsBefore);
        const env = setup();
        const text = await run(env, `link ${overlayDir} --global`);
        expect(fs.existsSync(overlayLib.overlayPinPath(agentDir, overlayDir))).toBe(true);
        expect(fs.readFileSync(settingsPath, "utf8")).toBe(settingsBefore);
        expect(text).toContain("pi install");
        expect(text).toContain(overlayDir);
    });

    it("list reports an orphan pin", async () => {
        // AC 51: a pin whose folder no link names — a link the human removed by
        // hand — is an orphan. /overlay list reports it instead of leaving it
        // silent.
        const configText = JSON.stringify({ version: 1, settings: { theme: "dark" } });
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), configText);
        overlayLib.writeOverlayPin(agentDir, overlayDir, configText);
        const pinPath = overlayLib.overlayPinPath(agentDir, overlayDir);
        expect(fs.existsSync(pinPath)).toBe(true);
        // No link names the folder: the policy file carries no overlays entry
        // and there is no settings.json with packages.
        writePolicyText(validPolicyText());
        const env = setup();
        const text = await run(env, "list");
        expect(text).toMatch(/orphan pin/);
        expect(text).toContain(pinPath);
    });

    it("list does not report a pin another repo links as orphan", async () => {
        // An orphan is a pin whose folder no link in EITHER store names — not
        // one with no active overlay for this cwd. A pin for an overlay linked
        // in a different repo is a perfectly healthy link.
        const otherRepo = make(path.join(home, "other-repo"));
        const configText = JSON.stringify({ version: 1, settings: { theme: "dark" } });
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), configText);
        overlayLib.writeOverlayPin(agentDir, overlayDir, configText);
        const pinPath = overlayLib.overlayPinPath(agentDir, overlayDir);
        expect(fs.existsSync(pinPath)).toBe(true);
        // The link lives in another repo's project key; this repo has none.
        writePolicyText(JSON.stringify({ version: 1, projects: { [otherRepo]: { overlays: [overlayDir] } } }));
        const env = setup();
        const text = await run(env, "list");
        expect(text).not.toMatch(/orphan pin/);
    });
});

// Every file under a folder, as paths relative to it: the writes-nothing check
// compares the whole tree, not one file.
function listFiles(dir: string): string[] {
    const out: string[] = [];
    const walk = (current: string, prefix: string): void => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
            if (entry.isDirectory()) walk(path.join(current, entry.name), rel);
            else out.push(rel);
        }
    };
    walk(dir, "");
    return out;
}

describe("resources_discover", () => {
    it("a project overlay's skill folder is discovered in its repo only", async () => {
        // pi discovers skills from the folders resources_discover returns. A
        // project link writes only the policy file, so the extension must name
        // the overlay's skill folder here — the same folder the audit gate
        // trusts, so discovery and trust cannot disagree.
        fs.writeFileSync(
            path.join(overlayDir, "package.json"),
            JSON.stringify({ name: "overlay", pi: { skills: [".pi/skills"] } }),
        );
        const skillsDir = make(path.join(overlayDir, ".pi", "skills"));
        const otherRepo = make(path.join(home, "other-repo"));
        writePolicyText(JSON.stringify({ version: 1, projects: { [cwd]: { overlays: [overlayDir] } } }));
        const pi = createFakePi();
        overlayCommand(asExtensionAPI(pi));
        const handlers = pi.handlers.get("resources_discover") ?? [];
        expect(handlers).toHaveLength(1);
        const inRepo = await handlers[0]({ type: "resources_discover", cwd, reason: "startup" }, { cwd });
        expect(inRepo?.skillPaths).toContain(skillsDir);
        const inOther = await handlers[0]({ type: "resources_discover", cwd: otherRepo, reason: "startup" }, { cwd: otherRepo });
        expect(inOther?.skillPaths ?? []).not.toContain(skillsDir);
    });

    it("a global overlay's skill folder is not returned", async () => {
        // pi already discovers global overlays from `packages` in its settings;
        // returning their folders here would double the discovery.
        fs.writeFileSync(
            path.join(overlayDir, "package.json"),
            JSON.stringify({ name: "overlay", pi: { skills: [".pi/skills"] } }),
        );
        const skillsDir = make(path.join(overlayDir, ".pi", "skills"));
        fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [overlayDir] }));
        writePolicyText(validPolicyText());
        const pi = createFakePi();
        overlayCommand(asExtensionAPI(pi));
        const handlers = pi.handlers.get("resources_discover") ?? [];
        const result = await handlers[0]({ type: "resources_discover", cwd, reason: "startup" }, { cwd });
        expect(result?.skillPaths ?? []).not.toContain(skillsDir);
    });
});

describe("the theme at session start", () => {
    it("an overlay theme is applied in memory and never persisted", async () => {
        // AC 47: ctx.ui.setTheme(name) persists the name into the global settings,
        // which would carry one project's theme into every repo; the extension
        // resolves the name to an instance and passes the instance, which writes
        // no settings. The settings file must stay byte-identical.
        writePolicyText(JSON.stringify({ version: 1, projects: { [cwd]: { overlays: [overlayDir] } } }));
        fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));
        const configText = JSON.stringify({ version: 1, settings: { theme: "dark" } });
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), configText);
        overlayLib.writeOverlayPin(agentDir, overlayDir, configText);
        const settingsBefore = fs.readFileSync(path.join(agentDir, "settings.json"), "utf8");

        const pi = createFakePi();
        overlayCommand(asExtensionAPI(pi));
        pi.getSettings = () => ({});
        const instance = { name: "dark-instance" };
        const getTheme = vi.fn(() => instance);
        const setTheme = vi.fn();
        const ctx: Record<string, unknown> = {
            cwd,
            hasUI: true,
            ui: { notify: () => undefined, confirm: vi.fn(), select: vi.fn(), input: vi.fn(), getTheme, setTheme },
        };
        const handlers = pi.handlers.get("session_start") ?? [];
        for (const handler of handlers) await handler({ type: "session_start", reason: "startup" }, ctx);

        expect(getTheme).toHaveBeenCalledWith("dark");
        expect(setTheme).toHaveBeenCalledTimes(1);
        expect(setTheme).toHaveBeenCalledWith(instance);
        expect(setTheme.mock.calls.every((call: unknown[]) => typeof call[0] !== "string")).toBe(true);
        expect(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).toBe(settingsBefore);
    });

    it("a session with no UI applies no theme and reports nothing", async () => {
        // A theme is a UI concept: a session with no UI has nothing to apply,
        // and must not be told its theme "was not applied" — there was never
        // a UI for it to fail in.
        writePolicyText(JSON.stringify({ version: 1, projects: { [cwd]: { overlays: [overlayDir] } } }));
        fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));
        const configText = JSON.stringify({ version: 1, settings: { theme: "dark" } });
        fs.writeFileSync(path.join(overlayDir, "overlay.json"), configText);
        overlayLib.writeOverlayPin(agentDir, overlayDir, configText);

        const pi = createFakePi();
        overlayCommand(asExtensionAPI(pi));
        pi.getSettings = () => ({});
        const ctx: Record<string, unknown> = { cwd, hasUI: false };
        const handlers = pi.handlers.get("session_start") ?? [];
        for (const handler of handlers) await handler({ type: "session_start", reason: "startup" }, ctx);

        expect(pi.sentMessages).toEqual([]);
    });
});