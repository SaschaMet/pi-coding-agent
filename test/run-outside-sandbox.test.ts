import crypto from "node:crypto";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import runOutsideSandboxExtension from "../.pi/extensions/run-outside-sandbox.ts";
import * as runOutsideSandbox from "../.pi/extensions/run-outside-sandbox.ts";
import * as commandEffects from "../.pi/extensions/lib/command-effects.ts";
import { systemTempRoots } from "../.pi/extensions/lib/extension-helpers.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import { auditSeatbeltRules, gitWriteDenyRules, SUBAGENT_TAG } from "../.pi/extensions/lib/sandbox-bash.ts";
import { activateGrant, activeGrant, clearGrants, expandForSkill, parsePermissionsText } from "../.pi/extensions/lib/skill-permissions.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";

// The tool under test plus its store veto. Fixtures live under
// ~/.pi-sandbox/<random> (dir 0700, files 0600), never the real ~/.config;
// PI_DELEGATIONS_DIR and PI_RUN_OUTSIDE_AUDIT point the extension there.
// The library ignores delegation files under ~/.pi-sandbox by design, so the
// spy narrows the ignored roots to the plain system temp roots: the fixture
// folder then counts as human-owned while uid, mode and symlink checks still
// apply to it. The library resolves its internal calls through its own module
// namespace, so this spy reaches the loads the extension triggers.

const FAR_FUTURE = "2099-01-01T00:00:00.000Z";

// The fence note the module exports: the tests read it from the module and
// assert the result carries it, never a pinned sentence. The outcome names
// the real one: the offer opened, the caller's skip route, or no UI.
const fenceDenialNote = (runOutsideSandbox as unknown as {
    fenceDenialNote?: (outcome: string) => string;
}).fenceDenialNote;
const noteOf = (outcome: string): string => {
    expect(typeof fenceDenialNote, "the module must export the fence note").toBe("function");
    return fenceDenialNote!(outcome);
};

const repoRoot = path.resolve(import.meta.dirname, "..");

let base: string;
let workDir: string;
let delDir: string;
let auditPath: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
    const random = Math.random().toString(36).slice(2, 10);
    base = path.join(os.homedir(), ".pi-sandbox", `osr-r2-w1-${random}`);
    fs.mkdirSync(base, { mode: 0o700 });
    fs.chmodSync(base, 0o700);
    workDir = path.join(base, "work");
    fs.mkdirSync(workDir, { mode: 0o700 });
    fs.chmodSync(workDir, 0o700);
    delDir = path.join(base, "delegations");
    fs.mkdirSync(delDir, { mode: 0o700 });
    fs.chmodSync(delDir, 0o700);
    auditPath = path.join(base, "audit", "run-outside-sandbox.jsonl");
    for (const name of ["PI_DELEGATIONS_DIR", "PI_RUN_OUTSIDE_AUDIT", "OSR_TEST_API_KEY", "SANDBOX_RUNTIME", "CMUX_PI_HOOKS_DISABLED", "PI_AGENT_POLICY", "PI_ORCHESTRATOR_MANDATE", "PI_MANDATE_SNAPSHOT_DIR"]) {
        savedEnv[name] = process.env[name];
    }
    delete process.env.CMUX_PI_HOOKS_DISABLED;
    process.env.PI_DELEGATIONS_DIR = delDir;
    process.env.PI_RUN_OUTSIDE_AUDIT = auditPath;
    // Hermetic default: no policy file unless a test writes one.
    process.env.PI_AGENT_POLICY = path.join(base, "policy", "agent-policy.json");
    vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([...systemTempRoots()]);
});

afterEach(() => {
    vi.restoreAllMocks();
    for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    fs.rmSync(base, { recursive: true, force: true });
});

// chmod after the write: creation modes are filtered by the umask, and the
// group-write case needs the exact bits.
function writeEntry(name: string, raw: unknown, mode = 0o600): string {
    const file = path.join(delDir, name);
    fs.writeFileSync(file, `${JSON.stringify(raw)}\n`, { mode });
    fs.chmodSync(file, mode);
    return file;
}

// The policy fixture shape: mandate on by default, the suite's base folder as
// the one project key (a real folder inside the home, not a trust store). A
// test adds project keys for repos or command/editPath grants.
const policyRaw = (options: { mandate?: Record<string, unknown>; projects?: Record<string, unknown> } = {}): Record<string, unknown> => ({
    version: 1,
    defaults: { mandate: options.mandate ?? {} },
    projects: { [base]: {}, ...(options.projects ?? {}) },
});

// chmod after the write: creation modes are filtered by the umask, and the
// unsafe-file case needs the exact bits. Points PI_AGENT_POLICY at the file.
function writePolicy(raw: Record<string, unknown>, mode = 0o600): { file: string; sha256: string } {
    const policyDir = path.join(base, "policy");
    fs.mkdirSync(policyDir, { recursive: true, mode: 0o700 });
    const file = path.join(policyDir, "agent-policy.json");
    const text = `${JSON.stringify(raw, null, 2)}\n`;
    fs.writeFileSync(file, text, { mode });
    fs.chmodSync(file, mode);
    process.env.PI_AGENT_POLICY = file;
    return { file, sha256: crypto.createHash("sha256").update(text).digest("hex") };
}

