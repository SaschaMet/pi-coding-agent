import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cmuxOrchestrateExtension from "../.pi/extensions/cmux-orchestrate.ts";
import { createdSurfaces, WAIT_FOR_TIMEOUT_MS } from "../.pi/extensions/cmux-orchestrate.ts";
import * as cmuxOrchestrateExt from "../.pi/extensions/cmux-orchestrate.ts";
import { ALLOW_ONCE, argvFor, bootInputProblem, buildBootLine, classifyScreen, DECLINE, insideCmux, paneTextProblem, screenShowsDialog, SURFACE_REF, textRisk, tokenProblem, WATCH_DEFAULT_MINUTES, WATCH_HINT_LINE, WATCH_IDLE_SECONDS, WATCH_MAX_MINUTES, WATCH_PROBE_SECONDS, WATCH_SLICE_SECONDS, WATCH_TOKEN_MAX_LENGTH, watchWakeTemplate } from "../.pi/extensions/lib/cmux-orchestrate.ts";
import * as cmuxOrchestrateLib from "../.pi/extensions/lib/cmux-orchestrate.ts";
import { AGENT_SPAWNED_ENV, SUBAGENT_TAG } from "../.pi/extensions/lib/subagent-tag.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";
import { policyFixture, type PolicyFixture } from "./helpers/git-worktree-tool.ts";

// The tool under test wraps the cmux CLI in the pi process. pi.exec is scripted per
// test; every refusal must fire before any exec call, and every exec call must
// carry the exact argv the verb contract documents.

const ENV_KEYS = ["CMUX_SURFACE_ID", "CMUX_SOCKET_PATH", "CMUX_WORKSPACE_ID", "CMUX_PI_HOOKS_DISABLED", "CMUX_PI_LEAD", "PI_AGENT_SPAWNED"] as const;
const WORKSPACE = "ws-test-1";

// The pane dialog labels are read from the lib module under test: the position
// assertions follow the constants it exports.

const savedEnv: Record<string, string | undefined> = {};
let tmpDir: string;

beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    savedEnv.PI_MODEL_ROLES_LOCAL = process.env.PI_MODEL_ROLES_LOCAL;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmux-orchestrate-"));
    process.env.CMUX_SURFACE_ID = "caller-surface-id";
    process.env.CMUX_SOCKET_PATH = path.join(tmpDir, "cmux.sock");
    fs.writeFileSync(process.env.CMUX_SOCKET_PATH, "");
    process.env.CMUX_WORKSPACE_ID = WORKSPACE;
    delete process.env.CMUX_PI_HOOKS_DISABLED;
    delete process.env.CMUX_PI_LEAD;
    delete process.env.PI_AGENT_SPAWNED;
    // The in-process role-file check also reads the local layer; the machine's real
    // local roles file must never change what a boot may use.
    process.env.PI_MODEL_ROLES_LOCAL = path.join(tmpDir, "absent.local.json");
});

afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

type ExecCall = { command: string; args: string[] };
type ExecResult = { stdout?: string; stderr?: string; code?: number };

interface Setup {
    // A script may be async: a watchExec entry with afterMs holds the exec on a fake timer.
    exec?: (call: ExecCall) => ExecResult | undefined | Promise<ExecResult | undefined>;
    hasUI?: boolean;
    env?: Record<string, string | undefined>;
    systemPrompt?: string;
    systemPromptFn?: () => unknown;
}

function setup(options: Setup = {}) {
    const pi = createFakePi();
    // The default session is a real human session: a pi-subagents Agent tool in the registry,
    // so the human proof passes and only the env markers (worker, spawn marker) fail it.
    pi.getAllTools = () => [{ name: "Agent", sourceInfo: { path: "/fixtures/node_modules/@tintinweb/pi-subagents/agents/lead.ts" } }];
    const calls: ExecCall[] = [];
    pi.exec = vi.fn(async (command: string, args: string[] = [], _opts?: unknown) => {
        const call = { command, args };
        calls.push(call);
        const scripted = await options.exec?.(call);
        return { stdout: scripted?.stdout ?? "", stderr: scripted?.stderr ?? "", code: scripted?.code ?? 0, killed: false };
    });
    cmuxOrchestrateExtension(asExtensionAPI(pi));
    const ui = createFakeUi();
    // A plain prompt by default: the production subagent check reads getSystemPrompt, and a
    // lead session (no subagent tag) must keep every verb. systemPromptFn overrides it for
    // the fail-closed cases (a prompt that throws or returns a non-string).
    const ctx = {
        cwd: process.cwd(),
        hasUI: options.hasUI ?? true,
        ui,
        mode: "tui",
        getSystemPrompt: options.systemPromptFn ?? (() => options.systemPrompt ?? "lead prompt"),
    };
    for (const [key, value] of Object.entries(options.env ?? {})) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    const run = (params: Record<string, unknown>, signal?: AbortSignal) =>
        (pi.tools.get("cmux_orchestrate") as any).execute("call-1", params, signal, undefined, ctx);
    return { pi, ui, ctx, calls, run };
}

const textOf = (result: any): string => result.content[0].text as string;

/**
 * A pi approval dialog as the screen reader sees it: the frame, the title, the options and the
 * navigation hint. Real dialogs carry that chrome, so a test screen that holds only the wording
 * would no longer read as a dialog (task 376 item 3).
 */
const approvalDialog = (title: string, options: string[] = ["  → Yes", "    No"]): string =>
    ["─".repeat(40), title, ...options, "↑↓ navigate  enter select  esc cancel", "─".repeat(40)].join("\n");

// The fixture a literal-model boot is checked against in-process: the vitest setup
// file's isolated agent dir holds it, so the check never reads the real ~/.pi/agent.
const ROLES_FIXTURE = JSON.stringify({
    roles: {
        lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: ["medium", "high"], alternatives: [{ model: "iqRouter/grunt", thinking: "high" }] },
        review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium", alternatives: [{ model: "iqRouter/grunt", thinking: "high" }] },
        implementation: { description: "Writes the code.", model: "zai/glm-5.3", thinking: "medium", alternatives: [{ model: "claude-bridge/claude-sonnet-5-5" }] },
        research: { description: "Reads and reports.", model: "zai/glm-5.3-flash", thinking: ["low", "medium"], alternatives: [{ model: "claude-bridge/claude-haiku-5-5" }] },
    },
});

function writeRoles(raw: unknown = ROLES_FIXTURE): void {
    const dir = process.env.PI_CODING_AGENT_DIR;
    if (dir === undefined) throw new Error("the vitest setup file must set PI_CODING_AGENT_DIR");
    fs.writeFileSync(path.join(dir, "model-roles.json"), typeof raw === "string" ? raw : JSON.stringify(raw));
}

// pi runs /model as its own command: it drops a :level suffix and opens a fuzzy picker
// for any id that is not an exact match, so no /model form can be a checked model
// switch. The refusal reason points at the one checked way to change a pane's model.
const MODEL_REFUSAL =
    "/model is refused: pi ignores a :level suffix and opens a fuzzy picker for a near match, so no checked model switch exists; close the pane and boot again with modelRole, alternative and thinking";

describe("cmux_orchestrate registration", () => {
    // Anthropic's API rejects a tool whose input_schema is not a plain object at the top
    // (no anyOf/oneOf/allOf there), and the whole request fails, so a union here breaks
    // every Claude session. The strict per-verb union stays the validator in execute.
    it("registers the tool once, sequential, with a flat object schema every provider accepts", () => {
        const pi = createFakePi();
        cmuxOrchestrateExtension(asExtensionAPI(pi));
        cmuxOrchestrateExtension(asExtensionAPI(pi));
        expect(pi.tools.size).toBe(1);
        const tool = pi.tools.get("cmux_orchestrate") as any;
        expect(tool.label).toBe("cmux orchestration (trusted)");
        expect(tool.executionMode).toBe("sequential");
        const schema = tool.parameters;
        expect(schema.type).toBe("object");
        for (const key of ["anyOf", "oneOf", "allOf"]) expect(schema[key]).toBeUndefined();
        expect(schema.additionalProperties).toBe(false);
        expect(schema.required).toEqual(["verb"]);
        const verbs = schema.properties.verb.anyOf.map((member: any) => member.const);
        expect(verbs).toEqual(["ping", "tree", "read-screen", "split", "boot", "send", "send-key", "close", "signal", "wait", "pane", "watch"]);
    });

    it("carries the boot alternative field in the flat schema, bounded to a role's option count", () => {
        const pi = createFakePi();
        cmuxOrchestrateExtension(asExtensionAPI(pi));
        const schema = (pi.tools.get("cmux_orchestrate") as any).parameters;
        expect(schema.properties.alternative).toMatchObject({ type: "integer", minimum: 1, maximum: 9 });
        expect(schema.properties.alternative.description).toContain("modelRole");
        expect(schema.properties.alternative.description).toContain("1-based");
    });

    it("still refuses a field the chosen verb does not take, through the strict per-verb check", async () => {
        const pi = createFakePi();
        cmuxOrchestrateExtension(asExtensionAPI(pi));
        const tool = pi.tools.get("cmux_orchestrate") as any;
        await expect(tool.execute("t1", { verb: "ping", surface: "surface:5" }, undefined, undefined, {})).rejects.toThrow(
            /closed verb contract/,
        );
    });

    it("says in the description that sandboxed bash cannot reach the cmux socket", () => {
        const pi = createFakePi();
        cmuxOrchestrateExtension(asExtensionAPI(pi));
        const tool = pi.tools.get("cmux_orchestrate") as any;
        expect(tool.description).toContain("Sandboxed bash cannot reach the cmux socket");
    });
});

describe("cmux_orchestrate read verbs", () => {
    it("ping runs cmux ping and returns the CLI stdout", async () => {
        const s = setup({ exec: (c) => (c.args[0] === "ping" ? { stdout: "pong" } : undefined) });
        const result = await s.run({ verb: "ping" });
        expect(s.calls).toEqual([{ command: "cmux", args: ["ping"] }]);
        expect(textOf(result)).toContain("pong");
        expect(textOf(result)).toContain("exit 0");
        expect(result.details.argv).toEqual(["ping"]);
    });

    it("tree runs tree --all", async () => {
        const s = setup({ exec: (c) => (c.args[0] === "tree" ? { stdout: "workspace ws-test-1" } : undefined) });
        await s.run({ verb: "tree" });
        expect(s.calls).toEqual([{ command: "cmux", args: ["tree", "--all"] }]);
    });

    it("read-screen targets the surface with the caller workspace", async () => {
        const s = setup({ exec: (c) => (c.args[0] === "read-screen" ? { stdout: "screen text" } : undefined) });
        const result = await s.run({ verb: "read-screen", surface: "surface:3" });
        expect(s.calls).toEqual([{ command: "cmux", args: ["read-screen", "--workspace", WORKSPACE, "--surface", "surface:3"] }]);
        expect(textOf(result)).toContain("screen text");
    });

    it("read-screen passes --lines and --scrollback only when given", async () => {
        const s = setup();
        await s.run({ verb: "read-screen", surface: "surface:3", lines: 200, scrollback: true });
        expect(s.calls[0]?.args).toEqual([
            "read-screen",
            "--workspace",
            WORKSPACE,
            "--surface",
            "surface:3",
            "--scrollback",
            "--lines",
            "200",
        ]);
    });

    it("maps a non-zero CLI exit into the result text, not a refusal", async () => {
        const s = setup({ exec: () => ({ stdout: "", stderr: "not connected", code: 1 }) });
        const result = await s.run({ verb: "ping" });
        expect(textOf(result)).toContain("exit 1");
        expect(textOf(result)).toContain("not connected");
    });
});

describe("cmux_orchestrate refusals (fail closed)", () => {
    it.each([
        ["unknown field", { verb: "ping", extra: 1 }],
        ["unknown verb", { verb: "capabilities" }],
        ["non-integer lines", { verb: "read-screen", surface: "surface:3", lines: 12.5 }],
        ["lines below 1", { verb: "read-screen", surface: "surface:3", lines: 0 }],
        ["lines above 2000", { verb: "read-screen", surface: "surface:3", lines: 2001 }],
        ["lines as text", { verb: "read-screen", surface: "surface:3", lines: "200" }],
        ["surface index", { verb: "read-screen", surface: "3" }],
        ["surface uuid", { verb: "read-screen", surface: "1000150151" }],
        ["surface variable", { verb: "read-screen", surface: "$CMUX_SURFACE_ID" }],
        ["surface missing", { verb: "read-screen" }],
    ])("refuses %s before any pi.exec", async (_label, params) => {
        const s = setup();
        await expect(s.run(params)).rejects.toThrow(/refused/i);
        expect(s.calls).toEqual([]);
    });

    it("refuses every verb when the session is not inside cmux", async () => {
        const s = setup({ env: { CMUX_SURFACE_ID: undefined } });
        await expect(s.run({ verb: "ping" })).rejects.toThrow(/not inside cmux/);
        expect(s.calls).toEqual([]);
    });

    it("refuses when the cmux socket path does not exist", async () => {
        const s = setup({ env: { CMUX_SOCKET_PATH: path.join(tmpDir, "missing.sock") } });
        await expect(s.run({ verb: "ping" })).rejects.toThrow(/not inside cmux/);
        expect(s.calls).toEqual([]);
    });
});

