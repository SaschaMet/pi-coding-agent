import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import {
    argvFor,
    bootedProblem,
    bootInputProblem,
    resolveBootCwd,
    isThinkingLevel,
    modelLineOf,
    paneTextProblem,
    shortReadNote,
    buildBootLine,
    classifyScreen,
    enterProblem,
    insideCmux,
    inputBoxState,
    MODEL_LITERAL,
    probeWithRetry,
    readIsBusy,
    screenShowsDialog,
    screenTail,
    surfaceProblem,
    surfaceRefFromOutput,
    textRisk,
    tokenProblem,
    withTimeTag,
    WATCH_DEFAULT_MINUTES,
    WATCH_HINT_LINE,
    WATCH_IDLE_SECONDS,
    WATCH_PROBE_SECONDS,
    WATCH_SLICE_SECONDS,
    watchInputProblem,
    watchWakeTemplate,
    ALLOW_ONCE,
    DECLINE,
    TOOL_PARAMETERS,
    VERB_NAMES,
    VERB_PARAMETERS,
    workerProblem,
    subagentProblem,
    type VerbParams,
} from "./lib/cmux-orchestrate.ts";
// The owned-surface registries live in the lib module so the outside-sandbox
// runner can ask whether this session owns a surface; the accessors are
// re-exported here so existing importers keep working.
import {
    createdSurfaces as createdSurfacesRegistry,
    openWorkers as openWorkersRegistry,
    ownsSurface,
} from "./lib/cmux-orchestrate.ts";

export const openWorkers = openWorkersRegistry;
export const createdSurfaces = createdSurfacesRegistry;
import { launchesUnsandboxedAgent, parseProcessTable, UNSANDBOXED_AGENT_REFUSAL, type SurfaceKind } from "./lib/cmux-escape.ts";
import { isSubagentContext } from "./lib/delegations.ts";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { isAgentStartedEnv, isHumanSession, sessionFacts } from "./lib/session-kind.ts";
import { allowedLevels, allowedModels, defaultModelRolesPath, loadModelRoles, roleNames, type ModelRoles, type ThinkingLevel } from "./lib/model-roles.ts";
import { rolePromptProblem } from "./lib/role-system-prompt.ts";
import { loadAgentPolicy, reachableRoots } from "./lib/agent-policy.ts";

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
export const WAIT_FOR_TIMEOUT_MS = 20_000;
const PROBE_ARGS = ["top", "--all", "--processes", "--format", "tsv"];
// The send verify loop pauses before every screen read: the pane's TUI needs a moment to
// move the pasted text out of the input box, and reading too soon reads the text back.
const VERIFY_PAUSE_MS = 700;
const VERIFY_READS = 3;
// One wait slice is short enough that a waiting dialog is seen within seconds, and
// three idle reads are enough to call a worker idle inside a 30 s budget.
const WAIT_SLICE_SECONDS = 5;
const WAIT_IDLE_READS = 3;
// The longest single wait, in code as well as in the schema: a caller that loops on wait sees
// a waiting worker dialog within one wait, so the reaction time stays short.
const WAIT_MAX_SECONDS = 90;

type CliToolResult = { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> };
type ExecResult = { stdout: string; stderr: string; code: number; killed: boolean };

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

const SURFACE_CLOCKS = Symbol.for("pi.extensions.cmux-orchestrate.surface-clocks");

/** The surfaces this session owns: those it booted plus those its split or pane created. */
const ownedSurfaces = {
    has: (ref: string) => ownsSurface(ref),
};

/**
 * The per-surface clock of the surfaces this session booted, as `Map<surfaceRef, clock>`:
 * `boot` starts it, a `send` with `budgetSeconds` restarts it, `close` and the probe pruning
 * drop it. The send verb reads it to append the time tag; only this file writes it.
 */
export function surfaceClocks(): Map<string, { startedAt: number; budgetSeconds?: number }> {
    // SAFETY: the map holds only what this file put there — a clock shape keyed by surface
    // ref — so the double cast reads back our own shape; anything else is replaced below.
    const holder = globalThis as unknown as Record<symbol, unknown>;
    let clocks = holder[SURFACE_CLOCKS];
    if (!(clocks instanceof Map)) {
        clocks = new Map<string, { startedAt: number; budgetSeconds?: number }>();
        holder[SURFACE_CLOCKS] = clocks;
    }
    return clocks as Map<string, { startedAt: number; budgetSeconds?: number }>;
}

// An ambiguous pane's refusal and the way out: two panes share one tty, so neither the
// probe nor the registry alone proves which pane runs the agent this session booted.
const AMBIGUOUS_PANE_REFUSAL =
    "shares its tty with another pane, so the pane check cannot prove which pane runs the agent; " +
    "split again and boot the agent on the fresh pane, or send to a pane this session booted";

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

/** One answering target of a wait: the surface and token, plus the model line when the screen shows one. */
type WaitAnswer = { surface: string; token: string; modelLine?: string };

/**
 * The wait result: one line per answering target (a signalled target names its model line),
 * one line per other target so the caller knows what is still unwatched, and the details.
 */