// The legacy mandate file in its old shape: valid for the old loader, never
// read by the new one. PI_ORCHESTRATOR_MANDATE points at it.
function writeLegacyMandateFile(): string {
    const legacyDir = path.join(base, "legacy");
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    const file = path.join(legacyDir, "orchestrator-mandate.json");
    const text = `${JSON.stringify({ version: 1, roots: [path.join(os.homedir(), ".pi-sandbox")] })}\n`;
    fs.writeFileSync(file, text, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    process.env.PI_ORCHESTRATOR_MANDATE = file;
    return file;
}

function setup(options: { flags?: Record<string, boolean | string>; prompt?: () => string; hasUI?: boolean } = {}) {
    const pi = createFakePi(options.flags ? { flags: options.flags } : {});
    runOutsideSandboxExtension(asExtensionAPI(pi));
    const ui: any = createFakeUi();
    const ctx = {
        cwd: workDir,
        hasUI: options.hasUI ?? false,
        ui,
        sessionManager: {},
        getSystemPrompt: options.prompt ?? (() => "You are the lead session prompt."),
    };
    const run = (params: Record<string, unknown>) =>
        (pi.tools.get("run_outside_sandbox") as any).execute("call-1", params, undefined, undefined, ctx);
    return { pi, ui, ctx, run };
}

const textOf = (result: any): string => result.content[0].text as string;

const readAudit = (): any[] =>
    fs.existsSync(auditPath)
        ? fs.readFileSync(auditPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
        : [];

describe("run_outside_sandbox extension", () => {
    it("registers run_outside_sandbox once with command, reason, cwd and timeout", () => {
        const pi = createFakePi();
        runOutsideSandboxExtension(asExtensionAPI(pi));
        runOutsideSandboxExtension(asExtensionAPI(pi));
        expect(pi.tools.size).toBe(1);
        const tool = pi.tools.get("run_outside_sandbox") as any;
        expect(tool.label).toBe("run outside sandbox (audited)");
        const schema = tool.parameters;
        expect(schema.required).toEqual(["command", "reason"]);
        expect(schema.additionalProperties).toBe(false);
        expect(schema.properties.command.minLength).toBe(1);
        expect(schema.properties.reason.minLength).toBe(3);
        expect(schema.required).not.toContain("cwd");
        expect(schema.properties.timeout.minimum).toBe(1);
        expect(schema.properties.timeout.maximum).toBe(1800);
    });

    it("the tool schema accepts dryRun and still rejects unknown keys", () => {
        const pi = createFakePi();
        runOutsideSandboxExtension(asExtensionAPI(pi));
        const schema = (pi.tools.get("run_outside_sandbox") as any).parameters;
        expect(schema.additionalProperties).toBe(false);
        expect(schema.properties.dryRun).toMatchObject({ type: "boolean" });
        expect(schema.required).toEqual(["command", "reason"]);
    });

    it("interactive: Allow once runs the command after a dialog naming command, cwd and reason", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ command: "printf ok", reason: "run the printf fixture" });
        expect(textOf(result)).toMatch(/^exit 0\n/);
        expect(textOf(result)).toContain("ok");
        expect(result.details.decision).toBe("dialog");
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        const message = s.ui.select.mock.calls[0][0] as string;
        // typed loosely: the fake UI's select mock carries no argument types
        expect(message).toContain("printf ok");
        expect(message).toContain(workDir);
        expect(message).toContain("run the printf fixture");
    });

    it("interactive: the dialog lists No first, so a stray Enter declines", async () => {
        // No is the first option: a stray Enter — a human's, or a key pressed into the
        // pane — then declines instead of allowing the unsandboxed run.
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        await s.run({ command: "printf ok", reason: "check the dialog option order" });
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        const options = s.ui.select.mock.calls[0][1] as string[];
        expect(options).toEqual(["No", "Allow once"]);
    });

    it("interactive: No declines the call", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("No");
        await expect(s.run({ command: "printf ok", reason: "decline this call" })).rejects.toThrow(/declined/);
        expect(readAudit().map((line) => line.phase)).toContain("refusal");
    });

    it("interactive: the dialog carries no timeout and an answer after a long wait runs like an immediate one", async () => {
        // AC5: the dialog waits until answered or dismissed. A slow answer is
        // not a timeout: the run and its audit match an immediate answer.
        const immediate = setup({ hasUI: true });
        immediate.ui.select.mockResolvedValue("Allow once");
        await immediate.run({ command: "printf ok", reason: "immediate answer baseline" });
        const immediateLines = readAudit();

        const s = setup({ hasUI: true });
        let clock = 1_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => clock);
        s.ui.select.mockImplementation(async () => {
            clock += 10 * 60_000;
            return "Allow once";
        });
        const result = await s.run({ command: "printf ok", reason: "answered after ten minutes" });
        expect(textOf(result)).toMatch(/^exit 0\n/);
        expect(result.details.decision).toBe("dialog");
        // The dialog asks without a positive timeout: Pi starts no countdown.
        expect((s.ui.select.mock.calls[0][2] as { timeout?: number } | undefined)?.timeout).toBeUndefined();
        const waitedLines = readAudit().slice(immediateLines.length);
        expect(waitedLines.map((line) => line.phase)).toEqual(immediateLines.map((line) => line.phase));
        expect(waitedLines.map((line) => line.decision)).toEqual(immediateLines.map((line) => line.decision));
    });

    it("interactive: a dismissal after any wait refuses with the same NEEDS_HUMAN reason", async () => {
        // AC6: an undefined answer is always "closed without a choice", whatever
        // the clock said while the dialog waited.
        const dismissAfter = async (waitMs: number): Promise<string> => {
            const s = setup({ hasUI: true });
            let clock = 1_000_000;
            vi.spyOn(Date, "now").mockImplementation(() => clock);
            s.ui.select.mockImplementation(async () => {
                clock += waitMs;
                return undefined;
            });
            const error = await s.run({ command: "printf ok", reason: "the dialog closed" }).then(
                () => {
                    throw new Error("expected a refusal");
                },
                (e: Error) => e,
            );
            expect(error.message).toMatch(/NEEDS_HUMAN/);
            return error.message;
        };
        const afterTenMinutes = await dismissAfter(10 * 60_000);
        const afterFiveSeconds = await dismissAfter(5_000);
        expect(afterTenMinutes).toBe(afterFiveSeconds);
    });

    it("dry run fails a refused route with the same reason as the real call", async () => {
        // AC10: a refused route fails like a refusal today, but the audit gains
        // only the one dry-run line — no refusal line.
        const s = setup({ hasUI: true });
        const command = "cat ~/.config/pi/agent-policy.json";
        const real = await s.run({ command, reason: "the real store refusal" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        const refusalsAfterReal = readAudit().filter((line) => line.phase === "refusal").length;
        const dry = await s.run({ command, reason: "the dry store refusal", dryRun: true }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(dry.message).toBe(real.message);
        expect(dry.message).toMatch(/NEEDS_HUMAN/);
        expect(s.ui.select).not.toHaveBeenCalled();
        const lines = readAudit();
        expect(lines.at(-1)?.phase).toBe("dry-run");
        expect(lines.at(-1)?.decision).toBe("refusal");
        expect(lines.filter((line) => line.phase === "refusal")).toHaveLength(refusalsAfterReal);
    });

    it("dry run reports the dialog route without opening it or running", async () => {
        const marker = path.join(workDir, "dry-marker.txt");
        const s = setup({ hasUI: true });
        // The mock only matters if a dry run wrongly opens the dialog: then the
        // command would run and the assertions below would fail cleanly.
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ command: `touch ${marker}`, reason: "dry run the dialog route", dryRun: true });
        expect(result.details.dryRun).toBe(true);
        expect(result.details.route).toBe("dialog");
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(fs.existsSync(marker)).toBe(false);
        const lines = readAudit();
        expect(lines).toHaveLength(1);
        expect(lines[0].phase).toBe("dry-run");
        expect(lines[0].decision).toBe("dialog");
        // A dry run writes no session entry: nothing ran, nothing to record.
        expect(s.pi.entries).toHaveLength(0);
    });

    it("dry run reports the delegation route without an id or a run", async () => {
        const marker = path.join(base, "dry-marker.txt");
        writeEntry("dry-delegation.json", { id: "dry-delegation", expires: FAR_FUTURE, exactCommands: [`touch ${marker}`] });
        const s = setup({ hasUI: false });
        const result = await s.run({ command: `touch ${marker}`, reason: "dry run the delegation route", dryRun: true });
        expect(result.details.dryRun).toBe(true);
        expect(result.details.route).toBe("delegation");
        expect(result.details.delegationId).toBeUndefined();
        expect(fs.existsSync(marker)).toBe(false);
        const lines = readAudit();
        expect(lines).toHaveLength(1);
        expect(lines[0].phase).toBe("dry-run");
        expect(lines[0].decision).toBe("delegation");
    });

    it("a truthy non-boolean dryRun is not a dry run: the dialog still asks and No declines", async () => {
        // Only the boolean true is a dry run: a truthy string must not skip the
        // dialog, or the command would run with no approval at all.
        const marker = path.join(workDir, "dry-marker.txt");
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("No");
        const error = await s.run({ command: `touch ${marker}`, reason: "a truthy non-boolean dryRun", dryRun: "yes" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toMatch(/declined/);
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(marker)).toBe(false);
    });

    it("no UI: the refusal says the session has no UI", async () => {
        // S1: the non-interactive refusal names why the route was taken.
        const s = setup({ hasUI: false });
        const error = await s.run({ command: "printf ok", reason: "no UI route" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toMatch(/NEEDS_HUMAN/);
        expect(error.message).toMatch(/no UI/i);
    });

    it("subagent: the refusal names the subagent rule", async () => {
        const s = setup({ hasUI: true, prompt: () => `child ${SUBAGENT_TAG} subagent mode.` });
        const error = await s.run({ command: "printf ok", reason: "subagent route" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toMatch(/NEEDS_HUMAN/);
        expect(error.message).toContain('only an entry with "subagents": true covers it');
    });

    it("interactive: the delegation file is not consulted", async () => {
        writeEntry("ignored.json", { id: "ui-wins", expires: FAR_FUTURE, exactCommands: ["printf ok"] });
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ command: "printf ok", reason: "dialog beats the file" });
        expect(result.details.decision).toBe("dialog");
        expect(result.details.delegationId).toBeUndefined();
    });

    it("no UI: an exact-command delegation runs with decision delegation and the entry id", async () => {
        writeEntry("retro.json", { id: "retro-test", expires: FAR_FUTURE, exactCommands: ["printf ok"] });
        const s = setup({ hasUI: false });
        const result = await s.run({ command: "printf ok", reason: "delegated exact command" });
        expect(textOf(result)).toMatch(/^exit 0\n/);
        expect(result.details.decision).toBe("delegation");
        expect(result.details.delegationId).toBe("retro-test");
        expect(s.ui.select).not.toHaveBeenCalled();
    });

    it("no UI: a token-boundary prefix delegation runs", async () => {
        writeEntry("prefix.json", { id: "prefix-test", expires: FAR_FUTURE, commandPrefixes: ["printf"] });
        const s = setup({ hasUI: false });
        const result = await s.run({ command: "printf hello", reason: "delegated prefix command" });
        expect(textOf(result)).toMatch(/^exit 0\n/);
        expect(result.details.decision).toBe("delegation");
        expect(result.details.delegationId).toBe("prefix-test");
    });

    it("the delegation location rule uses the session cwd, not the cwd parameter", async () => {
        // A delegation file under the session cwd is ignored wherever the command
        // runs: an agent-chosen cwd parameter must not decide which folder counts
        // as the session folder.
        const dir = path.join(workDir, "delegations");
        fs.mkdirSync(dir, { mode: 0o700 });
        fs.chmodSync(dir, 0o700);
        fs.writeFileSync(
            path.join(dir, "entry.json"),
            `${JSON.stringify({ id: "under-cwd", expires: FAR_FUTURE, exactCommands: ["printf ok"] })}\n`,
            { mode: 0o600 },
        );
        fs.chmodSync(path.join(dir, "entry.json"), 0o600);
        process.env.PI_DELEGATIONS_DIR = dir;
        const elsewhere = path.join(base, "elsewhere");
        fs.mkdirSync(elsewhere, { mode: 0o700 });
        const s = setup({ hasUI: false });

        const error = await s.run({ command: "printf ok", reason: "delegation file under the session cwd", cwd: elsewhere }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toContain("sits under the session cwd");
        expect(error.message).toContain(workDir);
        expect(error.message).toMatch(/NEEDS_HUMAN\s*$/);
    });

    it("no UI: no delegation dir refuses and audits the refusal", async () => {
        const missing = path.join(base, "no-such-dir");
        process.env.PI_DELEGATIONS_DIR = missing;
        const s = setup({ hasUI: false });
        const error = await s.run({ command: "printf ok", reason: "no delegation folder" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toContain(missing);
        expect(error.message).toMatch(/NEEDS_HUMAN\s*$/);
        expect(readAudit().map((line) => line.phase)).toContain("refusal");
        expect(s.pi.entries.some((entry: any) => entry.customType === "run-outside-sandbox" && entry.data?.decision === "refusal")).toBe(true);
    });

    it("no UI: corrupt JSON refuses naming the file", async () => {
        const corrupt = path.join(delDir, "corrupt.json");
        fs.writeFileSync(corrupt, "{ not json\n", { mode: 0o600 });
        fs.chmodSync(corrupt, 0o600);
        const s = setup({ hasUI: false });
        const error = await s.run({ command: "printf ok", reason: "corrupt delegation file" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toContain(corrupt);
        expect(error.message).toMatch(/NEEDS_HUMAN\s*$/);
    });

    it("no UI: an expired entry refuses", async () => {
        writeEntry("expired.json", { id: "expired-test", expires: "2000-01-01T00:00:00.000Z", exactCommands: ["printf ok"] });
        const s = setup({ hasUI: false });
        await expect(s.run({ command: "printf ok", reason: "expired delegation entry" })).rejects.toThrow(/NEEDS_HUMAN/);
    });

    it("no UI: a world-writable file refuses", async () => {
        writeEntry("loose.json", { id: "loose-test", expires: FAR_FUTURE, exactCommands: ["printf ok"] }, 0o666);
        const s = setup({ hasUI: false });
        const error = await s.run({ command: "printf ok", reason: "world-writable delegation file" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toContain("chmod 600");
        expect(error.message).toMatch(/NEEDS_HUMAN\s*$/);
    });

    it("no UI: a symlinked file refuses", async () => {
        const target = path.join(base, "target.json");
        fs.writeFileSync(target, `${JSON.stringify({ id: "linked-test", expires: FAR_FUTURE, exactCommands: ["printf ok"] })}\n`, { mode: 0o600 });
        fs.chmodSync(target, 0o600);
        fs.symlinkSync(target, path.join(delDir, "linked.json"));
        const s = setup({ hasUI: false });
        await expect(s.run({ command: "printf ok", reason: "symlinked delegation file" })).rejects.toThrow(/NEEDS_HUMAN/);
    });

    it("subagent: an entry without subagents true is refused with no dialog even with UI", async () => {
        writeEntry("lead-only.json", { id: "lead-only", expires: FAR_FUTURE, exactCommands: ["printf ok"] });
        const s = setup({ hasUI: true, prompt: () => 'You are a worker. <active_agent name="x"> subagent mode.' });
        await expect(s.run({ command: "printf ok", reason: "subagent without subagents true" })).rejects.toThrow(/NEEDS_HUMAN/);
        expect(s.ui.select).not.toHaveBeenCalled();
    });

    it("subagent: an entry with subagents true runs", async () => {
        writeEntry("sub-ok.json", { id: "sub-ok", expires: FAR_FUTURE, exactCommands: ["printf ok"], subagents: true });
        const tagged = setup({ hasUI: true, prompt: () => 'You are a worker. <active_agent name="x"> subagent mode.' });
        const viaTag = await tagged.run({ command: "printf ok", reason: "subagent with subagents true" });
        expect(viaTag.details.decision).toBe("delegation");
        expect(viaTag.details.delegationId).toBe("sub-ok");
        expect(tagged.ui.select).not.toHaveBeenCalled();
        const unreadable = setup({ hasUI: true, prompt: () => {
            throw new Error("no system prompt available");
        } });
        const viaThrow = await unreadable.run({ command: "printf ok", reason: "subagent with subagents true" });
        expect(viaThrow.details.decision).toBe("delegation");
        expect(viaThrow.details.delegationId).toBe("sub-ok");
    });

    // A cmux worker has a screen nobody watches, and another agent could answer its dialog with cmux send-key.
    it("cmux worker: no dialog even with a screen, and no delegation refuses with NEEDS_HUMAN", async () => {
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        await expect(s.run({ command: "printf ok", reason: "worker without a delegation" })).rejects.toThrow(/NEEDS_HUMAN/);
        expect(s.ui.select).not.toHaveBeenCalled();
    });

    it("cmux worker: an entry without subagents true does not cover the call, with no dialog", async () => {
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        writeEntry("lead-only.json", { id: "lead-only", expires: FAR_FUTURE, exactCommands: ["printf ok"] });
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        const error = await s.run({ command: "printf ok", reason: "worker with a lead-only entry" }).then(
            () => undefined,
            (e: Error) => e as Error,
        );
        // The refusal names the cause a worker can act on: the entry needs "subagents": true.
        expect(error?.message).toMatch(/NEEDS_HUMAN/);
        expect(error?.message).toContain('only an entry with "subagents": true covers it');
        expect(s.ui.select).not.toHaveBeenCalled();
    });

    it("cmux worker: an entry with subagents true runs", async () => {
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        writeEntry("worker-ok.json", { id: "worker-ok", expires: FAR_FUTURE, exactCommands: ["printf ok"], subagents: true });
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("No");
        const result = await s.run({ command: "printf ok", reason: "worker with a subagents true entry" });
        expect(result.details.decision).toBe("delegation");
        expect(result.details.delegationId).toBe("worker-ok");
        expect(s.ui.select).not.toHaveBeenCalled();
    });

    it("audit: attempt and result lines with v 1 and an appendEntry per allowed call", async () => {
        writeEntry("retro.json", { id: "retro-test", expires: FAR_FUTURE, exactCommands: ["printf ok"] });
        const s = setup({ hasUI: false });
        await s.run({ command: "printf ok", reason: "audit trail" });
        const lines = readAudit();
        expect(lines).toHaveLength(2);
        expect(lines[0].phase).toBe("attempt");
        expect(lines[1].phase).toBe("result");
        for (const line of lines) {
            expect(line.v).toBe(1);
            expect(line.command).toBe("printf ok");
            expect(line.decision).toBe("delegation");
        }
        expect(lines[1].exitCode).toBe(0);
        expect(s.pi.entries).toHaveLength(1);
        expect(s.pi.entries[0].customType).toBe("run-outside-sandbox");
    });

    it("audit: a refusal appends a refusal line", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("No");
        await expect(s.run({ command: "printf ok", reason: "declined for audit" })).rejects.toThrow(/declined/);
        const lines = readAudit();
        expect(lines).toHaveLength(1);
        expect(lines[0].phase).toBe("refusal");
        expect(lines[0].v).toBe(1);
    });

    it("audit: a failed attempt append refuses an allowed command", async () => {
        const plain = path.join(base, "plain");
        fs.writeFileSync(plain, "not a directory\n", { mode: 0o600 });
        process.env.PI_RUN_OUTSIDE_AUDIT = path.join(plain, "audit.jsonl");
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        const error = await s.run({ command: "printf OK", reason: "audit append fails" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toMatch(/NEEDS_HUMAN/);
        // "OK" is the command's output and part of its text: its absence proves the
        // refusal carries no trace of the allowed command. Uppercase never occurs in
        // the base36 fixture path, so the random suffix cannot trip the assertion.
        expect(error.message).not.toContain("OK");
    });

    it("exit code propagates (exit 3)", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ command: "exit 3", reason: "propagate the exit code" });
        expect(textOf(result)).toMatch(/^exit 3\n/);
        expect(result.details.exitCode).toBe(3);
    });

    it("output over 64 KiB per stream is tail-capped and marked truncated", async () => {
        writeEntry("big.json", { id: "big-test", expires: FAR_FUTURE, exactCommands: ["head -c 200000 /dev/zero | tr '\\0' x"] });
        const s = setup({ hasUI: false });
        const result = await s.run({ command: "head -c 200000 /dev/zero | tr '\\0' x", reason: "oversized output" });
        expect(result.details.truncated).toBe(true);
        const text = textOf(result);
        expect(text.length).toBeLessThan(70000);
        expect(text).toContain("truncated");
    });

    it("timeout kills the process group: timedOut true, exitCode null, settles under 5 s", async () => {
        writeEntry("sleep.json", { id: "sleep-test", expires: FAR_FUTURE, exactCommands: ["sleep 6 & wait"] });
        const s = setup({ hasUI: false });
        const started = Date.now();
        const result = await s.run({ command: "sleep 6 & wait", timeout: 1, reason: "kill on timeout" });
        expect(Date.now() - started).toBeLessThan(5000);
        expect(result.details.timedOut).toBe(true);
        expect(result.details.exitCode).toBeNull();
        expect(textOf(result)).toContain("timed out after 1s");
    }, 10000);

    it("the child env carries no secret-named variable and no sandbox marker", async () => {
        process.env.OSR_TEST_API_KEY = "fixture-secret-value";
        process.env.SANDBOX_RUNTIME = "1";
        try {
            writeEntry("env.json", { id: "env-test", expires: FAR_FUTURE, exactCommands: ["env"] });
            const s = setup({ hasUI: false });
            const result = await s.run({ command: "env", reason: "inspect the child environment" });
            const text = textOf(result);
            expect(text).not.toContain("OSR_TEST_API_KEY");
            expect(text).not.toContain("SANDBOX_RUNTIME");
            expect(text).not.toContain("SSH_AUTH_SOCK");
            expect(text).toContain("PATH");
            expect(text).toContain("HOME");
        } finally {
            delete process.env.OSR_TEST_API_KEY;
            delete process.env.SANDBOX_RUNTIME;
        }
    });

    it("the secret env patterns equal the profile's deny_vars", () => {
        // The unsandboxed child must hide at least what sandboxed bash hides: the
        // pattern list is pinned to the profile so the two cannot drift apart.
        // Read through the module namespace so a missing export fails this
        // assertion instead of breaking the whole file at import time.
        const profile = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "nono", "pi-bash.json"), "utf8")) as {
            environment: { deny_vars: string[] };
        };
        const patterns = (runOutsideSandbox as unknown as { SECRET_ENV_PATTERNS?: string[] }).SECRET_ENV_PATTERNS;
        expect(new Set(patterns ?? []), "the pattern list must be exported").toEqual(new Set(profile.environment.deny_vars));
    });

    it("refuses before any dialog a command that names the human-owned stores", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        const commands = [
            "cat ~/.config/pi/delegations/a.json",
            "cat ~/.config/pi/agent-policy.json",
            "echo x > $HOME/.config/nono/pi-local.json",
            "ls ~/.pi/agent/skill-audit",
            "cat .pi/skill-audit/ledger.json",
        ];
        for (const command of commands) {
            await expect(s.run({ command, reason: "touches a human-owned store" })).rejects.toThrow(/NEEDS_HUMAN/);
        }
        expect(s.ui.select).not.toHaveBeenCalled();
        const sibling = await s.run({ command: "cat ~/.config/pi-other/x", reason: "not a guarded store" }).then(textOf, (e: Error) => e.message);
        expect(sibling).not.toContain("human-owned");
    });

    it("a --no-sandbox session refuses and points to bash", async () => {
        const s = setup({ flags: { "no-sandbox": true } });
        await expect(s.run({ command: "printf ok", reason: "session already unsandboxed" })).rejects.toThrow(/use bash/);
    });

    it("store veto: write and edit on the delegation store or audit file are blocked with no dialog in UI and no-UI sessions", async () => {
        const targets = [path.join(delDir, "a.json"), auditPath];
        for (const hasUI of [true, false]) {
            const pi = createFakePi();
            runOutsideSandboxExtension(asExtensionAPI(pi));
            const ui = createFakeUi();
            const ctx = { cwd: workDir, hasUI, ui, sessionManager: {}, getSystemPrompt: () => "You are the lead session prompt." };
            const call = (toolName: string, input: unknown) =>
                Promise.all((pi.handlers.get("tool_call") ?? []).map((handler) => handler({ toolName, input }, ctx)));
            for (const toolName of ["write", "edit"]) {
                for (const target of targets) {
                    const results = await call(toolName, { path: target, content: "x", oldText: "a", newText: "b" });
                    const blocked = results.find((r: any) => r?.block);
                    expect(blocked?.block, `${toolName} on ${target}`).toBe(true);
                    expect(blocked?.reason).toContain("human-owned");
                    expect(blocked?.reason).toContain("NEEDS_HUMAN");
                }
            }
            const scratch = path.join(workDir, "scratch.txt");
            expect((await call("write", { path: scratch, content: "x" })).every((r: any) => !r?.block)).toBe(true);
            expect((await call("read", { path: path.join(delDir, "a.json") })).every((r: any) => !r?.block)).toBe(true);
            expect(ui.select).not.toHaveBeenCalled();
        }
    });

    it("store veto: applied ast_grep_replace and lsp_navigation rename on the store are blocked", async () => {
        const pi = createFakePi();
        runOutsideSandboxExtension(asExtensionAPI(pi));
        const ui = createFakeUi();
        const ctx = { cwd: workDir, hasUI: true, ui, sessionManager: {}, getSystemPrompt: () => "You are the lead session prompt." };
        const call = (toolName: string, input: unknown) =>
            Promise.all((pi.handlers.get("tool_call") ?? []).map((handler) => handler({ toolName, input }, ctx)));
        const storeFile = path.join(delDir, "a.json");
        const applied = await call("ast_grep_replace", { apply: true, paths: [storeFile] });
        expect(applied.some((r: any) => r?.block)).toBe(true);
        const dryRun = await call("ast_grep_replace", { apply: false, paths: [storeFile] });
        expect(dryRun.every((r: any) => !r?.block)).toBe(true);
        const rename = await call("lsp_navigation", {
            operation: "rename",
            path: storeFile,
            newFilePath: path.join(workDir, "renamed.json"),
            apply: true,
        });
        expect(rename.some((r: any) => r?.block)).toBe(true);
        const renameFile = await call("lsp_navigation", {
            operation: "rename_file",
            file: storeFile,
            newFilePath: path.join(workDir, "renamed.json"),
            apply: true,
        });
        expect(renameFile.some((r: any) => r?.block)).toBe(true);
        expect(ui.select).not.toHaveBeenCalled();
    });

    it("store veto treats a differently-cased spelling of the store path as the store", async () => {
        // The store folders do not exist yet (the default on a machine where no
        // human wrote one), so no real ancestor canonicalizes the spelling; the
        // veto itself must fold case, because the disk treats the spellings as one.
        fs.rmSync(delDir, { recursive: true, force: true });
        const pi = createFakePi();
        runOutsideSandboxExtension(asExtensionAPI(pi));
        const ui = createFakeUi();
        const ctx = { cwd: workDir, hasUI: true, ui, sessionManager: {}, getSystemPrompt: () => "You are the lead session prompt." };
        const call = (toolName: string, input: unknown) =>
            Promise.all((pi.handlers.get("tool_call") ?? []).map((handler) => handler({ toolName, input }, ctx)));
        const targets = [
            path.join(base, "Delegations", "x.json"),
            path.join(base, "Audit", "Run-Outside-Sandbox.jsonl"),
        ];
        for (const target of targets) {
            const results = await call("write", { path: target, content: "x" });
            const blocked = results.find((r: any) => r?.block);
            expect(blocked?.block, target).toBe(true);
            expect(blocked?.reason).toContain("human-owned");
            expect(blocked?.reason).toContain("NEEDS_HUMAN");
        }
        // A genuinely different folder is not the store.
        const unrelated = path.join(base, "unrelated", "x.json");
        expect((await call("write", { path: unrelated, content: "x" })).every((r: any) => !r?.block)).toBe(true);
        expect(ui.select).not.toHaveBeenCalled();
    });

    it("the agent policy file and the snapshot folder are vetoed like the store, with no dialog", async () => {
        // The file grants unsandboxed runs and the copies record what ran:
        // both are the agent's own leash, so the file tools never touch them,
        // whatever a dialog would say — in UI and no-UI sessions alike.
        const policyPath = path.join(base, "policy", "agent-policy.json");
        const snapDir = path.join(base, "snapshots");
        const savedPolicy = process.env.PI_AGENT_POLICY;
        const savedSnap = process.env.PI_MANDATE_SNAPSHOT_DIR;
        process.env.PI_AGENT_POLICY = policyPath;
        process.env.PI_MANDATE_SNAPSHOT_DIR = snapDir;
        try {
            fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(snapDir, "deadbeef01.sh"), "ls\n", { mode: 0o600 });
            for (const hasUI of [true, false]) {
                const pi = createFakePi();
                runOutsideSandboxExtension(asExtensionAPI(pi));
                const ui = createFakeUi();
                const ctx = { cwd: workDir, hasUI, ui, sessionManager: {}, getSystemPrompt: () => "You are the lead session prompt." };
                const call = (toolName: string, input: unknown) =>
                    Promise.all((pi.handlers.get("tool_call") ?? []).map((handler) => handler({ toolName, input }, ctx)));
                for (const toolName of ["write", "edit"]) {
                    for (const target of [policyPath, path.join(snapDir, "deadbeef01.sh")]) {
                        const results = await call(toolName, { path: target, content: "x", oldText: "a", newText: "b" });
                        const blocked = results.find((r: any) => r?.block);
                        expect(blocked?.block, `${toolName} on ${target} (hasUI ${hasUI})`).toBe(true);
                        expect(blocked?.reason).toContain("human-owned");
                        expect(blocked?.reason).toContain("NEEDS_HUMAN");
                    }
                }
                expect(ui.select).not.toHaveBeenCalled();
            }
            // A sibling the veto does not own stays writable by it.
            const pi = createFakePi();
            runOutsideSandboxExtension(asExtensionAPI(pi));
            const ctx = { cwd: workDir, hasUI: true, ui: createFakeUi(), sessionManager: {}, getSystemPrompt: () => "You are the lead session prompt." };
            const call = (toolName: string, input: unknown) =>
                Promise.all((pi.handlers.get("tool_call") ?? []).map((handler) => handler({ toolName, input }, ctx)));
            const sibling = path.join(base, "policy", "other.json");
            expect((await call("write", { path: sibling, content: "x" })).every((r: any) => !r?.block)).toBe(true);
        } finally {
            if (savedPolicy === undefined) delete process.env.PI_AGENT_POLICY;
            else process.env.PI_AGENT_POLICY = savedPolicy;
            if (savedSnap === undefined) delete process.env.PI_MANDATE_SNAPSHOT_DIR;
            else process.env.PI_MANDATE_SNAPSHOT_DIR = savedSnap;
        }
    });

    it("the legacy orchestrator-mandate.json path stays vetoed at its fixed path", async () => {
        // The rollback and any unsynced checkout still run the old loader, and
        // the file tools run as the human's uid: the legacy path keeps its veto
        // entry even though the loader no longer reads it. With no override set,
        // the veto's legacy path is the fixed one.
        delete process.env.PI_ORCHESTRATOR_MANDATE;
        const legacy = path.join(os.homedir(), ".config", "pi", "orchestrator-mandate.json");
        for (const hasUI of [true, false]) {
            const pi = createFakePi();
            runOutsideSandboxExtension(asExtensionAPI(pi));
            const ui = createFakeUi();
            const ctx = { cwd: workDir, hasUI, ui, sessionManager: {}, getSystemPrompt: () => "You are the lead session prompt." };
            const call = (toolName: string, input: unknown) =>
                Promise.all((pi.handlers.get("tool_call") ?? []).map((handler) => handler({ toolName, input }, ctx)));
            for (const toolName of ["write", "edit"]) {
                const results = await call(toolName, { path: legacy, content: "x", oldText: "a", newText: "b" });
                const blocked = results.find((r: any) => r?.block);
                expect(blocked?.block, `${toolName} on the legacy path`).toBe(true);
                expect(blocked?.reason).toContain("human-owned");
                expect(blocked?.reason).toContain("NEEDS_HUMAN");
            }
            expect(ui.select).not.toHaveBeenCalled();
        }
    });

    it("the veto follows the legacy override when it is set", async () => {
        // The veto and /mandate status share one legacy-path helper: the env
        // override when set, else the fixed path. With an override, the veto
        // guards the override, not the fixed path.
        const override = path.join(base, "legacy-override.json");
        process.env.PI_ORCHESTRATOR_MANDATE = override;
        const pi = createFakePi();
        runOutsideSandboxExtension(asExtensionAPI(pi));
        const ctx = { cwd: workDir, hasUI: true, ui: createFakeUi(), sessionManager: {}, getSystemPrompt: () => "You are the lead session prompt." };
        const results = await Promise.all((pi.handlers.get("tool_call") ?? []).map((handler) => handler({ toolName: "write", input: { path: override, content: "x" } }, ctx)));
        const blocked = results.find((r: any) => r?.block);
        expect(blocked?.block).toBe(true);
        expect(blocked?.reason).toContain("human-owned");
        expect(blocked?.reason).toContain("legacy mandate file");
    });

    it("the veto resolves a symlink and a dotdot spelling to the policy file", async () => {
        const policyDir = path.join(base, "policy");
        const policyPath = path.join(policyDir, "agent-policy.json");
        const savedPolicy = process.env.PI_AGENT_POLICY;
        process.env.PI_AGENT_POLICY = policyPath;
        try {
            fs.mkdirSync(policyDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(policyPath, "{}\n", { mode: 0o600 });
            const link = path.join(workDir, "policy-link.json");
            fs.symlinkSync(policyPath, link);
            const pi = createFakePi();
            runOutsideSandboxExtension(asExtensionAPI(pi));
            const ctx = { cwd: workDir, hasUI: true, ui: createFakeUi(), sessionManager: {}, getSystemPrompt: () => "You are the lead session prompt." };
            const call = (toolName: string, input: unknown) =>
                Promise.all((pi.handlers.get("tool_call") ?? []).map((handler) => handler({ toolName, input }, ctx)));
            for (const target of [link, "sub/../../policy/agent-policy.json"]) {
                const results = await call("write", { path: target, content: "x" });
                const blocked = results.find((r: any) => r?.block);
                expect(blocked?.block, target).toBe(true);
                expect(blocked?.reason).toContain("human-owned");
            }
        } finally {
            if (savedPolicy === undefined) delete process.env.PI_AGENT_POLICY;
            else process.env.PI_AGENT_POLICY = savedPolicy;
        }
    });
});

describe("run_outside_sandbox: agent policy commands", () => {
    // D4: project commands run on the non-interactive route like delegation
    // entries — the same matcher, the same subagent rule, the same refusal.
    // The policy fixture lives under the suite's base; the project key is the
    // session cwd's folder, so the matcher's cwdRoots containment holds.

    const policyCommand = (commands: Record<string, unknown>, project: Record<string, unknown> = {}, key = workDir): string => {
        const policy = writePolicy({
            version: 1,
            defaults: { mandate: {} },
            projects: { [key]: { ...project, commands } },
        });
        return policy.file;
    };

    it("no UI: a policy command runs with decision delegation and id agent-policy:<key>", async () => {
        policyCommand({ exact: ["printf ok"], expires: FAR_FUTURE });
        const s = setup({ hasUI: false });
        const result = await s.run({ command: "printf ok", reason: "a policy exact command" });
        expect(textOf(result)).toMatch(/^exit 0\n/);
        expect(result.details.decision).toBe("delegation");
        expect(result.details.delegationId).toBe(`agent-policy:${fs.realpathSync(workDir)}`);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(readAudit().some((line) => line.delegationId === `agent-policy:${fs.realpathSync(workDir)}`)).toBe(true);
    });

    it("no UI: a policy prefix command runs", async () => {
        policyCommand({ prefixes: ["printf"], expires: FAR_FUTURE });
        const s = setup({ hasUI: false });
        const result = await s.run({ command: "printf hello", reason: "a policy prefix command" });
        expect(textOf(result)).toMatch(/^exit 0\n/);
        expect(result.details.decision).toBe("delegation");
        expect(result.details.delegationId).toBe(`agent-policy:${fs.realpathSync(workDir)}`);
    });

    it("no UI: a policy prefix never covers a command with shell syntax", async () => {
        // The SHELL_SYNTAX rule is the delegation one: chaining or expansion
        // after the prefix would delegate arbitrary code.
        policyCommand({ prefixes: ["printf"], expires: FAR_FUTURE });
        const s = setup({ hasUI: false });
        await expect(s.run({ command: "printf ok; printf x", reason: "shell syntax after the prefix" })).rejects.toThrow(/NEEDS_HUMAN/);
    });

    it("no UI: a cwd outside the project key refuses and names both locations", async () => {
        const file = policyCommand({ exact: ["printf ok"], expires: FAR_FUTURE });
        const elsewhere = path.join(base, "elsewhere");
        fs.mkdirSync(elsewhere, { mode: 0o700 });
        const s = setup({ hasUI: false });
        const error = await s.run({ command: "printf ok", reason: "outside the project key", cwd: elsewhere }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toMatch(/no delegation or agent-policy entry covers/);
        expect(error.message).toContain(delDir);
        expect(error.message).toContain(file);
        expect(error.message).toMatch(/NEEDS_HUMAN\s*$/);
    });

    it("no UI: expired policy commands refuse naming the problem", async () => {
        policyCommand({ exact: ["printf ok"], expires: "2000-01-01T00:00:00.000Z" });
        const s = setup({ hasUI: false });
        const error = await s.run({ command: "printf ok", reason: "expired policy commands" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toMatch(/expired/i);
        expect(error.message).toMatch(/NEEDS_HUMAN\s*$/);
    });

    it("cmux worker: a policy entry without subagents true does not cover the call", async () => {
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        policyCommand({ exact: ["printf ok"], expires: FAR_FUTURE });
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        const error = await s.run({ command: "printf ok", reason: "worker with a policy entry" }).then(
            () => undefined,
            (e: Error) => e as Error,
        );
        expect(error?.message).toMatch(/NEEDS_HUMAN/);
        expect(error?.message).toContain('only an entry with "subagents": true covers it');
        expect(s.ui.select).not.toHaveBeenCalled();
    });

    it("subagent: a policy entry covers only with subagents true", async () => {
        const tagged = () => setup({ hasUI: true, prompt: () => `child ${SUBAGENT_TAG} subagent mode.` });
        policyCommand({ exact: ["printf ok"], expires: FAR_FUTURE });
        const without = tagged();
        await expect(without.run({ command: "printf ok", reason: "subagent without subagents true" })).rejects.toThrow(/NEEDS_HUMAN/);
        expect(without.ui.select).not.toHaveBeenCalled();

        policyCommand({ exact: ["printf ok"], expires: FAR_FUTURE }, { subagents: true });
        const withFlag = tagged();
        const result = await withFlag.run({ command: "printf ok", reason: "subagent with subagents true" });
        expect(result.details.decision).toBe("delegation");
        expect(result.details.delegationId).toBe(`agent-policy:${fs.realpathSync(workDir)}`);
        expect(withFlag.ui.select).not.toHaveBeenCalled();
    });

    it("no UI: an unsafe policy file names its reason first", async () => {
        // A corrupt delegation file adds a second problem; the policy problem
        // must come first so delegation problems cannot push it out.
        const corrupt = path.join(delDir, "corrupt.json");
        fs.writeFileSync(corrupt, "{ not json\n", { mode: 0o600 });
        fs.chmodSync(corrupt, 0o600);
        writePolicy(policyRaw(), 0o666);
        const s = setup({ hasUI: false });
        const error = await s.run({ command: "printf ok", reason: "an unsafe policy file" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toContain("chmod 600");
        expect(error.message).toContain(corrupt);
        expect(error.message.indexOf("chmod 600")).toBeLessThan(error.message.indexOf(corrupt));
        expect(error.message).toMatch(/NEEDS_HUMAN\s*$/);
    });
});

describe("run_outside_sandbox: skill permissions", () => {
    function grant(session: object, options: { recheck?: () => boolean } = {}): void {
        const parsed = parsePermissionsText(JSON.stringify({ version: 1, outside: [{ exact: "printf skill ok" }] }), os.homedir());
        if (!parsed.ok) throw new Error(parsed.reason);
        activateGrant(session, {
            name: "demo-skill",
            sha256: parsed.sha256,
            entries: expandForSkill(parsed.permissions, "/x", os.homedir()),
            recheck: options.recheck ?? (() => true),
        });
    }

    it("runs a covered command with no dialog and audits decision skill", async () => {
        const s = setup({ hasUI: true });
        grant(s.ctx.sessionManager);
        const result = await s.run({ command: "printf skill ok", reason: "run the skill fixture" });
        expect(textOf(result)).toMatch(/^exit 0\n/);
        expect(result.details).toMatchObject({ decision: "skill", skill: "demo-skill" });
        expect(s.ui.select).not.toHaveBeenCalled();
        const lines = readAudit();
        expect(lines[0]).toMatchObject({ phase: "attempt", decision: "skill", skill: "demo-skill", command: "printf skill ok" });
        clearGrants(s.ctx.sessionManager);
    });

    it.each([
        ["an uncovered command", "printf other"],
        ["shell syntax after the command", "printf skill ok; printf x"],
        ["a store path", "printf skill ~/.config/pi/x"],
    ])("asks the dialog for %s", async (_name, command) => {
        const s = setup({ hasUI: true });
        grant(s.ctx.sessionManager);
        s.ui.select.mockResolvedValue("No");
        await expect(s.run({ command, reason: "run the skill fixture" })).rejects.toThrow();
        expect(readAudit().some((line) => line.decision === "skill")).toBe(false);
        clearGrants(s.ctx.sessionManager);
    });

    it("drops a grant whose recheck fails and falls back to the dialog", async () => {
        const s = setup({ hasUI: true });
        grant(s.ctx.sessionManager, { recheck: () => false });
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ command: "printf skill ok", reason: "run the skill fixture" });
        expect(result.details.decision).toBe("dialog");
        expect(activeGrant(s.ctx.sessionManager, "demo-skill")).toBeUndefined();
    });

    it("never applies a grant held by another session", async () => {
        const s = setup({ hasUI: true });
        grant({});
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ command: "printf skill ok", reason: "run the skill fixture" });
        expect(result.details.decision).toBe("dialog");
    });

    it.each([
        ["a subagent", { hasUI: true, prompt: () => `child ${SUBAGENT_TAG}` }, false],
        ["a cmux worker", { hasUI: true }, true],
        ["a headless session", { hasUI: false }, false],
    ])("never applies a grant in %s", async (_name, options, worker) => {
        if (worker) process.env.CMUX_PI_HOOKS_DISABLED = "1";
        const s = setup(options);
        grant(s.ctx.sessionManager);
        await expect(s.run({ command: "printf skill ok", reason: "run the skill fixture" })).rejects.toThrow(/no delegation or agent-policy entry covers/);
        expect(readAudit().some((line) => line.decision === "skill")).toBe(false);
        clearGrants(s.ctx.sessionManager);
    });
});

describe("run_outside_sandbox: mandate status", () => {
    // The status command and the loader wiring ship before any mandate pass: with
    // no file the status line says so, with a valid file it names the sha256, and
    // an ordinary call still shows the dialog. The policy fixture lives under
    // the suite's ~/.pi-sandbox base, and the suite's agentWritableRoots spy
    // (system temp roots only) is what makes that folder count as human-owned
    // for the policy loader too — the loader must read its project keys per
    // call, the way the delegation loader does. The fixture's project key is
    // the suite's base folder: inside the home, present on this machine, and
    // not a trust store.

    let savedPolicy: string | undefined;
    let savedLegacy: string | undefined;
    beforeEach(() => {
        savedPolicy = process.env.PI_AGENT_POLICY;
        savedLegacy = process.env.PI_ORCHESTRATOR_MANDATE;
    });
    afterEach(() => {
        if (savedPolicy === undefined) delete process.env.PI_AGENT_POLICY;
        else process.env.PI_AGENT_POLICY = savedPolicy;
        if (savedLegacy === undefined) delete process.env.PI_ORCHESTRATOR_MANDATE;
        else process.env.PI_ORCHESTRATOR_MANDATE = savedLegacy;
    });

    // Whichever channel the command reports through, the fake harness captures
    // it: the fake UI's notify mock, and the fake pi's notify, messages and user
    // messages.
    const asText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value) ?? "");
    const reportedText = (s: { pi: any; ui: any }): string =>
        [
            ...s.ui.notify.mock.calls.map((call: unknown[]) => asText(call[0])),
            ...s.pi.notifications.map((notice: { message: unknown }) => asText(notice.message)),
            ...s.pi.sentMessages.map((sent: { message: unknown }) => asText(sent.message)),
            ...s.pi.sentUserMessages.map((sent: unknown) => asText(sent)),
        ].join("\n");

    it("registers a mandate command; with no file /mandate status reports off (no file)", async () => {
        process.env.PI_AGENT_POLICY = path.join(base, "missing", "agent-policy.json");
        // Point the legacy override at a non-existing path under the test base so
        // the hint never consults the real ~/.config location.
        process.env.PI_ORCHESTRATOR_MANDATE = path.join(base, "no-legacy", "orchestrator-mandate.json");
        const s = setup({ hasUI: true });
        expect(s.pi.commands.has("mandate")).toBe(true);
        await s.pi.commands.get("mandate")!.handler("status", s.ctx);
        expect(reportedText(s)).toContain("mandate: off (no file)");
    });

    it("with a valid file /mandate status reports file ok and the first 12 sha256 hex characters", async () => {
        const policy = writePolicy(policyRaw());
        const s = setup({ hasUI: true });
        await s.pi.commands.get("mandate")!.handler("status", s.ctx);
        expect(reportedText(s)).toContain(`mandate: file ok (${policy.sha256.slice(0, 12)}`);
    });

    it("with a valid file an ordinary call still shows the dialog", async () => {
        writePolicy(policyRaw());
        const s = setup({ hasUI: true });
        // The loader is wired (the command exists), but no call passes yet.
        expect(s.pi.commands.has("mandate")).toBe(true);
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ command: "printf ok", reason: "the loader ships before any pass" });
        expect(result.details.decision).toBe("dialog");
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        expect(readAudit().every((line) => line.decision !== "mandate")).toBe(true);
    });

    it("a policy file without defaults.mandate reports the mandate off, not file ok", async () => {
        // A file that carries commands or editPaths but no defaults.mandate is
        // the mandate off: the status must not call it "file ok".
        writePolicy({ version: 1, projects: { [base]: {} } });
        const s = setup({ hasUI: true });
        await s.pi.commands.get("mandate")!.handler("status", s.ctx);
        const text = reportedText(s);
        expect(text).toContain("mandate: off (no defaults.mandate in the policy)");
        expect(text).not.toContain("file ok");
    });

    it("a legacy mandate file alone is not read and status names it", async () => {
        // AC7: the loader reads only the policy file. The legacy file stays on
        // disk for the rollback, and /mandate status is the one place the human
        // looks: it names the legacy file when only it exists.
        writeLegacyMandateFile();
        process.env.PI_AGENT_POLICY = path.join(base, "missing", "agent-policy.json");
        const s = setup({ hasUI: true });
        await s.pi.commands.get("mandate")!.handler("status", s.ctx);
        const text = reportedText(s);
        expect(text).toContain("mandate: off (no file");
        expect(text).toContain("orchestrator-mandate.json is no longer read");
        expect(text).toContain("install ~/.config/pi/agent-policy.json");
    });
});

