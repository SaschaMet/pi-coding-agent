import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cmuxOrchestrateExtension from "../.pi/extensions/cmux-orchestrate.ts";
import { argvFor, bootInputProblem, buildBootLine, classifyScreen, insideCmux, paneTextProblem, SURFACE_REF, textRisk, tokenProblem } from "../.pi/extensions/lib/cmux-orchestrate.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";

// The tool under test wraps the cmux CLI in the pi process. pi.exec is scripted per
// test; every refusal must fire before any exec call, and every exec call must
// carry the exact argv the verb contract documents.

const ENV_KEYS = ["CMUX_SURFACE_ID", "CMUX_SOCKET_PATH", "CMUX_WORKSPACE_ID", "CMUX_PI_HOOKS_DISABLED", "CMUX_PI_LEAD"] as const;
const WORKSPACE = "ws-test-1";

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
    exec?: (call: ExecCall) => ExecResult | undefined;
    hasUI?: boolean;
    env?: Record<string, string | undefined>;
}

function setup(options: Setup = {}) {
    const pi = createFakePi();
    const calls: ExecCall[] = [];
    pi.exec = vi.fn(async (command: string, args: string[] = [], _opts?: unknown) => {
        const call = { command, args };
        calls.push(call);
        const scripted = options.exec?.(call);
        return { stdout: scripted?.stdout ?? "", stderr: scripted?.stderr ?? "", code: scripted?.code ?? 0, killed: false };
    });
    cmuxOrchestrateExtension(asExtensionAPI(pi));
    const ui = createFakeUi();
    const ctx = { cwd: process.cwd(), hasUI: options.hasUI ?? false, ui, mode: "tui" };
    for (const [key, value] of Object.entries(options.env ?? {})) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    const run = (params: Record<string, unknown>, signal?: AbortSignal) =>
        (pi.tools.get("cmux_orchestrate") as any).execute("call-1", params, signal, undefined, ctx);
    return { pi, ui, ctx, calls, run };
}

const textOf = (result: any): string => result.content[0].text as string;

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
        expect(verbs).toEqual(["ping", "tree", "read-screen", "split", "boot", "send", "send-key", "close", "signal", "wait", "pane"]);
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
        expect(send?.args.at(-1)).toBe("CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3 --thinking medium");
    });

    it("boot resolves a role name only a roles file defines", async () => {
        writeRoles();
        const s = setup({ exec: fleetExec({ modelRole: JSON.stringify({ model: "zai/glm-5.3", thinking: "medium" }) }) });
        await s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "writer" });
        const roleCall = s.calls.find((c) => c.command.endsWith("model-role"));
        expect(roleCall?.args).toEqual(["--", "writer", "--json"]);
        const send = s.calls.find((c) => c.args[0] === "send");
        expect(send?.args.at(-1)).toBe("CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3 --thinking medium");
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
        expect(send?.args.at(-1)).toBe("CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model zai/glm-5.3 --thinking high");
    });

    it("boot passes a modelRole thinking level through to model-role and types the resolved level", async () => {
        writeRoles();
        const s = setup({ exec: fleetExec({ modelRole: JSON.stringify({ model: "claude-bridge/claude-opus-5-5", thinking: "high", levels: ["medium", "high"] }) }) });
        await s.run({ verb: "boot", surface: "surface:6", agent: "pi", modelRole: "lead", thinking: "high" });
        const roleCall = s.calls.find((c) => c.command.endsWith("model-role"));
        expect(roleCall?.args).toEqual(["--", "lead", "--thinking", "high", "--json"]);
        const send = s.calls.find((c) => c.args[0] === "send");
        expect(send?.args.at(-1)).toBe("CMUX_PI_HOOKS_DISABLED=1 pi --no-session --model claude-bridge/claude-opus-5-5 --thinking high");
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

    it("send types prose into an agent pane", async () => {
        const s = setup({ exec: fleetExec() });
        const result = await s.run({ verb: "send", surface: "surface:7", text: "build the feature now" });
        expect(s.calls.filter((c) => c.args[0] === "send")).toEqual([
            { command: "cmux", args: ["send", "--workspace", WORKSPACE, "--surface", "surface:7", "--", "build the feature now"] },
        ]);
        expect(textOf(result)).toContain("exit 0");
    });

    it("send-key presses exactly the allowed keys on the target surface", async () => {
        for (const key of ["enter", "escape", "ctrl+c"]) {
            const s = setup();
            await s.run({ verb: "send-key", surface: "surface:7", key });
            expect(s.calls[0]?.args, key).toEqual(["send-key", "--workspace", WORKSPACE, "--surface", "surface:7", "--", key]);
        }
    });

    it("close targets the surface and forwards force", async () => {
        const s = setup();
        await s.run({ verb: "close", surface: "surface:7", force: true });
        expect(s.calls[0]?.args).toEqual(["close-surface", "--workspace", WORKSPACE, "--surface", "surface:7", "--force"]);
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
        expect(waitCalls[0]?.args).toEqual(["wait-for", "tok", "--timeout", "15"]);
    });

    it("wait reads the screen between 15-second slices with --lines 40", async () => {
        const s = setup({ exec: waitExec({ waitCodes: [1, 1, 0], screen: "Working…" }) });
        await s.run({ verb: "wait", surface: "surface:6", token: "tok" });
        const reads = s.calls.filter((c) => c.args[0] === "read-screen");
        expect(reads).toHaveLength(2);
        for (const read of reads) {
            expect(read.args).toEqual(["read-screen", "--workspace", WORKSPACE, "--surface", "surface:6", "--lines", "40"]);
        }
    });

    it("wait reports an approval prompt with the screen tail", async () => {
        const s = setup({ exec: waitExec({ screen: "Allow write outside current directory?" }) });
        const result = await s.run({ verb: "wait", surface: "surface:6", token: "tok" });
        expect(result.details.status).toBe("prompt");
        expect(textOf(result)).toContain("status: prompt");
        expect(textOf(result)).toContain("Allow write outside current directory?");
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
            const result = await s.run({ verb: "wait", surface: "surface:6", token: "tok" });
            expect(result.details.status, line).toBe("sandbox-stop");
            expect(textOf(result)).toContain("status: sandbox-stop");
        }
    });

    it("wait reports idle after four non-working slices", async () => {
        const s = setup({ exec: waitExec({ screen: "> ready" }) });
        const result = await s.run({ verb: "wait", surface: "surface:6", token: "tok" });
        expect(result.details.status).toBe("idle");
        expect(textOf(result)).toContain("status: idle");
        expect(s.calls.filter((c) => c.args[0] === "wait-for")).toHaveLength(4);
    });

    it("wait reports timeout after the full budget of 15-second slices (default 600 = 40 slices)", async () => {
        const s = setup({ exec: waitExec({ screen: "Working…" }) });
        const result = await s.run({ verb: "wait", surface: "surface:6", token: "tok" });
        expect(result.details.status).toBe("timeout");
        expect(textOf(result)).toContain("status: timeout");
        expect(s.calls.filter((c) => c.args[0] === "wait-for")).toHaveLength(40);
    });

    it("wait honors a custom budget with a short final slice", async () => {
        const s = setup({ exec: waitExec({ screen: "Working…" }) });
        await s.run({ verb: "wait", surface: "surface:6", token: "tok", timeoutSeconds: 20 });
        const waitCalls = s.calls.filter((c) => c.args[0] === "wait-for");
        expect(waitCalls.map((c) => c.args.at(-1))).toEqual(["15", "5"]);
    });

    it("wait refuses a budget above 600 or below 1", async () => {
        for (const timeoutSeconds of [601, 0, 12.5, "600"]) {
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
        await expect(s.run({ verb: "wait", surface: "surface:6", token: "tok" }, controller.signal)).rejects.toThrow(/abort/i);
        expect(reads).toBe(1);
    });
});