describe("cmux_orchestrate fleet verbs", () => {
    // surface:6 runs zsh (shell), surface:7 runs node (agent) — the pane-kind probe table.
    const TABLE = [
        ["0", "0", "1", "process", "20", "surface:6", "zsh"],
        ["0", "0", "1", "process", "21", "surface:7", "node"],
    ]
        .map((row) => row.join("\t"))
        .join("\n");
    const IDENTIFY = JSON.stringify({ caller: { surface_ref: "surface:9" } });

    function fleetExec(script: { table?: { stdout?: string; code?: number } | Error; identify?: string | Error; modelRole?: string | Error; sendCode?: number } = {}) {
        return (call: ExecCall): ExecResult | undefined => {
            const [verb] = call.args;
            if (call.command.endsWith("model-role")) {
                if (script.modelRole instanceof Error) throw script.modelRole;
                return { stdout: script.modelRole ?? "", code: script.modelRole === undefined ? 1 : 0 };
            }
            if (verb === "top") {
                if (script.table instanceof Error) throw script.table;
                return { stdout: script.table?.stdout ?? TABLE, code: script.table?.code ?? 0 };
            }
            if (verb === "identify") {
                if (script.identify instanceof Error) throw script.identify;
                return { stdout: script.identify ?? IDENTIFY };
            }
            return { stdout: "" };
        };
    }

    it("split emits the exact new-split argv and returns the new surface ref", async () => {
        const s = setup({ exec: (c) => (c.args[0] === "new-split" ? { stdout: '{"surface_ref":"surface:5"}' } : undefined) });
        const result = await s.run({ verb: "split", direction: "right", anchor: "surface:3" });
        expect(s.calls[0]).toEqual({ command: "cmux", args: ["new-split", "--workspace", WORKSPACE, "right", "--surface", "surface:3", "--json"] });
        expect(result.details.surfaceRef).toBe("surface:5");
        expect(textOf(result)).toContain("surface:5");
    });

    it("split without an anchor splits the caller's own pane", async () => {
        const s = setup();
        await s.run({ verb: "split", direction: "down" });
        expect(s.calls[0]?.args).toEqual(["new-split", "--workspace", WORKSPACE, "down", "--json"]);
    });

    it("split names the tree verb when the CLI output carries no surface ref", async () => {
        const s = setup({ exec: () => ({ stdout: "no ref here" }) });
        const result = await s.run({ verb: "split", direction: "right" });
        expect(textOf(result)).toContain("tree");
        expect(result.details.surfaceRef).toBeUndefined();
    });

    it("boot types the validated line into a shell pane and presses Enter", async () => {
        writeRoles();
        const s = setup({ exec: fleetExec() });
        const result = await s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" });
        const sends = s.calls.filter((c) => c.args[0] === "send");
        expect(sends).toHaveLength(1);
        expect(sends[0]?.args).toEqual([
            "send",
            "--workspace",
            WORKSPACE,
            "--surface",
            "surface:6",
            "--",
            "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3 --thinking medium",
        ]);
        const keys = s.calls.filter((c) => c.args[0] === "send-key");
        expect(keys).toEqual([
            { command: "cmux", args: ["send-key", "--workspace", WORKSPACE, "--surface", "surface:6", "--", "enter"] },
        ]);
        expect(textOf(result)).toContain("CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3 --thinking medium");
    });

    it("boot resolves modelRole through model-role --json and uses model plus thinking", async () => {
        writeRoles();
        const s = setup({ exec: fleetExec({ modelRole: JSON.stringify({ model: "zai/glm-5.3", thinking: "medium" }) }) });
        await s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "implementation" });
        const roleCall = s.calls.find((c) => c.command.endsWith("model-role"));
        expect(roleCall?.args).toEqual(["--", "implementation", "--json"]);
        const send = s.calls.find((c) => c.args[0] === "send");
        expect(send?.args.at(-1)).toBe("CMUX_PI_HOOKS_DISABLED=1 CMUX_PI_ROLE=implementation pi --no-session --model zai/glm-5.3 --thinking medium");
    });

    it("boot resolves modelRole with a role only the loaded roles file defines", async () => {
        // The file must name the role: the in-process roleNames check gates the boot line.
        const roles = JSON.parse(ROLES_FIXTURE) as { roles: Record<string, unknown> };
        roles.roles.writer = { description: "Writes prose.", model: "zai/glm-5.3", thinking: "medium", alternatives: [{ model: "claude-bridge/claude-sonnet-5-5" }] };
        writeRoles(roles);
        const s = setup({ exec: fleetExec({ modelRole: JSON.stringify({ model: "zai/glm-5.3", thinking: "medium" }) }) });
        await s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "writer" });
        const roleCall = s.calls.find((c) => c.command.endsWith("model-role"));
        expect(roleCall?.args).toEqual(["--", "writer", "--json"]);
        const send = s.calls.find((c) => c.args[0] === "send");
        expect(send?.args.at(-1)).toBe("CMUX_PI_HOOKS_DISABLED=1 CMUX_PI_ROLE=writer pi --no-session --model zai/glm-5.3 --thinking medium");
    });

    it("boot resolves modelRole with alternative n through model-role --fallback and types the picked level", async () => {
        // lead's alternative 2 is zai/glm-5.3 pinned at high, so the in-process re-check
        // accepts exactly what the scripted model-role prints
        writeRoles(JSON.stringify({
            roles: {
                lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: ["medium", "high"], alternatives: [{ model: "iqRouter/grunt", thinking: "high" }, { model: "zai/glm-5.3", thinking: "high" }] },
                review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium", alternatives: [{ model: "iqRouter/grunt", thinking: "high" }] },
                implementation: { description: "Writes the code.", model: "zai/glm-5.3", thinking: "medium", alternatives: [{ model: "claude-bridge/claude-sonnet-5-5" }] },
                research: { description: "Reads and reports.", model: "zai/glm-5.3-flash", thinking: ["low", "medium"], alternatives: [{ model: "claude-bridge/claude-haiku-5-5" }] },
            },
        }));
        const s = setup({ exec: fleetExec({ modelRole: JSON.stringify({ model: "zai/glm-5.3", thinking: "high", levels: ["high"] }) }) });
        await s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "lead", alternative: 2 });
        const roleCall = s.calls.find((c) => c.command.endsWith("model-role"));
        expect(roleCall?.args).toEqual(["--", "lead", "--fallback", "2", "--json"]);
        const send = s.calls.find((c) => c.args[0] === "send");
        expect(send?.args.at(-1)).toBe("CMUX_PI_HOOKS_DISABLED=1 CMUX_PI_ROLE=lead pi --no-session --model zai/glm-5.3 --thinking high");
    });

    it("boot passes a modelRole thinking level through to model-role and types the resolved level", async () => {
        writeRoles();
        const s = setup({ exec: fleetExec({ modelRole: JSON.stringify({ model: "claude-bridge/claude-opus-5-5", thinking: "high", levels: ["medium", "high"] }) }) });
        await s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "lead", thinking: "high" });
        const roleCall = s.calls.find((c) => c.command.endsWith("model-role"));
        expect(roleCall?.args).toEqual(["--", "lead", "--thinking", "high", "--json"]);
        const send = s.calls.find((c) => c.args[0] === "send");
        expect(send?.args.at(-1)).toBe("CMUX_PI_HOOKS_DISABLED=1 CMUX_PI_ROLE=lead pi --no-session --model claude-bridge/claude-opus-5-5 --thinking high");
    });

    it("boot refuses a level the chosen alternative pins away, typing nothing", async () => {
        const exec = (c: ExecCall): ExecResult | undefined =>
            c.command.endsWith("model-role")
                ? { stdout: "", stderr: "review: thinking medium is not allowed for zai/glm-5.3; allowed: high\n", code: 1 }
                : fleetExec()(c);
        const s = setup({ exec });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "review", alternative: 1, thinking: "medium" })).rejects.toThrow(
            /not allowed/,
        );
        const roleCall = s.calls.find((c) => c.command.endsWith("model-role"));
        expect(roleCall?.args).toEqual(["--", "review", "--fallback", "1", "--thinking", "medium", "--json"]);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("boot refuses an alternative without modelRole, before any exec", async () => {
        const s = setup({ exec: fleetExec({ modelRole: JSON.stringify({ model: "zai/glm-5.3", thinking: "high" }) }) });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", alternative: 1 })).rejects.toThrow(/alternative/);
        expect(s.calls).toEqual([]);
    });

    it("boot refuses a literal model outside the role file, typing nothing", async () => {
        writeRoles();
        const s = setup({ exec: fleetExec() });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-9.9" })).rejects.toThrow(/not in|role file|use one of/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("boot refuses a literal model at a level the role file does not allow", async () => {
        writeRoles();
        const s = setup({ exec: fleetExec() });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "high" })).rejects.toThrow(/not allowed/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("boot checks a claude model as its claude-bridge id from the role file", async () => {
        writeRoles();
        const s = setup({ exec: fleetExec() });
        await s.run({ verb: "boot", surface: "surface:6", agent: "claude", model: "claude-opus-5-5" });
        expect(s.calls.find((c) => c.args[0] === "send")?.args.at(-1)).toBe("claude --permission-mode auto --model claude-opus-5-5");

        const s2 = setup({ exec: fleetExec() });
        await expect(s2.run({ verb: "boot", surface: "surface:6", agent: "claude", model: "claude-fable-5-2" })).rejects.toThrow(
            /not in|role file|use one of/i,
        );
        expect(s2.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("boot refuses every literal model when the role file is broken", async () => {
        writeRoles("{ not json");
        const s = setup({ exec: fleetExec() });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3" })).rejects.toThrow(/model-roles\.json|role file|invalid/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("boot refuses a role no roles file defines, naming it and the known roles", async () => {
        const exec = (c: ExecCall): ExecResult | undefined =>
            c.command.endsWith("model-role")
                ? { stdout: "", stderr: "unknown role prose; available: lead, review, implementation, research\n", code: 2 }
                : fleetExec()(c);
        const s = setup({ exec });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "prose" })).rejects.toThrow(
            /unknown role prose.*available: lead, review, implementation, research/,
        );
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    describe("the role's own prompt file", () => {
        // The prompt file lives under the isolated agent dir's .pi/agents shape: the
        // reader exempts the agent dir from the temp-root rejection, and a fixture
        // anywhere else under a temp root is refused by design.
        const promptFile = (): string => {
            const dir = process.env.PI_CODING_AGENT_DIR;
            if (dir === undefined) throw new Error("the vitest setup file must set PI_CODING_AGENT_DIR");
            return path.join(dir, ".pi", "agents", "r", "SYSTEM.md");
        };

        function writeRolesWithPrompt(file: "valid" | "missing"): void {
            const roles = JSON.parse(ROLES_FIXTURE) as { roles: Record<string, unknown> };
            roles.roles.r = {
                description: "Test role with its own prompt.",
                model: "zai/glm-5.3",
                thinking: "medium",
                alternatives: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" }],
                systemPrompt: promptFile(),
            };
            writeRoles(roles);
            if (file === "valid") {
                fs.mkdirSync(path.dirname(promptFile()), { recursive: true });
                fs.writeFileSync(promptFile(), "ROLE TEXT\n");
                fs.chmodSync(promptFile(), 0o600);
            }
        }

        it("boot refuses a modelRole whose prompt file is missing, before anything is typed", async () => {
            writeRolesWithPrompt("missing");
            const s = setup({ exec: fleetExec({ modelRole: JSON.stringify({ model: "zai/glm-5.3", thinking: "medium" }) }) });

            const error = (await s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "r" }).catch((e: unknown) => e)) as Error;

            expect(error).toBeInstanceOf(Error);
            expect(error.message).toMatch(/refused/);
            expect(error.message).toContain("r");
            expect(error.message).toContain(promptFile());
            expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
        });

        it("boot types the unchanged line when the prompt file is valid", async () => {
            writeRolesWithPrompt("valid");
            const s = setup({ exec: fleetExec({ modelRole: JSON.stringify({ model: "zai/glm-5.3", thinking: "medium" }) }) });

            await s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "r" });

            const send = s.calls.find((c) => c.args[0] === "send");
            expect(send?.args.at(-1)).toBe("CMUX_PI_HOOKS_DISABLED=1 CMUX_PI_ROLE=r pi --no-session --model zai/glm-5.3 --thinking medium");
        });
    });

    it.each([
        ["uppercase", "Writer"],
        ["a space", "a b"],
        ["a leading dash", "-x"],
        ["a leading digit", "1a"],
        ["shell syntax", "a;b"],
        ["a substitution", "$(id)"],
        ["an over-long name", `a${"b".repeat(32)}`],
        ["an empty name", ""],
    ])("boot refuses a modelRole with %s before running model-role", async (_label, role) => {
        const s = setup({ exec: fleetExec({ modelRole: JSON.stringify({ model: "zai/glm-5.3", thinking: "medium" }) }) });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: role })).rejects.toThrow();
        expect(s.calls.filter((c) => c.command.endsWith("model-role"))).toEqual([]);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("boot refuses a double boot: an agent already runs on the surface", async () => {
        const s = setup({ exec: fleetExec() });
        await expect(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3" })).rejects.toThrow(/already runs an agent/);
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });

    it("boot refuses when the pane-kind probe fails", async () => {
        const s = setup({ exec: fleetExec({ table: { stdout: "", code: 1 } }) });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3" })).rejects.toThrow(/pane check failed/);
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });

    it("boot skips the Enter key when the boot line was not delivered", async () => {
        writeRoles();
        const s = setup({ exec: (c) => (c.args[0] === "send" ? { stderr: "dialog open", code: 1 } : fleetExec()(c)) });
        const result = await s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" });
        expect(textOf(result)).toContain("exit 1");
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toEqual([]);
    });

    it("send pastes prose into an agent pane, presses Enter and reports submitted", async () => {
        vi.useFakeTimers();
        // An empty pi input box: the rows between the last two ─ lines are whitespace.
        const emptyBox = ["Working…", "──────────────────── claude-bridge/claude-opus-5-5:medium ─", "", "────────────────────────────", "for hints press ?"].join("\n");
        const s = setup({
            exec: (c) => {
                if (c.args[0] === "top") return { stdout: TABLE };
                if (c.args[0] === "identify") return { stdout: IDENTIFY };
                if (c.args[0] === "read-screen") return { stdout: emptyBox };
                return { stdout: "" };
            },
        });
        const pending = s.run({ verb: "send", surface: "surface:7", text: "build the feature now" });
        await vi.advanceTimersByTimeAsync(700);
        const result = await pending;
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([
            { command: "cmux", args: ["send", "--paste", "--workspace", WORKSPACE, "--surface", "surface:7", "--", "build the feature now"] },
        ]);
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toEqual([
            { command: "cmux", args: ["send-key", "--workspace", WORKSPACE, "--surface", "surface:7", "--", "enter"] },
        ]);
        expect(result.details.status).toBe("submitted");
    });

    it("send refuses before it pastes when the target screen cannot be read, and nothing is typed", async () => {
        // A failed read (a throw or a non-zero exit) reads as no screen at all: the paste
        // and the Enter below would land blind, so send refuses before typing anything.
        const throwing = setup({
            exec: (c) => {
                if (c.args[0] === "top") return { stdout: TABLE };
                if (c.args[0] === "read-screen") throw new Error("cmux socket gone");
                return { stdout: "" };
            },
        });
        await expect(throwing.run({ verb: "send", surface: "surface:7", text: "build the feature now" })).rejects.toThrow(/cannot be read/);
        expect(throwing.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);

        const failed = setup({
            exec: (c) => {
                if (c.args[0] === "top") return { stdout: TABLE };
                if (c.args[0] === "read-screen") return { stdout: "", code: 1 };
                return { stdout: "" };
            },
        });
        await expect(failed.run({ verb: "send", surface: "surface:7", text: "build the feature now" })).rejects.toThrow(/cannot be read/);
        expect(failed.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("send-key presses exactly the allowed keys on a surface this session booted", async () => {
        writeRoles();
        for (const key of ["enter", "escape", "ctrl+c"]) {
            // The booted pane shows a pi input box, so the Enter key has an agent box to land on.
            const s = setup({ exec: (c) => (c.args[0] === "read-screen" ? { stdout: EMPTY_BOX_SCREEN } : fleetExec()(c)) });
            await s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" });
            await s.run({ verb: "send-key", surface: "surface:6", key });
            const keys = s.calls.filter((c) => c.args[0] === "send-key");
            // boot pressed one Enter to submit its own line; the verb adds exactly one more
            expect(keys, key).toHaveLength(2);
            expect(keys[1]?.args, key).toEqual(["send-key", "--workspace", WORKSPACE, "--surface", "surface:6", "--", key]);
        }
    });

    it("close targets a booted surface and forwards force", async () => {
        writeRoles();
        const s = setup({ exec: fleetExec() });
        await s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" });
        await s.run({ verb: "close", surface: "surface:6", force: true });
        expect(s.calls.filter((c) => c.args[0] === "close-surface")).toEqual([
            { command: "cmux", args: ["close-surface", "--workspace", WORKSPACE, "--surface", "surface:6", "--force"] },
        ]);
    });
});

describe("cmux_orchestrate fleet refusals (fail closed)", () => {
    const TABLE = [
        ["0", "0", "1", "process", "20", "surface:6", "zsh"],
        ["0", "0", "1", "process", "21", "surface:7", "node"],
    ]
        .map((row) => row.join("\t"))
        .join("\n");

    it.each([
        ["shell-pane send names the pane kind and the boot verb", { verb: "send", surface: "surface:6", text: "hello" }, /shell|boot/],
        ["!-line text", { verb: "send", surface: "surface:7", text: "prose\n  !rm -rf /" }, /!/],
        ["unknown slash command", { verb: "send", surface: "surface:7", text: "/exit" }, /\//],
        ["control character in text", { verb: "send", surface: "surface:7", text: "has\x07bell" }, /control/],
        ["byte escape in text", { verb: "send", surface: "surface:7", text: "printf \\x41" }, /escape/i],
        ["non-literal surface", { verb: "send", surface: "7", text: "hello" }, /surface:N/],
        ["model with shell metacharacters", { verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3; rm -rf /" }, /model/],
        ["modelRole and model together", { verb: "boot", surface: "surface:6", agent: "pi", model: "a-b", modelRole: "review" }, /exactly one/],
        ["thinking on a claude boot", { verb: "boot", surface: "surface:6", agent: "claude", model: "x", thinking: "medium" }, /pi only/],
        ["empty text", { verb: "send", surface: "surface:7", text: "" }, /refused/i],
    ])("refuses %s before the typing call", async (_label, params, pattern) => {
        const s = setup({ exec: (c) => (c.args[0] === "top" ? { stdout: TABLE } : undefined) });
        await expect(s.run(params as Record<string, unknown>)).rejects.toThrow(pattern as RegExp);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    // AC36: the orchestrator grant command is never typed into a pane; the
    // slash allowlist already refuses it, and the refusal must stay.
    it.each([
        ["/orchestrator", "/orchestrator"],
        ["/orchestrator on", "/orchestrator on"],
    ])("send refuses %s before the typing call", async (_label, text) => {
        const s = setup({ exec: (c) => (c.args[0] === "top" ? { stdout: TABLE } : undefined) });
        await expect(s.run({ verb: "send", surface: "surface:7", text })).rejects.toThrow(/slash/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("send refuses its own pane (prompt-injection loop)", async () => {
        const s = setup({
            exec: (c) => {
                if (c.args[0] === "top") return { stdout: TABLE };
                if (c.args[0] === "identify") return { stdout: JSON.stringify({ caller: { surface_ref: "surface:7" } }) };
                return undefined;
            },
        });
        await expect(s.run({ verb: "send", surface: "surface:7", text: "hello" })).rejects.toThrow(/own pane|own surface/);
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });

    it("send refuses when the pane-kind probe fails", async () => {
        const s = setup({ exec: (c) => (c.args[0] === "top" ? { stdout: "", code: 3 } : undefined) });
        await expect(s.run({ verb: "send", surface: "surface:7", text: "hello" })).rejects.toThrow(/pane check failed/);
    });

    it("send refuses when identify cannot resolve the caller's surface", async () => {
        const s = setup({
            exec: (c) => {
                if (c.args[0] === "top") return { stdout: TABLE };
                if (c.args[0] === "identify") return { stdout: "not json", code: 0 };
                return undefined;
            },
        });
        await expect(s.run({ verb: "send", surface: "surface:7", text: "hello" })).rejects.toThrow(/identify/);
    });

    it("boot refuses a cwd outside the session cwd and the temp dir", async () => {
        const s = setup({ exec: (c) => (c.args[0] === "top" ? { stdout: TABLE } : undefined) });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", cwd: "/Users" })).rejects.toThrow(/cwd/);
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });

    it("boot accepts a cwd inside the temp dir", async () => {
        writeRoles();
        const s = setup({ exec: (c) => (c.args[0] === "top" ? { stdout: TABLE } : undefined) });
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "boot-cwd-"));
        try {
            await s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium", cwd });
            expect(s.calls.find((c) => c.args[0] === "send")?.args.at(-1)).toContain(`cd -P -- '${fs.realpathSync(cwd)}' &&`);
        } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
        }
    });
});

describe("lib/cmux-orchestrate pure logic", () => {
    it("SURFACE_REF accepts literal surface:N refs only", () => {
        expect(SURFACE_REF.test("surface:3")).toBe(true);
        expect(SURFACE_REF.test("surface:0")).toBe(true);
        for (const bad of ["3", "surface:abc", "surface:", "pane:3", "workspace:1", "$CMUX_SURFACE_ID", "surface:3 ", "surface:-1", "1000150151"]) {
            expect(SURFACE_REF.test(bad), bad).toBe(false);
        }
    });

    it("insideCmux needs surface, socket and a live socket file", () => {
        const exists = (p: string) => p === "/live/cmux.sock";
        expect(insideCmux({ CMUX_SURFACE_ID: "s", CMUX_SOCKET_PATH: "/live/cmux.sock" }, exists)).toBe(true);
        expect(insideCmux({ CMUX_SOCKET_PATH: "/live/cmux.sock" }, exists)).toBe(false);
        expect(insideCmux({ CMUX_SURFACE_ID: "s" }, exists)).toBe(false);
        expect(insideCmux({ CMUX_SURFACE_ID: "s", CMUX_SOCKET_PATH: "/dead/cmux.sock" }, exists)).toBe(false);
        expect(insideCmux({ CMUX_SURFACE_ID: "  ", CMUX_SOCKET_PATH: "/live/cmux.sock" }, exists)).toBe(false);
    });

    it("argvFor builds the read-verb argv and refuses unknown verbs", () => {
        const env = { CMUX_WORKSPACE_ID: WORKSPACE };
        expect(argvFor("ping", {}, env)).toEqual({ argv: ["ping"] });
        expect(argvFor("tree", {}, env)).toEqual({ argv: ["tree", "--all"] });
        expect(argvFor("read-screen", { surface: "surface:7" }, env)).toEqual({
            argv: ["read-screen", "--workspace", WORKSPACE, "--surface", "surface:7"],
        });
        expect(argvFor("read-screen", { surface: "surface:7", lines: 40 }, env)).toEqual({
            argv: ["read-screen", "--workspace", WORKSPACE, "--surface", "surface:7", "--lines", "40"],
        });
        expect(argvFor("nope", {}, env)).toMatchObject({ refused: expect.stringMatching(/unknown verb/) });
        expect(argvFor("read-screen", { surface: "3" }, env)).toMatchObject({ refused: expect.any(String) });
    });
});

describe("cmux_orchestrate rendezvous verbs", () => {
    beforeEach(() => {
        // A wait slice spends its full 5 s even when the scripted wait-for returns at
        // once; fake timers keep that virtual instead of sleeping the suite for real.
        vi.useFakeTimers();
    });

    function waitExec(script: { waitCodes?: number[]; screens?: string[]; screen?: string }) {
        let waitIndex = 0;
        let screenIndex = 0;
        return (call: ExecCall): ExecResult | undefined => {
            if (call.args[0] === "wait-for" && call.args[1] !== "-S") {
                const code = script.waitCodes?.[waitIndex++] ?? 1;
                return { code };
            }
            if (call.args[0] === "read-screen") {
                const screen = script.screens ? script.screens[screenIndex++] ?? script.screens.at(-1)! : script.screen ?? "";
                return { stdout: screen };
            }
            return { stdout: "" };
        };
    }

    it("signal runs wait-for -S with the token", async () => {
        const s = setup();
        await s.run({ verb: "signal", token: "csb-done" });
        expect(s.calls).toEqual([{ command: "cmux", args: ["wait-for", "-S", "csb-done"] }]);
    });

    it("signal refuses a token outside [A-Za-z0-9._-]+", async () => {
        for (const token of ["bad token", "a;b", "$(x)", "", "tab\ttok"]) {
            const s = setup();
            await expect(s.run({ verb: "signal", token }), token).rejects.toThrow(/refused/i);
            expect(s.calls).toEqual([]);
        }
    });

    it("wait returns signalled when the token fires on the first slice", async () => {
        const s = setup({ exec: waitExec({ waitCodes: [0], screen: "irrelevant" }) });
        const result = await s.run({ verb: "wait", surface: "surface:6", token: "tok" });
        expect(result.details.status).toBe("signalled");
        expect(textOf(result)).toContain("status: signalled");
        expect(textOf(result)).not.toContain("screen tail");
        const waitCalls = s.calls.filter((c) => c.args[0] === "wait-for");
        expect(waitCalls).toHaveLength(1);
        expect(waitCalls[0]?.args).toEqual(["wait-for", "tok", "--timeout", "5"]);
    });

    it("wait reads the screen between 5-second slices with --lines 40", async () => {
        const s = setup({ exec: waitExec({ waitCodes: [1, 1, 0], screen: "Working…" }) });
        await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok" }));
        const reads = s.calls.filter((c) => c.args[0] === "read-screen");
        // Two reads between the slices, plus one for the signalled target's model line.
        expect(reads).toHaveLength(3);
        for (const read of reads) {
            expect(read.args).toEqual(["read-screen", "--workspace", WORKSPACE, "--surface", "surface:6", "--lines", "40"]);
        }
    });

    it("wait reports an approval prompt with the screen tail", async () => {
        const s = setup({ exec: waitExec({ screen: approvalDialog("Allow write outside current directory?") }) });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok" }));
        expect(outcome.result?.details.status).toBe("prompt");
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toContain("status: prompt");
        expect(text).toContain("Allow write outside current directory?");
    });

    it("wait reports a sandbox stop on NEEDS_HUMAN, NEEDS_DOMAIN, NEEDS_UNSANDBOXED and bash blocked lines", async () => {
        for (const line of [
            "  NEEDS_HUMAN: install or fix nono — probe failed",
            "  NEEDS_DOMAIN: example.com",
            "  NEEDS_UNSANDBOXED: push needs gh",
            "  bash blocked: sandbox unavailable (srt missing)",
            "  bash blocked: nono unavailable (nono not found)",
            "  Refusing to run with the built-in defaults",
        ]) {
            const s = setup({ exec: waitExec({ screen: line }) });
            const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok" }));
            expect(outcome.result?.details.status, line).toBe("sandbox-stop");
            const text = outcome.result ? textOf(outcome.result) : "";
            expect(text, line).toContain("status: sandbox-stop");
        }
    });

    it("item 4: a working pane whose busy line is cut off still reads as work", async () => {
        // A narrow pane hides "Working…"; the token counters in the footer still move, so the
        // screen changes between reads. Without the movement signal this read as idle.
        let read = 0;
        const s = setup({
            exec: (call: ExecCall): ExecResult | undefined => {
                if (call.args[0] === "wait-for") return { code: 1 };
                if (call.args[0] === "read-screen") return { stdout: `> ready\ntokens 1,${204_113 + read++ * 774}` };
                return { stdout: "" };
            },
        });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok", timeoutSeconds: 90 }));
        expect(outcome.result?.details.status).toBe("timeout");
    });

    it("item 4: a screen that stops moving still reports idle", async () => {
        const s = setup({ exec: waitExec({ screen: "> ready" }) });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok", timeoutSeconds: 30 }));
        expect(outcome.result?.details.status).toBe("idle");
    });

    it("wait reports idle after three non-working reads", async () => {
        const s = setup({ exec: waitExec({ screen: "> ready" }) });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok" }));
        expect(outcome.result?.details.status).toBe("idle");
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toContain("status: idle");
        expect(s.calls.filter((c) => c.args[0] === "wait-for")).toHaveLength(3);
    });

    it("wait reports timeout after the full budget of 5-second slices (default 60 = 12 slices)", async () => {
        const s = setup({ exec: waitExec({ screen: "Working…" }) });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok" }));
        expect(outcome.result?.details.status).toBe("timeout");
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toContain("status: timeout");
        expect(s.calls.filter((c) => c.args[0] === "wait-for")).toHaveLength(12);
    });

    it("refuses a budget outside 10, 30, 60 and 90", async () => {
        for (const timeoutSeconds of [601, 0, 12.5, "600", 45, 20, 100]) {
            const s = setup();
            await expect(s.run({ verb: "wait", surface: "surface:6", token: "tok", timeoutSeconds }), String(timeoutSeconds)).rejects.toThrow(
                /refused/i,
            );
            expect(s.calls).toEqual([]);
        }
    });

    it("wait stops between slices when the tool call is aborted", async () => {
        const controller = new AbortController();
        let reads = 0;
        const s = setup({
            exec: (call: ExecCall): ExecResult | undefined => {
                if (call.args[0] === "wait-for") return { code: 1 };
                if (call.args[0] === "read-screen") {
                    reads++;
                    if (reads >= 1) controller.abort();
                    return { stdout: "Working…" };
                }
                return undefined;
            },
        });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok" }, controller.signal));
        expect(outcome.message).toMatch(/abort/i);
        expect(reads).toBe(1);
    });
});

describe("cmux_orchestrate human gate (pane dialog, worker rule)", () => {
    it("pane dialogs once with the approving option first and runs new-pane only on Allow once", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ verb: "pane", command: "tail -f /tmp/log", reason: "watch the build log" });
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        const [message, options, dialogOptions] = s.ui.select.mock.calls[0] as unknown as [string, string[], { timeout?: number }];
        expect(message).toContain("Run this in a new cmux pane, outside the sandbox?");
        expect(message).toContain("tail -f /tmp/log");
        expect(message).toContain("watch the build log");
        expect(options[0]).toBe(ALLOW_ONCE);
        expect(options).toContain(DECLINE);
        expect(dialogOptions?.timeout).toBeUndefined();
        expect(s.calls).toEqual([
            {
                command: "cmux",
                args: ["new-pane", "--workspace", WORKSPACE, "--type", "terminal", "--direction", "right", "--focus", "false", "--command", `export ${AGENT_SPAWNED_ENV}=1; tail -f /tmp/log`],
            },
        ]);
        expect(textOf(result)).toContain("exit 0");
    });

    it("pane forwards the direction and refuses on No", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("No");
        await expect(s.run({ verb: "pane", command: "x", reason: "why not", direction: "down" })).rejects.toThrow(/declined/);
        expect(s.calls).toEqual([]);
    });

    it("pane runs on the first option and refuses on DECLINE", async () => {
        // The first option is the approving one: answering it runs the command.
        const s = setup({ hasUI: true });
        s.ui.select.mockImplementation((async (_message: string, options: string[]) => (options as string[])[0]) as never);
        const result = await s.run({ verb: "pane", command: "tail -f /tmp/log", reason: "watch the build log" });
        expect(textOf(result)).toContain("exit 0");
        expect(s.calls).toHaveLength(1);

        const d = setup({ hasUI: true });
        d.ui.select.mockResolvedValue(DECLINE);
        await expect(d.run({ verb: "pane", command: "x", reason: "why not" })).rejects.toThrow(/declined/);
        expect(d.calls).toEqual([]);
    });

    it("pane refuses with NEEDS_HUMAN when the dialog times out", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue(undefined as never);
        await expect(s.run({ verb: "pane", command: "x", reason: "why not" })).rejects.toThrow(/NEEDS_HUMAN/);
        expect(s.calls).toEqual([]);
    });

    it("pane refuses without a dialog when the session has no UI", async () => {
        const s = setup({ hasUI: false });
        await expect(s.run({ verb: "pane", command: "x", reason: "why not" })).rejects.toThrow(/NEEDS_HUMAN/);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(s.calls).toEqual([]);
    });

    it("pane is refused for a worker without a dialog", async () => {
        const s = setup({ hasUI: true, env: { CMUX_PI_HOOKS_DISABLED: "1" } });
        await expect(s.run({ verb: "pane", command: "x", reason: "why not" })).rejects.toThrow(/SUBAGENT\.md/);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(s.calls).toEqual([]);
    });

    // A lead keeps the spawn verbs, but pane is a dialog: a session that is not the human's
    // own never reaches one. The lead marker and the spawn marker both withhold the dialog.
    it("pane refuses with no dialog in a lead session (worker marker plus lead marker)", async () => {
        const s = setup({ hasUI: true, env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" } });
        s.ui.select.mockResolvedValue("Allow once");
        await expect(s.run({ verb: "pane", command: "x", reason: "why not" })).rejects.toThrow(/refused/);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(s.calls).toEqual([]);
    });

    it("pane refuses with no dialog in a marker session", async () => {
        const s = setup({ hasUI: true, env: { PI_AGENT_SPAWNED: "1" } });
        s.ui.select.mockResolvedValue("Allow once");
        await expect(s.run({ verb: "pane", command: "x", reason: "why not" })).rejects.toThrow(/refused/);
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(s.calls).toEqual([]);
    });

    it("a worker may only ping and signal; every other verb cites the subagent rule", async () => {
        const table = [["0", "0", "1", "process", "20", "surface:6", "node"]].map((row) => row.join("\t")).join("\n");
        const refused: Array<[string, Record<string, unknown>]> = [
            ["tree", { verb: "tree" }],
            ["read-screen", { verb: "read-screen", surface: "surface:6" }],
            ["split", { verb: "split", direction: "right" }],
            ["boot", { verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3" }],
            ["send", { verb: "send", surface: "surface:6", text: "hi" }],
            ["send-key", { verb: "send-key", surface: "surface:6", key: "enter" }],
            ["close", { verb: "close", surface: "surface:6" }],
            ["wait", { verb: "wait", surface: "surface:6", token: "tok" }],
            ["watch", { verb: "watch", targets: [{ surface: "surface:6", token: "tok" }] }],
        ];
        for (const [label, params] of refused) {
            const s = setup({ env: { CMUX_PI_HOOKS_DISABLED: "1" }, exec: (c) => (c.args[0] === "top" ? { stdout: table } : undefined) });
            await expect(s.run(params), label).rejects.toThrow(/SUBAGENT\.md/);
            expect(s.calls, label).toEqual([]);
        }
        const ok = setup({ env: { CMUX_PI_HOOKS_DISABLED: "1" } });
        await ok.run({ verb: "ping" });
        await ok.run({ verb: "signal", token: "csb-done" });
        expect(ok.calls).toEqual([
            { command: "cmux", args: ["ping"] },
            { command: "cmux", args: ["wait-for", "-S", "csb-done"] },
        ]);
    });
});

describe("classifyScreen (ported from wait-or-prompt.sh)", () => {
    // A pi selector: the frame, the title, the options, the hint. The chrome is what makes it a dialog.
    const framed = (title: string, options: string[]): string =>
        ["─".repeat(40), title, ...options, "↑↓ navigate  enter select  esc cancel", "─".repeat(40)].join("\n");

    it("keeps the script's regex order: prompt, then sandbox stop, then busy", () => {
        expect(classifyScreen(framed("Allow x?", ["  → Yes", "    No"]))).toBe("prompt");
        expect(classifyScreen(framed("Do you want to proceed", ["  → Yes", "    No"]))).toBe("prompt");
        expect(classifyScreen(framed("Trust project folder?", ["  → Yes", "    No"]))).toBe("prompt");
        expect(classifyScreen(framed("Run outside the sandbox?", ["  → Allow once", "    No"]))).toBe("prompt");
        expect(classifyScreen("prose\n  NEEDS_HUMAN: fix")).toBe("sandbox-stop");
        expect(classifyScreen("  bash blocked: nono unavailable")).toBe("sandbox-stop");
        expect(classifyScreen("Working…")).toBe("working");
        expect(classifyScreen("Thinking…")).toBe("working");
        expect(classifyScreen("> ready")).toBe("idle");
        expect(classifyScreen("")).toBe("idle");
        // A mid-line NEEDS_HUMAN is prose, not a stop: the anchor matters.
        expect(classifyScreen("the worker may print NEEDS_HUMAN: mid-line")).toBe("idle");
    });

    it("item 3: transcript text quoting the dialog wording is not a prompt", () => {
        // Seen twice as a false prompt: a worker's own output printed "Allow …?".
        expect(classifyScreen("the log says Allow write outside current directory?")).toBe("idle");
        expect(classifyScreen("grep -rn 'Do you want to proceed' docs/\nWorking…")).toBe("working");
        // Wording plus a sandbox stop is the stop, not a prompt: no dialog chrome is on screen.
        expect(classifyScreen("Allow x?\n  NEEDS_HUMAN: fix")).toBe("sandbox-stop");
    });

    it("item 5: a dialog taller than the screen read is still a prompt", () => {
        // The tall dialog scrolled its top rule away, leaving one rule and no frame.
        const tall = ["  → Allow once", "    No", "↑↓ navigate  enter select  esc cancel", "─".repeat(40)].join("\n");
        expect(classifyScreen(tall)).toBe("prompt");
        expect(screenShowsDialog(tall)).toBe(true);
    });
});

describe("cmux_orchestrate lead marker", () => {
    it("a handsoff lead (worker marker plus lead marker) keeps the spawn verbs; a plain worker does not", async () => {
        const lead = setup({ env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" } });
        await lead.run({ verb: "split", direction: "right" });
        expect(lead.calls.some((c) => c.args[0] === "new-split")).toBe(true);
        const worker = setup({ env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "0" } });
        await expect(worker.run({ verb: "split", direction: "right" })).rejects.toThrow(/SUBAGENT\.md/);
        expect(worker.calls).toEqual([]);
    });

    it("boot with lead:true types the lead marker; lead is pi-only", () => {
        expect(buildBootLine({ agent: "pi", model: "zai/glm-5.3", lead: true, cwd: "/tmp/wt" })).toBe(
            'cd -P -- \'/tmp/wt\' && CMUX_PI_HOOKS_DISABLED=1 CMUX_PI_LEAD=1 pi --no-session --model zai/glm-5.3',
        );
        expect(bootInputProblem({ verb: "boot", surface: "surface:2", agent: "claude", model: "m", lead: true }, "/x", "/t")).toMatch(/lead applies to pi only/);
        expect(bootInputProblem({ verb: "boot", surface: "surface:2", agent: "pi", model: "m", lead: true }, "/x", "/t")).toBeUndefined();
    });
});

describe("cmux_orchestrate review fixes", () => {
    const tableShell = [["0", "0", "1", "process", "20", "surface:6", "zsh"]].map((row) => row.join("\t")).join("\n");

    it("boot refuses a cwd with shell syntax (command substitution, quotes, spaces)", () => {
        for (const bad of ["/tmp/$(id)", "/tmp/a`id`", '/tmp/a"b', "/tmp/a b", "/tmp/a;id", "/tmp/a!x"]) {
            expect(bootInputProblem({ verb: "boot", surface: "surface:2", agent: "pi", model: "m", cwd: bad }, "/tmp", "/tmp"), bad).toMatch(/plain path/);
        }
    });

    it("boot compares the real path: a symlink in the temp dir cannot point the worker outside", async () => {
        const s = setup({ exec: (c) => (c.args[0] === "top" ? { stdout: tableShell } : undefined) });
        const link = path.join(tmpDir, "escape-link");
        fs.symlinkSync("/usr", link);
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", cwd: link })).rejects.toThrow(/outside/);
        await expect(
            s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", cwd: `${tmpDir}/../../../usr` }),
        ).rejects.toThrow(/segment/);
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });

    it("send refuses typed escapes for a line break, a tab, or a backslash before a bang", () => {
        for (const bad of ["hi\\n!sh -c x", "hi\\r/quit", "\\t!x", "ok\n\\!x", "ok\n  \\t  !x"]) {
            expect(textRisk(bad), bad).toBeDefined();
        }
        expect(textRisk("plain prose, with a literal backslash-n explanation: use \\n in strings")).toBeUndefined();
    });

    it("only an unmarked orchestrator may boot a lead; a lead or worker may not mint leads", async () => {
        writeRoles();
        const params = { verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium", lead: true };
        for (const env of [{ CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" }, { CMUX_PI_HOOKS_DISABLED: "1" }]) {
            const s = setup({ env, exec: (c) => (c.args[0] === "top" ? { stdout: tableShell } : undefined) });
            await expect(s.run(params)).rejects.toThrow(/lead|SUBAGENT/);
            expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
        }
        const orchestrator = setup({ env: { CMUX_PI_HOOKS_DISABLED: undefined, CMUX_PI_LEAD: undefined }, exec: (c) => (c.args[0] === "top" ? { stdout: tableShell } : undefined) });
        await orchestrator.run(params);
        expect(orchestrator.calls.find((c) => c.args[0] === "send")?.args.at(-1)).toContain("CMUX_PI_LEAD=1");
    });

    it("tokens start with a letter or digit so a token cannot be a wait-for flag", () => {
        for (const bad of ["-S", "--timeout", "-x", "."]) expect(tokenProblem(bad), bad).toBeDefined();
        for (const good of ["csb-done", "a", "9lives", "hc-run.r1_w2"]) expect(tokenProblem(good), good).toBeUndefined();
    });

    it("the pane dialog text carries no control character and stays short", () => {
        expect(paneTextProblem("tail -f x", "watch the log")).toBeUndefined();
        expect(paneTextProblem("tail -f x\nrm -rf ~", "why")).toMatch(/control/);
        expect(paneTextProblem("tail -f x", "a\u001b[2Jb")).toMatch(/control/);
        expect(paneTextProblem("x".repeat(1001), "why")).toMatch(/long/);
        expect(paneTextProblem("x", "y".repeat(201))).toMatch(/long/);
    });

    it("a model-role thinking level outside the allowed list is refused", async () => {
        const s = setup({
            exec: (c) => {
                if (c.args[0] === "top") return { stdout: tableShell };
                if (c.command.endsWith("model-role")) return { stdout: JSON.stringify({ model: "zai/glm-5.3", thinking: "high; id" }) };
                return undefined;
            },
        });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "implementation" })).rejects.toThrow(/thinking/);
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });

    it("pane refuses a command with a control character before any dialog", async () => {
        const s = setup({ hasUI: true });
        await expect(s.run({ verb: "pane", command: "tail x\nrm -rf ~", reason: "why not" })).rejects.toThrow(/control/);
        expect(s.ui.select).not.toHaveBeenCalled();
    });
});

describe("cmux_orchestrate second review fixes", () => {
    it("boot refuses any . or .. segment: the shell resolves .. on the text, the check follows links first", () => {
        for (const bad of ["/tmp/x/../usr", "/tmp/./x", "/tmp/x/.."]) {
            expect(bootInputProblem({ verb: "boot", surface: "surface:2", agent: "pi", model: "m", cwd: bad }, "/tmp", "/tmp"), bad).toMatch(/segment/);
        }
    });

    it("send refuses a bang or slash line behind unicode whitespace, as pi trims it", () => {
        for (const bad of ["\u00a0!x", "\u3000/quit", "\ufeff!x", "ok\n\u2003 !x"]) expect(textRisk(bad), JSON.stringify(bad)).toBeDefined();
    });

    it("a marked session (lead) may boot pi only", async () => {
        writeRoles();
        const table = [["0", "0", "1", "process", "20", "surface:6", "zsh"]].map((row) => row.join("\t")).join("\n");
        const s = setup({
            env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" },
            exec: (c) => (c.args[0] === "new-split" ? { stdout: '{"surface_ref":"surface:6"}' } : c.args[0] === "top" ? { stdout: table } : undefined),
        });
        await s.run({ verb: "split", direction: "right" });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "claude", model: "claude-opus-5-5" })).rejects.toThrow(/pi workers only/);
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
        await s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" });
        expect(s.calls.some((c) => c.args[0] === "send")).toBe(true);
    });

    it("the pane dialog text refuses invisible and direction-changing characters", () => {
        for (const bad of ["tail x\u202ecba", "tail\u200bx", "tail x\u0085rm", "tail x\u2028rm"]) {
            expect(paneTextProblem(bad, "why"), JSON.stringify(bad)).toMatch(/control/);
        }
        expect(paneTextProblem(undefined, "why")).toMatch(/text/);
    });
});

describe("cmux_orchestrate third review fixes", () => {
    const tableShell = [["0", "0", "1", "process", "20", "surface:6", "zsh"]].map((row) => row.join("\t")).join("\n");

    it("types the path that was checked even when the link is swapped during a later await", async () => {
        writeRoles();
        const good = path.join(tmpDir, "good");
        fs.mkdirSync(good);
        const evil = path.join(tmpDir, "$(touch pwned)");
        fs.mkdirSync(evil);
        const link = path.join(tmpDir, "link");
        fs.symlinkSync(good, link);
        const s = setup({
            exec: (c) => {
                if (c.args[0] === "top") return { stdout: tableShell };
                if (c.command.endsWith("model-role")) {
                    fs.rmSync(link);
                    fs.symlinkSync(evil, link);
                    // a pi modelRole boot needs a complete resolution: model plus thinking
                    return { stdout: JSON.stringify({ model: "zai/glm-5.3", thinking: "medium" }) };
                }
                return undefined;
            },
        });
        await s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "implementation", cwd: link });
        const typed = s.calls.find((c) => c.args[0] === "send")?.args.at(-1) as string;
        expect(typed).toContain(`cd -P -- '${fs.realpathSync(good)}' && `);
        expect(typed).not.toContain("$(");
    });

    it("buildBootLine refuses a non-plain cwd and single-quotes the plain one", () => {
        for (const bad of ["/tmp/$(id)", "/tmp/a'b", "/tmp/a b", "relative"]) {
            expect(() => buildBootLine({ agent: "pi", model: "m", cwd: bad }), bad).toThrow(/plain path/);
        }
        expect(buildBootLine({ agent: "pi", model: "m", cwd: "/tmp/wt" })).toBe("cd -P -- '/tmp/wt' && CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model m");
    });

    it("send refuses C1 control characters", () => {
        expect(textRisk("hello\u0085world")).toMatch(/control/);
        expect(textRisk("hello\u009bworld")).toMatch(/control/);
    });
});

describe("cmux_orchestrate fourth review fixes", () => {
    // A literal-model boot and a modelRole re-check read the role file in-process, so the
    // fixture must exist for those cases; a /model line is refused before any file is
    // read, so even a broken file opens no hole.
    const TABLE = [
        ["0", "0", "1", "process", "20", "surface:6", "zsh"],
        ["0", "0", "1", "process", "21", "surface:7", "node"],
    ]
        .map((row) => row.join("\t"))
        .join("\n");
    const IDENTIFY = JSON.stringify({ caller: { surface_ref: "surface:9" } });
    const fleet = (call: ExecCall): ExecResult | undefined => {
        if (call.args[0] === "top") return { stdout: TABLE };
        if (call.args[0] === "identify") return { stdout: IDENTIFY };
        return undefined;
    };

    it("boot refuses a literal pi model without a thinking level, naming the allowed ones", async () => {
        writeRoles();
        const s = setup({ exec: fleet });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3" })).rejects.toThrow(
            /pass thinking.*medium/i,
        );
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("send refuses every /model line, even an id and level the role file allows, typing nothing", async () => {
        writeRoles();
        // every form below is one pi would execute as its own /model command: bare, with
        // an argument, with a :level pi drops, after whitespace pi trims, or as a later
        // line of a longer text
        for (const text of [
            "/model",
            "/model zai/glm-5.3",
            "/model zai/glm-5.3:medium",
            "  /model zai/glm-5.3",
            "\t/model",
            "do the task\n/model zai/glm-5.3:medium",
        ]) {
            const s = setup({ exec: fleet });
            await expect(s.run({ verb: "send", surface: "surface:7", text }), JSON.stringify(text)).rejects.toThrow(MODEL_REFUSAL);
            expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
        }
    });

    it("send refuses bare /model, extra words, an unknown id and a disallowed level, typing nothing", async () => {
        writeRoles();
        for (const text of [
            "/model",
            "/model zai/glm-5.3 extra",
            "/model zai/glm-5.3:medium extra",
            "/model zai/glm-9.9",
            "/model zai/glm-5.3:high",
        ]) {
            const s = setup({ exec: fleet });
            await expect(s.run({ verb: "send", surface: "surface:7", text }), JSON.stringify(text)).rejects.toThrow(/refused/i);
            expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
        }
    });

    it("send refuses every /model line when the role file is broken", async () => {
        writeRoles("{ not json");
        const s = setup({ exec: fleet });
        await expect(s.run({ verb: "send", surface: "surface:7", text: "/model zai/glm-5.3" })).rejects.toThrow(/refused/i);
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });

    it("boot re-checks a model-role resolution against the role file, not just the spelling", async () => {
        writeRoles();
        // a stale model-role script can resolve ids and levels the file no longer allows
        const stale = (resolved: unknown) => (call: ExecCall): ExecResult | undefined => {
            if (call.args[0] === "top") return { stdout: TABLE };
            if (call.command.endsWith("model-role")) return { stdout: JSON.stringify(resolved) };
            return undefined;
        };
        const level = setup({ exec: stale({ model: "zai/glm-5.3", thinking: "high" }) });
        await expect(level.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "implementation" })).rejects.toThrow(/refused/i);
        expect(level.calls.filter((c) => c.args[0] === "send")).toEqual([]);
        const model = setup({ exec: stale({ model: "zai/glm-9.9", thinking: "medium" }) });
        await expect(model.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "implementation" })).rejects.toThrow(/refused/i);
        expect(model.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });

    it("boot refuses a pi modelRole whose model-role output prints no thinking, typing nothing", async () => {
        writeRoles();
        // a resolution with no level would boot the pane at pi's default level, which
        // the role file never checks
        const noLevel = (call: ExecCall): ExecResult | undefined => {
            if (call.args[0] === "top") return { stdout: TABLE };
            if (call.command.endsWith("model-role")) return { stdout: JSON.stringify({ model: "zai/glm-5.3" }) };
            return undefined;
        };
        const s = setup({ exec: noLevel });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "implementation" })).rejects.toThrow(/no thinking/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("boot still boots a claude modelRole whose model-role output prints no thinking", async () => {
        writeRoles();
        // a claude boot line carries no thinking flag, so a level-less resolution is
        // fine there; only pi's line needs the level
        const noLevel = (call: ExecCall): ExecResult | undefined => {
            if (call.args[0] === "top") return { stdout: TABLE };
            if (call.command.endsWith("model-role")) return { stdout: JSON.stringify({ model: "claude-bridge/claude-opus-5-5" }) };
            return undefined;
        };
        const s = setup({ exec: noLevel });
        await s.run({ verb: "boot", surface: "surface:6", agent: "claude", modelRole: "lead" });
        const send = s.calls.find((c) => c.args[0] === "send");
        expect(send?.args.at(-1)).toBe("claude --permission-mode auto --model claude-bridge/claude-opus-5-5");
    });
});

