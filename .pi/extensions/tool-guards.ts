import os from "node:os";
import type {
    ExtensionAPI,
    ExtensionContext,
    ToolCallEvent,
    ToolCallEventResult,
    ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { checkCmuxSurface } from "./lib/cmux-guard.ts";
import { guardsStandDown, sessionFacts } from "./lib/session-kind.ts";
import {
    findEscapes,
    literalSurfaceRefs,
    parseProcessTable,
    type EscapeFinding,
    type SurfaceKind,
} from "./lib/cmux-escape.ts";
import { probeWithRetry } from "./lib/cmux-orchestrate.ts";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { sleepRefusal } from "./lib/sleep-guard.ts";
import {
    callKey,
    checkRepeat,
    emptyRepeatState,
    isReadonlySession,
    isSanctionedPoll,
    readonlyBashViolation,
    recordResult,
    resultKey,
} from "./lib/tool-guards.ts";

const TOOL_GUARDS_REGISTERED = Symbol.for("pi.extensions.tool-guards.registered");
/** The sanctioned unsandboxed route: it carries its own human gate (dialog or human-owned delegation) and audit. */
const OUTSIDE_TOOL = "run_outside_sandbox";

const BLOCK_REASON =
    "[LOOP] This exact call already returned the same result twice. Do not run it again. Read the result, change the approach, or stop and report what failed.";
const STOP_REASON = "[LOOP] Repeated a blocked call. The run is aborted so the user can step in.";

const PROBE_ARGS = ["top", "--all", "--processes", "--format", "tsv"];
/** The open-worker registry cmux-orchestrate.ts owns: surfaces this session booted and has not closed. Only the count is read here. */
const OPEN_WORKERS = Symbol.for("pi.extensions.cmux-orchestrate.open-workers");

/** How many worker panes this session booted and has not closed; a missing or non-Map registry counts as none. */
function openWorkerCount(): number {
    // SAFETY: globalThis carries no symbol index signature in TypeScript, and only cmux-orchestrate.ts writes this key; anything but a Map reads as zero, never as a wrong count.
    const registry = (globalThis as unknown as Record<symbol, unknown>)[OPEN_WORKERS];
    return registry instanceof Map ? registry.size : 0;
}

/** One pause between pane probe attempts: `cmux top` flakes once in a while (task 349d). */
const probePause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Which surfaces run an agent. A probe failure after three attempts gives an empty map, so every pane counts as a plain shell; `failed` marks that the map came from a failed probe, not a real reading. */
async function probeSurfaceKinds(pi: ExtensionAPI): Promise<{ kinds: Map<string, SurfaceKind>; failed: boolean }> {
    const probe = await probeWithRetry(() => pi.exec("cmux", PROBE_ARGS, { timeout: 3000 }), probePause);
    if (probe.failed) return { kinds: new Map(), failed: true };
    return { kinds: parseProcessTable(probe.stdout), failed: false };
}

function escapeReason(pi: ExtensionAPI, findings: EscapeFinding[], ending: string, probeFailed = false): string {
    const route = pi.getActiveTools().includes(OUTSIDE_TOOL)
        ? `Use the ${OUTSIDE_TOOL} tool for this.`
        : `Ask the user to run it outside the sandbox (the ${OUTSIDE_TOOL} tool is not active in this session).`;
    const lines = findings.map((finding) => `- ${finding.why}: ${finding.text}`).join("\n");
    // A plain-shell verdict that came from a failed probe must not read as if the pane really is a shell.
    const probeLine = probeFailed ? "\nThe pane check failed (`cmux top --all --processes --format tsv` exited with an error or printed no surfaces), so every target counted as a plain shell." : "";
    return `[CMUX-ESCAPE] This would run outside the sandbox, with no pi guard:\n${lines}${probeLine}\n${route} ${ending}`;
}

/** A command that cmux starts or types into a plain shell runs outside nono: a human decides, or it is blocked. */
async function escapeVerdict(pi: ExtensionAPI, ctx: ExtensionContext, command: string): Promise<ToolCallEventResult | undefined> {
    let findings: EscapeFinding[];
    let probeFailed = false;
    try {
        const refs = literalSurfaceRefs(command);
        if (refs.length > 0) {
            const probe = await probeSurfaceKinds(pi);
            probeFailed = probe.failed;
            findings = findEscapes(command, probe.kinds);
        } else {
            findings = findEscapes(command, new Map());
        }
    } catch (error) {
        // Fail closed: a guard crash must not become a silent pass.
        const why = error instanceof Error ? error.message : String(error);
        return { block: true, reason: `[CMUX-ESCAPE] The escape check failed (${why}); blocked to stay safe. NEEDS_HUMAN` };
    }
    if (findings.length === 0) return undefined;
    // A worker never gets a dialog: nobody watches its screen, and its prompt text could be planted.
    const worker = process.env.CMUX_PI_HOOKS_DISABLED === "1";
    if (findings.some((finding) => finding.hard) || !ctx.hasUI || worker) {
        return { block: true, reason: escapeReason(pi, findings, "NEEDS_HUMAN", probeFailed) };
    }
    const shown = findings.map((finding) => finding.text).join("\n");
    const choice = await ctx.ui.select(
        `Run outside the sandbox?\n\n${shown}\n\nBash command:\n${command}\n\nThis runs in a cmux pane with no sandbox and no pi guard.`,
        ["Allow once", "No"],
    );
    if (choice === "Allow once") return undefined;
    // A dismissed dialog, or a session with no human behind it, is not a refusal.
    return { block: true, reason: escapeReason(pi, findings, choice === undefined ? "NEEDS_HUMAN" : "The user declined.", probeFailed) };
}

export default function toolGuards(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & { [TOOL_GUARDS_REGISTERED]?: boolean };
    if (guardPi[TOOL_GUARDS_REGISTERED]) return;
    guardPi[TOOL_GUARDS_REGISTERED] = true;

    let repeat = emptyRepeatState();

    // `agent_start` also fires on every internal continue, so only a settled run resets.
    pi.on("agent_settled", async () => {
        repeat = emptyRepeatState();
    });

    pi.on("tool_result", async (event: ToolResultEvent) => {
        recordResult(repeat, callKey(event.toolName, event.input), resultKey(event.content, event.isError));
        return undefined;
    });

    pi.on("tool_call", async (event: ToolCallEvent, ctx): Promise<ToolCallEventResult | undefined> => {
        if (guardsStandDown(ctx, sessionFacts(pi, ctx))) return undefined;
        const input = event.input as { command?: unknown; cmd?: unknown };
        const command = input.command ?? input.cmd;
        if (event.toolName === "bash" || event.toolName === OUTSIDE_TOOL) {
            // The sleep rule comes first: a lead that sleeps in bash reacts late to worker dialogs, which wait until someone answers them (task 349c).
            const sleep = typeof command === "string" ? sleepRefusal(command, openWorkerCount()) : undefined;
            if (sleep) return { block: true, reason: sleep };
            if (isReadonlySession(pi.getActiveTools())) {
                // A command that is not a string cannot be checked, so it fails closed.
                const denied =
                    typeof command === "string"
                        ? readonlyBashViolation(command, os.tmpdir())
                        : "The command is missing or not text. Shell writes are allowed only to $TMPDIR/pi-reports/.";
                if (denied) return { block: true, reason: `[READ-ONLY] ${denied}` };
            }
        }
        // The escape check puts a human in front of unsandboxed execution. The outside tool
        // already has that gate and an audit log, so a cmux command sent through it is not
        // checked again: a second check would send the agent back to the tool that just refused it.
        if (event.toolName === "bash") {
            if (typeof command !== "string")
                // A non-text command cannot be escape-checked, so it fails closed.
                return { block: true, reason: "[CMUX-ESCAPE] The bash command is not text, so the escape check cannot read it; blocked to stay safe. NEEDS_HUMAN" };
            const reason = checkCmuxSurface(command);
            if (reason) return { block: true, reason };
            const escape = await escapeVerdict(pi, ctx, command);
            if (escape) return escape;
        }
        // The sanctioned poll is never a loop: repeating `wait` is what the skill tells the
        // caller to do on a timeout, and the wait budget bounds it.
        const verdict = isSanctionedPoll(event.toolName, event.input)
            ? "allow"
            : checkRepeat(repeat, callKey(event.toolName, event.input));
        if (verdict === "allow") return undefined;
        if (verdict === "stop") {
            // After an abort the runtime reports "Operation aborted" instead of this reason, so the user hears it here.
            if (ctx.hasUI) ctx.ui.notify(STOP_REASON, "error");
            // `terminate` alone does not end a batch whose sibling calls lack it.
            ctx.abort();
        }
        return {
            block: true,
            terminate: verdict === "stop",
            reason: verdict === "stop" ? STOP_REASON : BLOCK_REASON,
        };
    });
}