describe("cmux_orchestrate human gate (pane dialog, worker rule)", () => {
    it("pane dialogs once with No first and runs new-pane only on Allow once", async () => {
        const s = setup({ hasUI: true });
        s.ui.select.mockResolvedValue("Allow once");
        const result = await s.run({ verb: "pane", command: "tail -f /tmp/log", reason: "watch the build log" });
        expect(s.ui.select).toHaveBeenCalledTimes(1);
        const [message, options, dialogOptions] = s.ui.select.mock.calls[0] as unknown as [string, string[], { timeout?: number }];
        expect(message).toContain("Run this in a new cmux pane, outside the sandbox?");
        expect(message).toContain("tail -f /tmp/log");
        expect(message).toContain("watch the build log");
        expect(options).toEqual(["No", "Allow once"]);
        expect(dialogOptions?.timeout).toBe(120_000);
        expect(s.calls).toEqual([
            {
                command: "cmux",
                args: ["new-pane", "--workspace", WORKSPACE, "--type", "terminal", "--direction", "right", "--focus", "false", "--command", "tail -f /tmp/log"],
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
    it("keeps the script's regex order: prompt, then sandbox stop, then busy", () => {
        expect(classifyScreen("Allow x?")).toBe("prompt");
        expect(classifyScreen("Do you want to proceed")).toBe("prompt");
        expect(classifyScreen("Trust project folder?")).toBe("prompt");
        expect(classifyScreen("→ Yes")).toBe("prompt");
        expect(classifyScreen("prose\n  NEEDS_HUMAN: fix")).toBe("sandbox-stop");
        expect(classifyScreen("  bash blocked: nono unavailable")).toBe("sandbox-stop");
        expect(classifyScreen("Working…")).toBe("working");
        expect(classifyScreen("Thinking…")).toBe("working");
        expect(classifyScreen("> ready")).toBe("idle");
        expect(classifyScreen("")).toBe("idle");
        // A mid-line NEEDS_HUMAN is prose, not a stop: the anchor matters.
        expect(classifyScreen("the worker may print NEEDS_HUMAN: mid-line")).toBe("idle");
        // Prompt wins over a stop line on the same screen.
        expect(classifyScreen("Allow x?\n  NEEDS_HUMAN: fix")).toBe("prompt");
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
        const s = setup({ env: { CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" }, exec: (c) => (c.args[0] === "top" ? { stdout: table } : undefined) });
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