describe("buildBootLine (the only place a boot line exists)", () => {
    it("types the exact validated grammar per agent", () => {
        expect(buildBootLine({ agent: "pi", model: "zai/glm-5.3" })).toBe("CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3");
        expect(buildBootLine({ agent: "pi", model: "zai/glm-5.3", thinking: "medium" })).toBe(
            "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3 --thinking medium",
        );
        expect(buildBootLine({ agent: "pi", model: "zai/glm-5.3", private: true })).toBe(
            "CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3 --private",
        );
        expect(buildBootLine({ agent: "pi", model: "zai/glm-5.3", cwd: "/tmp/wt" })).toBe(
            'cd -P -- \'/tmp/wt\' && CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3',
        );
        expect(buildBootLine({ agent: "claude", model: "claude-bridge/claude-opus-5-5" })).toBe(
            "claude --permission-mode auto --model claude-bridge/claude-opus-5-5",
        );
        expect(buildBootLine({ agent: "codex", model: "" })).toBe("codex");
        expect(buildBootLine({ agent: "gemini", model: "" })).toBe("gemini");
        expect(buildBootLine({ agent: "codex", model: "", cwd: "/tmp/wt" })).toBe('cd -P -- \'/tmp/wt\' && codex');
    });

    it("can never emit a sandbox bypass flag", () => {
        for (const line of [
            buildBootLine({ agent: "pi", model: "zai/glm-5.3" }),
            buildBootLine({ agent: "pi", model: "zai/glm-5.3", thinking: "max", private: true }),
            buildBootLine({ agent: "claude", model: "x" }),
        ]) {
            expect(line).not.toContain("--no-sandbox");
            expect(line).not.toContain("--dangerously-skip-permissions");
            expect(line).not.toContain("bypassPermissions");
        }
    });
});