describe("run_outside_sandbox: mandate proof and pause", () => {
    // The proof wiring: the flag, the session facts, the pause, and
    // /mandate on|off. The proof reads the live process env, so the markers
    // that would fail it (the test runner itself runs inside the sandbox, with
    // NONO_CAP_FILE set) are cleared here and restored after. The role files
    // are temp files pointed at by the model-roles env overrides, never the
    // real ~/.pi/agent or ~/.config/pi ones. The mandate fixture matches the
    // loader describe: under the suite's ~/.pi-sandbox base, roots at
    // ~/.pi-sandbox, human-owned under the suite's agentWritableRoots spy.

    const FABLE = { provider: "claude-bridge", id: "claude-fable-5-2" };
    const agentTool = { name: "Agent", sourceInfo: { source: "node_modules/@tintinweb/pi-subagents/dist/agent" } };
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const name of [
            "PI_AGENT_POLICY",
            "PI_ORCHESTRATOR_MANDATE",
            "PI_CODING_AGENT_DIR",
            "PI_MODEL_ROLES_LOCAL",
            "NONO_CAP_FILE",
            "CMUX_PI_LEAD",
            "WB_WORKER",
            "ORCA_TERMINAL_HANDLE",
        ]) {
            savedEnv[name] = process.env[name];
        }
        // The fake session decides the proof, not the test runner's own sandbox
        // and worker markers.
        delete process.env.NONO_CAP_FILE;
        delete process.env.CMUX_PI_LEAD;
        delete process.env.WB_WORKER;
        delete process.env.ORCA_TERMINAL_HANDLE;
    });

    afterEach(() => {
        for (const [name, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });

    const writeMandate = (): string => {
        // The policy fixture: mandate on, the suite's base folder as the one
        // project key. PI_AGENT_POLICY points at it.
        const policy = writePolicy(policyRaw());
        return policy.file;
    };

    // A temp role file with the four required roles plus an orchestrator role on
    // the Fable model; every role carries a claude-bridge default or the file
    // fails the shared-file rule. The env overrides point the loader at it, and
    // the local override at an absent file, so no real role file is ever read.
    const writeRoles = (): void => {
        const dir = path.join(base, "roles");
        fs.mkdirSync(dir, { mode: 0o700 });
        const roles = {
            roles: {
                lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
                review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
                implementation: { description: "Writes the code.", model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" },
                research: { description: "Reads and reports.", model: "claude-bridge/claude-haiku-5-5", thinking: "low" },
                orchestrator: {
                    description: "Plans the goal, dispatches leads, verifies their reports.",
                    model: "claude-bridge/claude-fable-5-2",
                    thinking: "medium",
                },
            },
        };
        fs.writeFileSync(path.join(dir, "model-roles.json"), `${JSON.stringify(roles, null, 2)}\n`, { mode: 0o600 });
        process.env.PI_CODING_AGENT_DIR = dir;
        process.env.PI_MODEL_ROLES_LOCAL = path.join(base, "absent.local.json");
    };

    // A fake session that passes every proof marker: flag, TUI, the
    // pi-subagents Agent tool, a readable untagged prompt, no worker env.
    const proofSession = (model: { provider: string; id: string } | undefined = FABLE) => {
        const s = setup({ flags: { orchestrator: true }, hasUI: true });
        // The shared setup builds a minimal ctx; the proof reads the session's
        // mode and model, so this session carries them.
        const ctx = s.ctx as any;
        ctx.mode = "tui";
        ctx.model = model;
        (s.pi as any).getAllTools = () => [agentTool];
        return s;
    };

    const fire = (s: { pi: any; ctx: any }, event: string, payload: unknown): Promise<unknown[]> =>
        Promise.all((s.pi.handlers.get(event) ?? []).map((handler: any) => handler(payload, s.ctx)));

    // Whatever channel a command reports through, this reads only what arrived
    // since the mark, so later assertions do not see earlier statuses.
    const asText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value) ?? "");
    const mark = (s: { pi: any; ui: any }) => ({
        notify: (s.ui.notify.mock.calls as unknown[][]).length,
        notes: s.pi.notifications.length,
        sent: s.pi.sentMessages.length,
        user: s.pi.sentUserMessages.length,
    });
    const reportedSince = (s: { pi: any; ui: any }, at: ReturnType<typeof mark>): string =>
        [
            ...(s.ui.notify.mock.calls as unknown[][]).slice(at.notify).map((call) => asText(call[0])),
            ...s.pi.notifications.slice(at.notes).map((notice: { message: unknown }) => asText(notice.message)),
            ...s.pi.sentMessages.slice(at.sent).map((sent: { message: unknown }) => asText(sent.message)),
            ...s.pi.sentUserMessages.slice(at.user).map((sent: unknown) => asText(sent)),
        ].join("\n");

    const mandateCommand = (s: { pi: any; ctx: any }) => s.pi.commands.get("mandate")!;
    const status = async (s: { pi: any; ui: any; ctx: any }): Promise<string> => {
        const at = mark(s);
        await mandateCommand(s).handler("status", s.ctx);
        return reportedSince(s, at);
    };

    it("registers the boolean orchestrator flag", () => {
        const pi = createFakePi();
        runOutsideSandboxExtension(asExtensionAPI(pi));
        expect(pi.registerFlag).toHaveBeenCalledWith("orchestrator", expect.objectContaining({ type: "boolean" }));
    });

    it("status prints the file line and the missing proof for a session without the flag", async () => {
        writeMandate();
        writeRoles();
        const s = proofSession();
        (s.pi as any).getFlag = () => undefined;
        const text = await status(s);
        expect(text).toContain("mandate: file ok (");
        expect(text).toContain("proof: no --orchestrator flag");
    });

    it("status shows proof ok for a session that passes every marker on the temp role file", async () => {
        writeMandate();
        writeRoles();
        const text = await status(proofSession());
        expect(text).toContain("mandate: file ok (");
        expect(text).toContain("proof ok");
    });

    it("a flagged session on a model the role file does not name as orchestrator passes: any model", async () => {
        writeMandate();
        writeRoles();
        // The temp role file names the Fable model for the orchestrator role;
        // the proof reads no role file, so a session on any other model passes.
        const text = await status(proofSession({ provider: "iqRouter", id: "grunt" }));
        expect(text).toContain("mandate: file ok (");
        expect(text).toContain("proof ok");
    });

    it("/mandate off pauses and /mandate on clears it when the proof passes", async () => {
        writeMandate();
        writeRoles();
        const s = proofSession();
        await mandateCommand(s).handler("off", s.ctx);
        expect(await status(s)).toContain("paused");
        await mandateCommand(s).handler("on", s.ctx);
        expect(await status(s)).toContain("proof ok");
    });

    it("the dialog still shows for an ordinary call even when the proof passes", async () => {
        writeMandate();
        writeRoles();
        const s = proofSession();
        expect(s.pi.registerFlag).toHaveBeenCalledWith("orchestrator", expect.objectContaining({ type: "boolean" }));
        await fire(s, "session_start", { type: "session_start" });
        s.ui.select.mockResolvedValue("Allow once");
        // Passing calls exist from the mandate-decision step on, so this guard
        // now holds for a call the mandate does not pass: a hard class misses.
        const result = await s.run({ command: 'python3 -c "print(1)"', reason: "a call the mandate does not pass" });
        expect(result.details.decision).toBe("dialog");
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        const message = s.ui.select.mock.calls[0][0] as string;
        expect(message).toContain("mandate: not passed");
        expect(readAudit().every((line) => line.decision !== "mandate")).toBe(true);
    });
});

