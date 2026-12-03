import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import {
    argvFor,
    bootInputProblem,
    resolveBootCwd,
    isThinkingLevel,
    paneTextProblem,
    buildBootLine,
    classifyScreen,
    insideCmux,
    MODEL_LITERAL,
    screenTail,
    surfaceProblem,
    surfaceRefFromOutput,
    textRisk,
    tokenProblem,
    TOOL_PARAMETERS,
    VERB_NAMES,
    VERB_PARAMETERS,
    workerProblem,
    type VerbParams,
} from "./lib/cmux-orchestrate.ts";
import { parseProcessTable, type SurfaceKind } from "./lib/cmux-escape.ts";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { allowedLevels, allowedModels, defaultModelRolesPath, loadModelRoles, type ModelRoles, type ThinkingLevel } from "./lib/model-roles.ts";

// One trusted route to the cmux app. Sandboxed bash cannot reach the cmux control
// socket (the nono session profile denies it), and every verb here runs through
// pi.exec in the pi process with structured, validated parameters — there is no
// bash text to mis-parse. Refusals are the norm for anything not in the closed
// verb set: unknown verb, unknown field, non-literal surface ref, wrong context.

const REGISTERED = Symbol.for("pi.extensions.cmux-orchestrate.registered");
const EXEC_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 3_000;
const ROLE_TIMEOUT_MS = 5_000;
// One wait-for slice waits up to 15 s; the exec timeout gives the CLI time to report.
const WAIT_FOR_TIMEOUT_MS = 20_000;
const PANE_DIALOG_TIMEOUT_MS = 120_000;
const PROBE_ARGS = ["top", "--all", "--processes", "--format", "tsv"];

type CliToolResult = { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> };
type ExecResult = { stdout: string; stderr: string; code: number; killed: boolean };

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Why the raw tool parameters do not match the closed verb contract. The pi runtime
 * validates the schema before execute; this check is the same gate for direct calls,
 * so an unknown field never reaches pi.exec either way.
 */
function paramsProblem(params: unknown): string | undefined {
    if (typeof params !== "object" || params === null) {
        return "cmux_orchestrate refused: the parameters are not an object; every call needs {\"verb\": ...}";
    }
    if (!Check(VERB_PARAMETERS, params)) {
        return (
            `cmux_orchestrate refused: the parameters do not match the closed verb contract `
            + `(unknown verb or field, wrong type, or a value out of range); the verbs are `
            + `${VERB_NAMES.join(", ")}, and no verb accepts extra fields`
        );
    }
    return undefined;
}