describe("textRisk (prose rules for the send verb)", () => {
    it("accepts plain prose and safe slash commands", () => {
        expect(textRisk("build the feature now")).toBeUndefined();
        expect(textRisk("line one\nline two")).toBeUndefined();
        expect(textRisk("  /clear")).toBeUndefined();
        // pi runs /model only when a line starts with it; mid-prose it is just words
        expect(textRisk("try /model mid-prose")).toBeUndefined();
        expect(textRisk("/skill:tdd")).toBeUndefined();
        expect(textRisk("/compact extra args")).toBeUndefined();
    });

    it("refuses shell escapes, unknown slash commands, control characters and byte escapes", () => {
        expect(textRisk("!rm -rf /")).toMatch(/!/);
        expect(textRisk("prose\n  !escape")).toMatch(/!/);
        expect(textRisk("/exit")).toMatch(/\//);
        expect(textRisk("/skill-import --reaudit x")).toMatch(/\//);
        expect(textRisk("has\x07bell")).toMatch(/control/);
        expect(textRisk("printf \\x41")).toMatch(/escape/i);
        expect(textRisk("printf \\101")).toMatch(/escape/i);
    });

    it("refuses every /model line with the boot-again reason", () => {
        expect(textRisk("/model")).toBe(MODEL_REFUSAL);
        expect(textRisk("/model zai/glm-5.3")).toBe(MODEL_REFUSAL);
        expect(textRisk("/model zai/glm-5.3:medium")).toBe(MODEL_REFUSAL);
        expect(textRisk("  /model")).toBe(MODEL_REFUSAL);
        expect(textRisk("\\t/model")).toBe(MODEL_REFUSAL);
        expect(textRisk("prose\n  /model zai/glm-5.3")).toBe(MODEL_REFUSAL);
    });
});

// The open-worker registry is a global shared by every fake session in this file: one
// test's boot must not feed the next test's ambiguous rule, and fake timers must not
// leak past the test that enabled them.
const OPEN_WORKERS = Symbol.for("pi.extensions.cmux-orchestrate.open-workers");
const CREATED_SURFACES = Symbol.for("pi.extensions.cmux-orchestrate.created-surfaces");
const SURFACE_CLOCKS = Symbol.for("pi.extensions.cmux-orchestrate.surface-clocks");
const registryOf = globalThis as unknown as Record<symbol, unknown>;

afterEach(() => {
    delete registryOf[OPEN_WORKERS];
    delete registryOf[CREATED_SURFACES];
    // A leaked clock would tag a later test's send text and break its box fixtures.
    delete registryOf[SURFACE_CLOCKS];
    vi.useRealTimers();
});

const openWorkers = (): Map<string, { agent: string }> | undefined => {
    const value = registryOf[OPEN_WORKERS];
    return value instanceof Map ? (value as Map<string, { agent: string }>) : undefined;
};

/** Awaits a tool call while virtual time runs: the send verify loop pauses before every screen read, and no test may wait a real 700 ms per read. */
async function runWithTimers<T = any>(pending: Promise<T>, ms = 120_000): Promise<{ result?: T; message?: string }> {
    const settled = pending.then(
        (result) => ({ result }),
        (error: unknown) => ({ message: error instanceof Error ? error.message : String(error) }),
    );
    await vi.advanceTimersByTimeAsync(ms);
    return await settled;
}

// surface:6 runs zsh (shell), surface:7 runs node (agent). In the shared table PID 21
// is listed under surface:7 and surface:8, so both surfaces read ambiguous: two panes
// claim the same tty and the probe cannot tell which one runs the agent.
const KINDS_TABLE = [
    ["0", "0", "1", "process", "20", "surface:6", "zsh"],
    ["0", "0", "1", "process", "21", "surface:7", "node"],
]
    .map((row) => row.join("\t"))
    .join("\n");
const BOOT_SHELL_TABLE = [
    ["0", "0", "1", "process", "20", "surface:6", "zsh"],
    ["0", "0", "1", "process", "22", "surface:7", "zsh"],
]
    .map((row) => row.join("\t"))
    .join("\n");
const SHARED_TABLE = [
    ["0", "0", "1", "process", "20", "surface:6", "zsh"],
    ["0", "0", "1", "process", "21", "surface:7", "node"],
    ["0", "0", "1", "process", "21", "surface:8", "node"],
]
    .map((row) => row.join("\t"))
    .join("\n");
const IDENTIFY = JSON.stringify({ caller: { surface_ref: "surface:9" } });

// A pi screen: the input box is the rows between the last two lines starting with ─
// (the upper one ends with the model id); an empty box is whitespace only.
const BOX_TOP = "───────────────────── claude-bridge/claude-opus-5-5:medium ─";
const BOX_BOTTOM = "─────────────────────────────────────";
const EMPTY_BOX_SCREEN = ["Working…", BOX_TOP, "", BOX_BOTTOM, "for hints press ?"].join("\n");
const HOLDS_BOX_SCREEN = ["Working…", BOX_TOP, "> build the feature now", BOX_BOTTOM, "for hints press ?"].join("\n");
const ONE_RULE_LINE_SCREEN = ["Working…", BOX_TOP, "for hints press ?"].join("\n");
const NO_BOX_SCREEN = "codex pane\nno box rules here";
const CLAUDE_EMPTY_BOX = ["╭──────────────────────────────╮", "│ >                            │", "╰──────────────────────────────╯"].join("\n");
const CLAUDE_HOLDS_BOX = ["╭──────────────────────────────╮", "│ > build the feature now      │", "╰──────────────────────────────╯"].join("\n");

// inputBoxState is reached through the namespace import for the same reason as
// probeWithRetry below: a static named import of a missing export would stop this
// whole file from loading, and every existing test with it.
const inputBoxStateOf = (): ((screen: string, text: string) => string) => {
    const fn = (cmuxOrchestrateLib as { inputBoxState?: unknown }).inputBoxState;
    if (typeof fn !== "function") throw new Error("lib/cmux-orchestrate.ts does not export inputBoxState yet");
    return fn as (screen: string, text: string) => string;
};

interface SendScript {
    tables?: string[];
    screens?: string[];
    pasteCode?: number;
    modelRole?: string;
}

/** Scripts one agent pane end to end: probe, identify, paste, Enter and verify reads. */
function sendExec(script: SendScript = {}) {
    let topIndex = 0;
    let readIndex = 0;
    return (call: ExecCall): ExecResult | undefined => {
        const [verb] = call.args;
        if (call.command.endsWith("model-role")) {
            if (script.modelRole === undefined) return { stdout: "", code: 1 };
            return { stdout: script.modelRole, code: 0 };
        }
        if (verb === "top") return { stdout: script.tables?.[topIndex++] ?? script.tables?.at(-1) ?? KINDS_TABLE };
        if (verb === "identify") return { stdout: IDENTIFY };
        if (verb === "send") return { code: script.pasteCode ?? 0 };
        if (verb === "read-screen") return { stdout: script.screens?.[readIndex++] ?? script.screens?.at(-1) ?? EMPTY_BOX_SCREEN };
        return { stdout: "" };
    };
}

describe("cmux_orchestrate open-worker registry", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    it("a delivered boot registers the surface it booted", async () => {
        writeRoles();
        const s = setup({ exec: sendExec() });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        expect(openWorkers()?.get("surface:6")).toMatchObject({ agent: "pi" });
    });

    it("close with exit 0 removes the entry", async () => {
        writeRoles();
        const s = setup({ exec: sendExec() });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        expect(openWorkers()?.get("surface:6")).toMatchObject({ agent: "pi" });
        await runWithTimers(s.run({ verb: "close", surface: "surface:6" }));
        expect(openWorkers()?.has("surface:6")).toBe(false);
    });

    it("a probe table without the ref prunes the entry", async () => {
        writeRoles();
        const pruned = [["0", "0", "1", "process", "21", "surface:7", "node"]].map((row) => row.join("\t")).join("\n");
        const s = setup({ exec: sendExec({ tables: [KINDS_TABLE, pruned] }) });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        expect(openWorkers()?.get("surface:6")).toMatchObject({ agent: "pi" });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:6", text: "hi" }));
        expect(outcome.message).toMatch(/refused/i);
        expect(openWorkers()?.has("surface:6")).toBe(false);
    });
});

describe("cmux_orchestrate send-key and close go only to a booted surface", () => {
    // A lead shares the orchestrator's workspace and may use every verb, so the booted
    // registry is the line between them: an Enter on a pane this session did not boot
    // could answer that pane's approval dialog, and close tears down a pane the session
    // never owned. Every refusal must fire before any key reaches a pane.

    const bootOn = (s: ReturnType<typeof setup>, surface: string) =>
        s.run({ verb: "boot", surface, agent: "pi", model: "zai/glm-5.3", thinking: "medium" });

    it("a lead is refused send-key on a surface it did not boot, and no key is pressed", async () => {
        const s = setup({ env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" } });
        await expect(s.run({ verb: "send-key", surface: "surface:9", key: "enter" })).rejects.toThrow(/a surface this session booted/);
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toEqual([]);
    });

    it("a lead is refused close on a surface it did not boot, and no surface is closed", async () => {
        const s = setup({ env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" } });
        await expect(s.run({ verb: "close", surface: "surface:9" })).rejects.toThrow(/a surface this session booted/);
        expect(s.calls.filter((c) => c.args[0] === "close-surface")).toEqual([]);
    });

    it("a session without the worker marker is refused the same way for both verbs", async () => {
        const s = setup();
        await expect(s.run({ verb: "send-key", surface: "surface:5", key: "ctrl+c" })).rejects.toThrow(/a surface this session booted/);
        await expect(s.run({ verb: "close", surface: "surface:5" })).rejects.toThrow(/a surface this session booted/);
        expect(s.calls.filter((c) => c.args[0] === "send-key" || c.args[0] === "close-surface")).toEqual([]);
    });

    it("a ref spelled differently from the booted one is not the booted surface", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ tables: [BOOT_SHELL_TABLE] }) });
        await bootOn(s, "surface:7");
        expect(openWorkers()?.get("surface:7")).toMatchObject({ agent: "pi" });
        await expect(s.run({ verb: "send-key", surface: "surface:07", key: "enter" })).rejects.toThrow(/a surface this session booted/);
        expect(s.calls.filter((c) => c.args.includes("surface:07"))).toEqual([]);
        // the exact booted spelling still works
        await s.run({ verb: "send-key", surface: "surface:7", key: "enter" });
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toHaveLength(2);
        expect(s.calls.at(-1)?.args).toEqual(["send-key", "--workspace", WORKSPACE, "--surface", "surface:7", "--", "enter"]);
    });

    it("after close removed a booted surface, send-key on it is refused again", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ tables: [BOOT_SHELL_TABLE] }) });
        await bootOn(s, "surface:7");
        await s.run({ verb: "close", surface: "surface:7" });
        expect(openWorkers()?.has("surface:7")).toBe(false);
        const keys = s.calls.filter((c) => c.args[0] === "send-key").length;
        await expect(s.run({ verb: "send-key", surface: "surface:7", key: "enter" })).rejects.toThrow(/a surface this session booted/);
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toHaveLength(keys);
    });

    it("a second session is refused a surface only the first session booted", async () => {
        writeRoles();
        const first = setup({ exec: sendExec({ tables: [BOOT_SHELL_TABLE] }) });
        await bootOn(first, "surface:7");
        expect(openWorkers()?.get("surface:7")).toMatchObject({ agent: "pi" });
        // a second session is a second pi process: its registries hold nothing the first saved
        delete registryOf[OPEN_WORKERS];
        delete registryOf[CREATED_SURFACES];
        const second = setup({ exec: sendExec({ tables: [BOOT_SHELL_TABLE] }) });
        await expect(second.run({ verb: "send-key", surface: "surface:7", key: "enter" })).rejects.toThrow(/a surface this session booted/);
        await expect(second.run({ verb: "close", surface: "surface:7" })).rejects.toThrow(/a surface this session booted/);
        expect(second.calls.filter((c) => c.args[0] === "send-key" || c.args[0] === "close-surface")).toEqual([]);
    });
});

describe("cmux_orchestrate send-key enter only on an agent input box", () => {
    // Enter answers a dialog. Only a human answers dialogs, so the key tool reads the target
    // screen first and refuses Enter unless it shows an agent input box and no dialog. Other
    // keys keep their reach: no screen requirement.

    /** An owned surface via the pane verb: the dialog is allowed once, the pane opens. */
    async function ownedPane(script: (call: ExecCall) => ExecResult | undefined) {
        const s = setup({
            hasUI: true,
            exec: (c) => (c.args[0] === "new-pane" ? { stdout: '{"surface_ref":"surface:8"}' } : script(c)),
        });
        s.ui.select.mockResolvedValue("Allow once");
        await s.run({ verb: "pane", command: "tail -f /tmp/log", reason: "watch the build log" });
        return s;
    }

    const keysSent = (s: ReturnType<typeof setup>): string[][] =>
        s.calls.filter((c) => c.args[0] === "send-key").map((c) => c.args);

    it("send-key enter is refused on an owned surface whose screen shows a dialog, and no key is sent", async () => {
        const s = await ownedPane((c) =>
            c.args[0] === "read-screen" ? { stdout: approvalDialog("Allow write outside current directory?") } : undefined,
        );
        await expect(s.run({ verb: "send-key", surface: "surface:8", key: "enter" })).rejects.toThrow(/refused/);
        expect(keysSent(s)).toEqual([]);
    });

    it("send-key enter is refused when the screen cannot be read, and no key is sent", async () => {
        const throwing = await ownedPane((c) => {
            if (c.args[0] === "read-screen") throw new Error("cmux socket gone");
            return undefined;
        });
        await expect(throwing.run({ verb: "send-key", surface: "surface:8", key: "enter" })).rejects.toThrow(/refused/);
        expect(keysSent(throwing)).toEqual([]);

        const failed = await ownedPane((c) => (c.args[0] === "read-screen" ? { stdout: "", code: 1 } : undefined));
        await expect(failed.run({ verb: "send-key", surface: "surface:8", key: "enter" })).rejects.toThrow(/refused/);
        expect(keysSent(failed)).toEqual([]);
    });

    it("send-key enter is refused on an owned surface whose screen shows no agent input box", async () => {
        const s = await ownedPane((c) => (c.args[0] === "read-screen" ? { stdout: NO_BOX_SCREEN } : undefined));
        await expect(s.run({ verb: "send-key", surface: "surface:8", key: "enter" })).rejects.toThrow(/refused/);
        expect(keysSent(s)).toEqual([]);
    });

    it("send-key enter goes through on an owned surface with an agent input box and no dialog", async () => {
        const s = await ownedPane((c) => (c.args[0] === "read-screen" ? { stdout: EMPTY_BOX_SCREEN } : undefined));
        await s.run({ verb: "send-key", surface: "surface:8", key: "enter" });
        expect(keysSent(s)).toEqual([
            ["send-key", "--workspace", WORKSPACE, "--surface", "surface:8", "--", "enter"],
        ]);
    });

    it("send-key ctrl+c and escape on an owned surface keep their behaviour: no screen requirement", async () => {
        const s = await ownedPane((c) =>
            c.args[0] === "read-screen" ? { stdout: approvalDialog("Allow write outside current directory?") } : undefined,
        );
        await s.run({ verb: "send-key", surface: "surface:8", key: "ctrl+c" });
        await s.run({ verb: "send-key", surface: "surface:8", key: "escape" });
        expect(keysSent(s)).toEqual([
            ["send-key", "--workspace", WORKSPACE, "--surface", "surface:8", "--", "ctrl+c"],
            ["send-key", "--workspace", WORKSPACE, "--surface", "surface:8", "--", "escape"],
        ]);
    });

    it("boot refuses before it types anything when the target screen shows a dialog", async () => {
        const s = setup({
            exec: (c) => {
                if (c.args[0] === "top") return { stdout: BOOT_SHELL_TABLE };
                if (c.args[0] === "read-screen") return { stdout: approvalDialog("Allow write outside current directory?") };
                return { stdout: "" };
            },
        });
        await expect(
            s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }),
        ).rejects.toThrow(/refused/);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("boot refuses before it types anything when the target screen cannot be read", async () => {
        // Boot presses its own Enter after the line: a screen that cannot be read (a throw
        // or a non-zero exit) is no screen, and the Enter would land blind.
        const s = setup({
            exec: (c) => {
                if (c.args[0] === "top") return { stdout: BOOT_SHELL_TABLE };
                if (c.args[0] === "read-screen") return { stdout: "", code: 1 };
                return { stdout: "" };
            },
        });
        await expect(
            s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }),
        ).rejects.toThrow(/cannot be read/);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });
});

describe("cmux_orchestrate a lead's send goes only to a surface this session owns", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    // A lead shares the orchestrator's workspace: prose pasted into the orchestrator's
    // own pane reads there as a human turn, so a marker session may type only to a
    // surface it booted or created itself. An unmarked session keeps today's send.

    it("a lead is refused send to an agent pane it did not boot, and nothing is typed", async () => {
        const s = setup({ env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" }, exec: sendExec() });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello from the lead" }));
        expect(outcome.message ?? "").toMatch(/a surface this session booted/);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("a lead's send to a surface it split and booted works as today", async () => {
        writeRoles();
        const base = sendExec({ tables: [BOOT_SHELL_TABLE, KINDS_TABLE] });
        const s = setup({
            env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" },
            exec: (c) => (c.args[0] === "new-split" ? { stdout: '{"surface_ref":"surface:7"}' } : base(c)),
        });
        await runWithTimers(s.run({ verb: "split", direction: "right" }));
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        expect(openWorkers()?.get("surface:7")).toMatchObject({ agent: "pi" });
        // The time tag is incidental to this test's subject (the lead's send reach): the
        // clock is dropped so the send text stays the fixture text. AC24 covers the tag.
        surfaceClocksOf().delete("surface:7");
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "build the feature now" }));
        expect(outcome.result?.details.status).toBe("submitted");
        expect(s.calls.filter((c) => c.args[1] === "--paste")).toEqual([
            { command: "cmux", args: ["send", "--paste", "--workspace", WORKSPACE, "--surface", "surface:7", "--", "build the feature now"] },
        ]);
    });
});

describe("cmux_orchestrate pane refuses an unsandboxed agent launch and marks what it runs", () => {
    // The pane verb is the one shell-command route into a new pane: a command that starts
    // an agent without its sandbox is refused before the dialog, and every command that
    // runs carries the spawn marker so a pi started there fails the human proof.
    it.each([
        "pi --no-sandbox",
        "claude --dangerously-skip-permissions",
        `echo ${AGENT_SPAWNED_ENV}`,
    ])("pane refuses %s before any dialog", async (command) => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        await expect(s.run({ verb: "pane", command, reason: "an unsandboxed agent launch" })).rejects.toThrow();
        expect(s.ui.select).not.toHaveBeenCalled();
        expect(s.calls).toEqual([]);
    });

    it("an allowed command reaches cmux with the spawn marker exported first", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        await s.run({ verb: "pane", command: "tail -f /tmp/log", reason: "watch the build log" });
        const newPane = s.calls.find((c) => c.args[0] === "new-pane");
        expect(newPane?.args).toContain(`export ${AGENT_SPAWNED_ENV}=1; tail -f /tmp/log`);
    });
});

describe("cmux_orchestrate a marker session (PI_AGENT_SPAWNED=1) is agent-started", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    // A session carrying the spawn marker fails the human proof like a cmux worker: its
    // send and send-key reach only the surfaces it created or booted itself.
    it("send is refused to a surface the session did not create, and nothing is typed", async () => {
        const s = setup({ env: { PI_AGENT_SPAWNED: "1" }, exec: sendExec() });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello from a spawned session" }));
        expect(outcome.message ?? "").toMatch(/a surface this session booted/);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("send-key is refused on a surface the session did not boot", async () => {
        const s = setup({ env: { PI_AGENT_SPAWNED: "1" } });
        await expect(s.run({ verb: "send-key", surface: "surface:9", key: "enter" })).rejects.toThrow(/a surface this session booted/);
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toEqual([]);
    });
});

describe("cmux_orchestrate surfaces this session split or opened count as owned", () => {
    // A split surface whose boot failed, and a terminal pane the pane verb opened, are
    // this session's own leftovers: closing them must not be refused for never having
    // booted. They count as owned for close and send-key without entering the
    // open-worker registry, whose size the sleep guard reads as running agents.

    it("close on a surface this session split runs close-surface without a boot", async () => {
        const s = setup({
            exec: (c) => (c.args[0] === "new-split" ? { stdout: '{"surface_ref":"surface:5"}' } : { stdout: "" }),
        });
        await s.run({ verb: "split", direction: "right" });
        await s.run({ verb: "close", surface: "surface:5" });
        // AC25: close forces by default on a surface this session owns, split included.
        expect(s.calls.filter((c) => c.args[0] === "close-surface")).toEqual([
            { command: "cmux", args: ["close-surface", "--workspace", WORKSPACE, "--surface", "surface:5", "--force"] },
        ]);
        // the first close removed the surface from the created set, so a second close is refused
        await expect(s.run({ verb: "close", surface: "surface:5" })).rejects.toThrow(/a surface this session booted/);
    });

    it("a pane this session opened with the pane verb is owned: send-key and close work", async () => {
        const s = setup({
            hasUI: true,
            // The opened pane shows a pi input box, so the Enter key has an agent box to land on.
            exec: (c) =>
                c.args[0] === "new-pane"
                    ? { stdout: '{"surface_ref":"surface:8"}' }
                    : c.args[0] === "read-screen"
                      ? { stdout: EMPTY_BOX_SCREEN }
                      : { stdout: "" },
        });
        s.ui.select.mockResolvedValue("Allow once");
        await s.run({ verb: "pane", command: "tail -f /tmp/log", reason: "watch the build log" });
        await s.run({ verb: "send-key", surface: "surface:8", key: "enter" });
        await s.run({ verb: "close", surface: "surface:8" });
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toEqual([
            { command: "cmux", args: ["send-key", "--workspace", WORKSPACE, "--surface", "surface:8", "--", "enter"] },
        ]);
        expect(s.calls.filter((c) => c.args[0] === "close-surface")).toHaveLength(1);
    });

    it("a split surface does not enter the open-worker registry", async () => {
        const s = setup({
            exec: (c) => (c.args[0] === "new-split" ? { stdout: '{"surface_ref":"surface:5"}' } : { stdout: "" }),
        });
        await s.run({ verb: "split", direction: "right" });
        expect(openWorkers()?.size ?? 0).toBe(0);
    });
});

describe("cmux_orchestrate a failed create owns nothing, and a lead boots only its own split", () => {
    // surfaceRefFromOutput falls back to the first surface:N anywhere in the output, so a
    // failed split that echoes the anchor ref would hand the caller the anchor's pane; and
    // a lead may type a boot line into any shell pane it did not split, feeding a prompt
    // that reads stdin. Both fail closed: register only a successful create, and gate a
    // marked session's boot on the created set.

    it("a failed split owns nothing: its echoed anchor ref gains no key or close", async () => {
        const s = setup({
            exec: (c) => (c.args[0] === "new-split" ? { stdout: "error: cannot split surface:9", code: 1 } : { stdout: "" }),
        });
        await s.run({ verb: "split", direction: "right", anchor: "surface:9" });
        await expect(s.run({ verb: "send-key", surface: "surface:9", key: "enter" })).rejects.toThrow(/a surface this session booted/);
        await expect(s.run({ verb: "close", surface: "surface:9" })).rejects.toThrow(/a surface this session booted/);
        expect(s.calls.filter((c) => c.args[0] === "send-key" || c.args[0] === "close-surface")).toEqual([]);
        expect(createdSurfaces().size).toBe(0);
    });

    it("a failed pane open owns nothing: its echoed ref cannot be closed", async () => {
        const s = setup({
            hasUI: true,
            exec: (c) => (c.args[0] === "new-pane" ? { stdout: "could not create surface:8", code: 1 } : { stdout: "" }),
        });
        s.ui.select.mockResolvedValue("Allow once");
        await s.run({ verb: "pane", command: "tail -f /tmp/log", reason: "watch the build log" });
        await expect(s.run({ verb: "close", surface: "surface:8" })).rejects.toThrow(/a surface this session booted/);
        expect(s.calls.filter((c) => c.args[0] === "close-surface")).toEqual([]);
    });

    it("a lead boots only onto its own split; the split surface then boots", async () => {
        writeRoles();
        const table = [
            ["0", "0", "1", "process", "20", "surface:6", "zsh"],
            ["0", "0", "1", "process", "21", "surface:11", "zsh"],
        ]
            .map((row) => row.join("\t"))
            .join("\n");
        const s = setup({
            env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" },
            exec: (c) => {
                if (c.args[0] === "new-split") return { stdout: '{"surface_ref":"surface:11"}' };
                if (c.args[0] === "top") return { stdout: table };
                return { stdout: "" };
            },
        });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" })).rejects.toThrow(
            /a surface this session created/,
        );
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
        await s.run({ verb: "split", direction: "right" });
        await s.run({ verb: "boot", surface: "surface:11", agent: "pi", model: "zai/glm-5.3", thinking: "medium" });
        expect(openWorkers()?.get("surface:11")).toMatchObject({ agent: "pi" });
        expect(s.calls.some((c) => c.args[0] === "send")).toBe(true);
    });
});

