import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import runOutsideSandboxExtension from "../.pi/extensions/run-outside-sandbox.ts";
import * as runOutsideSandbox from "../.pi/extensions/run-outside-sandbox.ts";
import { systemTempRoots } from "../.pi/extensions/lib/extension-helpers.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import { SUBAGENT_TAG } from "../.pi/extensions/lib/sandbox-bash.ts";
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
    for (const name of ["PI_DELEGATIONS_DIR", "PI_RUN_OUTSIDE_AUDIT", "OSR_TEST_API_KEY", "SANDBOX_RUNTIME", "CMUX_PI_HOOKS_DISABLED"]) {
        savedEnv[name] = process.env[name];
    }
    delete process.env.CMUX_PI_HOOKS_DISABLED;
    process.env.PI_DELEGATIONS_DIR = delDir;
    process.env.PI_RUN_OUTSIDE_AUDIT = auditPath;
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

    it("interactive: no answer refuses with NEEDS_HUMAN", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue(undefined);
        await expect(s.run({ command: "printf ok", reason: "nobody answers" })).rejects.toThrow(/NEEDS_HUMAN/);
        await expect(s.run({ command: "printf ok", reason: "nobody answers" })).rejects.toThrow(/no answer/);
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
        const error = await s.run({ command: "printf ok", reason: "audit append fails" }).then(
            () => {
                throw new Error("expected a refusal");
            },
            (e: Error) => e,
        );
        expect(error.message).toMatch(/NEEDS_HUMAN/);
        expect(error.message).not.toContain("ok");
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
        await expect(s.run({ command: "printf skill ok", reason: "run the skill fixture" })).rejects.toThrow(/no delegation covers/);
        expect(readAudit().some((line) => line.decision === "skill")).toBe(false);
        clearGrants(s.ctx.sessionManager);
    });
});