export default function cmuxOrchestrateExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<symbol, boolean>;
    if (guardPi[REGISTERED]) return;
    guardPi[REGISTERED] = true;

    async function exec(command: string, args: string[], timeout: number): Promise<ExecResult> {
        return (await pi.exec(command, args, { timeout })) as ExecResult;
    }

    /** Runs one validated argv through the cmux CLI in the pi process, outside nono. */
    async function runCli(verb: string, argv: string[]): Promise<CliToolResult> {
        let result: ExecResult;
        try {
            result = await exec("cmux", argv, EXEC_TIMEOUT_MS);
        } catch (error) {
            throw new Error(`cmux_orchestrate: the cmux CLI could not run (${errorMessage(error)}); call ping to check the socket`);
        }
        return cliResult(verb, argv, result);
    }

    function cliResult(verb: string, argv: string[], result: ExecResult): CliToolResult {
        const firstLine = result.killed ? `timed out after ${EXEC_TIMEOUT_MS / 1000}s\n` : `exit ${result.code}\n`;
        // A stdout without a trailing newline must not merge into the first stderr line.
        const separator = result.stdout !== "" && !result.stdout.endsWith("\n") && result.stderr !== "" ? "\n" : "";
        return {
            content: [{ type: "text", text: firstLine + result.stdout + separator + result.stderr }],
            details: { verb, argv, exitCode: result.code, killed: result.killed },
        };
    }

    /** Which surfaces run an agent, from the pane-kind probe; a failed probe is a refusal. */
    async function probeSurfaceKinds(): Promise<{ kinds: Map<string, SurfaceKind>; problem: string | undefined }> {
        let result: ExecResult;
        try {
            result = await exec("cmux", PROBE_ARGS, PROBE_TIMEOUT_MS);
        } catch (error) {
            return { kinds: new Map(), problem: `the pane check failed (${errorMessage(error)})` };
        }
        if (result.code !== 0) return { kinds: new Map(), problem: `the pane check failed (cmux top exited ${result.code})` };
        const kinds = parseProcessTable(result.stdout);
        if (kinds.size === 0) return { kinds, problem: "the pane check failed (cmux top printed no surfaces)" };
        return { kinds, problem: undefined };
    }

    /** The caller's own surface ref; typing to it would be an agent answering itself. */
    async function callerSurfaceRef(): Promise<{ ref: string } | { problem: string }> {
        try {
            const result = await exec("cmux", ["identify", "--json"], PROBE_TIMEOUT_MS);
            if (result.code !== 0) return { problem: `cmux identify exited ${result.code}` };
            const parsed = JSON.parse(result.stdout) as { caller?: { surface_ref?: unknown } };
            const ref = parsed.caller?.surface_ref;
            if (typeof ref !== "string") return { problem: "cmux identify printed no caller surface_ref" };
            return { ref };
        } catch (error) {
            return { problem: `cmux identify could not run (${errorMessage(error)})` };
        }
    }

    /** The role file loaded in-process, or why it could not be: every model boundary here reads it. */
    function loadedRoles(): { roles: ModelRoles } | { problem: string } {
        try {
            return { roles: loadModelRoles(defaultModelRolesPath()) };
        } catch (error) {
            return { problem: `the role file could not be read (${errorMessage(error)})` };
        }
    }

    /**
     * Why a literal model cannot boot, or undefined when it can: the role file is the
     * boundary of what a pane may run, and it lists a claude pane's bare id under
     * claude-bridge/. Checked in-process, so a broken file refuses every boot.
     */
    function literalModelProblem(params: VerbParams): string | undefined {
        const asked = `${params.agent === "claude" ? "claude-bridge/" : ""}${params.model}`;
        const loaded = loadedRoles();
        if ("problem" in loaded) return `${loaded.problem}; fix it or pass modelRole instead`;
        const allowed = allowedModels(loaded.roles);
        if (!allowed.includes(asked)) return `model ${asked} is not in the role file; use one of ${allowed.join(", ")}`;
        const thinking = params.thinking as string | undefined;
        if (thinking === undefined) {
            // a pi pane without a level runs at pi's default, which the file never checks;
            // claude, codex and gemini carry no thinking field
            if (params.agent === "pi") return `pass thinking: one of ${allowedLevels(loaded.roles, asked).join(", ")}`;
            return undefined;
        }
        const levels = allowedLevels(loaded.roles, asked);
        if (!levels.includes(thinking as ThinkingLevel)) {
            return `thinking ${thinking} is not allowed for ${asked}; allowed: ${levels.join(", ")}`;
        }
        return undefined;
    }

    /** Resolves the model (and thinking) for a boot line: caller fields, or modelRole through the human-owned script. Fail closed. */
    async function resolveModel(params: VerbParams): Promise<{ model: string; thinking?: string } | { problem: string }> {
        if (params.model !== undefined) {
            const problem = literalModelProblem(params);
            if (problem !== undefined) return { problem };
            return params.thinking !== undefined
                ? { model: params.model as string, thinking: params.thinking as string }
                : { model: params.model as string };
        }
        const bin = path.join(getAgentDir(), "bin", "model-role");
        const args = ["--", params.modelRole as string];
        if (params.alternative !== undefined) args.push("--fallback", String(params.alternative));
        if (params.thinking !== undefined) args.push("--thinking", params.thinking as string);
        args.push("--json");
        let result: ExecResult;
        try {
            result = await exec(bin, args, ROLE_TIMEOUT_MS);
        } catch (error) {
            return { problem: `model-role could not run (${errorMessage(error)}); pass model instead` };
        }
        if (result.code !== 0) return { problem: `model-role exited ${result.code}: ${result.stderr.trim() || result.stdout.trim()}` };
        let parsed: { model?: unknown; thinking?: unknown };
        try {
            parsed = JSON.parse(result.stdout) as { model?: unknown; thinking?: unknown };
        } catch {
            return { problem: "model-role printed unreadable output; pass model instead" };
        }
        if (typeof parsed.model !== "string" || !MODEL_LITERAL.test(parsed.model)) {
            return { problem: `model-role resolved "${String(parsed.model)}", which is not a plain model id` };
        }
        if (parsed.thinking !== undefined && !isThinkingLevel(parsed.thinking)) {
            return { problem: `model-role printed a thinking level outside minimal, low, medium, high, xhigh, max` };
        }
        // the synced script can be stale; the role file in this process is the boundary
        const loaded = loadedRoles();
        if ("problem" in loaded) return { problem: `${loaded.problem}; pass model instead` };
        const allowed = allowedModels(loaded.roles);
        if (!allowed.includes(parsed.model)) {
            return { problem: `model-role resolved ${parsed.model}, which is not in the role file; use one of ${allowed.join(", ")}` };
        }
        const levels = allowedLevels(loaded.roles, parsed.model);
        if (parsed.thinking === undefined) {
            // a pi pane without a level runs at pi's default, which the role file never
            // checks; claude, codex and gemini boot lines carry no thinking flag
            if (params.agent === "pi") return { problem: `model-role printed no thinking level; ${parsed.model} runs at ${levels.join(", ")}` };
            return { model: parsed.model };
        }
        if (!levels.includes(parsed.thinking as ThinkingLevel)) {
            return { problem: `model-role resolved ${parsed.model}:${String(parsed.thinking)}, which the role file does not allow; ${parsed.model} runs at ${levels.join(", ")}` };
        }
        return { model: parsed.model, thinking: parsed.thinking };
    }

    async function splitVerb(params: VerbParams): Promise<CliToolResult> {
        const built = argvFor("split", params, process.env);
        if ("refused" in built) throw new Error(`cmux_orchestrate refused: ${built.refused}`);
        const result = await runCli("split", built.argv);
        const surfaceRef = surfaceRefFromOutput(result.content[0]?.text ?? "");
        const note = surfaceRef
            ? `new surface: ${surfaceRef}`
            : "the reply names no surface ref; call the tree verb to find the new pane's ref";
        return {
            content: [{ type: "text", text: `${result.content[0]?.text ?? ""}\n${note}` }],
            details: { ...result.details, ...(surfaceRef ? { surfaceRef } : {}) },
        };
    }

    const isDir = (p: string): boolean => {
        try {
            return fs.statSync(p).isDirectory();
        } catch {
            return false;
        }
    };

    async function bootVerb(params: VerbParams, ctx: ExtensionContext): Promise<CliToolResult> {
        const surface = surfaceProblem(params.surface);
        if (surface) throw new Error(`cmux_orchestrate refused: ${surface}`);
        if (params.lead === true && process.env.CMUX_PI_HOOKS_DISABLED === "1") {
            throw new Error("cmux_orchestrate refused: only the orchestrator (a session without the worker marker) may boot a lead; a lead or worker cannot mint leads");
        }
        if (process.env.CMUX_PI_HOOKS_DISABLED === "1" && params.agent !== "pi") {
            throw new Error("cmux_orchestrate refused: a lead may boot pi workers only; claude, codex and gemini panes carry no worker marker and no pi sandbox");
        }
        const cwdProblem = bootInputProblem(params, ctx.cwd, os.tmpdir(), isDir);
        if (cwdProblem) throw new Error(`cmux_orchestrate refused: ${cwdProblem}`);
        // Resolve once, now, before any await: the typed line carries this checked string and nothing re-reads the link.
        let checkedCwd: string | undefined;
        if (typeof params.cwd === "string") {
            const resolved = resolveBootCwd(params.cwd, ctx.cwd, os.tmpdir(), isDir);
            if ("problem" in resolved) throw new Error(`cmux_orchestrate refused: ${resolved.problem}`);
            checkedCwd = resolved.real;
        }
        const probe = await probeSurfaceKinds();
        if (probe.problem) throw new Error(`cmux_orchestrate refused: ${probe.problem}; call ping and tree to check the workspace`);
        const kind = probe.kinds.get(params.surface as string);
        if (kind === "agent") {
            throw new Error(
                `cmux_orchestrate refused: ${params.surface} already runs an agent; boot a fresh split (the split verb) or send prose to it (the send verb)`,
            );
        }
        if (kind === undefined) {
            throw new Error(`cmux_orchestrate refused: ${params.surface} does not exist in this workspace; call tree to find refs`);
        }
        const resolved = await resolveModel(params);
        if ("problem" in resolved) throw new Error(`cmux_orchestrate refused: ${resolved.problem}`);
        const line = buildBootLine({
            agent: params.agent as "pi" | "claude" | "codex" | "gemini",
            model: resolved.model,
            ...(resolved.thinking !== undefined ? { thinking: resolved.thinking } : {}),
            ...(params.private === true ? { private: true } : {}),
            ...(params.lead === true ? { lead: true } : {}),
            ...(checkedCwd !== undefined ? { cwd: checkedCwd } : {}),
        });
        const sendArgv = argvFor("send", { surface: params.surface, text: line }, process.env);
        if ("refused" in sendArgv) throw new Error(`cmux_orchestrate refused: ${sendArgv.refused}`);
        const sendResult = await runCli("send", sendArgv.argv);
        if (sendResult.details.exitCode !== 0 || sendResult.details.killed === true) {
            return {
                content: [
                    {
                        type: "text",
                        text: `${sendResult.content[0]?.text ?? ""}\nthe boot line was not delivered, so Enter was not pressed; the pane is unchanged`,
                    },
                ],
                details: { ...sendResult.details, verb: "boot", line },
            };
        }
        const enterArgv = argvFor("send-key", { surface: params.surface, key: "enter" }, process.env);
        if ("refused" in enterArgv) throw new Error(`cmux_orchestrate refused: ${enterArgv.refused}`);
        const enterResult = await runCli("send-key", enterArgv.argv);
        return {
            content: [
                {
                    type: "text",
                    text: `booted on ${params.surface}: ${line}\n${sendResult.content[0]?.text ?? ""}${enterResult.content[0]?.text ?? ""}`,
                },
            ],
            details: { verb: "boot", line, sendArgv, enterArgv, exitCode: enterResult.details.exitCode },
        };
    }

    async function sendVerb(params: VerbParams): Promise<CliToolResult> {
        const surface = surfaceProblem(params.surface);
        if (surface) throw new Error(`cmux_orchestrate refused: ${surface}`);
        const probe = await probeSurfaceKinds();
        if (probe.problem) {
            throw new Error(`cmux_orchestrate refused: ${probe.problem}; every pane counts as unsafe until the probe works`);
        }
        const kind = probe.kinds.get(params.surface as string);
        if (kind !== "agent") {
            throw new Error(
                `cmux_orchestrate refused: ${params.surface} shows ${kind === "shell" ? "a plain shell, not an agent" : "no pane"}; `
                + "boot an agent there first (the boot verb) and send prose to it",
            );
        }
        const risk = textRisk(params.text as string);
        if (risk) throw new Error(`cmux_orchestrate refused: ${risk}`);
        const own = await callerSurfaceRef();
        if ("problem" in own) throw new Error(`cmux_orchestrate refused: ${own.problem}; send is refused to stay safe`);
        if (params.surface === own.ref) {
            throw new Error("cmux_orchestrate refused: the target is this session's own pane (an agent typing to itself is a prompt-injection loop)");
        }
        const built = argvFor("send", params, process.env);
        if ("refused" in built) throw new Error(`cmux_orchestrate refused: ${built.refused}`);
        return await runCli("send", built.argv);
    }

    /** The wait loop: 15-second wait-for slices, a screen read between slices, bounded by the budget. */
    async function waitVerb(params: VerbParams, signal: AbortSignal | undefined): Promise<CliToolResult> {
        const surface = surfaceProblem(params.surface);
        if (surface) throw new Error(`cmux_orchestrate refused: ${surface}`);
        const token = tokenProblem(params.token);
        if (token) throw new Error(`cmux_orchestrate refused: ${token}`);
        const timeoutSeconds = typeof params.timeoutSeconds === "number" ? params.timeoutSeconds : 600;
        const statusOf = (status: string, slices: number, tail?: string): CliToolResult => ({
            content: [{ type: "text", text: `status: ${status}${tail ? `\n\n${tail}` : ""}` }],
            details: { verb: "wait", status, slices, ...(tail !== undefined ? { screenTail: tail } : {}) },
        });
        let waited = 0;
        let idle = 0;
        let slices = 0;
        let tail: string | undefined;
        while (waited < timeoutSeconds) {
            // The abort signal is honored between slices; a stopped wait can be called again with the same token.
            if (signal?.aborted) {
                throw new Error(`cmux_orchestrate: wait aborted by the caller after ${slices} slice(s); call again with the same token to resume`);
            }
            const slice = Math.min(15, timeoutSeconds - waited);
            let waitCode: number;
            try {
                const run = await exec("cmux", ["wait-for", params.token as string, "--timeout", String(slice)], WAIT_FOR_TIMEOUT_MS);
                waitCode = run.killed ? 1 : run.code;
            } catch {
                waitCode = 1;
            }
            slices++;
            waited += slice;
            if (waitCode === 0) return statusOf("signalled", slices);
            const readArgv = argvFor("read-screen", { surface: params.surface, lines: 40 }, process.env);
            if ("refused" in readArgv) throw new Error(`cmux_orchestrate refused: ${readArgv.refused}`);
            let screen = "";
            try {
                const read = await exec("cmux", readArgv.argv, EXEC_TIMEOUT_MS);
                screen = read.stdout;
            } catch {
                screen = "";
            }
            tail = screenTail(screen);
            const status = classifyScreen(screen);
            if (status === "prompt") return statusOf("prompt", slices, tail);
            if (status === "sandbox-stop") return statusOf("sandbox-stop", slices, tail);
            idle = status === "working" ? 0 : idle + 1;
            if (idle >= 4) return statusOf("idle", slices, tail);
        }
        return statusOf("timeout", slices, tail);
    }

    /** The only shell-command verb, and the only dialog: a human sees the exact line before it runs. */
    async function paneVerb(params: VerbParams, ctx: ExtensionContext): Promise<CliToolResult> {
        if (!ctx.hasUI) {
            throw new Error(
                "cmux_orchestrate refused: pane needs an interactive human to approve the command, and this session has none; "
                + "NEEDS_HUMAN: ask the human to run it in a terminal, or use run_outside_sandbox with a delegation",
            );
        }
        const textProblem = paneTextProblem(params.command, params.reason);
        if (textProblem) throw new Error(`cmux_orchestrate refused: ${textProblem}`);
        const message =
            `Run this in a new cmux pane, outside the sandbox?\n\n${params.command as string}\n\nReason: ${params.reason as string}`;
        const choice = await ctx.ui.select(message, ["No", "Allow once"], { timeout: PANE_DIALOG_TIMEOUT_MS });
        if (choice === undefined) {
            throw new Error(
                `cmux_orchestrate refused: no answer to the pane dialog (timeout or no human watching); NEEDS_HUMAN: ask the human to approve ${params.command as string}`,
            );
        }
        if (choice !== "Allow once") {
            throw new Error(`cmux_orchestrate refused: the human declined running ${params.command as string} in a new pane`);
        }
        const built = argvFor("pane", params, process.env);
        if ("refused" in built) throw new Error(`cmux_orchestrate refused: ${built.refused}`);
        return await runCli("pane", built.argv);
    }

    pi.registerTool({
        name: "cmux_orchestrate",
        label: "cmux orchestration (trusted)",
        executionMode: "sequential",
        description:
            "Drive the cmux terminal app: split panes, boot agent workers, send tasks, read screens, wait for results, tear down. "
            + "Runs in the pi process, outside the bash sandbox, with a closed verb set. Sandboxed bash cannot reach the cmux socket.",
        parameters: TOOL_PARAMETERS,
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            const problem = paramsProblem(params);
            if (problem) throw new Error(problem);
            if (!insideCmux(process.env)) {
                throw new Error(
                    "cmux_orchestrate refused: this session is not inside cmux (no CMUX_SURFACE_ID or no live CMUX_SOCKET_PATH); "
                    + "the tool drives the cmux app the session runs in",
                );
            }
            const verb = (params as { verb: string }).verb;
            // Read at call time, before any dispatch: a worker never reaches a dialog or a spawn verb.
            const worker = workerProblem(verb, process.env);
            if (worker) throw new Error(`cmux_orchestrate refused: ${worker}`);
            if (verb === "boot") return await bootVerb(params as VerbParams, ctx);
            if (verb === "send") return await sendVerb(params as VerbParams);
            if (verb === "split") return await splitVerb(params as VerbParams);
            if (verb === "wait") return await waitVerb(params as VerbParams, signal);
            if (verb === "pane") return await paneVerb(params as VerbParams, ctx);
            const built = argvFor(verb, params as VerbParams, process.env);
            if ("refused" in built) throw new Error(`cmux_orchestrate refused: ${built.refused}`);
            return await runCli(verb, built.argv);
        },
    });
}