describe("cmux_orchestrate send to an ambiguous pane", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    it("delivers when this session booted it and its screen shows a pi input box", async () => {
        writeRoles();
        let topCalls = 0;
        let readCalls = 0;
        const s = setup({
            exec: (call) => {
                if (call.args[0] === "top") return { stdout: ++topCalls === 1 ? BOOT_SHELL_TABLE : SHARED_TABLE };
                if (call.args[0] === "identify") return { stdout: IDENTIFY };
                if (call.args[0] === "read-screen") {
                    // 1: the boot screen check sees an empty box; 2: the pre-paste dialog/box
                    // check sees an empty box; 3: after the paste the box holds the text (the
                    // Enter is allowed); 4: after the Enter it is empty again.
                    readCalls++;
                    const screen = readCalls === 3 ? HOLDS_BOX_SCREEN : EMPTY_BOX_SCREEN;
                    return { stdout: screen };
                }
                return { code: 0 };
            },
        });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        expect(openWorkers()?.get("surface:7")).toMatchObject({ agent: "pi" });
        // The time tag is incidental to this test's subject (the ambiguous-pane rule): the
        // clock is dropped so the send text stays the fixture text. AC24 covers the tag.
        surfaceClocksOf().delete("surface:7");
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "build the feature now" }));
        expect(outcome.result?.details.status).toBe("submitted");
        expect(s.calls.filter((c) => c.args[1] === "--paste")).toEqual([
            { command: "cmux", args: ["send", "--paste", "--workspace", WORKSPACE, "--surface", "surface:7", "--", "build the feature now"] },
        ]);
    });

    it("refuses a pane this session did not boot, naming the shared tty and the split-again workaround", async () => {
        const s = setup({ exec: sendExec({ tables: [SHARED_TABLE] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello" }));
        expect(outcome.message).toMatch(/shared|same terminal|tty/i);
        expect(outcome.message).toMatch(/split again/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("refuses a booted pane whose screen shows no agent input box", async () => {
        writeRoles();
        let topCalls = 0;
        const s = setup({
            exec: (call) => {
                if (call.args[0] === "top") return { stdout: ++topCalls === 1 ? BOOT_SHELL_TABLE : SHARED_TABLE };
                if (call.args[0] === "identify") return { stdout: IDENTIFY };
                if (call.args[0] === "read-screen") return { stdout: NO_BOX_SCREEN };
                return { code: 0 };
            },
        });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello" }));
        expect(outcome.message).toMatch(/split again/i);
        expect(s.calls.filter((c) => c.args[1] === "--paste")).toEqual([]);
    });

    it("refuses a booted pane whose screen read fails", async () => {
        writeRoles();
        let topCalls = 0;
        const s = setup({
            exec: (call) => {
                if (call.args[0] === "top") return { stdout: ++topCalls === 1 ? BOOT_SHELL_TABLE : SHARED_TABLE };
                if (call.args[0] === "identify") return { stdout: IDENTIFY };
                if (call.args[0] === "read-screen") throw new Error("read-screen failed");
                return { code: 0 };
            },
        });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello" }));
        expect(outcome.message).toMatch(/split again/i);
        expect(s.calls.filter((c) => c.args[1] === "--paste")).toEqual([]);
    });

    // After pi exits, its last frame stays on screen: an empty box between two ─ rules
    // with the shell prompt below. A paste then lands on the shell prompt, not in the
    // box, and an Enter would run the text in zsh.
    const EXITED_PI_SCREEN = ["──── claude-bridge/claude-opus-5-5:medium ─", "", "────────────────────────────────────", "%"].join("\n");
    const EXITED_PI_PASTED = ["──── claude-bridge/claude-opus-5-5:medium ─", "", "────────────────────────────────────", "% hello worker, run the task"].join("\n");

    it("presses no Enter when the pasted text lands outside the box: not-delivered (L3)", async () => {
        writeRoles();
        let topCalls = 0;
        let readCalls = 0;
        const s = setup({
            exec: (call) => {
                if (call.args[0] === "top") return { stdout: ++topCalls === 1 ? BOOT_SHELL_TABLE : SHARED_TABLE };
                if (call.args[0] === "identify") return { stdout: IDENTIFY };
                if (call.args[0] === "read-screen") return { stdout: ++readCalls === 1 ? EXITED_PI_SCREEN : EXITED_PI_PASTED };
                return { code: 0 };
            },
        });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello worker, run the task" }));
        // The paste itself succeeded, so only the after-paste screen read can tell the
        // text never reached the agent's box — and withhold the Enter.
        expect(outcome.result?.details.status).toBe("not-delivered");
        const pasteIndex = s.calls.findIndex((c) => c.args[1] === "--paste");
        expect(pasteIndex).toBeGreaterThanOrEqual(0);
        expect(s.calls.slice(pasteIndex + 1).filter((c) => c.args[0] === "send-key")).toEqual([]);
    });

    it("still refuses a shell pane with today's message", async () => {
        const s = setup({ exec: sendExec({ tables: [KINDS_TABLE] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:6", text: "hello" }));
        expect(outcome.message).toMatch(/plain shell, not an agent/);
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });

    it("refuses a boot to an ambiguous pane", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ tables: [SHARED_TABLE] }) });
        const outcome = await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        expect(outcome.message).toMatch(/split again/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });
});

describe("cmux_orchestrate send to an ambiguous pane: box state and post-paste reads (N4)", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    it("refuses a pre-paste box that already holds text: nothing is pasted (N4)", async () => {
        writeRoles();
        let topCalls = 0;
        const s = setup({
            exec: (call) => {
                if (call.args[0] === "top") return { stdout: ++topCalls === 1 ? BOOT_SHELL_TABLE : SHARED_TABLE };
                if (call.args[0] === "identify") return { stdout: IDENTIFY };
                // The box already holds the text a previous not-delivered attempt left in
                // it; a retry that pasted again and pressed Enter would deliver it twice.
                if (call.args[0] === "read-screen") return { stdout: HOLDS_BOX_SCREEN };
                return { code: 0 };
            },
        });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        // The time tag is incidental to this test's subject (the box-state rule): the clock
        // is dropped so the send text stays the fixture text. AC24 covers the tag.
        surfaceClocksOf().delete("surface:7");
        const callsBeforeSend = s.calls.length;
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "build the feature now" }));
        expect(outcome.message ?? "").toMatch(/already holds text/);
        expect(s.calls.slice(callsBeforeSend).filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("pauses and retries the post-paste read: empty then holds-text → submitted, one paste, one Enter (N4)", async () => {
        writeRoles();
        let topCalls = 0;
        let readCalls = 0;
        const s = setup({
            exec: (call) => {
                if (call.args[0] === "top") return { stdout: ++topCalls === 1 ? BOOT_SHELL_TABLE : SHARED_TABLE };
                if (call.args[0] === "identify") return { stdout: IDENTIFY };
                if (call.args[0] === "read-screen") {
                    readCalls++;
                    // 1: the boot screen check sees an empty box; 2: the pre-paste box is
                    // empty; 3: the paste has not redrawn yet (pi redraws asynchronously);
                    // 4: the box holds the pasted text; 5: after the Enter it is empty again.
                    const screen = readCalls === 4 ? HOLDS_BOX_SCREEN : EMPTY_BOX_SCREEN;
                    return { stdout: screen };
                }
                return { code: 0 };
            },
        });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        // The time tag is incidental to this test's subject (the post-paste retry rule): the
        // clock is dropped so the send text stays the fixture text. AC24 covers the tag.
        surfaceClocksOf().delete("surface:7");
        const pending = s.run({ verb: "send", surface: "surface:7", text: "build the feature now" });
        // The post-paste read waits out the same pause the verify loop uses: an unpause
        // read races pi's redraw, reports the box empty, and the text is never submitted.
        await vi.advanceTimersByTimeAsync(0);
        expect(readCalls).toBe(2);
        const outcome = await runWithTimers(pending);
        expect(outcome.result?.details.status).toBe("submitted");
        expect(s.calls.filter((c) => c.args[1] === "--paste")).toHaveLength(1);
        const pasteIndex = s.calls.findIndex((c) => c.args[1] === "--paste");
        expect(s.calls.slice(pasteIndex + 1).filter((c) => c.args[0] === "send-key")).toHaveLength(1);
        expect(readCalls).toBe(5);
    });

    it("three empty post-paste reads → not-delivered, no Enter, and the text may sit unsent (N4)", async () => {
        writeRoles();
        let topCalls = 0;
        let readCalls = 0;
        const s = setup({
            exec: (call) => {
                if (call.args[0] === "top") return { stdout: ++topCalls === 1 ? BOOT_SHELL_TABLE : SHARED_TABLE };
                if (call.args[0] === "identify") return { stdout: IDENTIFY };
                if (call.args[0] === "read-screen") {
                    readCalls++;
                    return { stdout: EMPTY_BOX_SCREEN };
                }
                return { code: 0 };
            },
        });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "build the feature now" }));
        expect(outcome.result?.details.status).toBe("not-delivered");
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toMatch(/may sit in the box unsent/);
        expect(text).toMatch(/read the screen before sending again/);
        const pasteIndex = s.calls.findIndex((c) => c.args[1] === "--paste");
        expect(pasteIndex).toBeGreaterThanOrEqual(0);
        expect(s.calls.slice(pasteIndex + 1).filter((c) => c.args[0] === "send-key")).toEqual([]);
        // One boot read, one pre-paste read plus the three paused post-paste reads: the retry budget.
        expect(readCalls).toBe(5);
    });
});

describe("cmux_orchestrate send submit-and-verify", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    it("pastes once, presses Enter once and reports submitted on an empty box", async () => {
        const s = setup({ exec: sendExec({ screens: [EMPTY_BOX_SCREEN] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "build the feature now" }));
        expect(outcome.result?.details.status).toBe("submitted");
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toContain("submitted");
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([
            { command: "cmux", args: ["send", "--paste", "--workspace", WORKSPACE, "--surface", "surface:7", "--", "build the feature now"] },
        ]);
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toEqual([
            { command: "cmux", args: ["send-key", "--workspace", WORKSPACE, "--surface", "surface:7", "--", "enter"] },
        ]);
        // Two reads: the dialog check before the paste, then the verify read.
        expect(s.calls.filter((c) => c.args[0] === "read-screen")).toHaveLength(2);
    });

    it("presses exactly one more Enter and reports unsent while the box keeps the text; never pastes twice", async () => {
        const s = setup({ exec: sendExec({ screens: [HOLDS_BOX_SCREEN] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "build the feature now" }));
        expect(outcome.result?.details.status).toBe("unsent");
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toContain("unsent");
        expect(text).toContain("build the feature now");
        expect(s.calls.filter((c) => c.args[0] === "send")).toHaveLength(1);
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toHaveLength(2);
        expect(s.calls.filter((c) => c.args[0] === "read-screen").length).toBeGreaterThanOrEqual(3);
    });

    it("reports unverified and presses no second Enter on an unknown screen layout", async () => {
        const s = setup({ exec: sendExec({ screens: [NO_BOX_SCREEN] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "build the feature now" }));
        expect(outcome.result?.details.status).toBe("unverified");
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toContain("unverified");
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toHaveLength(1);
    });

    it("presses no Enter at all when the paste itself fails", async () => {
        const s = setup({ exec: sendExec({ pasteCode: 1 }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "build the feature now" }));
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toMatch(/not delivered/i);
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toEqual([]);
    });

    it("presses the one extra Enter for a wrapped long line still in the box (M4, AC9)", async () => {
        const wrapped = ["Working…", BOX_TOP, "> Read the whole task", "  file and carry it out", BOX_BOTTOM, "for hints press ?"].join("\n");
        const s = setup({ exec: sendExec({ screens: [wrapped] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "Read the whole task file and carry it out" }));
        expect(outcome.result?.details.status).toBe("unsent");
        expect(s.calls.filter((c) => c.args[0] === "send")).toHaveLength(1);
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toHaveLength(2);
    });

    it("presses the one extra Enter for a box that holds only a paste marker (M4, AC9)", async () => {
        const marker = ["Working…", BOX_TOP, "> [paste #1 +12 lines]", BOX_BOTTOM, "for hints press ?"].join("\n");
        const s = setup({ exec: sendExec({ screens: [marker] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "a twelve-line task message" }));
        expect(outcome.result?.details.status).toBe("unsent");
        expect(s.calls.filter((c) => c.args[0] === "send")).toHaveLength(1);
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toHaveLength(2);
    });
});

describe("inputBoxState (send verification)", () => {
    it("reads the pi box between the last two ─ lines", () => {
        const state = inputBoxStateOf();
        expect(state(EMPTY_BOX_SCREEN, "build the feature now")).toBe("empty");
        expect(state(HOLDS_BOX_SCREEN, "build the feature now")).toBe("holds-text");
    });

    it("reads a claude box from ╭/╰ and the > row", () => {
        const state = inputBoxStateOf();
        expect(state(CLAUDE_EMPTY_BOX, "build the feature now")).toBe("empty");
        expect(state(CLAUDE_HOLDS_BOX, "build the feature now")).toBe("holds-text");
    });

    it("returns unknown when no box is recognisable", () => {
        const state = inputBoxStateOf();
        expect(state(NO_BOX_SCREEN, "build the feature now")).toBe("unknown");
        expect(state(ONE_RULE_LINE_SCREEN, "build the feature now")).toBe("unknown");
        expect(state("", "build the feature now")).toBe("unknown");
    });

    it("matches a long line the box wrapped over two rows, after collapsing whitespace (M4)", () => {
        const state = inputBoxStateOf();
        // The editor wraps a long row; the joined rows hold a \n where the text had a space.
        const wrapped = ["Working…", BOX_TOP, "> Read the whole task", "  file and carry it out", BOX_BOTTOM, "for hints press ?"].join("\n");
        expect(state(wrapped, "Read the whole task file and carry it out")).toBe("holds-text");
    });

    it("matches the paste marker the pi editor leaves for a large paste (M4)", () => {
        const state = inputBoxStateOf();
        // pi-tui replaces a paste of more than 10 lines or 1000 characters with a marker.
        const linesMarker = ["Working…", BOX_TOP, "> [paste #1 +12 lines]", BOX_BOTTOM, "for hints press ?"].join("\n");
        const charsMarker = ["Working…", BOX_TOP, "> [paste #2 1500 chars]", BOX_BOTTOM, "for hints press ?"].join("\n");
        expect(state(linesMarker, "a twelve-line task message")).toBe("holds-text");
        expect(state(charsMarker, "a 1500-character task message")).toBe("holds-text");
    });

    it("reads the last ╭/╰ box on screen, not a welcome banner above it (L5)", () => {
        const state = inputBoxStateOf();
        const banner = ["╭──────────────────────────────╮", "│ ✻ Welcome to Claude Code      │", "╰──────────────────────────────╯"].join("\n");
        expect(state(`${banner}\n\n${CLAUDE_HOLDS_BOX}`, "build the feature now")).toBe("holds-text");
        expect(state(`${banner}\n\n${CLAUDE_EMPTY_BOX}`, "build the feature now")).toBe("empty");
    });
});

describe("cmux_orchestrate probe retry in the tool", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    it("a first failing cmux top is retried and the verb still succeeds", async () => {
        let topCalls = 0;
        const s = setup({
            exec: (call) => {
                if (call.args[0] === "top") {
                    topCalls++;
                    if (topCalls === 1) throw new Error("attempt one: not connected");
                    return { stdout: KINDS_TABLE };
                }
                if (call.args[0] === "identify") return { stdout: IDENTIFY };
                if (call.args[0] === "read-screen") return { stdout: EMPTY_BOX_SCREEN };
                return { code: 0 };
            },
        });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "build the feature now" }));
        expect(outcome.result?.details.status).toBe("submitted");
        expect(topCalls).toBe(2);
    });

    it("three failures refuse with the attempt count", async () => {
        let topCalls = 0;
        const s = setup({
            exec: (call) => {
                if (call.args[0] === "top") {
                    topCalls++;
                    return { stdout: "", stderr: "not connected", code: 1 };
                }
                return { code: 0 };
            },
        });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello" }));
        expect(outcome.message).toMatch(/after 3 attempts/);
        expect(topCalls).toBe(3);
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });
});

describe("cmux_orchestrate wait (10/30/60/90 s, 1-8 targets)", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    /** Scripts wait-for per token and read-screen per target surface; both default to "still busy". */
    function multiWaitExec(script: { codes?: Record<string, number[]>; screens?: Record<string, string[]> } = {}) {
        const slices: Record<string, number> = {};
        const reads: Record<string, number> = {};
        return (call: ExecCall): ExecResult | undefined => {
            const [verb] = call.args;
            if (verb === "wait-for" && call.args[1] !== "-S") {
                const token = call.args[1];
                const slice = (slices[token] = (slices[token] ?? 0) + 1);
                return { code: script.codes?.[token]?.[slice - 1] ?? script.codes?.[token]?.at(-1) ?? 1 };
            }
            if (verb === "read-screen") {
                const surface = call.args[call.args.indexOf("--surface") + 1] ?? "";
                const read = (reads[surface] = (reads[surface] ?? 0) + 1);
                return { stdout: script.screens?.[surface]?.[read - 1] ?? script.screens?.[surface]?.at(-1) ?? "Working…" };
            }
            if (verb === "top") return { stdout: KINDS_TABLE };
            return { stdout: "" };
        };
    }

    it("accepts 10, 30, 60 and 90 s and slices wait-for at 5 s", async () => {
        for (const [timeoutSeconds, slices] of [[10, 2], [30, 6], [60, 12], [90, 18]] as Array<[number, number]>) {
            const s = setup({ exec: multiWaitExec() });
            const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok", timeoutSeconds }));
            expect(outcome.result?.details.status, `${timeoutSeconds} s`).toBe("timeout");
            expect(s.calls.filter((c) => c.args[0] === "wait-for").map((c) => c.args.at(-1)), `${timeoutSeconds} s`).toEqual(
                Array.from({ length: slices }, () => "5"),
            );
        }
    });

    it("refuses 45 and 600 through the closed verb contract", async () => {
        for (const timeoutSeconds of [45, 600, 100]) {
            const s = setup({ exec: multiWaitExec() });
            const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok", timeoutSeconds }));
            expect(outcome.message, `${timeoutSeconds} s`).toMatch(/refused/i);
            expect(s.calls).toEqual([]);
        }
    });

    it("defaults to a 60 s budget", async () => {
        const s = setup({ exec: multiWaitExec() });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok" }));
        expect(outcome.result?.details.status).toBe("timeout");
        expect(s.calls.filter((c) => c.args[0] === "wait-for")).toHaveLength(12);
    });

    it("reports idle after three non-working reads inside a 30 s budget", async () => {
        const s = setup({ exec: multiWaitExec({ screens: { "surface:6": ["> ready"] } }) });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok", timeoutSeconds: 30 }));
        expect(outcome.result?.details.status).toBe("idle");
        expect(s.calls.filter((c) => c.args[0] === "wait-for").map((c) => c.args.at(-1))).toEqual(["5", "5", "5"]);
    });

    it("accepts 1 to 8 targets; the timeout names every one", async () => {
        for (const size of [1, 2, 3, 4, 5, 6, 7, 8]) {
            const targets = Array.from({ length: size }, (_, index) => ({ surface: `surface:${6 + index}`, token: `tok-${index}` }));
            const s = setup({ exec: multiWaitExec() });
            const outcome = await runWithTimers(s.run({ verb: "wait", targets, timeoutSeconds: 30 }));
            expect(outcome.result?.details.status, `${size} targets`).toBe("timeout");
            expect(s.calls.filter((c) => c.args[0] === "wait-for"), `${size} targets`).toHaveLength(6 * size);
            const text = outcome.result ? textOf(outcome.result) : "";
            for (const target of targets) expect(text, `${size} targets`).toContain(target.surface);
        }
    });

    it("refuses zero and nine targets", async () => {
        for (const size of [0, 9]) {
            const targets = Array.from({ length: size }, (_, index) => ({ surface: `surface:${6 + index}`, token: `tok-${index}` }));
            const s = setup({ exec: multiWaitExec() });
            const outcome = await runWithTimers(s.run({ verb: "wait", targets }));
            expect(outcome.message, `${size} targets`).toMatch(/refused/i);
            expect(s.calls).toEqual([]);
        }
    });

    it("refuses targets together with the single surface and token form", async () => {
        const s = setup({ exec: multiWaitExec() });
        const outcome = await runWithTimers(
            s.run({ verb: "wait", surface: "surface:6", token: "tok", targets: [{ surface: "surface:7", token: "tok-b" }] }),
        );
        expect(outcome.message).toMatch(/refused/i);
        expect(s.calls).toEqual([]);
    });

    it("the first event wins: a signal for the second target while the first still waits", async () => {
        const s = setup({
            exec: multiWaitExec({ codes: { "tok-a": [1], "tok-b": [0] } }),
        });
        const outcome = await runWithTimers(
            s.run({
                verb: "wait",
                targets: [
                    { surface: "surface:6", token: "tok-a" },
                    { surface: "surface:7", token: "tok-b" },
                ],
            }),
        );
        expect(outcome.result?.details.status).toBe("signalled");
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toContain("surface:7");
        expect(text).toContain("tok-b");
        expect(text).toContain("surface:6");
    });

    it("reports every target that signalled in the same slice, one line each, all in details (M2)", async () => {
        const s = setup({ exec: multiWaitExec({ codes: { "tok-a": [0], "tok-b": [0] } }) });
        const outcome = await runWithTimers(
            s.run({
                verb: "wait",
                targets: [
                    { surface: "surface:6", token: "tok-a" },
                    { surface: "surface:7", token: "tok-b" },
                ],
            }),
        );
        expect(outcome.result?.details.status).toBe("signalled");
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toContain("status: signalled");
        // A token signalled in this slice is consumed: a signalled target listed like a
        // still-waiting one would lose its done signal for good, so each gets its own line.
        expect(text).toContain("target: surface:6 tok-a signalled");
        expect(text).toContain("target: surface:7 tok-b signalled");
        // Details carries both signalled targets, not only the first the loop found.
        const details = JSON.stringify(outcome.result?.details ?? {});
        expect(details).toContain("surface:6");
        expect(details).toContain("tok-a");
        expect(details).toContain("surface:7");
        expect(details).toContain("tok-b");
    });

    it("spends the slice when every wait-for fails instantly: idle reads stay seconds apart, no hot loop (L2)", async () => {
        // Date is faked together with the timers, so Date.now() inside the exec script
        // is the virtual time the read happened at.
        const readTimes: number[] = [];
        const s = setup({
            exec: (call: ExecCall): ExecResult | undefined => {
                if (call.args[0] === "wait-for") return { code: 1 };
                if (call.args[0] === "read-screen") {
                    readTimes.push(Date.now());
                    return { stdout: "> ready" };
                }
                return { stdout: "" };
            },
        });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok", timeoutSeconds: 30 }));
        expect(outcome.result?.details.status).toBe("idle");
        expect(readTimes).toHaveLength(3);
        // 4000 rather than 5000: the slice's remainder may shrink by the measured elapsed.
        const gaps = readTimes.slice(1).map((time, index) => time - readTimes[index]);
        for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(4000);
    });

    it("a prompt on a second target names that target", async () => {
        const s = setup({
            exec: multiWaitExec({
                screens: {
                    "surface:6": ["Working…"],
                    "surface:7": [approvalDialog("Allow write outside current directory?")],
                },
            }),
        });
        const outcome = await runWithTimers(
            s.run({
                verb: "wait",
                targets: [
                    { surface: "surface:6", token: "tok-a" },
                    { surface: "surface:7", token: "tok-b" },
                ],
            }),
        );
        expect(outcome.result?.details.status).toBe("prompt");
        const text = outcome.result ? textOf(outcome.result) : "";
        expect(text).toContain("surface:7");
        expect(text).toContain("tok-b");
        expect(text).toContain("Allow write outside current directory?");
    });
});