// Real git fixtures and fenced bash children can block the test thread past
// the 5 s default on a loaded machine, so this block carries a 60 s budget.
describe("run_outside_sandbox: mandate decision", { timeout: 60_000 }, () => {
    // The mandate decision branch: a passing orchestrator session runs its call
    // through the write fence instead of the dialog, and every miss shows the
    // dialog with its reason. The fence runner itself is a later step's work:
    // prepareFence is injected through the extension factory's options
    // argument (the seam this suite pins), and the mock's shellCommand is a
    // printf marker, so no test runs nono or the raw command — the marker in
    // the output proves the fence line is what ran. The classifier is the real
    // one (its own suite pins the class assignments). Everything else matches
    // the proof describe: the temp mandate file under the suite's
    // ~/.pi-sandbox base (human-owned under the suite's agentWritableRoots
    // spy), temp role files through the env overrides, and the env markers
    // that would fail the proof cleared per test.

    const FABLE = { provider: "claude-bridge", id: "claude-fable-5-2" };
    const agentTool = { name: "Agent", sourceInfo: { source: "node_modules/@tintinweb/pi-subagents/dist/agent" } };
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const name of [
            "PI_AGENT_POLICY",
            "PI_ORCHESTRATOR_MANDATE",
            "PI_CODING_AGENT_DIR",
            "PI_MODEL_ROLES_LOCAL",
            "NONO_CAP_FILE",
            "CMUX_PI_LEAD",
            "WB_WORKER",
            "ORCA_TERMINAL_HANDLE",
        ]) {
            savedEnv[name] = process.env[name];
        }
        // The fake session decides the proof, not the test runner's own
        // sandbox and worker markers.
        delete process.env.NONO_CAP_FILE;
        delete process.env.CMUX_PI_LEAD;
        delete process.env.WB_WORKER;
        delete process.env.ORCA_TERMINAL_HANDLE;
    });

    afterEach(() => {
        for (const [name, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });

    // The project keys hold the suite's base folder; the repo fixtures live in it.

    // A temp git repo inside a root: the fence's write reach and the repo
    // entries match its real top. It carries an `origin` remote, because a
    // command that names a remote has to name one this checkout configures.
    const makeRepo = (): string => {
        const repo = path.join(base, "repo");
        fs.mkdirSync(repo, { mode: 0o700 });
        execSync("git init -q .", { cwd: repo, stdio: "ignore" });
        execSync("git remote add origin ./upstream.git", { cwd: repo, stdio: "ignore" });
        return fs.realpathSync(repo);
    };

    // A temp role file whose orchestrator role names the Fable model; the env
    // overrides point the loader at it, so no real role file is ever read.
    const writeRoles = (): void => {
        const dir = path.join(base, "roles");
        fs.mkdirSync(dir, { mode: 0o700 });
        const roles = {
            roles: {
                lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
                review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
                implementation: { description: "Writes the code.", model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" },
                research: { description: "Reads and reports.", model: "claude-bridge/claude-haiku-5-5", thinking: "low" },
                orchestrator: {
                    description: "Plans the goal, dispatches leads, verifies their reports.",
                    model: "claude-bridge/claude-fable-5-2",
                    thinking: "medium",
                },
            },
        };
        fs.writeFileSync(path.join(dir, "model-roles.json"), `${JSON.stringify(roles, null, 2)}\n`, { mode: 0o600 });
        process.env.PI_CODING_AGENT_DIR = dir;
        process.env.PI_MODEL_ROLES_LOCAL = path.join(base, "absent.local.json");
    };

    // The fence mock: the marker proves the fence line ran (and that the raw
    // command never did); the call record pins the fence inputs.
    const echoFence = vi.fn((_input: { command: string; top: string; cwd: string; variant: "net" | "plain"; env: NodeJS.ProcessEnv }) => ({
        ok: true as const,
        shellCommand: 'printf "fence:%s" "$FENCE_MARK"',
        env: { FENCE_MARK: "ran" },
        profileSha256: "fence-profile-sha",
        cleanup: () => undefined,
    }));

    // The platform check reads process.platform at decision time.
    const stubPlatform = (value: string): (() => void) => {
        const original = Object.getOwnPropertyDescriptor(process, "platform");
        Object.defineProperty(process, "platform", { value, configurable: true });
        return () => {
            if (original) Object.defineProperty(process, "platform", original);
        };
    };

    const mandateSetup = (options: { prepareFence: (input: any) => any; prView?: (argv: readonly string[]) => any; flags?: Record<string, boolean | string>; prompt?: () => string; hasUI?: boolean }) => {
        // The decision tests run a proof-passing orchestrator session by
        // default; a test narrows the flags by overriding them. The pr view
        // dep joins the fence as a factory seam: the tests stub it, production
        // wires the real gh reader.
        const pi = createFakePi({ flags: { orchestrator: true, ...(options.flags ?? {}) } });
        runOutsideSandboxExtension(asExtensionAPI(pi), { prepareFence: options.prepareFence, prView: options.prView } as never);
        const ui: any = createFakeUi();
        const ctx: any = {
            cwd: workDir,
            hasUI: options.hasUI ?? true,
            ui,
            sessionManager: {},
            getSystemPrompt: options.prompt ?? (() => "You are the lead session prompt."),
            mode: "tui",
            model: FABLE,
        };
        (pi as any).getAllTools = () => [agentTool];
        const run = (params: Record<string, unknown>) =>
            (pi.tools.get("run_outside_sandbox") as any).execute("call-1", params, undefined, undefined, ctx);
        return { pi, ui, ctx, run };
    };

    const statusText = (s: { ui: any }): string =>
        s.ui.setStatus.mock.calls
            .filter((call: any[]) => call[0] === "mandate")
            .map((call: any[]) => String(call[1] ?? ""))
            .join("\n");

    // A miss: the dialog shows, carries the not-passed note, and nothing of
    // the mandate runs. Returns the dialog message.
    const missDialog = async (s: ReturnType<typeof mandateSetup>, params: Record<string, unknown>): Promise<string> => {
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run(params);
        expect(result.details.decision).toBe("dialog");
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        return s.ui.select.mock.calls[0][0] as string;
    };

    it("a passing call runs the fence line, never the raw command, and records the mandate audit, notice and status", async () => {
        const repo = makeRepo();
        const mandate = writePolicy(policyRaw());
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const result = await s.run({ command: "git fetch origin", reason: "fetch under the mandate", cwd: repo });
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(echoFence).toHaveBeenCalledTimes(1);
        const input = echoFence.mock.calls[0][0];
        expect(input.command).toBe("git fetch origin");
        expect(input.top).toBe(repo);
        expect(input.cwd).toBe(repo);
        expect(input.variant).toBe("net");
        // The fence line is what ran: its marker, never any git fetch output.
        expect(textOf(result)).toContain("fence:ran");
        expect(textOf(result)).not.toContain("does not appear to be a git repository");
        expect(result.details.decision).toBe("mandate");
        const lines = readAudit();
        const attempt = lines.find((line) => line.phase === "attempt");
        const resultLine = lines.find((line) => line.phase === "result");
        for (const line of [attempt, resultLine]) {
            expect(line.decision).toBe("mandate");
            expect(line.classes).toEqual([]);
            expect(line.repo).toMatch(/\S/);
            expect(line.mandateSha256).toBe(mandate.sha256);
            expect(line.model).toBe("claude-bridge/claude-fable-5-2");
        }
        const notice = s.ui.notify.mock.calls.find((call: any[]) => String(call[0]).includes("mandate ran: git fetch origin"));
        expect(notice).toBeDefined();
        expect(notice?.[1]).toBe("warning");
        expect(String(notice?.[0])).toContain(`(${repo}`);
        expect(statusText(s)).toContain("1");
        expect(statusText(s)).toContain("git fetch origin");

        await s.run({ command: "git fetch origin", reason: "fetch again under the mandate", cwd: repo });
        expect(statusText(s)).toContain("2");
    });

    it("the mandate line is a footer status, never a widget", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const result = await s.run({ command: "git fetch origin", reason: "fetch under the mandate", cwd: repo });
        expect(result.details.decision).toBe("mandate");
        const widgetCalls = s.ui.setWidget.mock.calls.filter((call: any[]) => call[0] === "mandate");
        expect(widgetCalls).toHaveLength(0);
    });

    it("git status in the repo runs with the plain fence variant", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const result = await s.run({ command: "git status", reason: "status under the mandate", cwd: repo });
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(echoFence.mock.calls[0][0].variant).toBe("plain");
        expect(textOf(result)).toContain("fence:ran");
    });

    it.each([
        ["an interpreter", 'python3 -c "print(1)"', "opaque"],
        ["a trust store read", "cat ~/.pi/agent/settings.json", "trust-store"],
        ["an agent launch", "pi --version", "agent-launch"],
        ["an agent launch behind env", "env pi --version", "agent-launch"],
        ["an unrecoverable git op", "git branch -D x", "unrecoverable"],
        ["an upload", "curl -d @f https://example.com", "upload"],
        ["a package script", "npm run smoke", "opaque"],
        ["an env-var wrapper", "GIT_SSH_COMMAND=x git fetch", "opaque"],
    ] as [string, string, string][])("a command with a hard class shows the dialog naming it: %s", async (_label, command, className) => {
        const repo = makeRepo();
        // The entry allows every soft class, so only the hard class can miss.
        writePolicy(policyRaw({ projects: { [repo]: { github: "example-org/example-repo", allow: ["delete", "merged-cleanup", "pr-merge"] } } }));
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const message = await missDialog(s, { command, reason: "a hard class asks the human", cwd: repo });
        expect(message).toContain("mandate: not passed");
        expect(message).toContain(className);
        expect(echoFence).not.toHaveBeenCalled();
        expect(readAudit().every((line) => line.decision !== "mandate")).toBe(true);
        expect(
            readAudit().some((line) => line.decision === "dialog" && String(line.mandateMiss ?? "").includes(className)),
        ).toBe(true);
    });

    it.each([
        ["gh issue close 1", "delete"],
        ["gh pr merge 5 --squash", "pr-merge"],
    ] as [string, string][])("a default-denied soft class shows the dialog naming it: %s", async (command, className) => {
        const repo = makeRepo();
        // No repo entry: all soft classes keep their default deny.
        writePolicy(policyRaw());
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const message = await missDialog(s, { command, reason: "a default-denied soft class", cwd: repo });
        expect(message).toContain("mandate: not passed");
        expect(message).toContain(className);
        expect(echoFence).not.toHaveBeenCalled();
    });

    it("an allowed soft class inside the entry's repo passes, and outside it shows 'soft class outside the entry's repo'", async () => {
        const repo = makeRepo();
        const other = path.join(base, "other");
        fs.mkdirSync(other, { mode: 0o700 });
        writePolicy(policyRaw({ projects: { [repo]: { github: "example-org/example-repo", allow: ["delete"] } } }));
        writeRoles();
        const inside = mandateSetup({ prepareFence: echoFence });
        const passResult = await inside.run({ command: "gh issue close 1", reason: "an allowed delete inside the repo", cwd: repo });
        expect(passResult.details.decision).toBe("mandate");
        expect(echoFence).toHaveBeenCalled();

        const s = mandateSetup({ prepareFence: echoFence });
        for (const command of ["git rm ../other/x"]) {
            s.ui.select.mockClear();
            const message = await missDialog(s, { command, reason: "a soft class outside the entry's repo", cwd: repo });
            expect(message).toContain("mandate: not passed");
            expect(message).toContain("soft class outside the entry's repo");
        }
    });

    it("a session without the flag shows the dialog with the missing proof", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: false } });
        const message = await missDialog(s, { command: "git fetch origin", reason: "a session without the flag", cwd: repo });
        expect(message).toContain("mandate: not passed");
        expect(message).toContain("no --orchestrator flag");
        expect(echoFence).not.toHaveBeenCalled();
    });

    it("a cwd outside every root shows the dialog with 'outside roots'", async () => {
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-outside-"));
        try {
            writePolicy(policyRaw());
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence });
            const message = await missDialog(s, { command: "git fetch origin", reason: "a cwd outside every root", cwd: elsewhere });
            expect(message).toContain("mandate: not passed");
            expect(message).toContain("outside roots");
            expect(echoFence).not.toHaveBeenCalled();
        } finally {
            fs.rmSync(elsewhere, { recursive: true, force: true });
        }
    });

    it("a cwd inside a root but not in a git checkout shows the dialog with 'not a git checkout'", async () => {
        writePolicy(policyRaw());
        writeRoles();
        const plainFolder = path.join(base, "plain-folder");
        fs.mkdirSync(plainFolder, { mode: 0o700 });
        const s = mandateSetup({ prepareFence: echoFence });
        const message = await missDialog(s, { command: "git fetch origin", reason: "not a git checkout", cwd: plainFolder });
        expect(message).toContain("mandate: not passed");
        expect(message).toContain("not a git checkout");
        expect(echoFence).not.toHaveBeenCalled();
    });

    it("on linux the dialog names the missing in-root fence denies, before the rate limit", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw({ mandate: { limits: { perHour: 1, perSession: 200 } } }));
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const restore = stubPlatform("linux");
        try {
            // One recorded pass: the rate limit would fire too, but the
            // platform check decides first.
            const message = await missDialog(s, { command: "git fetch origin", reason: "a linux host", cwd: repo });
            expect(message).toContain("mandate: not passed");
            expect(message).toContain("the write fence has no in-root denies on linux");
            expect(echoFence).not.toHaveBeenCalled();
        } finally {
            restore();
        }
    });

    it("the third pass within the hour hits the perHour rate limit", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw({ mandate: { limits: { perHour: 2, perSession: 200 } } }));
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        for (let i = 0; i < 2; i++) {
            const result = await s.run({ command: "git fetch origin", reason: `pass ${i + 1}`, cwd: repo });
            expect(result.details.decision).toBe("mandate");
        }
        const message = await missDialog(s, { command: "git fetch origin", reason: "a third pass within the hour", cwd: repo });
        expect(message).toContain("mandate: not passed");
        expect(message).toContain("rate limit");
        expect(readAudit().some((line) => line.decision === "dialog" && String(line.mandateMiss ?? "").includes("rate limit"))).toBe(true);
    });

    it("the third pass of the session hits the perSession rate limit", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw({ mandate: { limits: { perHour: 30, perSession: 2 } } }));
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        for (let i = 0; i < 2; i++) {
            const result = await s.run({ command: "git fetch origin", reason: `pass ${i + 1}`, cwd: repo });
            expect(result.details.decision).toBe("mandate");
        }
        const message = await missDialog(s, { command: "git fetch origin", reason: "a third pass of the session", cwd: repo });
        expect(message).toContain("mandate: not passed");
        expect(message).toContain("rate limit");
    });

    it("an invalid policy file shows the dialog naming the file problem", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw(), 0o666);
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const message = await missDialog(s, { command: "git fetch origin", reason: "a group-writable policy file", cwd: repo });
        expect(message).toContain("mandate: not passed");
        expect(message).toContain("chmod 600");
    });

    it("with no policy file the dialog shows with no mandate line at all", async () => {
        const repo = makeRepo();
        process.env.PI_AGENT_POLICY = path.join(base, "missing", "agent-policy.json");
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const message = await missDialog(s, { command: "git fetch origin", reason: "a plain fetch, no file present", cwd: repo });
        expect(message).not.toContain("mandate");
    });

    it("a valid legacy mandate file alone is not read: the dialog shows", async () => {
        // AC7: the mandate reads only the policy file. The legacy file stays on
        // disk for the rollback but passes nothing on its own.
        const repo = makeRepo();
        writeLegacyMandateFile();
        process.env.PI_AGENT_POLICY = path.join(base, "missing", "agent-policy.json");
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const message = await missDialog(s, { command: "git fetch origin", reason: "only the legacy file exists", cwd: repo });
        expect(message).not.toContain("mandate");
        expect(echoFence).not.toHaveBeenCalled();
    });

    it("an exception inside the decision shows the dialog with mandate error", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        const classifySpy = vi.spyOn(commandEffects, "classify").mockImplementation(() => {
            throw new Error("classifier exploded");
        });
        try {
            const s = mandateSetup({ prepareFence: echoFence });
            const message = await missDialog(s, { command: "git fetch origin", reason: "a broken decision", cwd: repo });
            expect(message).toContain("mandate error: classifier exploded");
        } finally {
            classifySpy.mockRestore();
        }
    });

    it("a fence that cannot start refuses the call with its reason and shows no dialog", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        const fence = vi.fn((): any => ({ ok: false, reason: "nono cannot start the fence" }));
        const s = mandateSetup({ prepareFence: fence });
        const error = await s.run({ command: "git fetch origin", reason: "the fence refuses", cwd: repo }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toContain("nono cannot start the fence");
        expect(s.ui.select).not.toHaveBeenCalled();
    });

    it("a spawn error after a pass records a result line and never runs the command unfenced", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        // An env whose read throws: whichever path the runner takes with the
        // fence env (scrub it or hand it to spawn), the error surfaces inside
        // the guarded run and nothing executes.
        const explodingEnv: any = {
            get FENCE_MARK() {
                throw new Error("fence env exploded");
            },
        };
        const fence = vi.fn((): any => ({
            ok: true,
            shellCommand: 'printf "fence:%s" "$FENCE_MARK"',
            env: explodingEnv,
            profileSha256: "fence-profile-sha",
            cleanup: () => undefined,
        }));
        const s = mandateSetup({ prepareFence: fence });
        const result = await s.run({ command: "git fetch origin", reason: "a broken fence env", cwd: repo });
        expect(textOf(result)).toContain("fence env exploded");
        expect(textOf(result)).not.toContain("fence:ran");
        const lines = readAudit();
        expect(lines.some((line) => line.phase === "attempt" && line.decision === "mandate")).toBe(true);
        expect(lines.some((line) => line.phase === "result" && line.decision === "mandate")).toBe(true);
    });

    it("skipMandate true skips the mandate, shows the dialog with the note, and never classifies", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        const classifySpy = vi.spyOn(commandEffects, "classify");
        try {
            const s = mandateSetup({ prepareFence: echoFence });
            // The caller asked for the human: the dialog declines, nothing runs.
            s.ui.select.mockResolvedValue("No");
            await expect(
                s.run({ command: "git fetch origin", reason: "the caller skips the standing grants", skipMandate: true, cwd: repo }),
            ).rejects.toThrow(/declined/);
            const message = s.ui.select.mock.calls[0][0] as string;
            expect(message).toContain("mandate: skipped by caller");
            expect(classifySpy).not.toHaveBeenCalled();
            expect(echoFence).not.toHaveBeenCalled();
            expect(readAudit().every((line) => line.decision !== "mandate")).toBe(true);
        } finally {
            classifySpy.mockRestore();
        }
    });

    it("skipMandate true skips the skill route too: a covered command still shows the dialog", async () => {
        // The skip's own description promises it covers the skill route: a
        // command a loaded skill's permissions would run without a dialog
        // still asks the human.
        const parsed = parsePermissionsText(JSON.stringify({ version: 1, outside: [{ exact: "printf skill ok" }] }), os.homedir());
        if (!parsed.ok) throw new Error(parsed.reason);
        const s = mandateSetup({ prepareFence: echoFence });
        activateGrant(s.ctx.sessionManager, {
            name: "demo-skill",
            sha256: parsed.sha256,
            entries: expandForSkill(parsed.permissions, "/x", os.homedir()),
            recheck: () => true,
        });
        try {
            s.ui.select.mockResolvedValue("No");
            await expect(
                s.run({ command: "printf skill ok", reason: "the caller skips the standing grants", skipMandate: true }),
            ).rejects.toThrow(/declined/);
            const message = s.ui.select.mock.calls[0][0] as string;
            expect(message).toContain("skipped by caller");
            expect(echoFence).not.toHaveBeenCalled();
            expect(readAudit().every((line) => line.decision !== "skill")).toBe(true);
        } finally {
            clearGrants(s.ctx.sessionManager);
        }
    });

    it("the tool schema accepts skipMandate with a description and still rejects unknown keys", () => {
        const pi = createFakePi();
        runOutsideSandboxExtension(asExtensionAPI(pi), { prepareFence: echoFence });
        const schema = (pi.tools.get("run_outside_sandbox") as any).parameters;
        expect(schema.additionalProperties).toBe(false);
        expect(schema.properties.skipMandate).toMatchObject({ type: "boolean" });
        expect(String(schema.properties.skipMandate.description ?? "")).toMatch(/\S/);
        // The removed parameter is gone: the property set is exactly the six
        // keys the schema keeps. Asserting the set proves the absence without
        // naming the removed parameter.
        expect(Object.keys(schema.properties).sort()).toEqual(["command", "cwd", "dryRun", "reason", "skipMandate", "timeout"]);
        expect(schema.required).toEqual(["command", "reason"]);
    });

    it("a cmux worker keeps the delegation route with a valid mandate file, and no audit line decides mandate", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        const s = mandateSetup({ prepareFence: echoFence });
        const error = await s.run({ command: "git fetch origin", reason: "the worker route", cwd: repo }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toMatch(/NEEDS_HUMAN/);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(readAudit().every((line) => line.decision !== "mandate")).toBe(true);
    });

    it("a subagent context keeps the delegation route with a valid mandate file", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        const s = mandateSetup({
            prepareFence: echoFence,
            prompt: () => `child ${SUBAGENT_TAG}x"> subagent mode.`,
        });
        const error = await s.run({ command: "git fetch origin", reason: "the subagent route", cwd: repo }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toMatch(/no delegation or agent-policy entry covers|NEEDS_HUMAN/);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(readAudit().every((line) => line.decision !== "mandate")).toBe(true);
    });

    it("a --no-sandbox session still refuses first, and a store-naming command never reaches the mandate", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        const fenced = mandateSetup({ prepareFence: echoFence, flags: { "no-sandbox": true } });
        await expect(fenced.run({ command: "git fetch origin", reason: "already unsandboxed", cwd: repo })).rejects.toThrow(/use bash/);
        const s = mandateSetup({ prepareFence: echoFence });
        await expect(
            s.run({ command: "cat ~/.config/pi/delegations/a.json", reason: "names a store", cwd: repo }),
        ).rejects.toThrow(/NEEDS_HUMAN/);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(readAudit().every((line) => line.decision !== "mandate")).toBe(true);
    });

    // The configured-remote read is the production one: it runs `git remote` in
    // the call's checkout and compares the operand with the names as strings. A
    // case-folding disk answers a ref of the other remote, so the comparison may
    // not go through the file system.
    it("a fetch from a remote the checkout does not configure misses naming opaque", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const message = await missDialog(s, { command: "git fetch pl", reason: "an unconfigured remote", cwd: repo });
        expect(message).toContain("opaque");
        expect(echoFence).not.toHaveBeenCalled();
    });

    it("a push to a remote that differs only in case misses naming opaque", async () => {
        const repo = makeRepo();
        writePolicy(policyRaw());
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const message = await missDialog(s, { command: "git push Origin HEAD:z", reason: "a case-folded remote", cwd: repo });
        expect(message).toContain("opaque");
        expect(echoFence).not.toHaveBeenCalled();
    });

    it("a checkout with no origin misses a bare fetch naming opaque", async () => {
        const repo = path.join(base, "noremote");
        fs.mkdirSync(repo, { mode: 0o700 });
        execSync("git init -q .", { cwd: repo, stdio: "ignore" });
        writePolicy(policyRaw());
        writeRoles();
        const s = mandateSetup({ prepareFence: echoFence });
        const message = await missDialog(s, { command: "git fetch", reason: "no default remote", cwd: repo });
        expect(message).toContain("opaque");
        expect(echoFence).not.toHaveBeenCalled();
    });
    describe("script snapshots", () => {
        // Step 5 through the whole tool: the snapshot folder comes from the
        // PI_MANDATE_SNAPSHOT_DIR override (read per call, like
        // PI_ORCHESTRATOR_MANDATE), pointed at a temp folder, so the real
        // ~/.config/pi is never touched. The fence mock runs input.command,
        // which is the line the real fence would run, so the output shows
        // which bytes ran.
        let snapDir: string;
        let prevSnapDir: string | undefined;

        beforeEach(() => {
            prevSnapDir = process.env.PI_MANDATE_SNAPSHOT_DIR;
            snapDir = path.join(base, "snapshots");
            process.env.PI_MANDATE_SNAPSHOT_DIR = snapDir;
        });

        afterEach(() => {
            if (prevSnapDir === undefined) delete process.env.PI_MANDATE_SNAPSHOT_DIR;
            else process.env.PI_MANDATE_SNAPSHOT_DIR = prevSnapDir;
        });

        const snapFiles = (): string[] => (fs.existsSync(snapDir) ? fs.readdirSync(snapDir) : []);
        const shaOf = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

        const runThroughFence = vi.fn();
        const defaultFence = (input: any) => ({
            ok: true as const,
            shellCommand: input.command as string,
            env: {},
            profileSha256: "fence-profile-sha",
            cleanup: () => undefined,
        });

        // mockReset also drops queued once-implementations a failed test left.
        beforeEach(() => {
            runThroughFence.mockReset();
            runThroughFence.mockImplementation(defaultFence);
        });

        const scriptSetup = () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            return { repo, s: mandateSetup({ prepareFence: runThroughFence }) };
        };

        it("a lone script call passes as a snapshot: the fence line is the copy's run command, never the typed file", async () => {
            const { repo, s } = scriptSetup();
            fs.writeFileSync(path.join(repo, "x.sh"), "git status\n", { mode: 0o600 });
            const result = await s.run({ command: "bash x.sh", reason: "a lone script call", cwd: repo });
            expect(result.details.decision).toBe("mandate");
            expect(s.ui.select).not.toHaveBeenCalled();
            expect(textOf(result)).toContain("exit 0");
            const input = runThroughFence.mock.calls[0][0];
            expect(input.command.startsWith("/bin/bash ")).toBe(true);
            expect(input.command).not.toContain("x.sh");
            expect(path.dirname(input.snapshotFile)).toBe(fs.realpathSync(snapDir));
            expect(snapFiles()).toEqual([]);
        });

        it("dry run reports the mandate route without running, notifying or leaving a copy", async () => {
            const { repo, s } = scriptSetup();
            fs.writeFileSync(path.join(repo, "x.sh"), "git status\n", { mode: 0o600 });
            const result = await s.run({ command: "bash x.sh", reason: "dry run the mandate route", cwd: repo, dryRun: true });
            expect(result.details.dryRun).toBe(true);
            expect(result.details.route).toBe("mandate");
            expect(runThroughFence).not.toHaveBeenCalled();
            expect(s.ui.select).not.toHaveBeenCalled();
            const ran = s.ui.notify.mock.calls.filter((call: any[]) => /ran:/.test(String(call[0])));
            expect(ran).toHaveLength(0);
            // The lone script call's snapshot copy leaves no file behind.
            expect(snapFiles()).toEqual([]);
            const lines = readAudit();
            expect(lines).toHaveLength(1);
            expect(lines[0].phase).toBe("dry-run");
            expect(lines[0].decision).toBe("mandate");
        });

        it("runs the private copy in the fence, records snapshotSha256, and deletes the copy (AC18)", async () => {
            const { repo, s } = scriptSetup();
            // The mark is an untracked file's name, so a git-only script prints it:
            // a positional reference in the text is a hard class, so the arg is
            // pinned on the run command.
            fs.writeFileSync(path.join(repo, "CHECKED-MARK"), "");
            const text = "git status --porcelain CHECKED-MARK\n";
            const script = path.join(repo, "probe.sh");
            fs.writeFileSync(script, text);
            let seenAtPrepare: { mode: number; dirMode: number; text: string } | undefined;
            runThroughFence.mockImplementationOnce((input: any) => {
                const file = input.snapshotFile as string;
                seenAtPrepare = {
                    mode: fs.statSync(file).mode & 0o777,
                    dirMode: fs.statSync(path.dirname(file)).mode & 0o777,
                    text: fs.readFileSync(file, "utf8"),
                };
                return {
                    ok: true as const,
                    shellCommand: input.command as string,
                    env: {},
                    profileSha256: "fence-profile-sha",
                    cleanup: () => undefined,
                };
            });
            const result = await s.run({ command: `bash ${script} 'a b'`, reason: "run a probe script", cwd: repo });
            expect(s.ui.select).not.toHaveBeenCalled();
            expect(result.details.decision).toBe("mandate");
            expect(textOf(result)).toContain("exit 0");
            expect(textOf(result)).toContain("CHECKED-MARK");
            const input = runThroughFence.mock.calls[0][0];
            expect(path.dirname(input.snapshotFile)).toBe(fs.realpathSync(snapDir));
            expect(input.command.startsWith("/bin/bash ")).toBe(true);
            expect(input.command).toContain(input.snapshotFile);
            expect(input.command).toContain("'a b'");
            expect(input.command).not.toContain(script);
            expect(input.cwd).toBe(repo);
            expect(input.top).toBe(repo);
            expect(seenAtPrepare).toEqual({ mode: 0o600, dirMode: 0o700, text });
            const attempt = readAudit().find((line) => line.phase === "attempt");
            const resultLine = readAudit().find((line) => line.phase === "result");
            expect(attempt.snapshotSha256).toBe(shaOf(text));
            expect(resultLine.snapshotSha256).toBe(shaOf(text));
            // The audit keeps the typed command, not the copy's path.
            expect(attempt.command).toBe(`bash ${script} 'a b'`);
            expect(snapFiles()).toEqual([]);
        });

        it("runs the checked copy when the file changes after the check (AC18, T9)", async () => {
            const { repo, s } = scriptSetup();
            fs.writeFileSync(path.join(repo, "CHECKED-MARK"), "");
            fs.writeFileSync(path.join(repo, "SWAPPED-MARK"), "");
            const checked = "git status --porcelain CHECKED-MARK\n";
            const script = path.join(repo, "swap.sh");
            fs.writeFileSync(script, checked);
            let copyAtRun = "";
            runThroughFence.mockImplementationOnce((input: any) => {
                // The swap lands between the check and the run.
                fs.writeFileSync(script, "git status --porcelain SWAPPED-MARK\n");
                copyAtRun = fs.readFileSync(input.snapshotFile, "utf8");
                return {
                    ok: true as const,
                    shellCommand: input.command as string,
                    env: {},
                    profileSha256: "fence-profile-sha",
                    cleanup: () => undefined,
                };
            });
            const result = await s.run({ command: `bash ${script}`, reason: "swap after the check", cwd: repo });
            expect(textOf(result)).toContain("CHECKED-MARK");
            expect(textOf(result)).not.toContain("SWAPPED-MARK");
            expect(copyAtRun).toBe(checked);
            expect(readAudit().find((line) => line.phase === "attempt").snapshotSha256).toBe(shaOf(checked));
        });

        it("runs `./file` and `sh file` from the call's cwd", async () => {
            const { repo, s } = scriptSetup();
            fs.writeFileSync(path.join(repo, "here.sh"), "git worktree list\n");
            for (const command of ["./here.sh", "sh here.sh", "bash here.sh"]) {
                const result = await s.run({ command, reason: "cwd-relative script", cwd: repo });
                expect(result.details.decision).toBe("mandate");
                expect(textOf(result)).toContain(repo);
            }
            expect(runThroughFence.mock.calls.map((call) => call[0].cwd)).toEqual([repo, repo, repo]);
        });

        it("deletes the copy after a failing run", async () => {
            const { repo, s } = scriptSetup();
            const script = path.join(repo, "fail.sh");
            fs.writeFileSync(script, "git rev-parse --verify --quiet refs/heads/nope\n");
            const result = await s.run({ command: `bash ${script}`, reason: "a failing script", cwd: repo });
            expect(textOf(result)).toContain("exit 1");
            expect(snapFiles()).toEqual([]);
        });

        it("deletes the copy when the fence cannot start, and when it throws", async () => {
            const { repo, s } = scriptSetup();
            const script = path.join(repo, "ok.sh");
            fs.writeFileSync(script, "git status\n");
            runThroughFence.mockImplementationOnce(() => ({ ok: false as const, reason: "no nono" }) as never);
            await expect(s.run({ command: `bash ${script}`, reason: "fence down", cwd: repo })).rejects.toThrow(/write fence could not start/);
            expect(snapFiles()).toEqual([]);
            runThroughFence.mockImplementationOnce(() => {
                throw new Error("boom");
            });
            await expect(s.run({ command: `bash ${script}`, reason: "fence throws", cwd: repo })).rejects.toThrow();
            expect(snapFiles()).toEqual([]);
        });

        it("deletes the copy when the command cannot spawn", async () => {
            const { repo, s } = scriptSetup();
            const script = path.join(repo, "ok.sh");
            fs.writeFileSync(script, "git status\n");
            // A shell line that does not exist as a cwd-bound spawn: the mock
            // returns a line the shell rejects outright.
            runThroughFence.mockImplementationOnce((input: any) => ({
                ok: true as const,
                shellCommand: `exec /nonexistent-binary-for-snapshot-test ${input.snapshotFile}`,
                env: {},
                profileSha256: "fence-profile-sha",
                cleanup: () => undefined,
            }));
            const result = await s.run({ command: `bash ${script}`, reason: "spawn error", cwd: repo });
            expect(textOf(result)).not.toContain("exit 0");
            expect(snapFiles()).toEqual([]);
        });

        it("rm -rf out in the script shows the dialog naming delete; no copy stays", async () => {
            const { repo, s } = scriptSetup();
            const script = path.join(repo, "del.sh");
            fs.writeFileSync(script, "git status\ngit rm out\n");
            const message = await missDialog(s, { command: `bash ${script}`, reason: "a delete line", cwd: repo });
            expect(message).toContain("mandate: not passed");
            expect(message).toContain("delete");
            expect(runThroughFence).not.toHaveBeenCalled();
            expect(snapFiles()).toEqual([]);
        });

        it.each(["git push origin HEAD:main", "git push --force origin x"])(
            "guard-core refuses `%s` inside the script: no dialog, nothing runs, a refusal line (AC19)",
            async (line) => {
                const { repo, s } = scriptSetup();
                const script = path.join(repo, "push.sh");
                fs.writeFileSync(script, `ls\n${line}\n`);
                s.ui.select.mockResolvedValue("Allow once");
                await expect(s.run({ command: `bash ${script}`, reason: "a pushing script", cwd: repo })).rejects.toThrow(
                    /protected branch|Force push/,
                );
                expect(s.ui.select).not.toHaveBeenCalled();
                expect(runThroughFence).not.toHaveBeenCalled();
                const lines = readAudit();
                expect(lines.some((entry) => entry.phase === "refusal")).toBe(true);
                expect(lines.every((entry) => entry.phase !== "attempt")).toBe(true);
                expect(snapFiles()).toEqual([]);
            },
        );

        it.each([
            ["a variable in the path", (_repo: string) => `bash $TMPDIR/x.sh`, "opaque"],
            ["a tilde in the path", (_repo: string) => `bash ~/x.sh`, "opaque"],
            ["a glob in the path", (repo: string) => `bash ${repo}/*.sh`, "opaque"],
            ["a chained script call", (repo: string) => `git status && bash ${repo}/x.sh`, "opaque"],
            ["a wrapper", (repo: string) => `env sh ${repo}/x.sh`, "opaque"],
        ] as [string, (repo: string) => string, string][])("%s keeps the dialog naming opaque", async (_label, commandOf, className) => {
            const { repo, s } = scriptSetup();
            fs.writeFileSync(path.join(repo, "x.sh"), "ls\n");
            const message = await missDialog(s, { command: commandOf(repo), reason: "not snapshotted", cwd: repo });
            expect(message).toContain(className);
            expect(runThroughFence).not.toHaveBeenCalled();
            expect(snapFiles()).toEqual([]);
        });

        it("a symlinked script keeps the dialog naming opaque", async () => {
            const { repo, s } = scriptSetup();
            fs.writeFileSync(path.join(repo, "real.sh"), "ls\n");
            fs.symlinkSync(path.join(repo, "real.sh"), path.join(repo, "link.sh"));
            const message = await missDialog(s, { command: "bash link.sh", reason: "a symlink", cwd: repo });
            expect(message).toContain("opaque");
            expect(runThroughFence).not.toHaveBeenCalled();
        });

        it("a script call nested in the script keeps the dialog naming opaque", async () => {
            const { repo, s } = scriptSetup();
            fs.writeFileSync(path.join(repo, "inner.sh"), "ls\n");
            fs.writeFileSync(path.join(repo, "outer.sh"), "git status\nbash inner.sh\n");
            const message = await missDialog(s, { command: "bash outer.sh", reason: "nested script", cwd: repo });
            expect(message).toContain("opaque");
            expect(snapFiles()).toEqual([]);
        });

        it("a call that is not a script has no snapshot field and no snapshotFile input", async () => {
            const { repo, s } = scriptSetup();
            await s.run({ command: "git status", reason: "plain call", cwd: repo });
            expect(runThroughFence.mock.calls[0][0].snapshotFile).toBeUndefined();
            expect(runThroughFence.mock.calls[0][0].command).toBe("git status");
            expect(readAudit().find((line) => line.phase === "attempt").snapshotSha256).toBeUndefined();
        });

        it("session_start sweeps only old copies: a fresh copy of another session survives", async () => {
            const { s } = scriptSetup();
            fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
            const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
            fs.writeFileSync(path.join(snapDir, "deadbeef01.sh"), "ls\n", { mode: 0o600 });
            fs.utimesSync(path.join(snapDir, "deadbeef01.sh"), old, old);
            fs.writeFileSync(path.join(snapDir, "live02.sh"), "ls\n", { mode: 0o600 });
            for (const handler of s.pi.handlers.get("session_start") ?? []) await handler({ type: "session_start" }, s.ctx);
            expect(snapFiles()).toEqual(["live02.sh"]);
        });

        it("session_start with no snapshot folder does not fail", async () => {
            const { s } = scriptSetup();
            expect(fs.existsSync(snapDir)).toBe(false);
            for (const handler of s.pi.handlers.get("session_start") ?? []) {
                await expect(Promise.resolve(handler({ type: "session_start" }, s.ctx))).resolves.not.toThrow();
            }
        });
    });

    describe("PR merge checks", () => {
        // A pr-merge the entry allows is resolved read-only before it can
        // pass: the PR's labels, changed files and head decide whether it is
        // the hard security class. The gh reader is injected through the
        // factory seam (never the real gh); the fence mock records the line it
        // is asked to run.
        const GH = "example-org/example-repo";
        const HEAD = "abc123def4567890";

        const cleanPr = (): any => ({
            ok: true as const,
            fields: {
                url: `https://github.com/${GH}/pull/12`,
                labels: [{ name: "enhancement" }],
                files: [{ path: "src/a.ts" }, { path: "docs/b.md" }],
                changedFiles: 2,
                headRefOid: HEAD,
                baseRefName: "main",
            },
        });

        const mergeSetup = (prView: (argv: readonly string[]) => any) => {
            const repo = makeRepo();
            writePolicy(policyRaw({ projects: { [repo]: { github: GH, allow: ["pr-merge"] } } }));
            writeRoles();
            return { repo, s: mandateSetup({ prepareFence: echoFence, prView }) };
        };

        it("a clean merge runs the fence with the head pinned and records the classes", async () => {
            const { repo, s } = mergeSetup(cleanPr);
            const result = await s.run({ command: "gh pr merge 12 --squash", reason: "merge the PR under the mandate", cwd: repo });
            expect(s.ui.select).not.toHaveBeenCalled();
            expect(result.details.decision).toBe("mandate");
            expect(echoFence).toHaveBeenCalledTimes(1);
            expect(echoFence.mock.calls[0][0].command).toBe(`'gh' 'pr' 'merge' '12' '--squash' --match-head-commit ${HEAD}`);
            expect(textOf(result)).toContain("fence:ran");
            const attempt = readAudit().find((line) => line.phase === "attempt");
            expect(attempt.decision).toBe("mandate");
            expect(attempt.classes).toEqual(["pr-merge"]);
            expect(attempt.repo).toBe(repo);
        });

        it("a failing pr view shows the dialog naming security-pr-merge and never calls the fence", async () => {
            const { repo, s } = mergeSetup(() => ({ ok: false, reason: "gh exited 1" }));
            const message = await missDialog(s, { command: "gh pr merge 12 --squash", reason: "a failing pr view", cwd: repo });
            expect(message).toContain("security-pr-merge");
            expect(echoFence).not.toHaveBeenCalled();
        });

        it("a merge aimed at another repo shows the dialog naming the repo mismatch", async () => {
            const { repo, s } = mergeSetup(() => ({
                ok: true as const,
                fields: { ...cleanPr().fields, url: "https://github.com/other-org/other-repo/pull/12" },
            }));
            const message = await missDialog(s, {
                command: "gh pr merge 12 -R other-org/other-repo",
                reason: "another repo's PR",
                cwd: repo,
            });
            expect(message).toContain("repo mismatch");
            expect(message).toContain("other-org/other-repo");
            expect(echoFence).not.toHaveBeenCalled();
        });
    });

    describe("fence denial flag", () => {
        // git does not always fail when the fence refuses its write: a switch
        // can exit 0 with HEAD moved and files missing. The refusal in the
        // stderr is the one honest signal, so the run is an error with a note
        // naming the next step — and only the mandate route reads it.
        const EPERM_STDERR = "printf 'error: unable to create file .pi/extensions/x.ts: Operation not permitted\\n' >&2";

        const denialSetup = (shellCommand: string) => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const fence = vi.fn((): any => ({
                ok: true as const,
                shellCommand,
                env: {},
                profileSha256: "fence-profile-sha",
                cleanup: () => undefined,
            }));
            return { repo, fence, s: mandateSetup({ prepareFence: fence }) };
        };

        it("a fenced run the fence refused is an error with the note, even at exit 0", async () => {
            const { repo, s } = denialSetup(EPERM_STDERR);
            const result = await s.run({ command: "git switch feature", reason: "a switch the fence bites", cwd: repo });
            expect(result.details.decision).toBe("mandate");
            expect(textOf(result)).toContain("exit 0");
            expect(textOf(result)).toContain("Operation not permitted");
            expect(textOf(result)).toContain(noteOf("declined"));
            expect(result.isError).toBe(true);
            expect(readAudit().find((line) => line.phase === "result").fenceDenied).toBe(true);
            expect(statusText(s)).toContain("denied");
        });

        it("the same at exit 1: note, error flag and audit field", async () => {
            const { repo, s } = denialSetup(`${EPERM_STDERR}; exit 1`);
            const result = await s.run({ command: "git switch feature", reason: "a failing switch the fence bites", cwd: repo });
            expect(textOf(result)).toContain("exit 1");
            expect(textOf(result)).toContain(noteOf("declined"));
            expect(result.isError).toBe(true);
            expect(readAudit().find((line) => line.phase === "result").fenceDenied).toBe(true);
        });

        it("a clean fenced run is unchanged: no note, no error, no field", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence });
            const result = await s.run({ command: "git fetch origin", reason: "a clean fetch", cwd: repo });
            expect(result.details.decision).toBe("mandate");
            expect(textOf(result)).toContain("fence:ran");
            expect(textOf(result)).not.toContain(noteOf("offered"));
            expect(result.isError).toBeFalsy();
            expect(readAudit().find((line) => line.phase === "result").fenceDenied).toBeUndefined();
            expect(statusText(s)).not.toContain("denied");
        });

        it("the dialog route with the same stderr gets no note and no field", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence });
            s.ui.select.mockResolvedValue("Allow once");
            const result = await s.run({
                command: EPERM_STDERR,
                reason: "the human allows an unsandboxed run",
                skipMandate: true,
                cwd: repo,
            });
            expect(result.details.decision).toBe("dialog");
            expect(textOf(result)).toContain("Operation not permitted");
            expect(textOf(result)).not.toContain(noteOf("offered"));
            expect(result.isError).toBeFalsy();
            expect(readAudit().find((line) => line.phase === "result").fenceDenied).toBeUndefined();
        });
    });

    describe("fence denial offer (step 14)", () => {
        // After a MANDATED run whose fence-denied stderr names a protected
        // checkout path, the tool offers the same command outside the fence:
        // one dialog, No first, and the offer run audited as a dialog pass
        // with afterFenceDenied and no mandate fields. A denial outside the
        // protected list stays an error with no dialog.

        const DENIED_PATH = ".pi/extensions/x.ts";
        // The fenced run's stubbed output: a first-run marker on stdout, then
        // the denial on stderr, naming a protected checkout path.
        const DENY_SHELL = `printf 'FIRST-RUN-OUTPUT\\n'; printf '%s\\n' "error: unable to unlink old '${DENIED_PATH}': Operation not permitted" >&2`;
        // The second run executes the typed command for real; in the fixture
        // repo its origin has no upstream, so git's own refusal is the marker.
        const SECOND_RUN_MARKER = "not something we can merge";

        const offerSetup = () => {
            const repo = makeRepo();
            // perHour 2 proves the rate counter behaviourally: the fenced pass
            // counts once, and the offer run must not count.
            writePolicy(policyRaw({ mandate: { limits: { perHour: 2, perSession: 200 } } }));
            writeRoles();
            const fence = vi.fn((_input: any): any => ({
                ok: true as const,
                shellCommand: 'printf "fence:ran\\n"',
                env: {},
                profileSha256: "fence-profile-sha",
                cleanup: () => undefined,
            }));
            fence.mockImplementationOnce((): any => ({
                ok: true as const,
                shellCommand: DENY_SHELL,
                env: {},
                profileSha256: "fence-profile-sha",
                cleanup: () => undefined,
            }));
            return { repo, fence, s: mandateSetup({ prepareFence: fence }) };
        };

        it("AC38: Allow once runs the same command outside the fence, audited as a dialog pass", async () => {
            const { repo, fence, s } = offerSetup();
            s.ui.select.mockResolvedValue("Allow once");
            const result = await s.run({ command: "git merge --ff-only origin/main", reason: "a merge the fence bites", cwd: repo });
            // One dialog: No first, no timeout, carrying the first run's output,
            // the denied path and the fence note.
            expect(s.ui.select).toHaveBeenCalledTimes(1);
            expect(s.ui.select.mock.calls[0][1]).toEqual(["No", "Allow once"]);
            expect((s.ui.select.mock.calls[0][2] as { timeout?: number } | undefined)?.timeout).toBeUndefined();
            const message = s.ui.select.mock.calls[0][0] as string;
            expect(message).toContain("FIRST-RUN-OUTPUT");
            expect(message).toContain(DENIED_PATH);
            expect(message).toContain(noteOf("offered"));
            // The final result carries the first run's output and the second run's.
            expect(textOf(result)).toContain("FIRST-RUN-OUTPUT");
            expect(textOf(result)).toContain(SECOND_RUN_MARKER);
            expect(textOf(result)).toContain(noteOf("offered"));
            // The error flag follows the second run: this one fails (exit 1).
            expect(result.isError).toBe(true);
            // The audit: the fenced run keeps its mandate lines, the offer run
            // is a dialog pass with afterFenceDenied and no mandate fields.
            const lines = readAudit();
            expect(lines.map((line) => [line.phase, line.decision])).toEqual([
                ["attempt", "mandate"],
                ["result", "mandate"],
                ["attempt", "dialog"],
                ["result", "dialog"],
            ]);
            expect(lines[1].fenceDenied).toBe(true);
            for (const line of lines.filter((line) => line.decision === "dialog")) {
                expect(line.afterFenceDenied).toBe(true);
                expect(line.mandateSha256).toBeUndefined();
                expect(line.classes).toBeUndefined();
                expect(line.repo).toBeUndefined();
                expect(line.model).toBeUndefined();
                expect(line.snapshotSha256).toBeUndefined();
            }
            // The offer run does not count as a mandate pass: with perHour 2, a
            // further mandated call still passes — a counted offer run would
            // make this the third pass and hit the rate limit.
            expect(statusText(s)).toContain("1");
            const third = await s.run({ command: "git fetch origin", reason: "a pass after the offer", cwd: repo });
            expect(third.details.decision).toBe("mandate");
            expect(textOf(third)).toContain("fence:ran");
            expect(fence).toHaveBeenCalledTimes(2);
        });

        it("AC38 negative: a denial outside the protected list stays an error with no dialog", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const fence = vi.fn((): any => ({
                ok: true as const,
                shellCommand: `printf '%s\\n' 'error: open("src/a.ts"): Operation not permitted' >&2`,
                env: {},
                profileSha256: "fence-profile-sha",
                cleanup: () => undefined,
            }));
            const s = mandateSetup({ prepareFence: fence });
            s.ui.select.mockResolvedValue("Allow once");
            const result = await s.run({ command: "git merge --ff-only origin/main", reason: "a denial the offer does not take", cwd: repo });
            expect(s.ui.select).not.toHaveBeenCalled();
            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("Operation not permitted");
            // No offer opened: the note names the caller's route, never the
            // "offered" variant.
            expect(textOf(result)).toContain(noteOf("skip-route"));
            expect(textOf(result)).not.toContain(noteOf("offered"));
            expect(readAudit().find((line) => line.phase === "result").fenceDenied).toBe(true);
        });

        it("a successful second run is not an error: the flag follows the second run", async () => {
            const { repo, s } = offerSetup();
            s.ui.select.mockResolvedValue("Allow once");
            // The second run really runs outside the fence: rev-parse exits 0
            // and prints the checkout top, so the error flag must be false.
            const result = await s.run({ command: "git rev-parse --show-toplevel", reason: "a status the fence bites", cwd: repo });
            expect(result.isError).toBeFalsy();
            expect(textOf(result)).toContain("FIRST-RUN-OUTPUT");
            expect(textOf(result)).toContain(repo);
            expect(textOf(result)).toContain(noteOf("offered"));
            const secondResult = readAudit().filter((line) => line.decision === "dialog").find((line) => line.phase === "result");
            expect(secondResult.exitCode).toBe(0);
        });

        it("No after the fence denial returns the first run's result as an error and nothing else runs", async () => {
            const { repo, fence, s } = offerSetup();
            s.ui.select.mockResolvedValue("No");
            const result = await s.run({ command: "git merge --ff-only origin/main", reason: "the human declines the offer", cwd: repo });
            expect(s.ui.select).toHaveBeenCalledTimes(1);
            expect(result.isError).toBe(true);
            expect(textOf(result)).toContain("FIRST-RUN-OUTPUT");
            expect(textOf(result)).toContain(noteOf("declined"));
            // The command never ran outside the fence: the second run's marker
            // is absent and the fence ran exactly once.
            expect(textOf(result)).not.toContain(SECOND_RUN_MARKER);
            expect(fence).toHaveBeenCalledTimes(1);
            expect(readAudit().map((line) => line.phase)).toEqual(["attempt", "result"]);
        });

        it("AC39: a session that cannot show a dialog gets NEEDS_HUMAN and no second run", async () => {
            const { repo, fence, s } = offerSetup();
            // A dismissal — or a UI that cannot show the dialog — is the same
            // outcome: the result names the human, and nothing runs outside.
            s.ui.select.mockResolvedValue(undefined);
            const result = await s.run({ command: "git merge --ff-only origin/main", reason: "the dialog cannot show", cwd: repo });
            expect(textOf(result)).toMatch(/NEEDS_HUMAN/);
            expect(textOf(result)).not.toContain(SECOND_RUN_MARKER);
            expect(fence).toHaveBeenCalledTimes(1);
        });

        it("a dismissed dialog returns the first run's output with NEEDS_HUMAN and the declined note, and nothing runs outside", async () => {
            const { repo, fence, s } = offerSetup();
            s.ui.select.mockResolvedValue(undefined);
            const result = await s.run({ command: "git merge --ff-only origin/main", reason: "the dialog is dismissed", cwd: repo });
            expect(textOf(result)).toContain("FIRST-RUN-OUTPUT");
            expect(textOf(result)).toMatch(/NEEDS_HUMAN/);
            expect(textOf(result)).toContain(noteOf("declined"));
            expect(textOf(result)).not.toContain(SECOND_RUN_MARKER);
            expect(result.isError).toBe(true);
            expect(fence).toHaveBeenCalledTimes(1);
        });

        it("No leaves the declined note, never the offered one", async () => {
            const { repo, s } = offerSetup();
            s.ui.select.mockResolvedValue("No");
            const result = await s.run({ command: "git merge --ff-only origin/main", reason: "the human declines", cwd: repo });
            expect(textOf(result)).toContain(noteOf("declined"));
            expect(textOf(result)).not.toContain(noteOf("offered"));
        });

        it("a call aborted by the caller gets no offer and the skip-route note", async () => {
            const { repo } = offerSetup();
            const controller = new AbortController();
            // The caller aborts while the fenced run is under way; the stubbed
            // run still prints its denial.
            const fence = vi.fn((): any => {
                controller.abort();
                return { ok: true as const, shellCommand: DENY_SHELL, env: {}, profileSha256: "fence-profile-sha", cleanup: () => undefined };
            });
            const aborted = mandateSetup({ prepareFence: fence });
            aborted.ui.select.mockResolvedValue("Allow once");
            const tool = aborted.pi.tools.get("run_outside_sandbox") as any;
            const result = await tool.execute(
                "call-1",
                { command: "git merge --ff-only origin/main", reason: "an aborted call", cwd: repo },
                controller.signal,
                undefined,
                aborted.ctx,
            );
            expect(aborted.ui.select).not.toHaveBeenCalled();
            expect(textOf(result)).toContain(noteOf("skip-route"));
        });

        it("the dialog shows the first run's output as untrusted, without control characters, and carries the call's reason", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const fence = vi.fn((): any => ({
                ok: true as const,
                shellCommand: `printf '\\033[2J\\033]0;forged\\007\\n' >&2; printf '%s\\n' "error: unable to unlink old '${DENIED_PATH}': Operation not permitted" >&2`,
                env: {},
                profileSha256: "fence-profile-sha",
                cleanup: () => undefined,
            }));
            const s = mandateSetup({ prepareFence: fence });
            s.ui.select.mockResolvedValue("No");
            await s.run({ command: "git merge --ff-only origin/main", reason: "REASON-MARKER for the offer", cwd: repo });
            const message = s.ui.select.mock.calls[0][0] as string;
            // eslint-disable-next-line no-control-regex
            expect(message).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
            expect(message).toContain("forged");
            expect(message).toContain("REASON-MARKER for the offer");
            expect(message.toLowerCase()).toContain("untrusted");
        });

        it("a script pass whose fenced run is denied gets no offer: the checked copy cannot be reproduced outside", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const prev = process.env.PI_MANDATE_SNAPSHOT_DIR;
            process.env.PI_MANDATE_SNAPSHOT_DIR = path.join(base, "snapshots-offer");
            try {
                fs.writeFileSync(path.join(repo, "x.sh"), "git status\n", { mode: 0o600 });
                const fence = vi.fn((): any => ({
                    ok: true as const,
                    shellCommand: DENY_SHELL,
                    env: {},
                    profileSha256: "fence-profile-sha",
                    cleanup: () => undefined,
                }));
                const s = mandateSetup({ prepareFence: fence });
                s.ui.select.mockResolvedValue("Allow once");
                const result = await s.run({ command: "bash x.sh", reason: "a snapshotted script", cwd: repo });
                expect(result.details.decision).toBe("mandate");
                expect(s.ui.select).not.toHaveBeenCalled();
                expect(textOf(result)).toContain(noteOf("skip-route"));
                expect(result.isError).toBe(true);
            } finally {
                if (prev === undefined) delete process.env.PI_MANDATE_SNAPSHOT_DIR;
                else process.env.PI_MANDATE_SNAPSHOT_DIR = prev;
            }
        });

        it("the offer run's session entry says it came after a fence denial", async () => {
            const { repo, s } = offerSetup();
            s.ui.select.mockResolvedValue("Allow once");
            await s.run({ command: "git merge --ff-only origin/main", reason: "an offer run", cwd: repo });
            const offerEntry = (s.pi as any).entries.find((e: any) => e.data?.afterFenceDenied === true);
            expect(offerEntry).toBeDefined();
        });
    });

    describe("fenceDeniedPaths", () => {
        // The pure parser behind the post-denial offer: a fenced run's stderr
        // and the checkout it ran in. It lists the denied paths that are
        // protected .pi entries of the checkout or git internals the fence
        // denies; everything else stays an error without an offer. Read through
        // the module namespace so a missing export fails the assertion instead
        // of breaking the whole file at import time.
        const fenceDeniedPaths = (runOutsideSandbox as unknown as {
            fenceDeniedPaths?: (stderr: string, cwd: string, top: string) => string[];
        }).fenceDeniedPaths;

        it("is exported", () => {
            expect(typeof fenceDeniedPaths).toBe("function");
        });

        it("fenceDenialNote names the real outcome in each variant", () => {
            expect(typeof fenceDenialNote).toBe("function");
            const offered = fenceDenialNote!("offered");
            const skipRoute = fenceDenialNote!("skip-route");
            const noUi = fenceDenialNote!("no-ui");
            const declined = fenceDenialNote!("declined");
            expect(declined).toMatch(/\S/);
            expect(offered).toMatch(/\S/);
            expect(skipRoute).toMatch(/\S/);
            expect(noUi).toMatch(/\S/);
            expect(new Set([offered, skipRoute, noUi, declined]).size).toBe(4);
        });

        it.each([
            ["a protected .pi extension path", "error: unable to create file .pi/extensions/x.ts: Operation not permitted", (repo: string) => [path.join(repo, ".pi/extensions/x.ts")]],
            ["a git hook", "fatal: unable to unlink old '.git/hooks/pre-commit': Operation not permitted", (repo: string) => [path.join(repo, ".git/hooks/pre-commit")]],
            ["the git config", "error: unable to unlink old '.git/config': Operation not permitted", (repo: string) => [path.join(repo, ".git/config")]],
            ["a skill file", "cannot open '.pi/skills/demo/SKILL.md': Operation not permitted", (repo: string) => [path.join(repo, ".pi/skills/demo/SKILL.md")]],
            ["a skill audit entry", "error: unable to create file .pi/skill-audit/ledger.json: Operation not permitted", (repo: string) => [path.join(repo, ".pi/skill-audit/ledger.json")]],
            ["a nested .git config", "error: unable to unlink old 'sub/.git/config': Operation not permitted", (repo: string) => [path.join(repo, "sub/.git/config")]],
            ["an agents skill file", "cannot open '.agents/skills/x': Operation not permitted", (repo: string) => [path.join(repo, ".agents/skills/x")]],
            ["a subagent schedule", "cannot open '.pi/subagent-schedules/x': Operation not permitted", (repo: string) => [path.join(repo, ".pi/subagent-schedules/x")]],
            ["a plain source file", 'error: open("src/a.ts"): Operation not permitted', () => []],
            ["a keychain message without a checkout path", "SecItemCopyMatching failed: Operation not permitted", () => []],
            ["a docker daemon message", "failed to copy file to daemon: Operation not permitted", () => []],
            ["a path in another checkout", "error: unable to create file /elsewhere/other-repo/.pi/extensions/x.ts: Operation not permitted", () => []],
        ] as [string, string, (repo: string) => string[]][])("names %s", (_label, stderr, expected) => {
            const repo = makeRepo();
            expect(fenceDeniedPaths?.(stderr, repo, repo)).toEqual(expected(repo));
        });
    });

    describe("fenceDeniedPaths in a linked worktree", () => {
        it("lists a git internal under the common dir, which lies outside the checkout", () => {
            const fenceDeniedPaths = (runOutsideSandbox as unknown as {
                fenceDeniedPaths: (stderr: string, cwd: string, top: string, commonDir?: string) => string[];
            }).fenceDeniedPaths;
            const repo = makeRepo();
            const common = path.join(base, "main-checkout", ".git");
            const stderr = `error: unable to unlink old '${common}/hooks/x': Operation not permitted`;
            expect(fenceDeniedPaths(stderr, repo, repo, common)).toEqual([path.join(common, "hooks/x")]);
            expect(fenceDeniedPaths(stderr, repo, repo)).toEqual([]);
        });
    });

    describe("fenceDeniedPaths parity with the fence's own rules", () => {
        // The offer's deny list is a copy of what the fence denies. This builds the
        // fence's real Seatbelt rules for a synthetic checkout and asserts the two
        // agree on each path: listed exactly when some deny rule matches it.
        const regexesOf = (rules: string[] | null): RegExp[] => {
            expect(rules).not.toBeNull();
            return (rules as string[]).flatMap((rule) => {
                const match = /#"(.*)"\)\)$/.exec(rule);
                return match === null ? [] : [new RegExp(match[1])];
            });
        };
        const fenceDenies = (regexes: RegExp[], target: string): boolean => regexes.some((re) => re.test(target));
        const fenceDeniedPaths = (runOutsideSandbox as unknown as {
            fenceDeniedPaths: (stderr: string, cwd: string, top: string, commonDir?: string) => string[];
        }).fenceDeniedPaths;

        const relPaths = [
            ".pi/extensions/x.ts", ".pi/nono/x.json", ".pi/security/x.ts", ".pi/bin/x", ".pi/npm/x", ".pi/local-packages/x",
            ".pi/settings.json", ".pi/agents/x.md", ".pi/subagents.json", ".pi/mcp.json", ".pi/models.json",
            ".pi/model-roles.json", ".pi/patches/x", ".pi/headroom/x",
            ".pi/skills/x", ".pi/skill-library/x", ".pi/skill-audit/x", ".pi/subagent-schedules/x", ".agents/skills/x",
            ".git/config", ".git/hooks/x", "sub/.git/config", "src/a.ts", "README.md", ".pi/docs/x.md", ".agents/other/x",
        ];

        const agree = (label: string, top: string, common: string, main: boolean, targets: string[]): void => {
            const agentDir = path.join(base, `parity-agent-${label}`);
            fs.mkdirSync(agentDir, { recursive: true });
            const gitRules = gitWriteDenyRules({ top, common, main, literals: main ? [] : [path.join(top, ".git")] });
            const regexes = [...regexesOf(gitRules), ...regexesOf(auditSeatbeltRules(top, agentDir))];
            // Guard against a vacuous pass: the rules parsed, and the table holds both kinds.
            expect(regexes.length).toBeGreaterThan(0);
            expect(targets.some((t) => fenceDenies(regexes, t))).toBe(true);
            expect(targets.some((t) => !fenceDenies(regexes, t))).toBe(true);
            for (const target of targets) {
                const listed = fenceDeniedPaths(`error: unable to unlink old '${target}': Operation not permitted`, top, top, common).length > 0;
                expect(listed, `${label}: ${target}`).toBe(fenceDenies(regexes, target));
            }
        };

        it("agrees for a main checkout", () => {
            const top = path.join(base, "parity-main");
            agree("main", top, path.join(top, ".git"), true, relPaths.map((rel) => path.join(top, rel)));
        });

        it("agrees for a linked worktree and its common dir", () => {
            const top = path.join(base, "parity-linked");
            const common = path.join(base, "parity-origin", ".git");
            const targets = [
                ...relPaths.filter((rel) => !rel.startsWith(".git/")).map((rel) => path.join(top, rel)),
                path.join(common, "config"),
                path.join(common, "hooks/x"),
                path.join(common, "worktrees/w/gitdir"),
                path.join(common, "objects/ab/cd"),
            ];
            agree("linked", top, common, false, targets);
        });
    });

    describe("orchestrator exact-command route (D7)", () => {
        // The interactive branch consults the policy's exact commands only in a
        // proven orchestrator session, only inside the project's path, and only
        // under the mandate's rate limits. Prefix-only matches, non-orchestrator
        // sessions, cwd outside the project path and over-rate calls all fall to
        // the dialog with a policy-command reason line. The route runs raw:
        // the fence never starts, so the real command's output is the proof.

        const commandProject = (commands: Record<string, unknown>, key = workDir): void => {
            writePolicy(policyRaw({ projects: { [key]: { commands } } }));
        };

        it("an exact match in a proven orchestrator session runs as policy-command", async () => {
            const policy = writePolicy(policyRaw({ projects: { [workDir]: { commands: { exact: ["printf ok"], expires: FAR_FUTURE } } } }));
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence });
            const result = await s.run({ command: "printf ok", reason: "a policy exact command" });
            expect(result.details.decision).toBe("policy-command");
            expect(textOf(result)).toContain("ok");
            // The route runs raw: the fence never starts.
            expect(echoFence).not.toHaveBeenCalled();
            const attempt = readAudit().find((line) => line.phase === "attempt");
            expect(attempt.decision).toBe("policy-command");
            expect(attempt.delegationId).toBe(`agent-policy:${fs.realpathSync(workDir)}`);
            // The attempt line carries the policy file's sha256, and the pass is
            // shown with the same kind of notice a mandate pass shows.
            expect(attempt.policySha256).toBe(policy.sha256);
            const notice = s.ui.notify.mock.calls.find((call: any[]) => String(call[0]).includes("policy-command ran: printf ok"));
            expect(notice).toBeDefined();
            expect(notice?.[1]).toBe("warning");
            expect(String(notice?.[0])).toContain(`(${workDir})`);
        });

        it("a policy-command pass counts against the rate limits", async () => {
            writePolicy(
                policyRaw({
                    mandate: { limits: { perHour: 30, perSession: 1 } },
                    projects: { [workDir]: { commands: { exact: ["printf ok"], expires: FAR_FUTURE } } },
                }),
            );
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence });
            const first = await s.run({ command: "printf ok", reason: "the first policy command" });
            expect(first.details.decision).toBe("policy-command");
            const message = await missDialog(s, { command: "printf ok", reason: "a second policy command" });
            expect(message).toContain("policy-command: not passed");
            expect(message).toContain("rate limit");
            expect(echoFence).not.toHaveBeenCalled();
        });

        it("dry run reports the policy-command route without running, counting or notifying", async () => {
            // AC9: the route is decided exactly as a real call decides it, with
            // no side effect: nothing runs, no pass is counted, no notice shows.
            const marker = path.join(base, "dry-marker.txt");
            writePolicy(
                policyRaw({
                    mandate: { limits: { perHour: 2, perSession: 200 } },
                    projects: { [workDir]: { commands: { exact: [`touch ${marker}`], expires: FAR_FUTURE } } },
                }),
            );
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence });
            for (let i = 0; i < 2; i++) {
                const dry = await s.run({ command: `touch ${marker}`, reason: `dry run ${i + 1}`, dryRun: true });
                expect(dry.details.dryRun).toBe(true);
                expect(dry.details.route).toBe("policy-command");
                expect(dry.details.delegationId).toBeUndefined();
                expect(fs.existsSync(marker)).toBe(false);
            }
            // One dry-run line per dry run, none of the run phases.
            const lines = readAudit();
            expect(lines.filter((line) => line.phase === "dry-run")).toHaveLength(2);
            expect(lines.some((line) => line.phase === "attempt" || line.phase === "result")).toBe(false);
            expect(lines.every((line) => line.decision === "policy-command")).toBe(true);
            // No pass notice: the route never ran.
            const ran = s.ui.notify.mock.calls.filter((call: any[]) => /ran:/.test(String(call[0])));
            expect(ran).toHaveLength(0);
            // The rate counter is unchanged: with the limit at two passes, the
            // real call after two dry runs still passes (a counted dry run would
            // make it the third pass and hit the limit).
            const real = await s.run({ command: `touch ${marker}`, reason: "the real call after the dry runs" });
            expect(real.details.decision).toBe("policy-command");
            expect(fs.existsSync(marker)).toBe(true);
        });

        it("a prefix-only match falls to the dialog", async () => {
            commandProject({ prefixes: ["printf"], expires: FAR_FUTURE });
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence });
            const message = await missDialog(s, { command: "printf ok", reason: "a prefix-only policy command" });
            expect(message).toContain("policy-command: not passed");
            expect(echoFence).not.toHaveBeenCalled();
        });

        it("without the orchestrator proof the route falls to the dialog", async () => {
            commandProject({ exact: ["printf ok"], expires: FAR_FUTURE });
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: false } });
            const message = await missDialog(s, { command: "printf ok", reason: "a session without the proof" });
            expect(message).toContain("policy-command: not passed");
            expect(echoFence).not.toHaveBeenCalled();
        });

        it("a cwd outside the project path falls to the dialog", async () => {
            commandProject({ exact: ["printf ok"], expires: FAR_FUTURE });
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence });
            const message = await missDialog(s, { command: "printf ok", reason: "outside the project path", cwd: base });
            expect(message).toContain("policy-command: not passed");
            expect(echoFence).not.toHaveBeenCalled();
        });
    });

    describe("/orchestrator: the flag granted in the session", () => {
        // AC33/AC34/AC35 at the command level: the grant lives in the session,
        // so the same call decides differently before and after it. The proof
        // reads the live env, so the markers are cleared per test by the
        // enclosing describe's beforeEach.

        const orchestratorCommand = (s: ReturnType<typeof mandateSetup>) => s.pi.commands.get("orchestrator")!;

        // The notices one command call produced, as { text, level } pairs.
        const noticesSince = (s: ReturnType<typeof mandateSetup>, at: number): { text: string; level: unknown }[] =>
            (s.ui.notify.mock.calls as unknown[][]).slice(at).map((call) => ({ text: String(call[0]), level: call[1] }));

        // The `flag:` line one status-style command printed.
        const flagLine = async (s: ReturnType<typeof mandateSetup>, command: string, arg: string): Promise<string> => {
            const at = s.ui.notify.mock.calls.length;
            await s.pi.commands.get(command)!.handler(arg, s.ctx);
            const lines = noticesSince(s, at).flatMap((notice) => notice.text.split("\n"));
            const line = lines.find((text) => /^flag:/.test(text));
            if (line === undefined) throw new Error(`no flag: line from /${command} ${arg}`);
            return line;
        };

        it("AC33: /orchestrator on grants in-session: the call decides mandate with no dialog", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: false } });
            // Before the grant the call reaches the dialog.
            const message = await missDialog(s, { command: "git fetch origin", reason: "fetch before the grant", cwd: repo });
            expect(message).toContain("mandate: not passed");
            // The grant itself reports at info level.
            const at = s.ui.notify.mock.calls.length;
            await orchestratorCommand(s).handler("on", s.ctx);
            const notices = noticesSince(s, at);
            expect(notices.length).toBeGreaterThan(0);
            expect(notices.every((notice) => notice.level === "info")).toBe(true);
            // The same call now decides mandate, with no second dialog.
            const selects = s.ui.select.mock.calls.length;
            const result = await s.run({ command: "git fetch origin", reason: "fetch after the grant", cwd: repo });
            expect(result.details.decision).toBe("mandate");
            expect(s.ui.select.mock.calls.length).toBe(selects);
            expect(echoFence).toHaveBeenCalledTimes(1);
        });

        it("a bare /orchestrator grants exactly like on", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: false } });
            // Before the grant the call reaches the dialog.
            const message = await missDialog(s, { command: "git fetch origin", reason: "fetch before the bare grant", cwd: repo });
            expect(message).toContain("mandate: not passed");
            // The bare form grants exactly like `on`.
            const selects = s.ui.select.mock.calls.length;
            await orchestratorCommand(s).handler("", s.ctx);
            const result = await s.run({ command: "git fetch origin", reason: "fetch after the bare grant", cwd: repo });
            expect(result.details.decision).toBe("mandate");
            expect(s.ui.select.mock.calls.length).toBe(selects);
            expect(echoFence).toHaveBeenCalledTimes(1);
        });

        it("AC34: in a session the proof rejects, /orchestrator on warns and grants nothing", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            process.env.CMUX_PI_LEAD = "1";
            try {
                const s = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: false } });
                const at = s.ui.notify.mock.calls.length;
                await orchestratorCommand(s).handler("on", s.ctx);
                const notices = noticesSince(s, at);
                expect(notices.length).toBeGreaterThan(0);
                expect(notices.every((notice) => notice.level === "warning")).toBe(true);
                const message = await missDialog(s, { command: "git fetch origin", reason: "fetch after the refused grant", cwd: repo });
                expect(message).toContain("mandate: not passed");
            } finally {
                delete process.env.CMUX_PI_LEAD;
            }
        });

        it("AC35: /orchestrator off revokes the grant; the call asks again", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: false } });
            await orchestratorCommand(s).handler("on", s.ctx);
            const pass = await s.run({ command: "git fetch origin", reason: "fetch while granted", cwd: repo });
            expect(pass.details.decision).toBe("mandate");
            await orchestratorCommand(s).handler("off", s.ctx);
            const message = await missDialog(s, { command: "git fetch origin", reason: "fetch after the revoke", cwd: repo });
            expect(message).toContain("mandate: not passed");
        });

        it("AC35: /orchestrator off in a session started with --orchestrator warns and points at /mandate off", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            // The launch flag stays for the life of the session: the off
            // command cannot clear it, so it must not claim a revoke.
            const s = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: true } });
            const at = s.ui.notify.mock.calls.length;
            await orchestratorCommand(s).handler("off", s.ctx);
            const notices = noticesSince(s, at);
            expect(notices.length).toBeGreaterThan(0);
            expect(notices.every((notice) => notice.level === "warning")).toBe(true);
            expect(notices.some((notice) => notice.text.includes("--orchestrator"))).toBe(true);
            expect(notices.some((notice) => notice.text.includes("/mandate off"))).toBe(true);
            // The proof still passes: the next mandated call decides mandate.
            const selects = s.ui.select.mock.calls.length;
            const result = await s.run({ command: "git fetch origin", reason: "fetch after off with the launch flag", cwd: repo });
            expect(result.details.decision).toBe("mandate");
            expect(s.ui.select.mock.calls.length).toBe(selects);
        });

        it("AC35: both status commands print a flag line that differs across the three states", async () => {
            writePolicy(policyRaw());
            writeRoles();
            const none = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: false } });
            const noneFlag = await flagLine(none, "orchestrator", "status");
            expect(noneFlag).toContain("pi -o");
            expect(noneFlag).toContain("/orchestrator");
            // /mandate status carries the same line in the same state.
            expect(await flagLine(none, "mandate", "status")).toBe(noneFlag);

            const granted = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: false } });
            await orchestratorCommand(granted).handler("on", granted.ctx);
            const grantedFlag = await flagLine(granted, "orchestrator", "status");

            const launch = mandateSetup({ prepareFence: echoFence });
            const launchFlag = await flagLine(launch, "orchestrator", "status");
            expect(launchFlag).toContain("--orchestrator");

            expect(new Set([noneFlag, grantedFlag, launchFlag]).size).toBe(3);
        });

        it("/orchestrator status never grants", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: false } });
            await orchestratorCommand(s).handler("status", s.ctx);
            const message = await missDialog(s, { command: "git fetch origin", reason: "fetch after a status", cwd: repo });
            expect(message).toContain("mandate: not passed");
        });

        it("an unknown subcommand warns and grants nothing", async () => {
            const repo = makeRepo();
            writePolicy(policyRaw());
            writeRoles();
            const s = mandateSetup({ prepareFence: echoFence, flags: { orchestrator: false } });
            const at = s.ui.notify.mock.calls.length;
            await orchestratorCommand(s).handler("bogus", s.ctx);
            const notices = noticesSince(s, at);
            expect(notices.length).toBeGreaterThan(0);
            expect(notices.every((notice) => notice.level === "warning")).toBe(true);
            const message = await missDialog(s, { command: "git fetch origin", reason: "fetch after an unknown subcommand", cwd: repo });
            expect(message).toContain("mandate: not passed");
        });
    });
});
