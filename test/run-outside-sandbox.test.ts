import crypto from "node:crypto";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import runOutsideSandboxExtension, * as runOutsideSandbox from "../.pi/extensions/run-outside-sandbox.ts";
import { ALLOW_ONCE, DECLINE } from "../.pi/extensions/lib/cmux-orchestrate.ts";
import { systemTempRoots } from "../.pi/extensions/lib/extension-helpers.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import * as approvalsModule from "../.pi/extensions/lib/outside-approvals.ts";
import type { OutsideApproval } from "../.pi/extensions/lib/outside-approvals.ts";
import { SUBAGENT_TAG } from "../.pi/extensions/lib/sandbox-bash.ts";
import { AGENT_SPAWNED_ENV } from "../.pi/extensions/lib/subagent-tag.ts";
import { resetUnguardedState, setUnguarded } from "../.pi/extensions/lib/unguarded.ts";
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

const repoRoot = path.resolve(import.meta.dirname, "..");

beforeEach(() => {
    resetUnguardedState();
});

afterEach(() => {
    resetUnguardedState();
});

let base: string;
let workDir: string;
let delDir: string;
let approvalsDir: string;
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
    approvalsDir = path.join(base, "approvals");
    fs.mkdirSync(approvalsDir, { mode: 0o700 });
    fs.chmodSync(approvalsDir, 0o700);
    process.env.PI_OUTSIDE_APPROVALS_DIR = approvalsDir;
    auditPath = path.join(base, "audit", "run-outside-sandbox.jsonl");
    for (const name of ["PI_DELEGATIONS_DIR", "PI_RUN_OUTSIDE_AUDIT", "PI_OUTSIDE_APPROVALS_DIR", "OSR_TEST_API_KEY", "SANDBOX_RUNTIME", "CMUX_PI_HOOKS_DISABLED", "CMUX_PI_LEAD", "PI_AGENT_POLICY", "PI_AGENT_SPAWNED"]) {
        savedEnv[name] = process.env[name];
    }
    delete process.env.CMUX_PI_HOOKS_DISABLED;
    delete process.env.CMUX_PI_LEAD;
    delete process.env.PI_AGENT_SPAWNED;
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