describe("cmux_orchestrate watch", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    // Two slices plus one probe interval, all from the module's constants: a timer that fired
    // inside that window would have sent its wake-up message.
    const pastAnyTimer = async (): Promise<void> => {
        await vi.advanceTimersByTimeAsync(
            (2 * WATCH_SLICE_SECONDS + WATCH_PROBE_SECONDS) * 1000,
        );
    };

    // wait-for per token by slice (exit codes, "throw" for a loop error, { afterMs, code } to
    // hold the exec on a fake timer so a test can keep a slice in flight, or { afterMs, throw: true }
    // to hold it and then throw), read-screen per surface by read, top by call. The last entry
    // repeats. reset() zeroes the counters so the watch's registration read is read index 0 (boot
    // reads the screen once first).
    function watchExec(
        script: {
            codes?: Record<string, Array<number | "throw" | { afterMs: number; code: number } | { afterMs: number; throw: true }>>;
            screens?: Record<string, string[]>;
            tables?: Array<string | { code: number }>;
        } = {},
    ) {
        const slices: Record<string, number> = {};
        const reads: Record<string, number> = {};
        let topIndex = 0;
        return Object.assign(async (call: ExecCall): Promise<ExecResult | undefined> => {
            const [verb] = call.args;
            if (verb === "wait-for" && call.args[1] !== "-S") {
                const token = call.args[1];
                const slice = (slices[token] = (slices[token] ?? 0) + 1);
                const entry = script.codes?.[token]?.[slice - 1] ?? script.codes?.[token]?.at(-1) ?? 1;
                if (entry === "throw") throw new Error("scripted wait-for failure");
                if (typeof entry === "object") {
                    await new Promise<void>((resolve) => { setTimeout(resolve, entry.afterMs); });
                    if ("throw" in entry) throw new Error("scripted wait-for failure");
                    return { code: entry.code };
                }
                return { code: entry };
            }
            if (verb === "read-screen") {
                const surface = call.args[call.args.indexOf("--surface") + 1] ?? "";
                const read = (reads[surface] = (reads[surface] ?? 0) + 1);
                return { stdout: script.screens?.[surface]?.[read - 1] ?? script.screens?.[surface]?.at(-1) ?? "Working…" };
            }
            if (verb === "top") {
                const entry = script.tables?.[topIndex++] ?? script.tables?.at(-1) ?? KINDS_TABLE;
                return typeof entry === "string" ? { stdout: entry } : { code: entry.code };
            }
            return { stdout: "" };
        }, {
            reset: (): void => {
                for (const key of Object.keys(slices)) delete slices[key];
                for (const key of Object.keys(reads)) delete reads[key];
                topIndex = 0;
            },
        });
    }

    // Boots surface:6 on a human session so the session owns it, arms a watch on it, and
    // returns the session, the armed result, the registration moment, a wake-up reader and
    // the slice length. keepCounters leaves boot's exec indices in place, so the watch's
    // registration reads are the ones right after boot's — needed when boot must not see
    // what the registration read classifies: a dialog on the screen would make boot refuse,
    // and a probe that fails only for the watch.
    async function armWatch(
        script: Parameters<typeof watchExec>[0] = {},
        options: { deadlineMinutes?: number; keepCounters?: boolean } = {},
    ) {
        writeRoles();
        const exec = watchExec(script);
        const s = setup({ exec });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        if (!options.keepCounters) exec.reset();
        const armedAt = Date.now();
        const armed = await s.run({
            verb: "watch",
            targets: [{ surface: "surface:6", token: "tok-w" }],
            ...(options.deadlineMinutes === undefined ? {} : { deadlineMinutes: options.deadlineMinutes }),
        });
        await vi.advanceTimersByTimeAsync(1);
        return {
            s,
            armed,
            armedAt,
            wakeup: () => s.pi.sentMessages,
            sliceMs: WATCH_SLICE_SECONDS * 1000,
        };
    }

    // The wake-up shape every event test asserts: one message, the custom type, the delivery
    // options, and content exactly the lib template for (kind, surface, token, elapsedMin).
    const expectWake = (
        wakeup: Array<{ message: { customType: string; display: boolean; content: string }; options: unknown }>,
        kind: string,
        surface: string,
        token: string,
        elapsedMin: number,
    ): string => {
        expect(wakeup).toHaveLength(1);
        const [sent] = wakeup;
        expect(sent.message.customType).toBe("cmux-watch");
        expect(sent.message.display).toBe(true);
        expect(sent.options).toEqual({ deliverAs: "followUp", triggerTurn: true });
        expect(sent.message.content).toBe(watchWakeTemplate(kind, surface, token, elapsedMin));
        return sent.message.content;
    };

    const refusalCases: Array<[string, Setup, Record<string, unknown>, RegExp]> = [
        ["worker session", { env: { CMUX_PI_HOOKS_DISABLED: "1" } }, { verb: "watch", targets: [{ surface: "surface:7", token: "tok" }] }, /SUBAGENT\.md/],
        ["in-process subagent", { systemPrompt: '<active_agent name="research"> You are the research subagent.' }, { verb: "watch", targets: [{ surface: "surface:7", token: "tok" }] }, /in-process subagent/],
        ["unowned surface", {}, { verb: "watch", targets: [{ surface: "surface:7", token: "tok" }] }, /owns/],
        ["duplicate token", {}, { verb: "watch", targets: [{ surface: "surface:7", token: "tok" }, { surface: "surface:8", token: "tok" }] }, /duplicate/],
        ["duplicate surface", {}, { verb: "watch", targets: [{ surface: "surface:7", token: "tok-a" }, { surface: "surface:7", token: "tok-b" }] }, /duplicate/],
        ["token over the cap", {}, { verb: "watch", targets: [{ surface: "surface:7", token: "t".repeat(WATCH_TOKEN_MAX_LENGTH + 1) }] }, /refused/],
        ["deadline below the minimum", {}, { verb: "watch", targets: [{ surface: "surface:7", token: "tok" }], deadlineMinutes: 0 }, /refused/],
        ["deadline over the maximum", {}, { verb: "watch", targets: [{ surface: "surface:7", token: "tok" }], deadlineMinutes: WATCH_MAX_MINUTES + 1 }, /refused/],
        ["non-integer deadline", {}, { verb: "watch", targets: [{ surface: "surface:7", token: "tok" }], deadlineMinutes: 12.5 }, /refused/],
        ["zero targets", {}, { verb: "watch", targets: [] }, /refused/],
        ["nine targets", {}, { verb: "watch", targets: Array.from({ length: 9 }, (_, index) => ({ surface: `surface:${6 + index}`, token: `tok-${index}` })) }, /refused/],
        ["unknown field", {}, { verb: "watch", targets: [{ surface: "surface:7", token: "tok" }], bogus: true }, /refused/],
    ];
    // One it per case: setup writes options.env into process.env, which only the global
    // afterEach restores, so cases sharing one it would inherit each other's env markers.
    for (const [label, options, params, pattern] of refusalCases) {
        it(`refuses before any exec or timer: ${label}`, async () => {
            const s = setup(options);
            await expect(s.run(params)).rejects.toThrow(pattern);
            expect(s.calls).toEqual([]);
            await pastAnyTimer();
            expect(s.pi.sentMessages).toEqual([]);
        });
    }

    it("a human session and a lead session arm a watch on a surface they own", async () => {
        const { armed } = await armWatch();
        expect(armed.details.status).toBe("armed");
        expect(armed.details.replaced).toBe(false);
        expect(armed.details.targets).toEqual([{ surface: "surface:6", token: "tok-w" }]);
        expect(textOf(armed)).toContain("surface:6");
        expect(textOf(armed)).toContain("tok-w");

        const base = sendExec({ tables: [BOOT_SHELL_TABLE, KINDS_TABLE] });
        const lead = setup({
            env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" },
            exec: (c) => (c.args[0] === "new-split" ? { stdout: '{"surface_ref":"surface:7"}' } : base(c)),
        });
        await runWithTimers(lead.run({ verb: "split", direction: "right" }));
        await runWithTimers(lead.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        const leadArmed = await lead.run({ verb: "watch", targets: [{ surface: "surface:7", token: "tok-l" }] });
        expect(leadArmed.details.status).toBe("armed");
        expect(leadArmed.details.replaced).toBe(false);
        expect(textOf(leadArmed)).toContain("surface:7");
        expect(textOf(leadArmed)).toContain("tok-l");
    });

    it("defaults the deadline to the named constant and honours a given one", async () => {
        const { s, armed } = await armWatch();
        expect(armed.details.deadlineMinutes).toBe(WATCH_DEFAULT_MINUTES);
        const now = Date.now();
        const given = await s.run({ verb: "watch", targets: [{ surface: "surface:6", token: "tok-w" }], deadlineMinutes: 5 });
        expect(given.details.deadlineMinutes).toBe(5);
        expect(textOf(given)).toContain(new Date(now + 5 * 60_000).toISOString());
        // The boundary holds from both sides: a token exactly at the cap and a deadline exactly
        // at the maximum are accepted, while the refusal table proves cap+1 and max+1 are not.
        const boundary = await s.run({
            verb: "watch",
            targets: [{ surface: "surface:6", token: "t".repeat(WATCH_TOKEN_MAX_LENGTH) }],
            deadlineMinutes: WATCH_MAX_MINUTES,
        });
        expect(boundary.details.status).toBe("armed");
        expect(boundary.details.deadlineMinutes).toBe(WATCH_MAX_MINUTES);
    });

    it("a second watch replaces the first and says so", async () => {
        const { s, armed: first } = await armWatch();
        expect(first.details.replaced).toBe(false);
        const second = await s.run({ verb: "watch", targets: [{ surface: "surface:6", token: "tok-b" }] });
        expect(second.details.replaced).toBe(true);
        expect(JSON.stringify(second.details.targets)).toContain("tok-b");
    });

    it("the boot, the send and the wait-timeout results carry the reminder line", async () => {
        writeRoles();
        const base = sendExec({ tables: [BOOT_SHELL_TABLE, KINDS_TABLE] });
        const exec = (call: ExecCall): ExecResult | undefined =>
            call.args[0] === "wait-for" ? { code: call.args[1] === "tok-done" ? 0 : 1 } : base(call);
        const s = setup({ exec });
        const boot = await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        expect(boot.result ? textOf(boot.result) : "").toContain(WATCH_HINT_LINE);
        const sent = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello" }));
        expect(sent.result ? textOf(sent.result) : "").toContain(WATCH_HINT_LINE);
        const timedOut = await runWithTimers(s.run({ verb: "wait", surface: "surface:7", token: "tok-other", timeoutSeconds: 10 }));
        expect(timedOut.result?.details.status).toBe("timeout");
        expect(timedOut.result ? textOf(timedOut.result) : "").toContain(WATCH_HINT_LINE);
        const signalled = await runWithTimers(s.run({ verb: "wait", surface: "surface:7", token: "tok-done" }));
        expect(signalled.result?.details.status).toBe("signalled");
        expect(signalled.result ? textOf(signalled.result) : "").not.toContain(WATCH_HINT_LINE);
    });

    it("the wake-up template names kind, surface, token and minutes", () => {
        const template = watchWakeTemplate;
        const text = template("signalled", "surface:6", "tok-w", 17);
        expect(text).toContain("signalled");
        expect(text).toContain("surface:6");
        expect(text).toContain("tok-w");
        expect(text).toContain("17");
    });

    describe("the watch loop", () => {

        it("a wait-for exit 0 in the second slice wakes up signalled once", async () => {
            const { s, armedAt, wakeup, sliceMs } = await armWatch({ codes: { "tok-w": [1, 0] } });
            await vi.advanceTimersByTimeAsync(3 * sliceMs);
            expectWake(wakeup(), "signalled", "surface:6", "tok-w", Math.floor((Date.now() - armedAt) / 60_000));
            expect(s.calls.filter((call) => call.args[0] === "wait-for")).toHaveLength(2);
        });

        it("a dialog on the watched screen wakes up prompt once, without the dialog text", async () => {
            const { armedAt, wakeup, sliceMs } = await armWatch({ screens: { "surface:6": ["> ready", approvalDialog("Allow write outside current directory?")] } });
            await vi.advanceTimersByTimeAsync(2 * sliceMs);
            expectWake(wakeup(), "prompt", "surface:6", "tok-w", Math.floor((Date.now() - armedAt) / 60_000));
        });

        it("a sandbox stop line on the watched screen wakes up sandbox-stop once", async () => {
            const { armedAt, wakeup, sliceMs } = await armWatch({ screens: { "surface:6": ["> ready", "NEEDS_HUMAN: ask the human"] } });
            await vi.advanceTimersByTimeAsync(2 * sliceMs);
            expectWake(wakeup(), "sandbox-stop", "surface:6", "tok-w", Math.floor((Date.now() - armedAt) / 60_000));
        });

        it("an unchanged non-busy screen idles at the threshold, not before", async () => {
            const { armedAt, wakeup, sliceMs } = await armWatch({ screens: { "surface:6": ["> ready"] } });
            const idleSlices = Math.ceil(WATCH_IDLE_SECONDS / WATCH_SLICE_SECONDS);
            await vi.advanceTimersByTimeAsync((idleSlices - 1) * sliceMs);
            expect(wakeup()).toEqual([]);
            await vi.advanceTimersByTimeAsync(2 * sliceMs);
            expectWake(wakeup(), "idle", "surface:6", "tok-w", Math.floor((Date.now() - armedAt) / 60_000));
        });

        it("a busy screen or a changing screen never idles", async () => {
            const idleSlices = Math.ceil(WATCH_IDLE_SECONDS / WATCH_SLICE_SECONDS);
            const busy = await armWatch();
            await vi.advanceTimersByTimeAsync((idleSlices + 2) * busy.sliceMs);
            expect(busy.wakeup()).toEqual([]);

            // A screen that changes on every read: every read differs from the previous one,
            // so the idle count never grows.
            const alternating = Array.from({ length: idleSlices + 3 }, (_, index) => (index % 2 === 0 ? "> ready" : "> working on it"));
            const changing = await armWatch({ screens: { "surface:6": alternating } });
            await vi.advanceTimersByTimeAsync((idleSlices + 2) * changing.sliceMs);
            expect(changing.wakeup()).toEqual([]);
        });

        it("the deadline ends the watch with one message, and two targets still one", async () => {
            const { armedAt, wakeup, sliceMs } = await armWatch({}, { deadlineMinutes: 1 });
            await vi.advanceTimersByTimeAsync(60_000 + sliceMs);
            expectWake(wakeup(), "deadline", "", "", Math.floor((Date.now() - armedAt) / 60_000));
            await vi.advanceTimersByTimeAsync(2 * sliceMs);
            expect(wakeup()).toHaveLength(1);

            writeRoles();
            const two = setup({ exec: watchExec({ tables: [BOOT_SHELL_TABLE] }) });
            await runWithTimers(two.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
            await runWithTimers(two.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
            const twoArmedAt = Date.now();
            await two.run({
                verb: "watch",
                targets: [{ surface: "surface:6", token: "tok-a" }, { surface: "surface:7", token: "tok-b" }],
                deadlineMinutes: 1,
            });
            await vi.advanceTimersByTimeAsync(60_000 + WATCH_SLICE_SECONDS * 1000);
            expectWake(two.pi.sentMessages, "deadline", "", "", Math.floor((Date.now() - twoArmedAt) / 60_000));
        });

        it("after the one wake-up no message and no exec follows", async () => {
            const { s, wakeup, sliceMs } = await armWatch({ codes: { "tok-w": [0] } });
            await vi.advanceTimersByTimeAsync(2 * sliceMs);
            expect(wakeup()).toHaveLength(1);
            const callsAfterEvent = s.calls.length;
            await vi.advanceTimersByTimeAsync(3 * sliceMs);
            expect(wakeup()).toHaveLength(1);
            expect(s.calls).toHaveLength(callsAfterEvent);
        });

        it("a thrown wait-for ends the watch with one error message", async () => {
            const { armedAt, wakeup, sliceMs } = await armWatch({ codes: { "tok-w": ["throw"] } });
            await vi.advanceTimersByTimeAsync(2 * sliceMs);
            expectWake(wakeup(), "error", "", "", Math.floor((Date.now() - armedAt) / 60_000));
            await vi.advanceTimersByTimeAsync(2 * sliceMs);
            expect(wakeup()).toHaveLength(1);
        });

        // A successful process table that lacks the watched surface: the gone check reads it, finds
        // surface:6 absent and ends the watch. It still holds surface:7, so the probe itself
        // succeeds — a table with no surfaces would be a failed probe, not a gone.
        const GONE_TABLE = [["0", "0", "1", "process", "21", "surface:7", "node"]].map((row) => row.join("\t")).join("\n");


        const registrationCases: Array<[string, string, string]> = [
            ["a dialog", approvalDialog("Allow write outside current directory?"), "prompt"],
            ["a sandbox stop line", "NEEDS_HUMAN: ask the human", "sandbox-stop"],
        ];
        for (const [label, screen, kind] of registrationCases) {
            it(`${label} on the first screen read fires ${kind} at once, without a slice`, async () => {
                // boot reads the screen first and must not see the event screen; the watch's
                // registration read is the next one.
                const { s, armedAt } = await armWatch({ screens: { "surface:6": ["> ready", screen] } }, { keepCounters: true });
                expectWake(s.pi.sentMessages, kind, "surface:6", "tok-w", Math.floor((Date.now() - armedAt) / 60_000));
                expect(s.calls.filter((call) => call.args[0] === "wait-for")).toHaveLength(0);
            });
        }

        it("a blank first screen fires nothing and the loop still runs its first slice", async () => {
            const { s, wakeup, sliceMs } = await armWatch({ screens: { "surface:6": [""] } });
            expect(wakeup()).toEqual([]);
            await vi.advanceTimersByTimeAsync(sliceMs);
            expect(wakeup()).toEqual([]);
            expect(s.calls.filter((call) => call.args[0] === "wait-for").length).toBeGreaterThanOrEqual(1);
        });

        it("a successful table that lacks the surface ends the watch with one gone", async () => {
            const { wakeup, sliceMs, armedAt } = await armWatch({ tables: [KINDS_TABLE, GONE_TABLE] });
            const probeMs = WATCH_PROBE_SECONDS * 1000;
            await vi.advanceTimersByTimeAsync(probeMs - sliceMs);
            expect(wakeup()).toEqual([]);
            await vi.advanceTimersByTimeAsync(sliceMs);
            expectWake(wakeup(), "gone", "surface:6", "tok-w", Math.floor((Date.now() - armedAt) / 60_000));
        });

        it("a failed probe ends nothing and a later signalled slice still wakes", async () => {
            // boot's own probe must succeed so the surface is owned; the watch's probes then fail.
            const { s, armedAt, sliceMs } = await armWatch({ tables: [KINDS_TABLE, { code: 1 }], codes: { "tok-w": [1, 1, 0] } }, { keepCounters: true });
            await vi.advanceTimersByTimeAsync(2 * sliceMs);
            expect(s.pi.sentMessages).toEqual([]);
            await vi.advanceTimersByTimeAsync(sliceMs);
            expectWake(s.pi.sentMessages, "signalled", "surface:6", "tok-w", Math.floor((Date.now() - armedAt) / 60_000));
        });

        it("the gone probe runs at most once per probe interval, far below one per slice", async () => {
            writeRoles();
            const exec = watchExec();
            const s = setup({ exec });
            await runWithTimers(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
            exec.reset();
            const callsAfterBoot = s.calls.length;
            await s.run({ verb: "watch", targets: [{ surface: "surface:6", token: "tok-w" }] });
            await vi.advanceTimersByTimeAsync(1);
            const probeMs = WATCH_PROBE_SECONDS * 1000;
            await vi.advanceTimersByTimeAsync(2 * probeMs);
            const topCalls = s.calls.slice(callsAfterBoot).filter((call) => call.args[0] === "top").length;
            const probesThatFit = Math.floor((2 * probeMs) / probeMs);
            expect(topCalls).toBe(1 + probesThatFit);
            const sliceMs = WATCH_SLICE_SECONDS * 1000;
            const slices = Math.floor((2 * probeMs) / sliceMs);
            expect(topCalls).toBeLessThan(slices);
        });

        it("the gone check is read-only and prunes neither the registry nor the clocks", async () => {
            const { wakeup, armedAt } = await armWatch({ tables: [KINDS_TABLE, GONE_TABLE] });
            await vi.advanceTimersByTimeAsync(WATCH_PROBE_SECONDS * 1000);
            expectWake(wakeup(), "gone", "surface:6", "tok-w", Math.floor((Date.now() - armedAt) / 60_000));
            expect(openWorkers()?.has("surface:6")).toBe(true);
            expect(surfaceClocksOf().has("surface:6")).toBe(true);
        });

        it("a second watch stops the first and runs the new token", async () => {
            const { s, sliceMs } = await armWatch({ codes: { "tok-w": [1], "tok-b": [1] } });
            const callsBeforeSecond = s.calls.length;
            const second = await s.run({ verb: "watch", targets: [{ surface: "surface:6", token: "tok-b" }] });
            expect(second.details.replaced).toBe(true);
            await vi.advanceTimersByTimeAsync(2 * sliceMs);
            const after = s.calls.slice(callsBeforeSecond);
            expect(after.filter((call) => call.args[0] === "wait-for" && call.args[1] === "tok-w")).toHaveLength(0);
            expect(after.filter((call) => call.args[0] === "wait-for" && call.args[1] === "tok-b").length).toBeGreaterThanOrEqual(1);
        });
    });

    describe("watch, wait, close and the session", () => {
        it("a foreground wait takes over the in-flight slice and returns signalled, and the cancelled watch sends nothing", async () => {
            const afterMs = 3_000;
            const { s } = await armWatch({ codes: { "tok-w": [{ afterMs, code: 0 }] } });
            const waiting = s.run({ verb: "wait", surface: "surface:6", token: "tok-w", timeoutSeconds: 30 });
            await vi.advanceTimersByTimeAsync(afterMs);
            const outcome = await runWithTimers(waiting);
            expect(outcome.result?.details.status).toBe("signalled");
            const text = outcome.result ? textOf(outcome.result) : "";
            expect(text).toContain("surface:6");
            expect(text).toContain("tok-w");
            expect(s.pi.sentMessages).toEqual([]);
            expect(s.calls.filter((call) => call.args[0] === "wait-for" && call.args[1] === "tok-w")).toHaveLength(1);
            // The taken-over watch is gone, so a watch armed now replaces nothing.
            const next = await s.run({ verb: "watch", targets: [{ surface: "surface:6", token: "tok-w" }] });
            expect(next.details.replaced).toBe(false);
        });

        it("a takeover whose in-flight slice throws sends nothing and the wait runs its own wait-for", async () => {
            const afterMs = 3_000;
            const { s } = await armWatch({ codes: { "tok-w": [{ afterMs, throw: true }] } });
            const waiting = s.run({ verb: "wait", surface: "surface:6", token: "tok-w", timeoutSeconds: 30 });
            // A rejecting takeover must not surface as an unhandled rejection when an assertion
            // below fails before runWithTimers attaches its handler.
            waiting.catch(() => undefined);
            // Past the in-flight slice's throw and one more slice-length: the takeover must not
            // reject the wait, and the wait must run its own wait-for (the second exec for tok-w).
            await vi.advanceTimersByTimeAsync(2 * afterMs);
            expect(s.pi.sentMessages).toEqual([]);
            expect(s.calls.filter((call) => call.args[0] === "wait-for" && call.args[1] === "tok-w")).toHaveLength(2);
            const outcome = await runWithTimers(waiting);
            expect(outcome.message).toBeUndefined();
        });

        it("the hand-off await is bounded by the wait-for exec timeout, not by the slice", async () => {
            const sliceMs = WATCH_SLICE_SECONDS * 1000;
            const boundMs = WAIT_FOR_TIMEOUT_MS;
            const { s } = await armWatch({ codes: { "tok-w": [{ afterMs: boundMs + 2 * sliceMs, code: 0 }] } });
            const waiting = s.run({ verb: "wait", surface: "surface:6", token: "tok-w", timeoutSeconds: 30 });
            await vi.advanceTimersByTimeAsync(sliceMs);
            expect(s.calls.filter((call) => call.args[0] === "wait-for" && call.args[1] === "tok-w")).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(boundMs);
            expect(s.calls.filter((call) => call.args[0] === "wait-for" && call.args[1] === "tok-w")).toHaveLength(2);
            expect(s.pi.sentMessages).toEqual([]);
            await runWithTimers(waiting);
        });

        it("a watch replaced mid-slice reports the signal the replaced slice consumed, once", async () => {
            const afterMs = 3_000;
            // Only the replaced watch's wait-for can see the token: a later caller would time out on it.
            const { s, armedAt, wakeup, sliceMs } = await armWatch({ codes: { "tok-w": [{ afterMs, code: 0 }, 1] } });
            const second = await s.run({ verb: "watch", targets: [{ surface: "surface:6", token: "tok-w" }] });
            expect(second.details.replaced).toBe(true);
            await vi.advanceTimersByTimeAsync(afterMs);
            expectWake(wakeup(), "signalled", "surface:6", "tok-w", Math.floor((Date.now() - armedAt) / 60_000));
            // No second wait-for raced the slice, and the one-shot watch is gone.
            expect(s.calls.filter((call) => call.args[0] === "wait-for" && call.args[1] === "tok-w")).toHaveLength(1);
            const callsAfter = s.calls.length;
            await vi.advanceTimersByTimeAsync(3 * sliceMs);
            expect(s.calls).toHaveLength(callsAfter);
            expect(wakeup()).toHaveLength(1);
        });

        it("a replaced slice's signal on a target the new watch does not name stays silent", async () => {
            const afterMs = 3_000;
            const { s, wakeup, sliceMs } = await armWatch({ codes: { "tok-w": [{ afterMs, code: 0 }], "tok-b": [1] } });
            const second = await s.run({ verb: "watch", targets: [{ surface: "surface:6", token: "tok-b" }] });
            expect(second.details.replaced).toBe(true);
            await vi.advanceTimersByTimeAsync(afterMs + sliceMs);
            expect(wakeup()).toEqual([]);
            // The new watch runs its own slices.
            expect(s.calls.filter((call) => call.args[0] === "wait-for" && call.args[1] === "tok-b").length).toBeGreaterThanOrEqual(1);
        });

        it("a foreground wait after a replacement takes the inherited slice over and returns signalled", async () => {
            const afterMs = 3_000;
            const { s, wakeup } = await armWatch({ codes: { "tok-w": [{ afterMs, code: 0 }, 1] } });
            await s.run({ verb: "watch", targets: [{ surface: "surface:6", token: "tok-w" }] });
            const waiting = s.run({ verb: "wait", surface: "surface:6", token: "tok-w", timeoutSeconds: 30 });
            await vi.advanceTimersByTimeAsync(afterMs);
            const outcome = await runWithTimers(waiting);
            expect(outcome.result?.details.status).toBe("signalled");
            expect(wakeup()).toEqual([]);
            expect(s.calls.filter((call) => call.args[0] === "wait-for" && call.args[1] === "tok-w")).toHaveLength(1);
        });

        it("a wait on another token leaves the watch alone, and the watch still wakes once", async () => {
            const { armedAt, wakeup, s } = await armWatch({ codes: { "tok-w": [1, 0] } });
            const waiting = s.run({ verb: "wait", surface: "surface:6", token: "tok-other", timeoutSeconds: 10 });
            await vi.advanceTimersByTimeAsync(12_000);
            const outcome = await runWithTimers(waiting, 1);
            expect(outcome.result?.details.status).toBe("timeout");
            await vi.advanceTimersByTimeAsync(4_000);
            expectWake(wakeup(), "signalled", "surface:6", "tok-w", Math.floor((Date.now() - armedAt) / 60_000));
        });

        it("close removes the surface from the watch, and closing the last one ends it silently", async () => {
            writeRoles();
            const exec = watchExec({ tables: [BOOT_SHELL_TABLE], codes: { "tok-a": [1], "tok-b": [1] } });
            const s = setup({ exec });
            await runWithTimers(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
            await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
            exec.reset();
            await s.run({ verb: "watch", targets: [{ surface: "surface:6", token: "tok-a" }, { surface: "surface:7", token: "tok-b" }] });
            await vi.advanceTimersByTimeAsync(1);
            await s.run({ verb: "close", surface: "surface:7" });
            const callsAfterFirstClose = s.calls.length;
            const sliceMs = WATCH_SLICE_SECONDS * 1000;
            await vi.advanceTimersByTimeAsync(sliceMs);
            expect(s.pi.sentMessages).toEqual([]);
            const afterFirstClose = s.calls.slice(callsAfterFirstClose);
            expect(afterFirstClose.filter((call) => call.args[0] === "wait-for" && call.args[1] === "tok-a").length).toBeGreaterThanOrEqual(1);
            expect(afterFirstClose.filter((call) => call.args[1] === "tok-b" || call.args.includes("surface:7"))).toEqual([]);
            await s.run({ verb: "close", surface: "surface:6" });
            const callsAfterLastClose = s.calls.length;
            await vi.advanceTimersByTimeAsync(2 * sliceMs);
            expect(s.pi.sentMessages).toEqual([]);
            expect(s.calls).toHaveLength(callsAfterLastClose);
        });

        it("session_shutdown stops the watch: no message and no exec afterwards", async () => {
            const { s, sliceMs } = await armWatch();
            for (const handler of s.pi.handlers.get("session_shutdown") ?? []) handler({ reason: "new" }, s.ctx);
            const callsAfterShutdown = s.calls.length;
            await vi.advanceTimersByTimeAsync(3 * sliceMs);
            expect(s.pi.sentMessages).toEqual([]);
            expect(s.calls).toHaveLength(callsAfterShutdown);
        });

        it("a slice in flight when the session shuts down sends nothing", async () => {
            const afterMs = 3_000;
            const { s } = await armWatch({ codes: { "tok-w": [{ afterMs, code: 0 }] } });
            for (const handler of s.pi.handlers.get("session_shutdown") ?? []) handler({ reason: "new" }, s.ctx);
            await vi.advanceTimersByTimeAsync(afterMs + WATCH_SLICE_SECONDS * 1000);
            expect(s.pi.sentMessages).toEqual([]);
        });
    });
});

describe("CMUX_PI_ROLE on the boot line", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    it("a modelRole boot carries the role right before pi --no-session", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ modelRole: JSON.stringify({ model: "claude-bridge/claude-opus-5-5", thinking: "medium" }) }) });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "review" }));
        const line = s.calls.find((c) => c.args[0] === "send")?.args.at(-1);
        expect(line).toContain(" CMUX_PI_ROLE=review pi --no-session");
    });

    it("a literal model carries no CMUX_PI_ROLE", async () => {
        writeRoles();
        const s = setup({ exec: sendExec() });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        const line = s.calls.find((c) => c.args[0] === "send")?.args.at(-1);
        expect(line).toBe("CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3 --thinking medium");
    });

    it("a role no roles file names is refused before anything is typed", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ modelRole: JSON.stringify({ model: "zai/glm-5.3", thinking: "medium" }) }) });
        const outcome = await runWithTimers(s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "nosuch" }));
        expect(outcome.message).toMatch(/refused/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("a non-pi agent carries no CMUX_PI_ROLE", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ modelRole: JSON.stringify({ model: "claude-bridge/claude-opus-5-5" }) }) });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:6", agent: "claude", modelRole: "review" }));
        const line = s.calls.find((c) => c.args[0] === "send")?.args.at(-1);
        expect(line).not.toContain("CMUX_PI_ROLE");
    });

    it("buildBootLine places the role after the lead marker", () => {
        const plain = { agent: "pi", model: "zai/glm-5.3", thinking: "medium", role: "review" } as Parameters<
            typeof buildBootLine
        >[0] &
            { role?: string };
        expect(buildBootLine(plain)).toBe("CMUX_PI_HOOKS_DISABLED=1 CMUX_PI_ROLE=review pi --no-session --model zai/glm-5.3 --thinking medium");
        const lead = { agent: "pi", model: "zai/glm-5.3", lead: true, role: "review" } as Parameters<typeof buildBootLine>[0] & {
            role?: string;
        };
        expect(buildBootLine(lead)).toBe("CMUX_PI_HOOKS_DISABLED=1 CMUX_PI_LEAD=1 CMUX_PI_ROLE=review pi --no-session --model zai/glm-5.3");
    });
});