function waitResult(
    targets: Array<{ surface: string; token: string }>,
    status: string,
    answers: WaitAnswer | WaitAnswer[] | undefined,
    slices: number,
    tail: string | undefined,
): CliToolResult {
    const answerList = answers === undefined ? [] : Array.isArray(answers) ? answers : [answers];
    const lines = [
        `status: ${status}`,
        // One line per answering target: a token signalled while wait ran is consumed,
        // so a signalled target listed like a still-waiting one would lose its done
        // signal for good.
        ...answerList.map(
            (answer) =>
                `target: ${answer.surface} ${answer.token}${status === "signalled" ? " signalled" : ""}${answer.modelLine !== undefined ? ` (${answer.modelLine})` : ""}`,
        ),
        // One line per other target, so the caller knows what is still unwatched.
        // The answers are copies (they carry the model line), so identity does not match.
        ...targets
            .filter((other) => !answerList.some((answer) => answer.surface === other.surface && answer.token === other.token))
            .map((other) => `target: ${other.surface} ${other.token}`),
    ];
    return {
        content: [{ type: "text", text: lines.join("\n") + (tail ? `\n\n${tail}` : "") + (status === "timeout" ? `\n${WATCH_HINT_LINE}` : "") }],
        details: {
            verb: "wait",
            status,
            slices,
            ...(answerList.length === 1
                ? { surface: answerList[0].surface, token: answerList[0].token, ...(answerList[0].modelLine !== undefined ? { modelLine: answerList[0].modelLine } : {}) }
                : {}),
            ...(answerList.length > 1 ? { signalled: answerList } : {}),
            ...(tail !== undefined ? { screenTail: tail } : {}),
        },
    };
}