// The policy fixture shape: the suite's base folder as the one project key (a
// real folder inside the home, not a trust store). A test adds project keys
// for repos or command/editPath grants.
const policyRaw = (options: { projects?: Record<string, unknown> } = {}): Record<string, unknown> => ({
    version: 1,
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
        // The extension registers two tools and the dedup marker keeps each once.
        expect(pi.tools.size).toBe(2);
        expect(pi.tools.has("approve_outside")).toBe(true);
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

    it("the tool schema accepts dryRun and skipGrants and still rejects unknown keys", () => {
        const pi = createFakePi();
        runOutsideSandboxExtension(asExtensionAPI(pi));
        const schema = (pi.tools.get("run_outside_sandbox") as any).parameters;
        expect(schema.additionalProperties).toBe(false);
        expect(schema.properties.dryRun).toMatchObject({ type: "boolean" });
        expect(schema.properties.skipGrants).toMatchObject({ type: "boolean" });
        expect(String(schema.properties.skipGrants.description ?? "")).toMatch(/\S/);
        // The property set is exactly the six keys the schema keeps: asserting
        // the set proves the absence of any other parameter.
        expect(Object.keys(schema.properties).sort()).toEqual(["command", "cwd", "dryRun", "reason", "skipGrants", "timeout"]);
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

    it("interactive: the dialog lists the approving option first", async () => {
        // The approving option is first: Enter approves. No agent can press it:
        // agent-started sessions show no dialog, and send-key refuses Enter on one.
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        await s.run({ command: "printf ok", reason: "check the dialog option order" });
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        const options = s.ui.select.mock.calls[0][1] as string[];
        expect(options[0]).toBe(ALLOW_ONCE);
        expect(options).toContain(DECLINE);
    });

    it("interactive: answering the first option runs the command and DECLINE refuses", async () => {
        // The first option is the approving one: answering it runs the command.
        const s = setup({ hasUI: true });
        s.ui.select.mockImplementation(async (_message: string, options: string[]) => (options as string[])[0]);
        const result = await s.run({ command: "printf ok", reason: "answer the first option" });
        expect(textOf(result)).toMatch(/^exit 0\n/);
        expect(result.details.decision).toBe("dialog");

        const d = setup({ hasUI: true });
        d.ui.select.mockResolvedValue(DECLINE);
        await expect(d.run({ command: "printf ok", reason: "decline with the constant" })).rejects.toThrow(/declined/);
        expect(readAudit().map((line) => line.phase)).toContain("refusal");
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

    // A session carrying the spawn marker fails the human proof like a cmux worker: it takes
    // the same no-dialog route, with the same outcomes.
    it("marker session: no dialog even with a screen, and no delegation refuses with NEEDS_HUMAN", async () => {
        process.env.PI_AGENT_SPAWNED = "1";
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        await expect(s.run({ command: "printf ok", reason: "marker without a delegation" })).rejects.toThrow(/NEEDS_HUMAN/);
        expect(s.ui.select).not.toHaveBeenCalled();
    });

    it("marker session: an entry with subagents true runs via the delegation route with no dialog", async () => {
        process.env.PI_AGENT_SPAWNED = "1";
        writeEntry("marker-ok.json", { id: "marker-ok", expires: FAR_FUTURE, exactCommands: ["printf ok"], subagents: true });
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("No");
        const result = await s.run({ command: "printf ok", reason: "marker with a subagents true entry" });
        expect(result.details.decision).toBe("delegation");
        expect(result.details.delegationId).toBe("marker-ok");
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(readAudit().some((line) => line.decision === "delegation")).toBe(true);
    });

    it("marker session: the refusal names the spawn marker, not a cmux worker", async () => {
        // The route note must name the session correctly: a spawn-marker session
        // is not a cmux worker, and the note says which marker applies.
        process.env.PI_AGENT_SPAWNED = "1";
        const s = setup({ hasUI: true });
        const error = await s.run({ command: "printf ok", reason: "the marker route note" }).then(
            () => undefined,
            (e: Error) => e as Error,
        );
        expect(error?.message).toContain('only an entry with "subagents": true covers it');
        expect(error?.message).not.toContain("cmux worker");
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

    it("an unguarded top-level session refuses and points to bash", async () => {
        setUnguarded(true);
        const s = setup({ flags: { "no-sandbox": true } });
        await expect(s.run({ command: "printf ok", reason: "session already unsandboxed" })).rejects.toThrow(/use bash/);
    });

    it("the flag alone does not refuse an agent session: a covering delegation still runs", async () => {
        writeEntry("flag-agent.json", { id: "flag-agent", expires: FAR_FUTURE, exactCommands: ["printf ok"], subagents: true });
        const s = setup({ flags: { "no-sandbox": true }, hasUI: true, prompt: () => `child ${SUBAGENT_TAG} subagent mode.` });
        const result = await s.run({ command: "printf ok", reason: "the delegation route must not be blocked by the flag" });
        expect(result.details.decision).toBe("delegation");
        expect(result.details.delegationId).toBe("flag-agent");
    });

    describe("unsandboxed agent launches", () => {
        // The refusal fires at the top of the decision, on every route: no dialog, no
        // delegation, no skill grant, nothing spawned. The delegation and skill cases use
        // agent programs that cannot launch a real session if the refusal is missing
        // (`node --no-sandbox` errors on the flag; opencode is not installed).
        it("interactive: refuses pi --no-sandbox before the dialog opens", async () => {
            const s = setup({ hasUI: true });
            // "No" keeps the run safe if the refusal is missing: the dialog declines.
            s.ui.select.mockResolvedValue("No");
            const error = await s.run({ command: "pi --no-sandbox", reason: "start an unsandboxed agent" }).then(
                () => {
                    throw new Error("expected a refusal");
                },
                (e: Error) => e,
            );
            expect(s.ui.select, "the refusal must fire before any dialog").not.toHaveBeenCalled();
            expect(error.message).not.toMatch(/declined/);
            expect(readAudit().some((line) => line.phase === "attempt")).toBe(false);
        });

        it.each([
            ["a subagent", { hasUI: true, prompt: () => `child ${SUBAGENT_TAG}` }, false],
            ["a cmux worker", { hasUI: true }, true],
            ["a headless session", { hasUI: false }, false],
        ])("delegation route: a covering entry does not carry an unsandboxed agent launch in %s", async (_name, options, worker) => {
            if (worker) process.env.CMUX_PI_HOOKS_DISABLED = "1";
            writeEntry("unsandboxed.json", { id: "unsandboxed-agent", expires: FAR_FUTURE, subagents: true, exactCommands: ["node --no-sandbox"] });
            const s = setup(options);
            await expect(s.run({ command: "node --no-sandbox", reason: "the delegation route must not carry it" })).rejects.toThrow();
            expect(readAudit().some((line) => line.phase === "attempt")).toBe(false);
        });

        it("skill route: a covering skill grant does not carry an unsandboxed agent launch", async () => {
            // opencode is an agent program from the same set and not installed here: a
            // missing refusal exits 127 instead of launching a real agent.
            const parsed = parsePermissionsText(JSON.stringify({ version: 1, outside: [{ exact: "opencode --dangerously-skip-permissions" }] }), os.homedir());
            if (!parsed.ok) throw new Error(parsed.reason);
            const s = setup({ hasUI: true });
            activateGrant(s.ctx.sessionManager, {
                name: "demo-skill",
                sha256: parsed.sha256,
                entries: expandForSkill(parsed.permissions, "/x", os.homedir()),
                recheck: () => true,
            });
            try {
                await expect(s.run({ command: "opencode --dangerously-skip-permissions", reason: "the skill route must not carry it" })).rejects.toThrow();
                expect(s.ui.select).not.toHaveBeenCalled();
                expect(readAudit().some((line) => line.decision === "skill")).toBe(false);
            } finally {
                clearGrants(s.ctx.sessionManager);
            }
        });

        it("every child it runs carries the spawn marker in its environment", async () => {
            writeEntry("marker.json", { id: "marker-test", expires: FAR_FUTURE, exactCommands: ["env"] });
            const s = setup({ hasUI: false });
            const result = await s.run({ command: "env", reason: "inspect the child environment" });
            expect(textOf(result)).toContain(`${AGENT_SPAWNED_ENV}=1`);
        });
    });

    it("store veto: write and edit on the delegation store, audit file or approval store are blocked with no dialog in UI and no-UI sessions", async () => {
        const targets = [path.join(delDir, "a.json"), auditPath, path.join(approvalsDir, "grant.json")];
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

    it("the agent policy file is vetoed like the store, with no dialog", async () => {
        // The file grants unsandboxed runs: it is the agent's own leash, so the
        // file tools never touch it, whatever a dialog would say — in UI and
        // no-UI sessions alike.
        const policyPath = path.join(base, "policy", "agent-policy.json");
        const savedPolicy = process.env.PI_AGENT_POLICY;
        process.env.PI_AGENT_POLICY = policyPath;
        try {
            for (const hasUI of [true, false]) {
                const pi = createFakePi();
                runOutsideSandboxExtension(asExtensionAPI(pi));
                const ui = createFakeUi();
                const ctx = { cwd: workDir, hasUI, ui, sessionManager: {}, getSystemPrompt: () => "You are the lead session prompt." };
                const call = (toolName: string, input: unknown) =>
                    Promise.all((pi.handlers.get("tool_call") ?? []).map((handler) => handler({ toolName, input }, ctx)));
                for (const toolName of ["write", "edit"]) {
                    const results = await call(toolName, { path: policyPath, content: "x", oldText: "a", newText: "b" });
                    const blocked = results.find((r: any) => r?.block);
                    expect(blocked?.block, `${toolName} on ${policyPath} (hasUI ${hasUI})`).toBe(true);
                    expect(blocked?.reason).toContain("human-owned");
                    expect(blocked?.reason).toContain("NEEDS_HUMAN");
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
        }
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

    it("skipGrants steps aside the skill route: a covered command still shows the dialog", async () => {
        // The skip's own description promises it covers the skill route: a
        // command a loaded skill's permissions would run without a dialog
        // still asks the human.
        const s = setup({ hasUI: true });
        grant(s.ctx.sessionManager);
        s.ui.select.mockResolvedValue("No");
        await expect(
            s.run({ command: "printf skill ok", reason: "the caller skips the standing grants", skipGrants: true }),
        ).rejects.toThrow(/declined/);
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        expect(readAudit().every((line) => line.decision !== "skill")).toBe(true);
        clearGrants(s.ctx.sessionManager);
    });
});

describe("run_outside_sandbox: the human routes", () => {
    // An interactive session has exactly three decisions: refusal, skill and
    // dialog. These tests pin the routes a policy file can still take in a
    // human session, and that the delegation matcher keeps deciding for
    // agent-started sessions.

    const agentTool = { name: "Agent", sourceInfo: { source: "node_modules/@tintinweb/pi-subagents/dist/agent" } };
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const name of ["NONO_CAP_FILE", "CMUX_PI_LEAD", "WB_WORKER"]) {
            savedEnv[name] = process.env[name];
        }
        // The fake session decides the proof, not the test runner's own sandbox
        // and worker markers.
        delete process.env.NONO_CAP_FILE;
        delete process.env.CMUX_PI_LEAD;
        delete process.env.WB_WORKER;
    });

    afterEach(() => {
        for (const [name, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });

    // A session that passes every proof marker: the orchestrator flag, TUI,
    // the pi-subagents Agent tool, a readable untagged prompt, no worker env.
    const proofSession = (options: { flags?: Record<string, boolean | string> } = {}) => {
        const pi = createFakePi(options.flags ? { flags: options.flags } : {});
        runOutsideSandboxExtension(asExtensionAPI(pi));
        const ui: any = createFakeUi();
        const ctx: any = {
            cwd: workDir,
            hasUI: true,
            ui,
            sessionManager: {},
            getSystemPrompt: () => "You are the lead session prompt.",
            mode: "tui",
            model: { provider: "claude-bridge", id: "claude-fable-5-2" },
        };
        (pi as any).getAllTools = () => [agentTool];
        const run = (params: Record<string, unknown>) =>
            (pi.tools.get("run_outside_sandbox") as any).execute("call-1", params, undefined, undefined, ctx);
        return { pi, ui, ctx, run };
    };

    // A policy file with the mandate on by default and one exact command under
    // the session folder's project key.
    const policyWithExact = (commands: Record<string, unknown>, project: Record<string, unknown> = {}): void => {
        writePolicy({
            version: 1,
            defaults: { mandate: {} },
            projects: { [workDir]: { ...project, commands } },
        });
    };

    it("a matching exact command in a flagged proof-passing session takes the dialog", async () => {
        // The orchestrator flag and a passing proof no longer open a route: the
        // dialog is the only way a human session runs a policy command.
        policyWithExact({ exact: ["printf ok"], expires: FAR_FUTURE });
        const s = proofSession({ flags: { orchestrator: true } });
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ command: "printf ok", reason: "a policy exact command" });
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        expect(result.details.decision).toBe("dialog");
        expect(readAudit().every((line) => line.decision !== "mandate" && line.decision !== "policy-command")).toBe(true);
    });

    it("a human session inside the project root takes the dialog for an exact command", async () => {
        policyWithExact({ exact: ["printf ok"], expires: FAR_FUTURE });
        const s = proofSession();
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ command: "printf ok", reason: "inside the project root" });
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        expect(result.details.decision).toBe("dialog");
    });

    it("an agent-started session keeps the delegation matcher for a covering policy entry", async () => {
        // The matcher is unchanged for agent-started sessions: a policy entry
        // with subagents true covers the call, with no dialog.
        policyWithExact({ exact: ["printf ok"], expires: FAR_FUTURE }, { subagents: true });
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        const s = proofSession();
        const result = await s.run({ command: "printf ok", reason: "the worker route" });
        expect(result.details.decision).toBe("delegation");
        expect(result.details.delegationId).toBe(`agent-policy:${fs.realpathSync(workDir)}`);
        expect(s.ui.select).not.toHaveBeenCalled();
    });
});

describe("run_outside_sandbox: agent approvals", () => {
    // A human approval the agent-started session can spend: one run of one exact
    // command in one folder by one worker, before an expiry.

    async function seedApproval(input: { command: string; cwd: string; worker: string; approver?: string; reason?: string }) {
        const granted = approvalsModule.grantApproval({
            command: input.command,
            cwd: input.cwd,
            worker: input.worker,
            approver: input.approver ?? "approver-session-1",
            reason: input.reason ?? "a test grant",
            now: Date.now(),
        });
        expect(granted, "the approval must be granted").not.toHaveProperty("refused");
        return granted as OutsideApproval;
    }

    const storedApprovals = (): string[] => fs.readdirSync(approvalsDir).filter((name) => name.endsWith(".json"));

    const subagentCtx = { hasUI: true, prompt: () => `child ${SUBAGENT_TAG} subagent mode.` };

    it("an in-process subagent runs a command a human approved for it", async () => {
        const command = "printf approved-ok";
        const approval = await seedApproval({ command, cwd: fs.realpathSync(workDir), worker: `pid:${process.pid}` });
        const s = setup(subagentCtx);
        const result = await s.run({ command, reason: "the approved command" });
        expect(textOf(result)).toMatch(/^exit 0\n/);
        expect(textOf(result)).toContain("approved-ok");
        expect(result.details.decision).toBe("agent-approval");
        expect(s.ui.select).not.toHaveBeenCalled();
        // The use line names the approval and its approver; the route differs from a
        // dialog's ("dialog").
        const useLine = readAudit().find((line) => line.phase === "attempt");
        expect(useLine?.decision).toBe("agent-approval");
        expect(useLine?.approvalId).toBe(approval.id);
        expect(useLine?.approver).toBe("approver-session-1");
        expect(useLine?.decision).not.toBe("dialog");
        // Single use: the approval is spent.
        expect(storedApprovals()).toHaveLength(0);
    });

    it("a second identical call refuses: the approval runs once", async () => {
        const command = "printf approved-ok";
        await seedApproval({ command, cwd: fs.realpathSync(workDir), worker: `pid:${process.pid}` });
        const s = setup(subagentCtx);
        await s.run({ command, reason: "the first use runs" });
        await expect(s.run({ command, reason: "the second use refuses" })).rejects.toThrow(/NEEDS_HUMAN/);
    });

    it("a refusal without an approval names the command, the folder and the worker value", async () => {
        const s = setup(subagentCtx);
        const error = await s.run({ command: "printf unapproved", reason: "no approval at all" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        // The refusal carries the exact arguments an approve_outside call needs.
        expect(error.message).toContain("printf unapproved");
        expect(error.message).toContain(fs.realpathSync(workDir));
        expect(error.message).toContain(`pid:${process.pid}`);
        expect(error.message).toMatch(/NEEDS_HUMAN/);
    });

    it("a dry run reports the approval route without consuming it", async () => {
        const command = "printf approved-ok";
        await seedApproval({ command, cwd: fs.realpathSync(workDir), worker: `pid:${process.pid}` });
        const s = setup(subagentCtx);
        const dry = await s.run({ command, reason: "dry run the approval route", dryRun: true });
        expect(dry.details.route).toBe("agent-approval");
        expect(storedApprovals()).toHaveLength(1);
        // The dry run spent nothing: the real call still runs.
        const real = await s.run({ command, reason: "the real call still runs" });
        expect(real.details.decision).toBe("agent-approval");
    });

    it("a human session still gets the dialog: an approval never applies there", async () => {
        const command = "printf approved-ok";
        await seedApproval({ command, cwd: fs.realpathSync(workDir), worker: `pid:${process.pid}` });
        const pi = createFakePi();
        runOutsideSandboxExtension(asExtensionAPI(pi));
        const ui: any = createFakeUi();
        const ctx: any = {
            cwd: workDir,
            hasUI: true,
            ui,
            sessionManager: {},
            getSystemPrompt: () => "You are the lead session prompt.",
            mode: "tui",
            model: { provider: "claude-bridge", id: "claude-fable-5-2" },
        };
        (pi as any).getAllTools = () => [{ name: "Agent", sourceInfo: { source: "node_modules/@tintinweb/pi-subagents/dist/agent" } }];
        ui.select.mockResolvedValue("Allow once");
        const run = (params: Record<string, unknown>) =>
            (pi.tools.get("run_outside_sandbox") as any).execute("call-1", params, undefined, undefined, ctx);
        const result = await run({ command, reason: "the human decides" });
        expect(ui.select).toHaveBeenCalledTimes(1);
        expect(result.details.decision).toBe("dialog");
        // The approval is untouched: the human route never consumes it.
        expect(storedApprovals()).toHaveLength(1);
    });

    it("a cmux worker takes the worker id from cmux identify", async () => {
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        const command = "printf approved-ok";
        await seedApproval({ command, cwd: fs.realpathSync(workDir), worker: "surface:7" });
        const s = setup({ hasUI: true });
        (s.pi as any).exec = async (_command: string, args?: string[]) => {
            if ((args ?? []).includes("identify")) {
                return { stdout: JSON.stringify({ caller: { surface_ref: "surface:7" } }), stderr: "", code: 0, killed: false };
            }
            return { stdout: "", stderr: "", code: 0, killed: false };
        };
        const result = await s.run({ command, reason: "the worker's approval" });
        expect(result.details.decision).toBe("agent-approval");
        expect(textOf(result)).toContain("approved-ok");
        expect(storedApprovals()).toHaveLength(0);
    });

    it("a cmux worker with a failing identify refuses and runs nothing", async () => {
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        const command = "printf approved-ok";
        await seedApproval({ command, cwd: fs.realpathSync(workDir), worker: "surface:7" });
        const s = setup({ hasUI: true });
        (s.pi as any).exec = async () => ({ stdout: "", stderr: "identify failed", code: 1, killed: false });
        await expect(s.run({ command, reason: "no identity, no approval" })).rejects.toThrow(/NEEDS_HUMAN/);
        // The approval stays: without an identity it cannot match.
        expect(storedApprovals()).toHaveLength(1);
    });

    it("the use records carry the approval id, the approver and the worker", async () => {
        const command = "printf approved-ok";
        const approval = await seedApproval({ command, cwd: fs.realpathSync(workDir), worker: `pid:${process.pid}` });
        const s = setup(subagentCtx);
        const result = await s.run({ command, reason: "the approved command" });
        expect(result.details.decision).toBe("agent-approval");
        // The tool result, the session entry and the audit line all carry the
        // approval's fields: no record drops what the others keep.
        expect(result.details.approvalId).toBe(approval.id);
        expect(result.details.approver).toBe("approver-session-1");
        expect(result.details.worker).toBe(`pid:${process.pid}`);
        const useLine = readAudit().find((line) => line.phase === "attempt");
        expect(useLine?.approvalId).toBe(approval.id);
        expect(useLine?.approver).toBe("approver-session-1");
        expect(useLine?.worker).toBe(`pid:${process.pid}`);
        const entry = s.pi.entries.find((e: any) => e.customType === "run-outside-sandbox");
        expect(entry?.data?.approvalId).toBe(approval.id);
        expect(entry?.data?.approver).toBe("approver-session-1");
        expect(entry?.data?.worker).toBe(`pid:${process.pid}`);
    });

    it("a cmux worker pays one cmux identify for the process", async () => {
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        const command = "printf approved-ok";
        await seedApproval({ command, cwd: fs.realpathSync(workDir), worker: "surface:7" });
        await seedApproval({ command, cwd: fs.realpathSync(workDir), worker: "surface:7" });
        const s = setup({ hasUI: true });
        let identifyCalls = 0;
        (s.pi as any).exec = async (_command: string, args?: string[]) => {
            if ((args ?? []).includes("identify")) {
                identifyCalls += 1;
                return { stdout: JSON.stringify({ caller: { surface_ref: "surface:7" } }), stderr: "", code: 0, killed: false };
            }
            return { stdout: "", stderr: "", code: 0, killed: false };
        };
        await s.run({ command, reason: "the first approved call" });
        await s.run({ command, reason: "the second approved call" });
        expect(identifyCalls).toBe(1);
    });

    it("a failed identify is not cached: the next call asks again", async () => {
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
        const command = "printf approved-ok";
        await seedApproval({ command, cwd: fs.realpathSync(workDir), worker: "surface:7" });
        const s = setup({ hasUI: true });
        let identifyCalls = 0;
        (s.pi as any).exec = async (_command: string, args?: string[]) => {
            if ((args ?? []).includes("identify")) {
                identifyCalls += 1;
                return identifyCalls === 1
                    ? { stdout: "", stderr: "identify failed", code: 1, killed: false }
                    : { stdout: JSON.stringify({ caller: { surface_ref: "surface:7" } }), stderr: "", code: 0, killed: false };
            }
            return { stdout: "", stderr: "", code: 0, killed: false };
        };
        await expect(s.run({ command, reason: "the first call fails identify" })).rejects.toThrow(/NEEDS_HUMAN/);
        const result = await s.run({ command, reason: "the second call retries identify" });
        expect(result.details.decision).toBe("agent-approval");
        expect(identifyCalls).toBe(2);
    });
});