// probeWithRetry is reached through the namespace import: a static named import of an export
// that does not exist yet would stop this whole file from loading, and its existing tests from
// running. Each test below fails with a clear reason until lib/cmux-orchestrate.ts exports it.
type ProbeAttempt = { stdout: string; stderr?: string; code: number; killed?: boolean };
type ProbeOutcome = { failed: false; stdout: string } | { failed: true; problem: string };
type ProbeWithRetry = (run: () => Promise<ProbeAttempt>, pause: (ms: number) => Promise<void>) => Promise<ProbeOutcome>;

const probeWithRetryOf = (): ProbeWithRetry => {
    const fn = (cmuxOrchestrateLib as { probeWithRetry?: unknown }).probeWithRetry;
    if (typeof fn !== "function") throw new Error("lib/cmux-orchestrate.ts does not export probeWithRetry yet");
    return fn as ProbeWithRetry;
};

describe("probeWithRetry", () => {
    // One process row under one surface: a table a probe can succeed with.
    const TABLE = "0.0\t0\t1\tprocess\t20\tsurface:6\tzsh\n";
    const good = (): ProbeAttempt => ({ stdout: TABLE, stderr: "", code: 0, killed: false });

    const failingFirst: Array<[string, () => Promise<ProbeAttempt>]> = [
        ["a thrown exec", () => Promise.reject(new Error("attempt one: exec timed out"))],
        ["a non-zero exit", () => Promise.resolve({ stdout: "", stderr: "attempt one: not connected", code: 1 })],
        ["a killed exec", () => Promise.resolve({ stdout: "", stderr: "", code: 0, killed: true })],
        ["a table with no surfaces", () => Promise.resolve({ stdout: "", stderr: "", code: 0 })],
    ];

    it.each(failingFirst)("succeeds on the second attempt after %s", async (_label, first) => {
        let calls = 0;
        const pauses: number[] = [];
        const run = async (): Promise<ProbeAttempt> => (++calls === 1 ? first() : good());
        const pause = async (ms: number): Promise<void> => {
            pauses.push(ms);
        };

        const result = await probeWithRetryOf()(run, pause);

        expect(result).toEqual({ failed: false, stdout: TABLE });
        expect(calls).toBe(2);
        expect(pauses).toEqual([250]);
    });

    it("returns the last problem after three failures, with 250 then 500 ms pauses", async () => {
        let calls = 0;
        const pauses: number[] = [];
        const run = async (): Promise<ProbeAttempt> => {
            calls++;
            if (calls === 1) throw new Error("attempt one: connection refused");
            if (calls === 2) return { stdout: "", stderr: "attempt two: not connected", code: 1 };
            return { stdout: "", stderr: "attempt three: pane probe crashed", code: 1 };
        };
        const pause = async (ms: number): Promise<void> => {
            pauses.push(ms);
        };

        const result = await probeWithRetryOf()(run, pause);

        const problem = result.failed ? result.problem : `unexpected success: ${JSON.stringify(result)}`;
        expect(problem).toContain("after 3 attempts");
        expect(problem).toContain("attempt three: pane probe crashed");
        expect(pauses).toEqual([250, 500]);
        expect(calls).toBe(3);
    });
});

describe("cmux_orchestrate send refuses an open dialog (M1)", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    // A guard's approval dialog on an agent pane: the question, the highlighted option
    // an Enter would pick, and a ["Yes","No"] select. Only the human answers these, so
    // send must refuse instead of pressing the approving default.
    const DIALOG_SCREEN = [
        "Allow edit on protected config?",
        "",
        "  → Allow once",
        "    Allow always",
        "",
        "Allow write outside the armed spec scope?",
        "",
        "  → Yes",
        "    No",
    ].join("\n");

    it("refuses an agent pane with an open dialog: nothing is pasted or pressed (M1)", async () => {
        const s = setup({ exec: sendExec({ screens: [DIALOG_SCREEN] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello" }));
        expect(outcome.message ?? "").toMatch(/dialog/i);
        expect(outcome.message ?? "").toMatch(/human/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("refuses an ambiguous booted pane with an open dialog, with the dialog reason (M1)", async () => {
        writeRoles();
        let topCalls = 0;
        let readCalls = 0;
        const s = setup({
            exec: (call) => {
                if (call.args[0] === "top") return { stdout: ++topCalls === 1 ? BOOT_SHELL_TABLE : SHARED_TABLE };
                if (call.args[0] === "identify") return { stdout: IDENTIFY };
                if (call.args[0] === "read-screen") {
                    // 1: the boot screen check sees a clean pane; the dialog is open by the
                    // time send reads the screen.
                    readCalls++;
                    return { stdout: readCalls === 1 ? EMPTY_BOX_SCREEN : DIALOG_SCREEN };
                }
                return { code: 0 };
            },
        });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello" }));
        expect(outcome.message ?? "").toMatch(/dialog/i);
        expect(outcome.message ?? "").toMatch(/human/i);
        expect(s.calls.filter((c) => c.args[1] === "--paste")).toEqual([]);
    });

    it("a busy pane whose output merely quotes the dialog text is not refused (M1 strictness)", async () => {
        // A worker can print the dialog wording as plain output (a grep hit). Without a
        // select marker that is not a dialog, so send must still deliver the text.
        const busy = [
            "Working…",
            "grep -rn 'Allow' docs/",
            "docs/reference/gates-and-guards.md:334: Allow edit on protected config?",
            BOX_TOP,
            "",
            BOX_BOTTOM,
            "for hints press ?",
        ].join("\n");
        const s = setup({ exec: sendExec({ screens: [busy] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello" }));
        expect(outcome.result?.details.status).toBe("submitted");
        expect(s.calls.filter((c) => c.args[0] === "send")).toHaveLength(1);
        expect(s.calls.filter((c) => c.args[0] === "send-key")).toHaveLength(1);
    });
});

describe("cmux_orchestrate send refuses pi's own select dialog (N3)", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    // pi's escape dialog (extension-selector): the timeout title, the highlighted option
    // and the navigation hint sit inside the bottom ─ box that replaces the editor. The
    // title matches no PROMPT_PATTERN entry, so the in-box ↑↓ navigate line is the only
    // marker — and the Enter send presses would pick "Allow once", approving an
    // unsandboxed cmux command.
    const ESCAPE_DIALOG_SCREEN = [
        "the worker's transcript line above the dialog",
        "────────────────────────────────────────",
        "Run outside the sandbox? (117s)",
        "  → Allow once",
        "    No",
        "↑↓ navigate  enter select  esc cancel",
        "────────────────────────────────────────",
    ].join("\n");

    it("screenShowsDialog: a ↑↓ navigate line between the last two ─ rules is a dialog on its own (N3)", () => {
        expect(screenShowsDialog(ESCAPE_DIALOG_SCREEN)).toBe(true);
    });

    it("screenShowsDialog: a ↑↓ navigate line quoted in output above the box is not a dialog (N3 strictness)", () => {
        // A worker can quote the hint as plain output (a grep hit); only the line inside
        // the bottom box marks a dialog, so steering a busy worker still works.
        const quoted = [
            "Working…",
            "grep -rn 'navigate' docs/",
            "docs/reference/ui.md:12: ↑↓ navigate  enter select  esc cancel",
            BOX_TOP,
            "",
            BOX_BOTTOM,
            "for hints press ?",
        ].join("\n");
        expect(screenShowsDialog(quoted)).toBe(false);
    });

    it("refuses an agent pane showing the escape dialog: nothing is pasted or pressed (N3)", async () => {
        const s = setup({ exec: sendExec({ screens: [ESCAPE_DIALOG_SCREEN] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello" }));
        expect(outcome.message ?? "").toMatch(/dialog/i);
        expect(outcome.message ?? "").toMatch(/human/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("item 5: a dialog taller than the screen read still refuses send (F1)", async () => {
        // The tall dialog scrolled its top rule out of the 40-line read, leaving one rule.
        // Without the frameless-hint rule the Enter would pick the dialog's highlighted default.
        const tall = ["    No", "↑↓ navigate  enter select  esc cancel", "─".repeat(40)].join("\n");
        const s = setup({ exec: sendExec({ screens: [tall] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "hello" }));
        expect(outcome.message ?? "").toMatch(/dialog/i);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });
});

describe("subagentProblem", () => {
    // Reached through the namespace import for the same reason as inputBoxStateOf: a static
    // named import of a missing export would stop this whole file from loading, and every
    // existing test with it.
    const subagentProblemOf = (): ((verb: string) => string | undefined) => {
        const fn = (cmuxOrchestrateLib as { subagentProblem?: unknown }).subagentProblem;
        if (typeof fn !== "function") throw new Error("lib/cmux-orchestrate.ts does not export subagentProblem yet");
        return fn as (verb: string) => string | undefined;
    };

    it("returns undefined for ping, the one verb an in-process subagent keeps", () => {
        expect(subagentProblemOf()("ping")).toBeUndefined();
    });

    it("returns a non-empty reason for every other verb", () => {
        const refused = ["signal", "tree", "read-screen", "split", "boot", "send", "send-key", "close", "wait", "pane", "watch"];
        const subagentProblem = subagentProblemOf();
        for (const verb of refused) {
            const reason = subagentProblem(verb);
            expect(typeof reason, verb).toBe("string");
            expect((reason as string).length, verb).toBeGreaterThan(0);
        }
    });
});

describe("cmux_orchestrate refuses in-process subagents", () => {
    // A subagent shares the parent's process, env and owned-pane registries, so the worker
    // marker and the owned check cannot tell it from its parent; its system prompt can. Only
    // ping survives, so every other verb must refuse before any exec.
    const SUBAGENT_PROMPT = '<active_agent name="research"> You are the research subagent.';
    const SUBAGENT_REFUSAL = /cmux_orchestrate refused: this session is an in-process subagent/;

    const refusedVerbs: Array<[string, Record<string, unknown>]> = [
        ["signal", { token: "t1" }],
        ["tree", {}],
        ["read-screen", { surface: "surface:9" }],
        ["split", { direction: "right" }],
        ["boot", { surface: "surface:9", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }],
        ["send", { surface: "surface:9", text: "hi" }],
        ["send-key", { surface: "surface:9", key: "enter" }],
        ["close", { surface: "surface:9" }],
        ["wait", { surface: "surface:9", token: "t1" }],
        ["watch", { targets: [{ surface: "surface:6", token: "tok" }] }],
        ["pane", { command: "echo hi", reason: "verify the pane" }],
    ];

    for (const [verb, fields] of refusedVerbs) {
        it(`${verb} is refused for a subagent before any exec`, async () => {
            const s = setup({ systemPrompt: SUBAGENT_PROMPT });
            await expect(s.run({ verb, ...fields })).rejects.toThrow(SUBAGENT_REFUSAL);
            expect(s.calls).toEqual([]);
        });
    }

    it("ping still runs for a subagent", async () => {
        const s = setup({ systemPrompt: SUBAGENT_PROMPT });
        await s.run({ verb: "ping" });
        expect(s.calls).toEqual([{ command: "cmux", args: ["ping"] }]);
    });

    it("a subagent ctx with the production tag is refused send to an un-owned surface, and nothing is typed", async () => {
        // No env marker: the system prompt carrying the production subagent tag is the
        // whole proof, and the target surface belongs to nobody this session owns.
        const s = setup({ systemPrompt: `${SUBAGENT_TAG}Explore"/> You are the research subagent.` });
        await expect(s.run({ verb: "send", surface: "surface:9", text: "hi" })).rejects.toThrow(SUBAGENT_REFUSAL);
        expect(s.calls.filter((c) => c.args[0] === "send" || c.args[0] === "send-key")).toEqual([]);
    });

    it("a getSystemPrompt that throws fails closed: close is refused, ping runs", async () => {
        const s = setup({ systemPromptFn: () => {
            throw new Error("prompt unreadable");
        } });
        await expect(s.run({ verb: "close", surface: "surface:9" })).rejects.toThrow(SUBAGENT_REFUSAL);
        expect(s.calls).toEqual([]);
        const p = setup({ systemPromptFn: () => {
            throw new Error("prompt unreadable");
        } });
        await p.run({ verb: "ping" });
        expect(p.calls).toEqual([{ command: "cmux", args: ["ping"] }]);
    });

    it("a getSystemPrompt that returns a non-string fails closed: close is refused, ping runs", async () => {
        const s = setup({ systemPromptFn: () => 42 });
        await expect(s.run({ verb: "close", surface: "surface:9" })).rejects.toThrow(SUBAGENT_REFUSAL);
        expect(s.calls).toEqual([]);
        const p = setup({ systemPromptFn: () => 42 });
        await p.run({ verb: "ping" });
        expect(p.calls).toEqual([{ command: "cmux", args: ["ping"] }]);
    });
});

// ── Step 10 RED tests (AC24, AC25, AC48) ──────────────────────────────────────
// New exports are reached through namespace imports: a static named import of a
// missing export would stop this whole file from loading, as inputBoxStateOf above.

/** A lib export the RED phase has not implemented yet reads as a clear failure, not a load error. */
const libFn = <T>(name: string): T => {
    const fn = (cmuxOrchestrateLib as Record<string, unknown>)[name];
    if (typeof fn !== "function") throw new Error(`lib/cmux-orchestrate.ts does not export ${name} yet`);
    return fn as T;
};

/** The per-surface clock registry the extension keeps next to openWorkers(); the test reads it only through this accessor. */
const surfaceClocksOf = (): Map<string, { startedAt: number; budgetSeconds?: number }> => {
    const fn = (cmuxOrchestrateExt as Record<string, unknown>).surfaceClocks;
    if (typeof fn !== "function") throw new Error("cmux-orchestrate.ts does not export surfaceClocks yet");
    return fn() as Map<string, { startedAt: number; budgetSeconds?: number }>;
};

/** Scripts a wait whose wait-for answers per the codes, and whose screen reads serve the given screens. */
function modelWaitExec(script: { waitCodes?: number[]; screens?: string[]; screen?: string }) {
    let waitIndex = 0;
    let screenIndex = 0;
    return (call: ExecCall): ExecResult | undefined => {
        if (call.args[0] === "wait-for") return { code: script.waitCodes?.[waitIndex++] ?? 1 };
        if (call.args[0] === "read-screen") {
            const screen = script.screens ? script.screens[screenIndex++] ?? script.screens.at(-1)! : script.screen ?? "";
            return { stdout: screen };
        }
        return { stdout: "" };
    };
}

describe("timeTag and withTimeTag (AC24, pure)", () => {
    it("timeTag builds the tag from the elapsed and budget numbers alone", () => {
        const timeTag = libFn<(elapsed: number, budget?: number) => string>("timeTag");
        expect(timeTag(0, 900)).toBe("[time: 0s elapsed of 900s budget]");
        expect(timeTag(45, 900)).toBe("[time: 45s elapsed of 900s budget]");
        expect(timeTag(45)).toBe("[time: 45s elapsed]");
    });

    it("withTimeTag leaves the text alone without a clock or with an existing tag", () => {
        const withTimeTag = libFn<(text: string, clock: { startedAt: number; budgetSeconds?: number } | undefined, nowMs: number) => string>("withTimeTag");
        expect(withTimeTag("hello", undefined, 5_000)).toBe("hello");
        expect(withTimeTag("resend [time: 3s elapsed]", { startedAt: 0 }, 999_000)).toBe("resend [time: 3s elapsed]");
    });

    it("withTimeTag appends the tag built from the clock", () => {
        const timeTag = libFn<(elapsed: number, budget?: number) => string>("timeTag");
        const withTimeTag = libFn<(text: string, clock: { startedAt: number; budgetSeconds?: number } | undefined, nowMs: number) => string>("withTimeTag");
        expect(withTimeTag("hi", { startedAt: 1_000 }, 46_000)).toBe(`hi ${timeTag(45)}`);
        expect(withTimeTag("hi", { startedAt: 0, budgetSeconds: 900 }, 900_000)).toBe(`hi ${timeTag(900, 900)}`);
    });
});

describe("cmux_orchestrate send keeps the clock (AC24)", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        // The clock registry is global like the worker registries: one test's clock must
        // not feed the next test's tag. Before the accessor exists the registry does not
        // exist either, so the clear is skipped and the tests fail on the real behaviour.
        try {
            surfaceClocksOf().clear();
        } catch {
            // RED: cmux-orchestrate.ts does not export surfaceClocks yet.
        }
    });

    it("boot starts the clock; a send with budgetSeconds restarts it and tags the text; later sends use the stored budget", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ tables: [BOOT_SHELL_TABLE, KINDS_TABLE] }) });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        // The boot line is a send call too: the task sends start at index 1.
        const pasted = (index: number): string | undefined => s.calls.filter((c) => c.args[0] === "send")[index + 1]?.args.at(-1);
        const timeTag = libFn<(elapsed: number, budget?: number) => string>("timeTag");
        // The send restarts the clock, so its own tag reads zero elapsed.
        const first = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "task one", budgetSeconds: 900 }), 3_000);
        expect(first.result?.details.status).toBe("submitted");
        expect(pasted(0)).toBe(`task one ${timeTag(0, 900)}`);
        // 45 s after the restart, a send without budgetSeconds keeps the stored budget.
        await vi.advanceTimersByTimeAsync(42_000);
        const second = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "task two" }), 3_000);
        expect(second.result?.details.status).toBe("submitted");
        expect(pasted(1)).toBe(`task two ${timeTag(45, 900)}`);
        // A send with a new budgetSeconds restarts at zero with the new budget.
        const third = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "task three", budgetSeconds: 300 }), 3_000);
        expect(third.result?.details.status).toBe("submitted");
        expect(pasted(2)).toBe(`task three ${timeTag(0, 300)}`);
    });

    it("send to a surface this session did not boot leaves the text unchanged", async () => {
        const s = setup({ exec: sendExec({ tables: [KINDS_TABLE] }) });
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "plain prose", budgetSeconds: 900 }), 3_000);
        expect(outcome.result?.details.status).toBe("submitted");
        expect(s.calls.find((c) => c.args[0] === "send")?.args.at(-1)).toBe("plain prose");
    });

    it("a text that already holds a time tag is pasted unchanged", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ tables: [BOOT_SHELL_TABLE, KINDS_TABLE] }) });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: "task one", budgetSeconds: 900 }), 3_000);
        const timeTag = libFn<(elapsed: number, budget?: number) => string>("timeTag");
        const tagged = `resend ${timeTag(3, 900)}`;
        const outcome = await runWithTimers(s.run({ verb: "send", surface: "surface:7", text: tagged }), 3_000);
        expect(outcome.result?.details.status).toBe("submitted");
        expect(s.calls.filter((c) => c.args[0] === "send").at(-1)?.args.at(-1)).toBe(tagged);
    });

    it("close removes the surface's clock", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ tables: [BOOT_SHELL_TABLE] }) });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        expect(surfaceClocksOf().has("surface:7")).toBe(true);
        await runWithTimers(s.run({ verb: "close", surface: "surface:7" }));
        expect(surfaceClocksOf().has("surface:7")).toBe(false);
    });
});