export default function cmuxOrchestrateExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<symbol, boolean>;
    if (guardPi[REGISTERED]) return;
    guardPi[REGISTERED] = true;

    async function exec(command: string, args: string[], timeout: number): Promise<ExecResult> {
        return (await pi.exec(command, args, { timeout })) as ExecResult;
    }

    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

    /** Reads a pane's screen; a failed read returns undefined so callers can fail closed. */
    async function readScreenResult(surface: string): Promise<ExecResult | undefined> {
        const readArgv = argvFor("read-screen", { surface, lines: 40 }, process.env);
        if ("refused" in readArgv) throw new Error(`cmux_orchestrate refused: ${readArgv.refused}`);
        try {
            return await exec("cmux", readArgv.argv, EXEC_TIMEOUT_MS);
        } catch {
            return undefined;
        }
    }

    /** The screen text when the read succeeded; undefined when the read threw, exited non-zero or was killed. */
    async function readScreenText(surface: string): Promise<string | undefined> {
        const read = await readScreenResult(surface);
        if (read === undefined || read.code !== 0 || read.killed === true) return undefined;
        return read.stdout;
    }

    /**
     * Reads a pane's screen for classification; a failed read reads as empty. The post-paste
     * verification loops use this: there an empty screen legitimately means "nothing yet".
     */
    async function readScreen(surface: string): Promise<string> {
        const read = await readScreenResult(surface);
        return read?.stdout ?? "";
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
        // cmux top flakes once in a while, so the probe retries twice before a verb refuses.
        const probe = await probeWithRetry(
            async () => {
                const result = await exec("cmux", PROBE_ARGS, PROBE_TIMEOUT_MS);
                return { stdout: result.stdout, stderr: result.stderr, code: result.code, killed: result.killed };
            },
            pause,
        );
        if (probe.failed) return { kinds: new Map(), problem: `the pane check failed (${probe.problem})` };
        const kinds = parseProcessTable(probe.stdout);
        // A registry entry whose surface left the table is stale: the pane is gone. A failed
        // probe keeps every entry — pruning on a failed read could hide live workers.
        for (const ref of [...openWorkers().keys()]) {
            if (!kinds.has(ref)) {
                openWorkers().delete(ref);
                surfaceClocks().delete(ref);
            }
        }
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

    /** The lines cmux printed: a trailing newline ends the last line, it does not start an empty one. */
    function countScreenLines(stdout: string): number {
        if (stdout === "") return 0;
        const lines = stdout.split("\n");
        if (lines[lines.length - 1] === "") lines.pop();
        return lines.length;
    }

    /** read-screen with its own handler: a pane that holds fewer lines than asked must say so. */
    async function readScreenVerb(params: VerbParams): Promise<CliToolResult> {
        const built = argvFor("read-screen", params, process.env);
        if ("refused" in built) throw new Error(`cmux_orchestrate refused: ${built.refused}`);
        let result: ExecResult;
        try {
            result = await exec("cmux", built.argv, EXEC_TIMEOUT_MS);
        } catch (error) {
            throw new Error(`cmux_orchestrate: the cmux CLI could not run (${errorMessage(error)}); call ping to check the socket`);
        }
        const base = cliResult("read-screen", built.argv, result);
        const requested = params.lines;
        if (typeof requested !== "number") return base;
        const shown = countScreenLines(result.stdout);
        const note = shortReadNote(shown, requested);
        if (note === undefined) return base;
        return {
            content: [{ type: "text", text: `${base.content[0]?.text ?? ""}\n${note}` }],
            details: { ...base.details, shortRead: { shown, requested } },
        };
    }

    /** close tears a pane down; the registry entries go when the pane is gone for good. */
    async function closeVerb(params: VerbParams): Promise<CliToolResult> {
        // A lead shares the orchestrator's workspace, so closing a pane this session did not
        // boot or create could tear down the orchestrator's own pane; the owned check gates it.
        const surface = surfaceProblem(params.surface);
        if (surface) throw new Error(`cmux_orchestrate refused: ${surface}`);
        const booted = bootedProblem("close", params.surface as string, ownedSurfaces);
        if (booted) throw new Error(`cmux_orchestrate refused: ${booted}`);
        // A pane this session owns is torn down without asking again: force is the default,
        // and only an explicit force: false leaves the pane's own dialog standing.
        const built = argvFor("close", { ...params, force: params.force !== false }, process.env);
        if ("refused" in built) throw new Error(`cmux_orchestrate refused: ${built.refused}`);
        const result = await runCli("close", built.argv);
        const gone = result.details.exitCode === 0 || /not exist|not found|no such|unknown surface/i.test(result.content[0]?.text ?? "");
        // exit 0, or cmux saying the surface is already gone: no worker runs there either way.
        if (gone) {
            openWorkers().delete(params.surface as string);
            createdSurfaces().delete(params.surface as string);
            surfaceClocks().delete(params.surface as string);
            if (activeWatch !== undefined) {
                activeWatch.targets = activeWatch.targets.filter((target) => target.surface !== params.surface);
                if (activeWatch.targets.length === 0) {
                    stopWatch(activeWatch);
                    activeWatch = undefined;
                }
            }
        }
        return result;
    }

    async function splitVerb(params: VerbParams): Promise<CliToolResult> {
        const built = argvFor("split", params, process.env);
        if ("refused" in built) throw new Error(`cmux_orchestrate refused: ${built.refused}`);
        const result = await runCli("split", built.argv);
        const surfaceRef = surfaceRefFromOutput(result.content[0]?.text ?? "");
        // The fresh pane is this session's own even when its boot later fails: close must not
        // be refused for the boot that never happened. Only a successful create counts — the
        // ref parse falls back to any surface:N in the text, so a failed split that echoes the
        // anchor must not hand this session the anchor's pane.
        if (surfaceRef && result.details.exitCode === 0 && result.details.killed !== true) createdSurfaces().add(surfaceRef);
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
        // A marked session (a lead) shares the orchestrator's workspace: a boot line typed
        // into a shell pane it did not split would feed any prompt reading stdin there, and
        // a successful boot would then own that pane. Only the lead's own splits qualify.
        if (process.env.CMUX_PI_HOOKS_DISABLED === "1") {
            const created = bootedProblem("boot", params.surface as string, createdSurfaces());
            if (created) throw new Error(`cmux_orchestrate refused: ${created}`);
        }
        // A pi pane may boot inside a reachable project's .worktrees/ folder; every other
        // kind runs without the pi sandbox and keeps today's two parents. A failed policy
        // load means nothing is reachable.
        let reachable: readonly string[] = [];
        if (params.agent === "pi") {
            const policy = loadAgentPolicy();
            if (policy.ok) reachable = reachableRoots(policy.policy);
        }
        const cwdProblem = bootInputProblem(params, ctx.cwd, os.tmpdir(), isDir, reachable);
        if (cwdProblem) throw new Error(`cmux_orchestrate refused: ${cwdProblem}`);
        // Resolve once, now, before any await: the typed line carries this checked string and nothing re-reads the link.
        let checkedCwd: string | undefined;
        if (typeof params.cwd === "string") {
            const resolved = resolveBootCwd(params.cwd, ctx.cwd, os.tmpdir(), isDir, reachable);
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
        if (kind === "ambiguous") {
            // A booted surface must start as an unambiguous shell or a fresh split: typing a
            // boot line into a pane whose owner is unproven could hit the wrong pane.
            throw new Error(`cmux_orchestrate refused: ${params.surface} ${AMBIGUOUS_PANE_REFUSAL}`);
        }
        // boot presses its own Enter after the line, so a dialog on the target would be
        // answered by the agent: read the screen first, and refuse when it shows a dialog
        // or cannot be read.
        const screen = await readScreenText(params.surface as string);
        if (screen === undefined) {
            throw new Error(`cmux_orchestrate refused: ${params.surface}'s screen cannot be read; boot refuses to press Enter blind`);
        }
        if (screenShowsDialog(screen)) {
            throw new Error(`cmux_orchestrate refused: ${params.surface} shows a dialog only the human answers; answer it first (the read-screen verb)`);
        }
        const resolved = await resolveModel(params);
        if ("problem" in resolved) throw new Error(`cmux_orchestrate refused: ${resolved.problem}`);
        // The role reaches the boot line only for a pi pane started through modelRole, and
        // only when the loaded role file names it: the tab title must never carry a made-up name.
        const role = params.agent === "pi" && params.modelRole !== undefined ? (params.modelRole as string) : undefined;
        if (role !== undefined) {
            const loaded = loadedRoles();
            if ("problem" in loaded) throw new Error(`cmux_orchestrate refused: ${loaded.problem}; fix it or pass model instead`);
            const names = roleNames(loaded.roles);
            if (!names.includes(role)) {
                throw new Error(`cmux_orchestrate refused: modelRole ${role} is not a role the roles file names; use one of ${names.join(", ")}`);
            }
            // A role with its own prompt must load it: a bad prompt file refuses the
            // boot before any keystroke, the same fail-closed rule the Agent guard uses.
            const promptProblem = rolePromptProblem(loaded.roles, role);
            if (promptProblem !== undefined) {
                throw new Error(`cmux_orchestrate refused: role ${role} has its own system prompt, but ${promptProblem}`);
            }
        }
        const line = buildBootLine({
            agent: params.agent as "pi" | "claude" | "codex" | "gemini",
            model: resolved.model,
            ...(resolved.thinking !== undefined ? { thinking: resolved.thinking } : {}),
            ...(params.private === true ? { private: true } : {}),
            ...(params.lead === true ? { lead: true } : {}),
            ...(role !== undefined ? { role } : {}),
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
        if (enterResult.details.exitCode !== 0 || enterResult.details.killed === true) {
            return {
                content: [
                    {
                        type: "text",
                        text: `booted on ${params.surface}: ${line}\n${sendResult.content[0]?.text ?? ""}${enterResult.content[0]?.text ?? ""}\nthe Enter key failed, so the boot line was not submitted; the pane holds an unsubmitted line`,
                    },
                ],
                details: { verb: "boot", line, sendArgv, enterArgv, exitCode: enterResult.details.exitCode },
            };
        }
        // The worker is up from this session's point of view: the sleep rule and the
        // ambiguous-pane rule now count this pane as this session's own, and the clock
        // the send verb tags its texts with starts here.
        openWorkers().set(params.surface as string, { agent: params.agent as string });
        surfaceClocks().set(params.surface as string, { startedAt: Date.now() });
        return {
            content: [
                {
                    type: "text",
                    text: `booted on ${params.surface}: ${line}\n${sendResult.content[0]?.text ?? ""}${enterResult.content[0]?.text ?? ""}\n${WATCH_HINT_LINE}`,
                },
            ],
            details: { verb: "boot", line, sendArgv, enterArgv, exitCode: enterResult.details.exitCode },
        };
    }

    /**
     * The text to paste: a budgetSeconds send restarts the surface's clock, and the time tag
     * is appended unless the text already holds one or the surface has no recorded clock.
     */
    function clockedText(surface: string, params: VerbParams): string {
        const clock = surfaceClocks().get(surface);
        if (typeof params.budgetSeconds === "number" && clock !== undefined) {
            clock.startedAt = Date.now();
            clock.budgetSeconds = params.budgetSeconds;
        }
        return withTimeTag(params.text as string, clock, Date.now());
    }

    /** The send flow: paste, one Enter, then read the input box until it empties — the text is never typed twice. */
    async function sendVerb(params: VerbParams, ctx: ExtensionContext): Promise<CliToolResult> {
        const surface = surfaceProblem(params.surface);
        if (surface) throw new Error(`cmux_orchestrate refused: ${surface}`);
        // A session that is not the human's own shares the orchestrator's workspace: prose it
        // pastes into a pane it did not boot or create reads there as a human turn, so its send
        // goes only to a surface it owns, before any screen read or paste. The human's own
        // session keeps its reach (any probe-agent pane, needed after a pi restart).
        if (!isHumanSession(sessionFacts(pi, ctx))) {
            const owned = bootedProblem("send", params.surface as string, ownedSurfaces);
            if (owned) throw new Error(`cmux_orchestrate refused: ${owned}`);
        }
        const text = clockedText(params.surface as string, params);
        const probe = await probeSurfaceKinds();
        if (probe.problem) {
            throw new Error(`cmux_orchestrate refused: ${probe.problem}; every pane counts as unsafe until the probe works`);
        }
        const kind = probe.kinds.get(params.surface as string);
        if (kind === "shell") {
            throw new Error(
                `cmux_orchestrate refused: ${params.surface} shows a plain shell, not an agent; `
                    + "boot an agent there first (the boot verb) and send prose to it",
            );
        }
        if (kind === undefined) {
            throw new Error(`cmux_orchestrate refused: ${params.surface} shows no pane; boot an agent there first (the boot verb) and send prose to it`);
        }
        if (kind === "ambiguous" && !openWorkers().has(params.surface as string)) {
            throw new Error(`cmux_orchestrate refused: ${params.surface} ${AMBIGUOUS_PANE_REFUSAL}`);
        }
        // One screen read before anything is typed, for every pane kind: an open dialog
        // answers to the human only, and the Enter below would pick its highlighted default.
        // A read that cannot be read leaves the paste and the Enter blind, so send refuses.
        const screen = await readScreenText(params.surface as string);
        if (screen === undefined) {
            throw new Error(`cmux_orchestrate refused: ${params.surface}'s screen cannot be read; send refuses to paste or press Enter blind`);
        }
        if (screenShowsDialog(screen)) {
            throw new Error(`cmux_orchestrate refused: ${params.surface} shows a dialog only the human answers; answer it first (the read-screen verb)`);
        }
        const boxProblem = kind === "ambiguous" ? ambiguousBoxProblem(params.surface as string, screen, text) : undefined;
        if (boxProblem) throw new Error(`cmux_orchestrate refused: ${boxProblem}`);
        const risk = textRisk(text);
        if (risk) throw new Error(`cmux_orchestrate refused: ${risk}`);
        const own = await callerSurfaceRef();
        if ("problem" in own) throw new Error(`cmux_orchestrate refused: ${own.problem}; send is refused to stay safe`);
        if (params.surface === own.ref) {
            throw new Error("cmux_orchestrate refused: the target is this session's own pane (an agent typing to itself is a prompt-injection loop)");
        }
        const built = argvFor("send", { ...params, paste: true, text }, process.env);
        if ("refused" in built) throw new Error(`cmux_orchestrate refused: ${built.refused}`);
        const paste = await runCli("send", built.argv);
        const notDelivered = (message: string): CliToolResult => ({
            content: [{ type: "text", text: `${paste.content[0]?.text ?? ""}\n${message}\n${WATCH_HINT_LINE}` }],
            details: { ...paste.details, verb: "send", status: "not-delivered" },
        });
        if (paste.details.exitCode !== 0 || paste.details.killed === true) {
            // The paste failed (for example the box held a draft): an Enter would submit
            // someone else's text, so nothing else is pressed.
            return notDelivered("the text was not delivered, so Enter was not pressed; the pane is unchanged");
        }
        if (kind === "ambiguous" && !(await pasteLanded(params.surface as string, text))) {
            return notDelivered(
                "the box did not come to hold the pasted text, so Enter was not pressed; "
                    + "the text may sit in the box unsent; read the screen before sending again",
            );
        }
        const enterArgv = argvFor("send-key", { surface: params.surface, key: "enter" }, process.env);
        if ("refused" in enterArgv) throw new Error(`cmux_orchestrate refused: ${enterArgv.refused}`);
        await runCli("send-key", enterArgv.argv);
        return await verifySubmit(params.surface as string, text, built.argv, enterArgv.argv);
    }

    /**
     * Why an ambiguous pane's input box is not safe to type into yet, or undefined when it
     * is. The box must be empty: the registry and the box prove the pane, and an earlier
     * send that reported not-delivered leaves its text sitting in the box.
     */
    function ambiguousBoxProblem(surface: string, screen: string, text: string): string | undefined {
        const state = inputBoxState(screen, text);
        if (state === "unknown") {
            // The registry proves this session booted the pane; the screen proves an agent
            // input box is on it. Either missing and the pane is not proven safe: fail closed.
            return `${surface} ${AMBIGUOUS_PANE_REFUSAL}`;
        }
        if (state === "holds-text") {
            // Pasting into a box that already holds text and pressing Enter would deliver
            // the text twice, and the text is never typed twice.
            return `${surface} shows an input box that already holds text; read the screen, and let the worker take or clear the text before sending again`;
        }
        return undefined;
    }

    /**
     * Whether the paste landed in an ambiguous pane's box: paused reads until the box
     * holds the pasted text, at most three. pi redraws asynchronously, so every read
     * waits out the same pause the verify loop uses; an unpause read would race the
     * redraw and call the paste lost while the text sits in the box. Only a box that
     * came to hold the text gets the Enter: an exited pi leaves its empty box on screen
     * with the shell prompt below it, and the pasted text plus Enter would run in the
     * shell.
     */
    async function pasteLanded(surface: string, text: string): Promise<boolean> {
        for (let read = 0; read < VERIFY_READS; read++) {
            await pause(VERIFY_PAUSE_MS);
            if (inputBoxState(await readScreen(surface), text) === "holds-text") return true;
        }
        return false;
    }

    /** The verify half of send: pause before every read, up to three reads, then at most one more Enter. */
    async function verifySubmit(
        surface: string,
        text: string,
        sendArgv: string[],
        enterArgv: string[],
    ): Promise<CliToolResult> {
        const reads: string[] = [];
        const box = async (): Promise<ReturnType<typeof inputBoxState>> => {
            await pause(VERIFY_PAUSE_MS);
            const screen = await readScreen(surface);
            reads.push(screen);
            return inputBoxState(screen, text);
        };
        const statusOf = (status: string, tail?: string): CliToolResult => ({
            content: [{ type: "text", text: `status: ${status}${tail ? `\n\n${tail}` : ""}\n${WATCH_HINT_LINE}` }],
            details: { verb: "send", status, sendArgv, enterArgv, reads: reads.length, ...(tail !== undefined ? { screenTail: tail } : {}) },
        });
        for (let read = 0; read < VERIFY_READS; read++) {
            const state = await box();
            if (state === "empty") return statusOf("submitted");
            if (state === "unknown") return statusOf("unverified", screenTail(reads.at(-1)!));
        }
        // The box kept the text through three reads (~2 s): one more Enter cannot
        // double-submit — the box still holds the text — where retyping could.
        await runCli("send-key", enterArgv);
        const state = await box();
        if (state === "empty") return statusOf("submitted");
        if (state === "unknown") return statusOf("unverified", screenTail(reads.at(-1)!));
        return statusOf("unsent", screenTail(reads.at(-1)!));
    }

    /** The wait verb's targets: the array form or the single surface+token form, never both. */
    function waitTargets(params: VerbParams): Array<{ surface: string; token: string }> {
        if (params.targets !== undefined) {
            if (params.surface !== undefined || params.token !== undefined) {
                throw new Error("cmux_orchestrate refused: give either targets or one surface and token, not both");
            }
            const targets = params.targets as Array<{ surface: string; token: string }>;
            for (const target of targets) {
                const surface = surfaceProblem(target.surface);
                if (surface) throw new Error(`cmux_orchestrate refused: ${surface}`);
                const token = tokenProblem(target.token);
                if (token) throw new Error(`cmux_orchestrate refused: ${token}`);
            }
            return targets;
        }
        if (params.surface === undefined || params.token === undefined) {
            throw new Error("cmux_orchestrate refused: wait needs targets, or one surface and token");
        }
        const surface = surfaceProblem(params.surface);
        if (surface) throw new Error(`cmux_orchestrate refused: ${surface}`);
        const token = tokenProblem(params.token);
        if (token) throw new Error(`cmux_orchestrate refused: ${token}`);
        return [{ surface: params.surface as string, token: params.token as string }];
    }

    /** The wait loop: 5-second slices, every target's wait-for concurrent, one screen read per target after each slice. */
    async function waitVerb(params: VerbParams, signal: AbortSignal | undefined): Promise<CliToolResult> {
        // The cap holds in code as well as in the schema: 90 s is the longest, so a caller
        // looping on wait notices a waiting worker dialog within one wait.
        const requested = typeof params.timeoutSeconds === "number" ? params.timeoutSeconds : 60;
        const timeoutSeconds = Math.min(Math.max(requested, WAIT_SLICE_SECONDS), WAIT_MAX_SECONDS);
        const targets = waitTargets(params);
        const statusOf = (status: string, answers: WaitAnswer | WaitAnswer[] | undefined, slices: number, tail?: string): CliToolResult =>
            waitResult(targets, status, answers, slices, tail);
        const takeover = await takeOverWatchSlice(targets);
        if (takeover !== undefined) return statusOf("signalled", takeover, 0);
        let waited = 0;
        let slices = 0;
        const idleReads = new Map<string, number>();
        // The previous read per target, so a screen that moved reads as work in progress.
        const lastScreens = new Map<string, string>();
        while (waited < timeoutSeconds) {
            // The abort signal is honored between slices; a stopped wait can be called again with the same token.
            if (signal?.aborted) {
                throw new Error(`cmux_orchestrate: wait aborted by the caller after ${slices} slice(s); call again with the same token to resume`);
            }
            const slice = Math.min(WAIT_SLICE_SECONDS, timeoutSeconds - waited);
            // Every target's wait-for runs in this slice together, so a signal on any target
            // is seen even while the others are still waiting.
            const sliceStart = Date.now();
            const codes = await Promise.all(
                targets.map(async (target) => {
                    try {
                        const run = await exec("cmux", ["wait-for", target.token, "--timeout", String(slice)], WAIT_FOR_TIMEOUT_MS);
                        return run.killed ? 1 : run.code;
                    } catch {
                        return 1;
                    }
                }),
            );
            slices++;
            const signalled = targets.filter((_target, index) => codes[index] === 0);
            // A signal returns at once; anything else spends the whole slice, so a wait-for
            // that fails at once (exec error, instant non-zero) cannot bunch the reads into
            // a hot loop and starve the 5-s idle-read spacing.
            if (signalled.length > 0) {
                // One screen read per answering target fills the model line the lead compares
                // with the model it booted.
                const answers = await Promise.all(
                    signalled.map(async (target) => ({ ...target, modelLine: modelLineOf(await readScreen(target.surface)) })),
                );
                return statusOf("signalled", answers, slices);
            }
            const spent = Date.now() - sliceStart;
            if (spent < slice * 1000) await pause(slice * 1000 - spent);
            waited += slice;
            for (const target of targets) {
                const screen = await readScreen(target.surface);
                const status = classifyScreen(screen);
                if (status === "prompt") return statusOf("prompt", { ...target, modelLine: modelLineOf(screen) }, slices, screenTail(screen));
                if (status === "sandbox-stop") return statusOf("sandbox-stop", { ...target, modelLine: modelLineOf(screen) }, slices, screenTail(screen));
                // Two busy signals, because one is not enough: a narrow pane cuts the busy line
                // off the screen while the worker runs, and its token counters still move.
                const previous = lastScreens.get(target.token);
                lastScreens.set(target.token, screen);
                const busy = readIsBusy(status, previous, screen);
                // Three consecutive non-working reads make an idle worker, even inside a 30 s budget.
                const idle = busy ? 0 : (idleReads.get(target.token) ?? 0) + 1;
                idleReads.set(target.token, idle);
                if (idle >= WAIT_IDLE_READS) return statusOf("idle", { ...target, modelLine: modelLineOf(screen) }, slices, screenTail(screen));
            }
        }
        return statusOf("timeout", undefined, slices);
    }

    // One watch per session. The state lives in this closure, never on globalThis, so a second
    // session in the same process gets its own watch and cannot replace the first.
    interface WatchState {
        targets: Array<{ surface: string; token: string }>;
        registeredAt: number;
        deadlineAt: number;
        lastScreens: Map<string, string>;
        idleReads: Map<string, number>;
        cancelled: boolean;
        timer: ReturnType<typeof setTimeout> | undefined;
        inFlight: Promise<{ surface: string; token: string } | undefined> | undefined;
    }
    let activeWatch: WatchState | undefined;
    /**
     * Cancelling a watch: the flag ends the loop at its next stop check. Clearing the timer
     * does not wake a loop parked in a slice pause — the pause never resolves, so the loop
     * never resumes (no further exec, no message); the parked closure is garbage once nothing
     * references the watch.
     */
    function stopWatch(watch: WatchState): void {
        watch.cancelled = true;
        if (watch.timer !== undefined) {
            clearTimeout(watch.timer);
            watch.timer = undefined;
        }
    }

    /**
     * An in-flight slice settled within the wait-for exec timeout: the target it signalled, or undefined
     * when it signalled nothing, threw, or outlived the bound. A thrown exec must not reject the taker.
     */
    async function settledSlice(slice: Promise<{ surface: string; token: string } | undefined>): Promise<{ surface: string; token: string } | undefined> {
        return Promise.race([slice.catch(() => undefined), pause(WAIT_FOR_TIMEOUT_MS).then(() => undefined)]);
    }

    /**
     * A token signalled while a waiter ran is consumed, so two wait-for callers on one token
     * lose the done signal for the loser: a wait overlapping a live watch takes its in-flight
     * slice over instead of racing it. Returns the target that slice signalled when this wait
     * takes it over, and undefined when no live watch overlaps these targets.
     */
    async function takeOverWatchSlice(targets: Array<{ surface: string; token: string }>): Promise<WaitAnswer | undefined> {
        const live = activeWatch;
        if (live === undefined || live.cancelled) return undefined;
        const overlap = targets.some((target) =>
            live.targets.some((watched) => watched.surface === target.surface && watched.token === target.token),
        );
        if (!overlap) return undefined;
        stopWatch(live);
        // The foreground wait took this watch's in-flight slice: drop the watch so it sends
        // nothing and the next watch call claims no replacement.
        activeWatch = undefined;
        const slice = live.inFlight;
        if (slice === undefined) return undefined;
        // A thrown exec must not reject the takeover, so the wait runs its own loop instead.
        const handed = await settledSlice(slice);
        if (handed !== undefined && targets.some((target) => target.surface === handed.surface && target.token === handed.token)) {
            return handed;
        }
        return undefined;
    }

    // The shutdown drops the watch: this drop is the alive guard, so a shut-down session
    // receives nothing.
    pi.on("session_shutdown", () => {
        if (activeWatch !== undefined) {
            stopWatch(activeWatch);
            activeWatch = undefined;
        }
    });

    // A thrown exec ends the watch with one error rather than a silent death.
    async function runWatchLoop(watch: WatchState): Promise<void> {
        // The one wake-up: the watch is gone first so a second event cannot send, then the message.
        // A send into a gone session throws; the catch only drops the watch, never the host.
        const fire = (kind: string, surface: string, token: string): void => {
            if (activeWatch !== watch) return;
            activeWatch = undefined;
            const elapsedMin = Math.floor((Date.now() - watch.registeredAt) / 60_000);
            try {
                pi.sendMessage(
                    { customType: "cmux-watch", display: true, content: watchWakeTemplate(kind, surface, token, elapsedMin) },
                    { deliverAs: "followUp", triggerTurn: true },
                );
            } catch {
                // a send into a gone session throws; dropping the watch is the safe outcome
            }
        };
        // A replaced or cancelled watch stops silently: no further exec and no wake-up.
        const stopped = (): boolean => activeWatch !== watch || watch.cancelled;
        // The registration pass and the per-slice pass share this read-and-fire; undefined means
        // the watch stopped or fired, so the caller returns.
        const classify = async (target: { surface: string; token: string }) => {
            const screen = await readScreen(target.surface);
            if (stopped()) return undefined;
            const status = classifyScreen(screen);
            if (status === "prompt") {
                fire("prompt", target.surface, target.token);
                return undefined;
            }
            if (status === "sandbox-stop") {
                fire("sandbox-stop", target.surface, target.token);
                return undefined;
            }
            return { screen, status };
        };
        // The gone check is read-only: a background timer must not change what the foreground
        // verbs and the sleep guard see mid-turn, so it parses the table and prunes nothing.
        const goneCheck = async (): Promise<void> => {
            const probe = await probeWithRetry(
                async () => {
                    const result = await exec("cmux", PROBE_ARGS, PROBE_TIMEOUT_MS);
                    return { stdout: result.stdout, stderr: result.stderr, code: result.code, killed: result.killed };
                },
                pause,
            );
            if (probe.failed) return;
            const kinds = parseProcessTable(probe.stdout);
            const gone = watch.targets.find((target) => !kinds.has(target.surface));
            if (gone) fire("gone", gone.surface, gone.token);
        };
        try {
            // The slice of the watch this one replaced is this watch's first in-flight slice, so a foreground
            // wait or a second replacement finds it: its wait-for may consume a token nobody else reports.
            const inherited = watch.inFlight;
            if (inherited !== undefined) {
                const handed = await settledSlice(inherited);
                if (stopped()) return;
                if (handed !== undefined && watch.targets.some((target) => target.surface === handed.surface && target.token === handed.token)) {
                    fire("signalled", handed.surface, handed.token);
                    return;
                }
            }
            for (const target of watch.targets) {
                const read = await classify(target);
                if (read === undefined) return;
                watch.lastScreens.set(target.surface, read.screen);
            }
            let lastProbeAt = Date.now();
            await goneCheck();
            while (true) {
                if (stopped()) return;
                if (Date.now() >= watch.deadlineAt) {
                    fire("deadline", "", "");
                    return;
                }
                if (Date.now() - lastProbeAt >= WATCH_PROBE_SECONDS * 1000) {
                    lastProbeAt = Date.now();
                    await goneCheck();
                    if (stopped()) return;
                }
                const sliceStart = Date.now();
                // Every target's wait-for runs together; a thrown exec ends the watch with one error.
                // The slice promise lives on the watch so a foreground wait on the same token can
                // take its result over: a signalled token is consumed, and a second wait-for loses it.
                const sliceTargets = watch.targets;
                const slice = Promise.all(
                    sliceTargets.map(async (target) => {
                        const run = await exec("cmux", ["wait-for", target.token, "--timeout", String(WATCH_SLICE_SECONDS)], WAIT_FOR_TIMEOUT_MS);
                        return run.killed ? 1 : run.code;
                    }),
                ).then((codes) => {
                    const signalled = sliceTargets.filter((_target, index) => codes[index] === 0);
                    return signalled.length > 0 ? signalled[0] : undefined;
                });
                watch.inFlight = slice;
                const signalled = await slice;
                if (stopped()) return;
                if (signalled !== undefined) {
                    fire("signalled", signalled.surface, signalled.token);
                    return;
                }
                // The slice spends its whole length even when the execs return early, so a failing
                // wait-for cannot bunch the reads into a hot loop.
                const remaining = WATCH_SLICE_SECONDS * 1000 - (Date.now() - sliceStart);
                if (remaining > 0) {
                    await new Promise<void>((resolve) => {
                        const timer = setTimeout(resolve, remaining);
                        watch.timer = timer;
                        timer.unref?.();
                    });
                }
                if (stopped()) return;
                for (const target of watch.targets) {
                    const read = await classify(target);
                    if (read === undefined) return;
                    const previous = watch.lastScreens.get(target.surface);
                    watch.lastScreens.set(target.surface, read.screen);
                    const busy = readIsBusy(read.status, previous, read.screen);
                    const idle = busy ? 0 : (watch.idleReads.get(target.surface) ?? 0) + 1;
                    watch.idleReads.set(target.surface, idle);
                    if (idle * WATCH_SLICE_SECONDS >= WATCH_IDLE_SECONDS) {
                        fire("idle", target.surface, target.token);
                        return;
                    }
                }
            }
        } catch {
            // The error wake-up carries no error text: CLI output and screen text never reach the owner.
            fire("error", "", "");
        }
    }

    async function watchVerb(params: VerbParams): Promise<CliToolResult> {
        const problem = watchInputProblem(params);
        if (problem) throw new Error(`cmux_orchestrate refused: ${problem}`);
        const targets = params.targets as Array<{ surface: string; token: string }>;
        for (const target of targets) {
            if (!ownsSurface(target.surface)) {
                throw new Error(`cmux_orchestrate refused: watch only watches surfaces this session owns; ${target.surface} is not one`);
            }
        }
        const deadlineMinutes = typeof params.deadlineMinutes === "number" ? params.deadlineMinutes : WATCH_DEFAULT_MINUTES;
        const previous = activeWatch;
        if (previous !== undefined) {
            stopWatch(previous);
        }
        const replaced = previous !== undefined;
        const registeredAt = Date.now();
        const watch: WatchState = {
            targets,
            registeredAt,
            deadlineAt: registeredAt + deadlineMinutes * 60_000,
            lastScreens: new Map(),
            idleReads: new Map(),
            cancelled: false,
            timer: undefined,
            inFlight: previous?.inFlight,
        };
        activeWatch = watch;
        void runWatchLoop(watch);
        const lines = [
            "status: armed",
            ...targets.map((target) => `target: ${target.surface} ${target.token}`),
            `deadlineMinutes: ${deadlineMinutes}`,
            `endsAt: ${new Date(watch.deadlineAt).toISOString()}`,
        ];
        if (replaced) lines.push("replaced the earlier watch");
        return {
            content: [{ type: "text", text: lines.join("\n") }],
            details: { verb: "watch", status: "armed", replaced, deadlineMinutes, targets },
        };
    }

    /** The only shell-command verb, and the only dialog: a human sees the exact line before it runs. */
    async function paneVerb(params: VerbParams, ctx: ExtensionContext): Promise<CliToolResult> {
        // pane asks a human to approve the command, and an agent-started session shows no
        // dialog, so it never reaches one: the command goes to the first agent instead.
        if (isAgentStartedEnv(process.env)) {
            throw new Error(
                "cmux_orchestrate refused: pane asks a human to approve the command, and an agent-started session shows no dialog; "
                + "report the command to the first agent instead",
            );
        }
        if (!ctx.hasUI) {
            throw new Error(
                "cmux_orchestrate refused: pane needs an interactive human to approve the command, and this session has none; "
                + "NEEDS_HUMAN: ask the human to run it in a terminal, or use run_outside_sandbox with a delegation",
            );
        }
        const textProblem = paneTextProblem(params.command, params.reason);
        if (textProblem) throw new Error(`cmux_orchestrate refused: ${textProblem}`);
        if (launchesUnsandboxedAgent(params.command as string)) throw new Error(`cmux_orchestrate refused: ${UNSANDBOXED_AGENT_REFUSAL}`);
        const message =
            `Run this in a new cmux pane, outside the sandbox?\n\n${params.command as string}\n\nReason: ${params.reason as string}`;
        // The approving option first: Enter approves. No agent can press it:
        // agent-started sessions show no dialog, and send-key refuses Enter on one.
        const choice = await ctx.ui.select(message, [ALLOW_ONCE, DECLINE]);
        if (choice === undefined) {
            throw new Error(
                `cmux_orchestrate refused: no answer to the pane dialog (dismissed, or no human watching); NEEDS_HUMAN: ask the human to approve ${params.command as string}`,
            );
        }
        if (choice !== ALLOW_ONCE) {
            throw new Error(`cmux_orchestrate refused: the human declined running ${params.command as string} in a new pane`);
        }
        const built = argvFor("pane", params, process.env);
        if ("refused" in built) throw new Error(`cmux_orchestrate refused: ${built.refused}`);
        const result = await runCli("pane", built.argv);
        // The pane the human allowed is this session's own. Only a successful create counts:
        // the ref parse falls back to any surface:N in the text, so a failed open must not
        // hand this session a ref the error merely echoes.
        const surfaceRef = surfaceRefFromOutput(result.content[0]?.text ?? "");
        if (surfaceRef && result.details.exitCode === 0 && result.details.killed !== true) createdSurfaces().add(surfaceRef);
        return result;
    }

    pi.registerTool({
        name: "cmux_orchestrate",
        label: "cmux orchestration (trusted)",
        executionMode: "sequential",
        description:
            "Drive the cmux terminal app: split panes, boot agent workers, send tasks, read screens, wait for results, tear down. "
            + "Runs in the pi process, outside the bash sandbox, with a closed verb set. Sandboxed bash cannot reach the cmux socket. "
            + "send pastes the text and presses Enter itself, then verifies the pane's input box emptied (status submitted, unsent or unverified). "
            + "send appends the [time: …] tag itself from the clock boot starts and budgetSeconds resets, and close forces by default on a pane this session owns. "
            + "wait takes 10, 30, 60 or 90 s (default 60, capped at 90), can watch up to 8 surfaces at once, and returns the first answer. "
            + "watch arms one background watch per session on surfaces this session owns and wakes the session once on the first event; use it for a wait that spans turns, while wait is for a short wait inside one turn.",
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
            // A subagent shares this process's env and owned-pane registries, so the worker marker
            // and the owned check cannot tell it from its parent; its system prompt can.
            if (isSubagentContext(ctx)) {
                const sub = subagentProblem(verb);
                if (sub) throw new Error(`cmux_orchestrate refused: ${sub}`);
            }
            if (verb === "boot") return await bootVerb(params as VerbParams, ctx);
            if (verb === "send") return await sendVerb(params as VerbParams, ctx);
            if (verb === "split") return await splitVerb(params as VerbParams);
            if (verb === "wait") return await waitVerb(params as VerbParams, signal);
            if (verb === "watch") return await watchVerb(params as VerbParams);
            if (verb === "close") return await closeVerb(params as VerbParams);
            if (verb === "read-screen") return await readScreenVerb(params as VerbParams);
            if (verb === "pane") return await paneVerb(params as VerbParams, ctx);
            if (verb === "send-key") {
                // A lead shares the orchestrator's workspace, so an Enter on a pane this session
                // did not boot or create could answer that pane's approval dialog. The owned
                // check gates the verb here — boot and send press their own Enter on their own
                // surfaces and never pass through this check; boot reads the target screen
                // first, so a dialog refuses the boot before any key.
                const surface = surfaceProblem(params.surface);
                if (surface) throw new Error(`cmux_orchestrate refused: ${surface}`);
                const booted = bootedProblem("send-key", params.surface as string, ownedSurfaces);
                if (booted) throw new Error(`cmux_orchestrate refused: ${booted}`);
                if (params.key === "enter") {
                    // Enter answers a dialog. Only a human answers dialogs, so an agent's Enter
                    // goes through only onto an agent input box — and a screen that cannot be
                    // read is no box at all: the key is refused.
                    const screen = await readScreenText(params.surface as string);
                    if (screen === undefined) {
                        throw new Error(`cmux_orchestrate refused: ${params.surface}'s screen cannot be read; Enter refuses to press blind`);
                    }
                    const problem = enterProblem(screen);
                    if (problem) throw new Error(`cmux_orchestrate refused: ${problem}`);
                }
            }
            const built = argvFor(verb, params as VerbParams, process.env);
            if ("refused" in built) throw new Error(`cmux_orchestrate refused: ${built.refused}`);
            return await runCli(verb, built.argv);
        },
    });
}