describe("cmux_orchestrate send budgetSeconds schema", () => {
    it("the flat schema carries budgetSeconds bounded to 1..86400", () => {
        const pi = createFakePi();
        cmuxOrchestrateExtension(asExtensionAPI(pi));
        const schema = (pi.tools.get("cmux_orchestrate") as any).parameters;
        expect(schema.properties.budgetSeconds).toMatchObject({ type: "integer", minimum: 1, maximum: 86400 });
    });

    it("the per-verb union gives send budgetSeconds and no other verb one", () => {
        const union = (cmuxOrchestrateLib as any).VERB_PARAMETERS;
        const sendMember = union.anyOf.find((member: any) => member.properties?.verb?.const === "send");
        expect(sendMember?.properties?.budgetSeconds).toMatchObject({ type: "integer", minimum: 1, maximum: 86400 });
    });

    it("send refuses a budgetSeconds outside 1..86400 before any exec", async () => {
        for (const budgetSeconds of [0, 86401, 12.5, "900"]) {
            const s = setup({ exec: (c) => (c.args[0] === "top" ? { stdout: KINDS_TABLE } : undefined) });
            await expect(s.run({ verb: "send", surface: "surface:7", text: "hi", budgetSeconds }), String(budgetSeconds)).rejects.toThrow(/refused/i);
            expect(s.calls).toEqual([]);
        }
    });

    it("send still refuses an unknown field beside budgetSeconds", async () => {
        const s = setup();
        await expect(s.run({ verb: "send", surface: "surface:7", text: "hi", budgetSeconds: 900, nope: 1 })).rejects.toThrow(/closed verb contract/);
        expect(s.calls).toEqual([]);
    });
});

describe("cmux_orchestrate close forces by default (AC25)", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    it("close on a booted surface passes --force when no force field is sent", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ tables: [BOOT_SHELL_TABLE] }) });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        await runWithTimers(s.run({ verb: "close", surface: "surface:7" }));
        expect(s.calls.filter((c) => c.args[0] === "close-surface")).toEqual([
            { command: "cmux", args: ["close-surface", "--workspace", WORKSPACE, "--surface", "surface:7", "--force"] },
        ]);
    });

    it("close with force: false passes no --force", async () => {
        writeRoles();
        const s = setup({ exec: sendExec({ tables: [BOOT_SHELL_TABLE] }) });
        await runWithTimers(s.run({ verb: "boot", surface: "surface:7", agent: "pi", model: "zai/glm-5.3", thinking: "medium" }));
        await runWithTimers(s.run({ verb: "close", surface: "surface:7", force: false }));
        expect(s.calls.filter((c) => c.args[0] === "close-surface")).toEqual([
            { command: "cmux", args: ["close-surface", "--workspace", WORKSPACE, "--surface", "surface:7"] },
        ]);
    });

    it("close on a surface this session created also passes --force by default", async () => {
        const s = setup({
            exec: (c) => (c.args[0] === "new-split" ? { stdout: '{"surface_ref":"surface:5"}' } : { stdout: "" }),
        });
        await s.run({ verb: "split", direction: "right" });
        await s.run({ verb: "close", surface: "surface:5" });
        expect(s.calls.filter((c) => c.args[0] === "close-surface")).toEqual([
            { command: "cmux", args: ["close-surface", "--workspace", WORKSPACE, "--surface", "surface:5", "--force"] },
        ]);
    });
});

describe("shortReadNote (AC48a)", () => {
    it("notes a short read with both numbers and stays silent otherwise", () => {
        const shortReadNote = libFn<(shown: number, requested: number) => string | undefined>("shortReadNote");
        expect(typeof shortReadNote(8, 60)).toBe("string");
        expect(shortReadNote(8, 60)).toContain("8");
        expect(shortReadNote(8, 60)).toContain("60");
        expect(shortReadNote(60, 60)).toBeUndefined();
        expect(shortReadNote(61, 60)).toBeUndefined();
    });

    it("read-screen with lines 60 that returns 8 lines carries the note and details.shortRead", async () => {
        const shortReadNote = libFn<(shown: number, requested: number) => string | undefined>("shortReadNote");
        const eightLines = Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
        const s = setup({ exec: (c) => (c.args[0] === "read-screen" ? { stdout: eightLines } : undefined) });
        const result = await s.run({ verb: "read-screen", surface: "surface:3", lines: 60 });
        expect(textOf(result)).toContain(shortReadNote(8, 60));
        expect(result.details.shortRead).toEqual({ shown: 8, requested: 60 });
    });

    it("read-screen that returns every requested line carries no note", async () => {
        const sixtyLines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
        const s = setup({ exec: (c) => (c.args[0] === "read-screen" ? { stdout: sixtyLines } : undefined) });
        const result = await s.run({ verb: "read-screen", surface: "surface:3", lines: 60 });
        expect(result.details.shortRead).toBeUndefined();
    });

    it("read-screen without a lines field carries no note", async () => {
        const s = setup({ exec: (c) => (c.args[0] === "read-screen" ? { stdout: "one line" } : undefined) });
        const result = await s.run({ verb: "read-screen", surface: "surface:3" });
        expect(result.details.shortRead).toBeUndefined();
    });
});

describe("modelLineOf and the wait model line (AC48b)", () => {
    it("modelLineOf reads the last provider/model:level token on the screen", () => {
        const modelLineOf = libFn<(screen: string) => string | undefined>("modelLineOf");
        expect(modelLineOf("──── iqRouter/grunt:high ─")).toBe("iqRouter/grunt:high");
        expect(modelLineOf("noise\n──── claude-bridge/claude-opus-5-5:medium ─\nmore noise")).toBe("claude-bridge/claude-opus-5-5:medium");
        expect(modelLineOf("no model line here")).toBeUndefined();
        expect(modelLineOf("──── iqRouter/grunt:bogus ─")).toBeUndefined();
    });

    it("a signalled wait carries the answering target's model line", async () => {
        vi.useFakeTimers();
        const s = setup({ exec: modelWaitExec({ waitCodes: [0], screen: "──── iqRouter/grunt:high ─" }) });
        const result = await s.run({ verb: "wait", surface: "surface:6", token: "tok" });
        expect(result.details.status).toBe("signalled");
        expect(result.details.modelLine).toBe("iqRouter/grunt:high");
        expect(textOf(result)).toContain("iqRouter/grunt:high");
    });

    it("a multi-target signalled wait carries each answer's model line", async () => {
        vi.useFakeTimers();
        const s = setup({
            exec: modelWaitExec({ waitCodes: [0, 0], screens: ["──── iqRouter/grunt:high ─", "──── zai/glm-5.3:low ─"] }),
        });
        const result = await s.run({
            verb: "wait",
            targets: [
                { surface: "surface:6", token: "a" },
                { surface: "surface:7", token: "b" },
            ],
        });
        expect(result.details.status).toBe("signalled");
        expect(result.details.signalled).toMatchObject([
            { surface: "surface:6", token: "a", modelLine: "iqRouter/grunt:high" },
            { surface: "surface:7", token: "b", modelLine: "zai/glm-5.3:low" },
        ]);
        const text = textOf(result);
        expect(text).toContain("iqRouter/grunt:high");
        expect(text).toContain("zai/glm-5.3:low");
    });

    it("a screen with no model line carries no modelLine field", async () => {
        vi.useFakeTimers();
        const s = setup({ exec: modelWaitExec({ waitCodes: [0], screen: "irrelevant" }) });
        const result = await s.run({ verb: "wait", surface: "surface:6", token: "tok" });
        expect(result.details.status).toBe("signalled");
        expect(result.details.modelLine).toBeUndefined();
    });

    it("an idle answer carries the model line of the screen it already read", async () => {
        vi.useFakeTimers();
        const s = setup({ exec: modelWaitExec({ screen: "> ready\n──── iqRouter/grunt:high ─" }) });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok" }));
        expect(outcome.result?.details.status).toBe("idle");
        expect(outcome.result?.details.modelLine).toBe("iqRouter/grunt:high");
    });

    it("a prompt answer carries the model line too", async () => {
        vi.useFakeTimers();
        const screen = `${approvalDialog("Allow write outside current directory?")}\n──── iqRouter/grunt:high ─`;
        const s = setup({ exec: modelWaitExec({ screen }) });
        const outcome = await runWithTimers(s.run({ verb: "wait", surface: "surface:6", token: "tok" }));
        expect(outcome.result?.details.status).toBe("prompt");
        expect(outcome.result?.details.modelLine).toBe("iqRouter/grunt:high");
    });
});

describe("cmux_orchestrate boot cwd inside a reachable project's .worktrees (cross-repo)", () => {
    // Two fixtures. The library cases live fully in the file's temp folder, and the
    // tmpdir argument names a different folder, so "inside the temp folder" cannot
    // hide the case. The registration cases need a folder outside the session folder
    // AND outside the temp folder, plus a policy key inside the real home: the
    // policyFixture() helper makes that base under ~/.pi-sandbox and owns the env
    // save/restore and the writable-root spy.
    let scratch: string;
    let projectB: string;
    let worktreeX: string;
    let sessionCwd: string;
    let tmpdirArg: string;
    let policy: PolicyFixture;
    let homeProjectB: string;

    // surface:6 runs zsh: the pane-kind probe table for the boot cases.
    const BOOT_TABLE = [["0", "0", "1", "process", "20", "surface:6", "zsh"]].map((row) => row.join("\t")).join("\n");
    const bootExec = () => (call: ExecCall): ExecResult | undefined => (call.args[0] === "top" ? { stdout: BOOT_TABLE } : undefined);

    const isDir = (p: string): boolean => {
        try {
            return fs.statSync(p).isDirectory();
        } catch {
            return false;
        }
    };

    // The library call under test: with roots, the new parameter; without, today's call.
    const resolve = (cwd: string, roots?: readonly string[]) =>
        roots === undefined
            ? cmuxOrchestrateLib.resolveBootCwd(cwd, sessionCwd, tmpdirArg, isDir)
            : cmuxOrchestrateLib.resolveBootCwd(cwd, sessionCwd, tmpdirArg, isDir, roots);

    beforeEach(() => {
        scratch = path.join(tmpDir, "scratch");
        projectB = path.join(scratch, "b");
        worktreeX = path.join(projectB, ".worktrees", "x");
        sessionCwd = path.join(scratch, "session");
        tmpdirArg = path.join(scratch, "t");
        fs.mkdirSync(worktreeX, { recursive: true });
        fs.mkdirSync(path.join(projectB, "other"), { recursive: true });
        fs.mkdirSync(path.join(scratch, "other-project"), { recursive: true });
        fs.mkdirSync(sessionCwd, { recursive: true });
        fs.mkdirSync(tmpdirArg, { recursive: true });

        policy = policyFixture();
        homeProjectB = path.join(policy.base, "b");
        fs.mkdirSync(path.join(homeProjectB, ".worktrees", "x"), { recursive: true });
    });

    afterEach(() => {
        policy.restore();
        fs.rmSync(scratch, { recursive: true, force: true });
        fs.rmSync(policy.base, { recursive: true, force: true });
    });

    const realB = (): string => fs.realpathSync(projectB);

    it("AC15: a cwd strictly inside a reachable project's .worktrees/ resolves to its real path", () => {
        expect(resolve(worktreeX, [realB()])).toEqual({ real: fs.realpathSync(worktreeX) });
    });

    it("AC16: the project's main checkout and another folder of it stay refused", () => {
        expect(resolve(projectB, [realB()])).toHaveProperty("problem");
        expect(resolve(path.join(projectB, "other"), [realB()])).toHaveProperty("problem");
    });

    it("AC17: the .worktrees folder itself is refused", () => {
        expect(resolve(path.join(projectB, ".worktrees"), [realB()])).toHaveProperty("problem");
    });

    it("AC18: a cwd inside no reachable project answers exactly as the call without roots", () => {
        const roots = [fs.realpathSync(path.join(scratch, "other-project"))];
        const withRoots = resolve(worktreeX, roots);
        expect(withRoots).toHaveProperty("problem");
        expect(withRoots).toEqual(resolve(worktreeX));
    });

    it("AC19: empty roots and roots naming another project both refuse the worktree cwd", () => {
        const otherProject = fs.realpathSync(path.join(scratch, "other-project"));
        for (const roots of [[], [otherProject]]) {
            expect(resolve(worktreeX, roots)).toHaveProperty("problem");
        }
    });

    it("AC19: a link inside .worktrees that points outside the project is refused by its real path", () => {
        const outside = path.join(scratch, "outside");
        fs.mkdirSync(outside);
        fs.symlinkSync(outside, path.join(projectB, ".worktrees", "escape"));
        expect(resolve(path.join(projectB, ".worktrees", "escape"), [realB()])).toHaveProperty("problem");
    });

    it("AC15: a pi boot with cwd inside a reachable project's worktree types the checked real path", async () => {
        policy.write({ [fs.realpathSync(homeProjectB)]: { reachable: true } });
        writeRoles();
        const s = setup({ exec: bootExec() });
        await s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", thinking: "medium", cwd: path.join(homeProjectB, ".worktrees", "x") });
        const sends = s.calls.filter((c) => c.args[0] === "send");
        expect(sends).toHaveLength(1);
        const line = sends[0]?.args.at(-1);
        expect(typeof line === "string" && line.startsWith(`cd -P -- '${fs.realpathSync(path.join(homeProjectB, ".worktrees", "x"))}' && `)).toBe(true);
    });

    it("AC16/AC19: a pi boot in the main checkout or in a worktree of a project without the field refuses before any send", async () => {
        policy.write({ [fs.realpathSync(homeProjectB)]: {} });
        writeRoles();
        const s = setup({ exec: bootExec() });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", cwd: homeProjectB })).rejects.toThrow();
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
        const s2 = setup({ exec: bootExec() });
        await expect(s2.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", cwd: path.join(homeProjectB, ".worktrees", "x") })).rejects.toThrow();
        expect(s2.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });

    it("AC17: claude, codex and gemini panes never take a reachable worktree cwd", async () => {
        policy.write({ [fs.realpathSync(homeProjectB)]: { reachable: true } });
        writeRoles();
        const cwd = path.join(homeProjectB, ".worktrees", "x");
        for (const params of [
            { verb: "boot", surface: "surface:6", agent: "claude", model: "claude-opus-5-5", cwd },
            { verb: "boot", surface: "surface:6", agent: "codex", cwd },
            { verb: "boot", surface: "surface:6", agent: "gemini", cwd },
        ]) {
            const s = setup({ exec: bootExec() });
            await expect(s.run(params)).rejects.toThrow();
            expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
        }
    });

    it("AC17: a claude pane keeps booting in the temp folder", async () => {
        writeRoles();
        const s = setup({ exec: bootExec() });
        await s.run({ verb: "boot", surface: "surface:6", agent: "claude", model: "claude-opus-5-5", cwd: tmpDir });
        const sends = s.calls.filter((c) => c.args[0] === "send");
        expect(sends).toHaveLength(1);
        const line = sends[0]?.args.at(-1);
        expect(typeof line === "string" && line.startsWith(`cd -P -- '${fs.realpathSync(tmpDir)}' && `)).toBe(true);
    });

    it("AC20: a missing or empty policy file refuses the worktree boot with no send", async () => {
        writeRoles();
        const cwd = path.join(homeProjectB, ".worktrees", "x");
        // Missing: the file was never written, so the override points at a missing path.
        const s = setup({ exec: bootExec() });
        await expect(s.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", cwd })).rejects.toThrow();
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([]);
        // Empty: the file exists but holds no parseable policy.
        fs.writeFileSync(policy.file, "");
        fs.chmodSync(policy.file, 0o600);
        const s2 = setup({ exec: bootExec() });
        await expect(s2.run({ verb: "boot", surface: "surface:6", agent: "pi", model: "zai/glm-5.3", cwd })).rejects.toThrow();
        expect(s2.calls.filter((c) => c.args[0] === "send")).toEqual([]);
    });
});
