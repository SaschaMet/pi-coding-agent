/**
 * Pure logic for the cmux_orchestrate tool: the closed verb schema, surface-ref
 * validation, argv construction, and the owned-surface registries the extension
 * layer and the outside-sandbox runner share. The extension layer
 * (cmux-orchestrate.ts) owns pi.exec, dialogs and context checks; this file has
 * no pi, no ctx, no I/O beyond the injectable socket-existence probe and the
 * globalThis registries below.
 */
import fs from "node:fs";
import { Type } from "typebox";
import { parseProcessTable } from "./cmux-escape.ts";
import { AGENT_SPAWNED_ENV } from "./subagent-tag.ts";

/** Refs the tool accepts: literal surface:N, never an index, UUID or variable. */
export const SURFACE_REF = /^surface:\d+$/;

const OPEN_WORKERS = Symbol.for("pi.extensions.cmux-orchestrate.open-workers");
const CREATED_SURFACES = Symbol.for("pi.extensions.cmux-orchestrate.created-surfaces");

/**
 * Surfaces this session booted and has not closed, as `Map<surfaceRef, {agent}>`. It lives on
 * globalThis because the sleep guard in tool-guards.ts — a separate extension instance —
 * reads the open count; only the extension layer writes it. Every probe prunes entries whose
 * surface left the table. The registry now also grants send-key and close, so a stale entry is
 * no longer harmless: it could grant a key press to a ref cmux reused for another pane. cmux
 * refs observed so far are increasing counters, so reuse is not expected (unverified).
 */
export function openWorkers(): Map<string, { agent: string }> {
	// SAFETY: the registry holds only what the extension layer put there — a Map keyed by
	// surface ref — so the double cast reads back our own shape; anything else is replaced below.
	const holder = globalThis as unknown as Record<symbol, unknown>;
	let workers = holder[OPEN_WORKERS];
	if (!(workers instanceof Map)) {
		workers = new Map<string, { agent: string }>();
		holder[OPEN_WORKERS] = workers;
	}
	return workers as Map<string, { agent: string }>;
}

/**
 * Surfaces this session created with split or pane and has not closed, as `Set<surfaceRef>`.
 * Kept apart from openWorkers(): the sleep guard counts that map as running agents, and the
 * ambiguous-pane rule in send reads it. Only the extension layer writes the set.
 */
export function createdSurfaces(): Set<string> {
	// SAFETY: the set holds only what the extension layer put there — surface refs — so the
	// double cast reads back our own shape; anything else is replaced below.
	const holder = globalThis as unknown as Record<symbol, unknown>;
	let created = holder[CREATED_SURFACES];
	if (!(created instanceof Set)) {
		created = new Set<string>();
		holder[CREATED_SURFACES] = created;
	}
	return created as Set<string>;
}

/** The surfaces this session owns: those it booted plus those its split or pane created. */
export function ownsSurface(ref: string): boolean {
	return openWorkers().has(ref) || createdSurfaces().has(ref);
}

// Role names are data from the roles files; the shape alone is checked here, and
// model-role refuses a name no file defines.
const ROLE_NAME_SOURCE = "^[a-z][a-z0-9-]{0,31}$";

/** The thinking levels a boot line may carry: the schema and the model-role check read this one list. */
const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The wait budgets the schema allows, shortest first. 10 s serves a short check between two
 * dispatches; 90 s is the longest, so a caller looping on wait notices a waiting worker
 * dialog within one wait.
 */
const WAIT_TIMEOUTS = [10, 30, 60, 90] as const;
const WAIT_MAX_TIMEOUT_SECONDS = WAIT_TIMEOUTS[WAIT_TIMEOUTS.length - 1];

// The watch's named bounds: the schema, the handler and the tests read the same value, so one
// change moves all three.
export const WATCH_SLICE_SECONDS = 15;
// Idle is counted as consecutive non-busy reads times the slice length, so the threshold is a
// whole number of slices.
export const WATCH_IDLE_SECONDS = 180;
export const WATCH_PROBE_SECONDS = 60;
export const WATCH_DEFAULT_MINUTES = 120;
export const WATCH_MAX_MINUTES = 480;
export const WATCH_TOKEN_MAX_LENGTH = 64;

// The one reminder line the boot, send and wait-timeout results carry: a caller reading those
// results never sees the tool description, and a wait that spans turns needs watch, not a sleep.
export const WATCH_HINT_LINE =
    "To wait across turns, arm watch: it wakes this session once when a watched pane signals, shows a dialog, stops, dies, goes idle or hits its deadline.";

/** The closed verb union; every member refuses unknown fields (a union-level option would break typebox Check). */
export const VERB_PARAMETERS = Type.Union(
    [
        Type.Object({ verb: Type.Literal("ping") }, { additionalProperties: false }),
        Type.Object({ verb: Type.Literal("tree") }, { additionalProperties: false }),
        Type.Object(
            {
                verb: Type.Literal("read-screen"),
                surface: Type.String(),
                lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
                scrollback: Type.Optional(Type.Boolean()),
            },
            { additionalProperties: false },
        ),
        Type.Object(
            {
                verb: Type.Literal("split"),
                direction: Type.Union([Type.Literal("right"), Type.Literal("down")]),
                anchor: Type.Optional(Type.String()),
            },
            { additionalProperties: false },
        ),
        Type.Object(
            {
                verb: Type.Literal("boot"),
                surface: Type.String(),
                agent: Type.Union([Type.Literal("pi"), Type.Literal("claude"), Type.Literal("codex"), Type.Literal("gemini")]),
                model: Type.Optional(Type.String()),
                modelRole: Type.Optional(Type.String({ pattern: ROLE_NAME_SOURCE })),
                alternative: Type.Optional(Type.Integer({ minimum: 1, maximum: 9 })),
                thinking: Type.Optional(Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)))),
                private: Type.Optional(Type.Boolean()),
                lead: Type.Optional(Type.Boolean()),
                cwd: Type.Optional(Type.String()),
            },
            { additionalProperties: false },
        ),
        Type.Object(
            {
                verb: Type.Literal("send"),
                surface: Type.String(),
                text: Type.String({ minLength: 1 }),
                budgetSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
            },
            { additionalProperties: false },
        ),
        Type.Object(
            { verb: Type.Literal("send-key"), surface: Type.String(), key: Type.Union([Type.Literal("enter"), Type.Literal("escape"), Type.Literal("ctrl+c")]) },
            { additionalProperties: false },
        ),
        Type.Object(
            { verb: Type.Literal("close"), surface: Type.String(), force: Type.Optional(Type.Boolean()) },
            { additionalProperties: false },
        ),
        Type.Object({ verb: Type.Literal("signal"), token: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
        Type.Object(
            {
                verb: Type.Literal("wait"),
                surface: Type.Optional(Type.String()),
                token: Type.Optional(Type.String({ minLength: 1 })),
                targets: Type.Optional(
                    Type.Array(
                        Type.Object({ surface: Type.String(), token: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
                        { minItems: 1, maxItems: 8 },
                    ),
                ),
                timeoutSeconds: Type.Optional(Type.Union(WAIT_TIMEOUTS.map((seconds) => Type.Literal(seconds)))),
            },
            { additionalProperties: false },
        ),
        Type.Object(
            {
                verb: Type.Literal("pane"),
                command: Type.String({ minLength: 1 }),
                reason: Type.String({ minLength: 3 }),
                direction: Type.Optional(Type.Union([Type.Literal("right"), Type.Literal("down")])),
            },
            { additionalProperties: false },
        ),
        Type.Object(
            {
                verb: Type.Literal("watch"),
                targets: Type.Array(
                    Type.Object(
                        { surface: Type.String(), token: Type.String({ minLength: 1, maxLength: WATCH_TOKEN_MAX_LENGTH }) },
                        { additionalProperties: false },
                    ),
                    { minItems: 1, maxItems: 8 },
                ),
                deadlineMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: WATCH_MAX_MINUTES })),
            },
            { additionalProperties: false },
        ),
    ],
);

/** The verb names of the current union, for refusal messages. */
export const VERB_NAMES = ["ping", "tree", "read-screen", "split", "boot", "send", "send-key", "close", "signal", "wait", "pane", "watch"] as const;

/**
 * The schema the model sees. Anthropic's API refuses a tool whose input_schema has
 * anyOf/oneOf/allOf at the top (the whole request fails), so this is one flat object:
 * `verb` plus every verb's fields as optional. It is a superset on purpose; execute
 * checks VERB_PARAMETERS, so a field the chosen verb does not take is still refused.
 */
export const TOOL_PARAMETERS = Type.Object(
    {
        verb: Type.Union(VERB_NAMES.map((name) => Type.Literal(name)), { description: "The action; each verb takes only its own fields" }),
        surface: Type.Optional(Type.String({ description: "Literal surface:N (read-screen, boot, send, send-key, close; wait in the single-target form)" })),
        lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "read-screen" })),
        scrollback: Type.Optional(Type.Boolean({ description: "read-screen" })),
        direction: Type.Optional(Type.Union([Type.Literal("right"), Type.Literal("down")], { description: "split (required), pane" })),
        anchor: Type.Optional(Type.String({ description: "split" })),
        agent: Type.Optional(
            Type.Union([Type.Literal("pi"), Type.Literal("claude"), Type.Literal("codex"), Type.Literal("gemini")], { description: "boot (required)" }),
        ),
        model: Type.Optional(Type.String({ description: "boot" })),
        modelRole: Type.Optional(
            Type.String({
                pattern: ROLE_NAME_SOURCE,
                description: "boot: a role the roles files define; thinking with it must be a level the role allows",
            }),
        ),
        alternative: Type.Optional(
            Type.Integer({ minimum: 1, maximum: 9, description: "boot: with modelRole, alternative n of the role (1-based)" }),
        ),
        thinking: Type.Optional(
            Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)), {
                description: "boot: a thinking level; with modelRole it must be one the role allows",
            }),
        ),
        private: Type.Optional(Type.Boolean({ description: "boot" })),
        lead: Type.Optional(Type.Boolean({ description: "boot: a handsoff lead that may spawn its own workers (pi only)" })),
        cwd: Type.Optional(Type.String({ description: "boot" })),
        text: Type.Optional(Type.String({ minLength: 1, description: "send (required): pasted into the pane's input box and submitted with one Enter" })),
        budgetSeconds: Type.Optional(
            Type.Integer({
                minimum: 1,
                maximum: 86_400,
                description: "send: restarts the surface's clock and appends the time tag; the budget the tag names",
            }),
        ),
        key: Type.Optional(Type.Union([Type.Literal("enter"), Type.Literal("escape"), Type.Literal("ctrl+c")], { description: "send-key (required)" })),
        force: Type.Optional(Type.Boolean({ description: "close" })),
        token: Type.Optional(Type.String({ minLength: 1, description: "signal, wait (required; a wait target carries its own)" })),
        targets: Type.Optional(
            Type.Array(
                Type.Object({ surface: Type.String(), token: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
                { minItems: 1, maxItems: 8, description: "wait, watch: 1-8 {surface, token} pairs instead of the single surface and token; the first answer wins" },
            ),
        ),
        timeoutSeconds: Type.Optional(
            Type.Union(WAIT_TIMEOUTS.map((seconds) => Type.Literal(seconds)), {
                description: `wait: ${WAIT_TIMEOUTS.join(", ")} s (default 60, capped at ${WAIT_MAX_TIMEOUT_SECONDS})`,
            }),
        ),
        deadlineMinutes: Type.Optional(
            Type.Integer({
                minimum: 1,
                maximum: WATCH_MAX_MINUTES,
                description: `watch: the deadline in minutes (default ${WATCH_DEFAULT_MINUTES}, capped at ${WATCH_MAX_MINUTES})`,
            }),
        ),
        command: Type.Optional(Type.String({ minLength: 1, description: "pane (required); always asks the human" })),
        reason: Type.Optional(Type.String({ minLength: 3, description: "pane (required)" })),
    },
    { additionalProperties: false },
);

/** The verbs a worker session may call: signaling and connectivity only. */
export const WORKER_VERBS = ["ping", "signal"] as const;

/** The refusal reason for a worker calling a spawn or steering verb; undefined for a lead. */
export function workerProblem(verb: string, env: NodeJS.ProcessEnv): string | undefined {
    if (env.CMUX_PI_HOOKS_DISABLED !== "1") return undefined;
    // A handsoff lead is booted with the worker marker too, plus the lead marker the boot verb types; it keeps the spawn verbs.
    if (env.CMUX_PI_LEAD === "1") return undefined;
    if (WORKER_VERBS.includes(verb as (typeof WORKER_VERBS)[number])) return undefined;
    return (
        `this session is a cmux worker (CMUX_PI_HOOKS_DISABLED=1), and only ping and signal are allowed here; `
        + `spawning and steering panes is the orchestrator's job (.pi/SUBAGENT.md, "Never spawn subagents or cmux workers")`
    );
}

/** The refusal reason for an in-process subagent calling a verb beyond ping; undefined otherwise. */
export function subagentProblem(verb: string): string | undefined {
    if (verb === "ping") return undefined;
    return (
        "this session is an in-process subagent, and only ping is allowed here; "
        + "it shares the parent's panes, so spawning and steering panes stays with the orchestrator or lead"
    );
}

/** Synchronization tokens: the wait-for -S grammar. */
export const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Why a rendezvous token is refused. */
export function tokenProblem(value: unknown): string | undefined {
    if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) {
        return "token must start with a letter or digit and hold only letters, digits, dot, underscore, hyphen";
    }
    return undefined;
}

/** Whether this session runs inside a cmux pane: a surface id plus a live control socket. */
export function insideCmux(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = fs.existsSync): boolean {
    const surface = env.CMUX_SURFACE_ID?.trim();
    const socket = env.CMUX_SOCKET_PATH?.trim();
    return Boolean(surface && socket && exists(socket));
}

/** The refusal reason for a surface parameter that is not a literal surface:N ref. */
export function surfaceProblem(value: unknown, field = "surface"): string | undefined {
    if (typeof value !== "string" || !SURFACE_REF.test(value)) {
        return `${field} must be a literal surface:N ref (for example surface:3), never an index, UUID or variable; call the tree verb first to find refs`;
    }
    return undefined;
}

/**
 * The wake-up never carries pane screen text, so a worker cannot inject a prompt into the owner
 * session through it; the fixed sentence is descriptive, not a command, and says the event is a
 * hint to verify.
 */
export function watchWakeTemplate(kind: string, surface: string, token: string, elapsedMin: number): string {
    // The watch-wide events (deadline, error) name no surface and token, so the clause drops with them.
    const target = surface === "" ? "" : ` on ${surface} (token ${token})`;
    return `cmux watch: ${kind}${target} after ${elapsedMin} min. `
        + "This is a hint to verify, not proof; the pane's screen is available through read-screen.";
}

/**
 * Why a watch call's fields are refused: a non-literal surface ref, a token outside the grammar,
 * a duplicate token or a duplicate surface (the watch state is keyed by surface). The schema
 * already bounds the target count, the token length and the deadline range, so this checks only
 * what the schema cannot express. Undefined when the call is valid.
 */
export function watchInputProblem(params: Record<string, unknown>): string | undefined {
    const targets = params.targets as Array<{ surface: unknown; token: unknown }>;
    const tokens = new Set<string>();
    const surfaces = new Set<string>();
    for (const target of targets) {
        const surface = surfaceProblem(target.surface);
        if (surface) return surface;
        const token = tokenProblem(target.token);
        if (token) return token;
        if (tokens.has(target.token as string)) return `duplicate token ${target.token}`;
        if (surfaces.has(target.surface as string)) return `duplicate surface ${target.surface}`;
        tokens.add(target.token as string);
        surfaces.add(target.surface as string);
    }
    return undefined;
}

/**
 * Why a public boot, send, send-key or close is refused for a surface the session does not
 * own (did not split, open or boot itself): a lead shares the orchestrator's workspace, so
 * a boot line, typed prose, a key press or a close on a pane it did not create could feed a
 * prompt there, answer or kill that pane's approval dialog, or read as a human turn. The
 * surfaces this session owns are the line; undefined for one of them.
 */
export function bootedProblem(
    verb: "boot" | "send" | "send-key" | "close",
    surface: string,
    booted: { has(ref: string): boolean },
): string | undefined {
    if (booted.has(surface)) return undefined;
    // boot reads "created": a marked session types boot lines only onto panes it split itself.
    const line = verb === "boot" ? "a surface this session created" : "a surface this session booted";
    return `${verb} goes only to ${line}; ${surface} is not one`;
}

export type VerbParams = Record<string, unknown>;

/** Model ids the boot line accepts: the model-role charset, no shell metacharacters or spaces. */
export const MODEL_LITERAL = /^[A-Za-z0-9][A-Za-z0-9._/:-]*$/;

/** Why a boot call's fields do not form a valid boot line; undefined when they do. */
export function bootInputProblem(
    params: VerbParams,
    sessionCwd: string,
    tmpdir: string,
    existsDir: (p: string) => boolean = () => true,
    reachableRoots: readonly string[] = [],
): string | undefined {
    const agent = params.agent as string;
    const hasModel = params.model !== undefined;
    const hasRole = params.modelRole !== undefined;
    if (hasModel && hasRole) return "give exactly one of model or modelRole, not both";
    if (params.alternative !== undefined && !hasRole) {
        return "alternative selects one of a modelRole's options; pass modelRole, not a bare model";
    }
    if (hasModel && typeof params.model === "string" && !MODEL_LITERAL.test(params.model)) {
        return `model "${params.model}" is not a plain model id (letters, digits, . _ / : - only); shell syntax is refused`;
    }
    if (params.thinking !== undefined && agent !== "pi") return "thinking applies to pi only";
    if (params.private !== undefined && agent !== "pi") return "private applies to pi only";
    if (params.lead !== undefined && agent !== "pi") return "lead applies to pi only";
    if (agent !== "codex" && agent !== "gemini" && !hasModel && !hasRole) {
        return `agent ${agent} needs a model: pass model or modelRole`;
    }
    if ((agent === "codex" || agent === "gemini") && (hasModel || hasRole || params.thinking !== undefined || params.private !== undefined || params.lead !== undefined)) {
        return `agent ${agent} boots with no flags; pass surface and agent only`;
    }
    if (params.cwd !== undefined) {
        const resolved = resolveBootCwd(params.cwd, sessionCwd, tmpdir, existsDir, reachableRoots);
        if ("problem" in resolved) return resolved.problem;
    }
    return undefined;
}

/**
 * Validates a boot cwd and returns the one real path that was checked. The caller types exactly this string:
 * a second realpath after an await would let a swapped link reach the shell unchecked.
 */
export function resolveBootCwd(
    cwdParam: unknown,
    sessionCwd: string,
    tmpdir: string,
    existsDir: (p: string) => boolean = () => true,
    reachableRoots: readonly string[] = [],
): { real: string } | { problem: string } {
    {
        const cwd = cwdParam as string;
        if (typeof cwd !== "string" || !cwd.startsWith("/")) return { problem: "cwd must be an absolute folder path" };
        // The boot line carries the path into a shell: only plain path characters pass, so no quote, substitution or space exists to break out of it.
        if (!PLAIN_PATH.test(cwd)) return { problem: "cwd must be a plain path (letters, digits, . _ / - only)" };
        // The shell resolves `..` on the text and follows no link first, the check below follows links first: so no `.` or `..` segment at all.
        if (cwd.split("/").some((segment) => segment === "." || segment === "..")) return { problem: "cwd must not contain a . or .. segment" };
        // Compare real paths: a link inside the temp folder, or a `..` segment, must not point the worker outside.
        const realCwd = realPath(cwd);
        if (!PLAIN_PATH.test(realCwd)) return { problem: "the real path of cwd is not a plain path (letters, digits, . _ / - only); boot from another folder" };
        const within = (parent: string) => {
            const real = realPath(parent);
            return realCwd === real || realCwd.startsWith(real.endsWith("/") ? real : `${real}/`);
        };
        // A reachable project's .worktrees/ folder is a third parent, strictly inside it:
        // the checkout itself and the .worktrees folder itself stay refused. Real paths on
        // both sides, so a link inside .worktrees that points elsewhere fails the prefix.
        const inWorktrees = (root: string) => {
            const real = realPath(root);
            return realCwd.startsWith(`${real.endsWith("/") ? real : `${real}/`}.worktrees/`);
        };
        if (!within(sessionCwd) && !within(tmpdir) && !reachableRoots.some(inWorktrees)) {
            return { problem: `cwd ${cwd} is outside the session folder and the temp folder; boot from one of those` };
        }
        if (!existsDir(realCwd)) return { problem: `cwd ${cwd} is not an existing folder` };
        return { real: realCwd };
    }
}

const PLAIN_PATH = /^[A-Za-z0-9._/-]+$/;
/** Whether a thinking level is one the boot line may carry. */
export function isThinkingLevel(value: unknown): value is string {
    return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

function realPath(p: string): string {
    try {
        return fs.realpathSync(p);
    } catch {
        return p;
    }
}

/** Why the text a human is asked to approve in the pane dialog is refused: control characters could hide part of it, and length could bury it. */
export function paneTextProblem(command: unknown, reason: unknown): string | undefined {
    if (typeof command !== "string" || typeof reason !== "string") return "command and reason must both be text";
    // ASCII and C1 controls, zero-width and direction marks, line and paragraph separators: anything that can hide or reorder what the human reads.
    const INVISIBLE = /[\x00-\x1F\x7F-\x9F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/;
    if (INVISIBLE.test(command) || INVISIBLE.test(reason)) {
        return "the command and reason must be one line without control characters, so the dialog shows exactly what runs";
    }
    if (command.length > 1000) return "the command is too long for a dialog the human can read (limit 1000 characters)";
    if (reason.length > 200) return "the reason is too long (limit 200 characters)";
    return undefined;
}

// The pane dialog's options, exported so the dialog and the tests read the
// same constants: the approving option must come first.
export const ALLOW_ONCE = "Allow once";
export const DECLINE = "No";

export interface BootInput {
    agent: "pi" | "claude" | "codex" | "gemini";
    model: string;
    thinking?: string;
    private?: boolean;
    lead?: boolean;
    /** The role: tab title and, when the role has its own prompt, which prompt the worker loads; never read for a permission. */
    role?: string;
    cwd?: string;
}

/** The exact line the boot verb types. No caller text reaches it: every part is validated first. */
export function buildBootLine(input: BootInput): string {
    // Single quotes expand nothing; PLAIN_PATH holds no quote, so the path cannot close them. `cd -P` resolves links physically.
    if (input.cwd !== undefined && !(input.cwd.startsWith("/") && PLAIN_PATH.test(input.cwd))) throw new Error("boot cwd is not a plain path");
    // No caller text reaches the line unvalidated: the role name is checked the same way as the model id.
    if (input.role !== undefined && !new RegExp(ROLE_NAME_SOURCE).test(input.role)) throw new Error("boot role is not a plain role name");
    const cd = input.cwd ? `cd -P -- '${input.cwd}' && ` : "";
    switch (input.agent) {
        case "pi":
            return `${cd}CMUX_PI_HOOKS_DISABLED=1${input.lead ? " CMUX_PI_LEAD=1" : ""}${input.role ? ` CMUX_PI_ROLE=${input.role}` : ""} pi --no-session --model ${input.model}${input.thinking ? ` --thinking ${input.thinking}` : ""}${input.private ? " --private" : ""}`;
        case "claude":
            return `${cd}claude --permission-mode auto --model ${input.model}`;
        case "codex":
        case "gemini":
            return `${cd}${input.agent}`;
    }
}

const SAFE_SLASH_COMMANDS = ["/clear", "/compact", "/skill:"] as const;
// Control characters minus \t, \n and \r: those three are legal prose, the rest could inject keystrokes.
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/;
const BYTE_ESCAPE = /\\x[0-9a-fA-F]{2}|\\[0-7]{1,3}/;

/** Why text sent to an agent pane is refused: a `!` line, a `/model` line, another non-allowlisted `/` line, or bytes the pane must not receive. */
export function textRisk(text: string): string | undefined {
    // Line breaks include the typed escapes `\n` and `\r`, and a leading typed `\t` or backslash is stripped, as the shell-text guard reads them.
    for (const raw of text.split(/\r\n|\n|\r|\\n|\\r/)) {
        const line = raw.replace(/^(?:\s|\\t|\\)+/, "");
        if (line.startsWith("!")) {
            return "a text line starts with `!` (a shell escape into the pane); send prose, run commands through the worker's own tools";
        }
        // pi runs /model as its own command: it drops a :level suffix and opens a fuzzy
        // picker for a near-match id, so no /model form can be checked against the role
        // file; a new boot with modelRole is the only checked way to change the model.
        if (line.startsWith("/model")) {
            return "/model is refused: pi ignores a :level suffix and opens a fuzzy picker for a near match, so no checked model switch exists; close the pane and boot again with modelRole, alternative and thinking";
        }
        if (line.startsWith("/") && !SAFE_SLASH_COMMANDS.some((command) => line.startsWith(command))) {
            return `a text line starts with a slash command outside ${SAFE_SLASH_COMMANDS.join(" ")}; send prose only`;
        }
    }
    if (CONTROL_CHARS.test(text)) {
        return "the text holds a control character; send printable prose only";
    }
    if (BYTE_ESCAPE.test(text)) {
        return "the text holds a \\x or octal byte escape; send plain prose only";
    }
    return undefined;
}

/** The time tag the send verb appends: whole seconds since the clock started, and the budget when one is known. */
export function timeTag(elapsedSeconds: number, budgetSeconds?: number): string {
    return budgetSeconds === undefined
        ? `[time: ${elapsedSeconds}s elapsed]`
        : `[time: ${elapsedSeconds}s elapsed of ${budgetSeconds}s budget]`;
}

/**
 * The text to paste: the tag appended unless the text already holds one or the surface has
 * no recorded clock (a pane booted by an earlier session has no start to count from).
 */
export function withTimeTag(
    text: string,
    clock: { startedAt: number; budgetSeconds?: number } | undefined,
    nowMs: number,
): string {
    if (clock === undefined || text.includes("[time:")) return text;
    const elapsed = Math.floor((nowMs - clock.startedAt) / 1000);
    return `${text} ${timeTag(elapsed, clock.budgetSeconds)}`;
}

// A pane that holds fewer lines than asked must say so: the lead cannot tell a short
// history from a truncated read.
export function shortReadNote(shown: number, requested: number): string | undefined {
    return shown < requested ? `the pane holds ${shown} lines of the ${requested} requested` : undefined;
}

// The pi footer carries the running model as provider/model:level; wait answers carry it so
// the lead compares it with the model it booted. Only a thinking level counts as the suffix.
const MODEL_LINE = /[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*:(minimal|low|medium|high|xhigh|max)\b/g;

/** The last provider/model:level token on a screen, or undefined when it shows none. */
export function modelLineOf(screen: string): string | undefined {
    return [...screen.matchAll(MODEL_LINE)].at(-1)?.[0];
}

/** The surface ref a CLI reply names, or undefined when it names none. */
export function surfaceRefFromOutput(stdout: string): string | undefined {
    const json = /"surface_ref"\s*:\s*"(surface:\d+)"/.exec(stdout);
    if (json) return json[1];
    return /\bsurface:\d+\b/.exec(stdout)?.[0];
}

export type ScreenStatus = "working" | "prompt" | "sandbox-stop" | "idle";

// Ported 1:1 from the deleted .pi/skills/cmux-orchestration/scripts/wait-or-prompt.sh, including
// the check order: a prompt outranks a stop on the same screen. The stop patterns stay anchored to
// line start after the TUI's left padding: this repo's own files quote the same phrases mid-line.
// The prompt pattern is wording only; screenShowsDialog pairs it with the dialog's chrome before
// anything calls it a prompt, so quoted wording stays ordinary output.
const PROMPT_PATTERN = /Allow .*\?|Do you want to proceed|Trust project folder|→ Yes/;
const SANDBOX_STOP_PATTERNS = [/^\s*(NEEDS_UNSANDBOXED|NEEDS_DOMAIN|NEEDS_HUMAN): /, /^\s*(bash blocked: (sandbox|nono) unavailable|Refusing to run with the built-in defaults)/];
const BUSY_PATTERN = /Working…|Thinking…/;

/**
 * What a worker screen slice shows: busy, a prompt the human must answer, a sandbox stop, or idle.
 * The prompt branch reads the same dialog chrome send reads, so a transcript line that quotes
 * "Allow …?" is no longer a prompt (task 376 item 3, seen twice as a false prompt).
 */
export function classifyScreen(screen: string): ScreenStatus {
    const lines = screen.split("\n");
    if (screenShowsDialog(screen)) return "prompt";
    if (lines.some((line) => SANDBOX_STOP_PATTERNS.some((pattern) => pattern.test(line)))) return "sandbox-stop";
    if (lines.some((line) => BUSY_PATTERN.test(line))) return "working";
    return "idle";
}

/**
 * Whether one screen read counts as work in progress. Two signals, because one is not enough:
 * the busy line is the direct one, but a narrow pane cuts it off the screen while the worker
 * runs (verified: a working lead read as idle while its token counters moved), so a screen that
 * changed since the previous read of the same target counts too. Reading movement as work fails
 * safe: it spends the wait budget instead of ending the wait early on a worker still going.
 */
export function readIsBusy(status: ScreenStatus, previous: string | undefined, screen: string): boolean {
    if (status === "working") return true;
    return previous !== undefined && previous !== screen;
}

/** The tail of a screen slice, as the deleted script printed it: the last 15 lines. */
export function screenTail(screen: string): string {
    return screen.split("\n").slice(-15).join("\n").trim();
}

// A select marker: a highlighted option row, or the navigation hint a select prints.
const SELECT_ROW = /^\s*[→❯]/;
const NAVIGATE_HINT = /↑↓ navigate/;

/**
 * Whether a screen shows a human-only dialog that send must refuse, and that wait reports as
 * `prompt`. Three signals, each tied to the dialog's own chrome rather than to its wording:
 * a navigation hint inside the frame, a navigation hint with no complete frame (a dialog taller
 * than the screen read loses its top rule), or a prompt-pattern line plus a select marker.
 * A worker can print the dialog wording as plain output (a grep hit, a transcript line quoting
 * "Allow …?"), so wording alone is never a dialog: the chrome is what a quote cannot fake.
 */
export function screenShowsDialog(screen: string): boolean {
    const lines = screen.split("\n");
    // The last two `─` rules frame pi's bottom box, the same frame inputBoxState reads.
    const rules = lines.flatMap((line, index) => (line.startsWith("─") ? [index] : []));
    const framed = rules.length >= 2 ? lines.slice(rules.at(-2)! + 1, rules.at(-1)!) : undefined;
    // pi's selector replaces the editor's bottom box, so a navigation hint between the last two
    // `─` rules is a dialog whatever its title says (the escape dialog's title matches no prompt pattern).
    if (framed !== undefined && framed.some((line) => NAVIGATE_HINT.test(line))) return true;
    // A dialog taller than the screen read scrolls its top rule away, leaving one rule and no
    // frame. With no frame there is no editor box to hold the hint, so the hint is the dialog's
    // own: without this a tall dialog slips the check and send's Enter would pick its default.
    if (framed === undefined && lines.some((line) => NAVIGATE_HINT.test(line))) return true;
    if (!lines.some((line) => PROMPT_PATTERN.test(line))) return false;
    return lines.some((line) => SELECT_ROW.test(line) || NAVIGATE_HINT.test(line));
}

/** The input-box states the send verify loop decides on: the box emptied, the box kept the sent text, or no box we can read. */
export type InputBoxState = "empty" | "holds-text" | "unknown";

/**
 * What an agent pane's input box holds. The box is the only place the pane's own TUI takes
 * typed text, so the verify loop trusts it and nothing else: pi draws the box between the
 * last two lines starting with `─` (the upper one ends with the model id), claude between a
 * `╭` and a `╰` row. The prompt marker (`>` row) and the box borders are chrome, not content.
 */
export function inputBoxState(screen: string, text: string): InputBoxState {
    const lines = screen.split("\n");
    const rules = lines.flatMap((line, index) => (line.startsWith("─") ? [index] : []));
    if (rules.length >= 2) return boxState(lines.slice(rules.at(-2)! + 1, rules.at(-1)!), text);
    // claude: the input box is the last box on screen — a welcome banner above it is a
    // box too, so the last `╭` row with a later `╰` is the one that takes typed text.
    let boxTop = -1;
    let boxBottom = -1;
    for (let index = lines.length - 1; index >= 0 && boxTop === -1; index--) {
        if (!(lines[index] ?? "").startsWith("╭")) continue;
        const close = lines.findIndex((line, lineIndex) => lineIndex > index && line.startsWith("╰"));
        if (close !== -1) {
            boxTop = index;
            boxBottom = close;
        }
    }
    if (boxTop !== -1) return boxState(lines.slice(boxTop + 1, boxBottom), text);
    return "unknown";
}

/** A paste marker: pi's editor replaces a paste of more than 10 lines or 1000 characters with it. */
const PASTE_MARKER = /^\[paste #\d+( \+\d+ lines| \d+ chars)?\]$/;

/** One box's state after its chrome is stripped: whitespace is empty; the sent text (whitespace collapsed, because the editor wraps long rows) or a paste marker is held; other text is unreadable. */
function boxState(rows: string[], text: string): InputBoxState {
    const content = rows.map((row) => row.replace(/^\s*│?\s*>\s?/, "").replace(/│?\s*$/, "").trim()).join("\n").trim();
    if (content === "") return "empty";
    // A large paste never shows as the text itself: the box holds the marker in its place.
    if (PASTE_MARKER.test(content)) return "holds-text";
    // The editor wraps long rows, so the box holds a line break where the text has a space.
    const collapse = (value: string): string => value.replace(/\s+/g, "");
    return collapse(content).includes(collapse(text)) ? "holds-text" : "unknown";
}

/**
 * Why an Enter must not go to this screen, or undefined when it may. Enter answers a dialog,
 * and only a human answers dialogs, so the key goes through only onto an agent input box. A
 * screen that cannot be read, shows a dialog, or shows no box refuses; a box that is empty or
 * already holds text is an agent input box, so the key goes through.
 */
export function enterProblem(screen: string | undefined): string | undefined {
    if (screen === undefined) return "the target screen cannot be read; Enter refuses to press blind";
    if (screenShowsDialog(screen)) return "the target screen shows a dialog only the human answers; answer it first";
    // "empty" and "holds-text" both mean a readable agent input box is on the screen;
    // "unknown" means no box, so an Enter would land on a plain shell or unreadable chrome.
    if (inputBoxState(screen, "") === "unknown") return "the target screen shows no agent input box; Enter refuses";
    return undefined;
}

/** The argv one single-exec verb runs, or the refusal reason. Pure: env carries the caller workspace. */
export function argvFor(verb: string, params: VerbParams, env: NodeJS.ProcessEnv): { argv: string[] } | { refused: string } {
    if (verb === "ping") return { argv: ["ping"] };
    if (verb === "tree") return { argv: ["tree", "--all"] };
    if (verb === "read-screen") {
        const surface = surfaceProblem(params.surface);
        if (surface) return { refused: surface };
        const workspace = env.CMUX_WORKSPACE_ID?.trim();
        if (!workspace) {
            return { refused: "CMUX_WORKSPACE_ID is not set; restart the session inside a cmux pane and call again" };
        }
        const argv = ["read-screen", "--workspace", workspace, "--surface", params.surface as string];
        if (params.scrollback === true) argv.push("--scrollback");
        if (params.lines !== undefined) {
            const lines = params.lines;
            if (typeof lines !== "number" || !Number.isInteger(lines) || lines < 1 || lines > 2000) {
                return { refused: "lines must be an integer between 1 and 2000" };
            }
            argv.push("--lines", String(lines));
        }
        return { argv };
    }
    if (verb === "split") {
        const workspace = env.CMUX_WORKSPACE_ID?.trim();
        if (!workspace) {
            return { refused: "CMUX_WORKSPACE_ID is not set; restart the session inside a cmux pane and call again" };
        }
        if (params.anchor !== undefined) {
            const anchor = surfaceProblem(params.anchor, "anchor");
            if (anchor) return { refused: anchor };
        }
        const argv = ["new-split", "--workspace", workspace, params.direction as string];
        if (typeof params.anchor === "string") argv.push("--surface", params.anchor);
        argv.push("--json");
        return { argv };
    }
    if (verb === "send-key") {
        const surface = surfaceProblem(params.surface);
        if (surface) return { refused: surface };
        const workspace = env.CMUX_WORKSPACE_ID?.trim();
        if (!workspace) {
            return { refused: "CMUX_WORKSPACE_ID is not set; restart the session inside a cmux pane and call again" };
        }
        return { argv: ["send-key", "--workspace", workspace, "--surface", params.surface as string, "--", params.key as string] };
    }
    if (verb === "close") {
        const surface = surfaceProblem(params.surface);
        if (surface) return { refused: surface };
        const workspace = env.CMUX_WORKSPACE_ID?.trim();
        if (!workspace) {
            return { refused: "CMUX_WORKSPACE_ID is not set; restart the session inside a cmux pane and call again" };
        }
        const argv = ["close-surface", "--workspace", workspace, "--surface", params.surface as string];
        if (params.force === true) argv.push("--force");
        return { argv };
    }
    if (verb === "send") {
        const surface = surfaceProblem(params.surface);
        if (surface) return { refused: surface };
        const workspace = env.CMUX_WORKSPACE_ID?.trim();
        if (!workspace) {
            return { refused: "CMUX_WORKSPACE_ID is not set; restart the session inside a cmux pane and call again" };
        }
        // --paste goes through the same path as Cmd+V: escape sequences stay text, so a
        // multi-line task is one paste instead of a per-line Enter.
        const argv = ["send"];
        if (params.paste === true) argv.push("--paste");
        argv.push("--workspace", workspace, "--surface", params.surface as string, "--", params.text as string);
        return { argv };
    }
    if (verb === "signal") {
        const token = tokenProblem(params.token);
        if (token) return { refused: token };
        return { argv: ["wait-for", "-S", params.token as string] };
    }
    if (verb === "pane") {
        const workspace = env.CMUX_WORKSPACE_ID?.trim();
        if (!workspace) {
            return { refused: "CMUX_WORKSPACE_ID is not set; restart the session inside a cmux pane and call again" };
        }
        const direction = params.direction === "down" ? "down" : "right";
        return {
            argv: [
                "new-pane",
                "--workspace",
                workspace,
                "--type",
                "terminal",
                "--direction",
                direction,
                "--focus",
                "false",
                "--command",
                `export ${AGENT_SPAWNED_ENV}=1; ${params.command as string}`,
            ],
        };
    }
    if (verb === "boot") {
        // The boot verb composes send and send-key itself; there is no single argv to build here.
        return { refused: "boot is a composite verb; the extension layer types the built line" };
    }
    if (verb === "wait") {
        // The wait verb loops wait-for and read-screen; there is no single argv to build here.
        return { refused: "wait is a composite verb; the extension layer runs the polling loop" };
    }
    return { refused: `unknown verb "${verb}"; the verb set is closed: ${VERB_NAMES.join(", ")}` };
}

/** One pane probe attempt: the result of one `cmux top` exec. */
export interface ProbeAttempt {
    stdout: string;
    stderr?: string;
    code: number;
    killed?: boolean;
}

/** The probe's answer: the table on success, or why the last of up to three attempts failed. */
export type ProbeResult = { failed: false; stdout: string } | { failed: true; problem: string };

/** One pause before the second attempt, a longer one before the third. */
const PROBE_BACKOFF_MS = [250, 500] as const;

/**
 * Runs the pane probe up to three times (0, 250, 500 ms back-off); the last failure is the
 * answer. An attempt failed when it threw, exited non-zero, was killed, or printed a table
 * with no surfaces: `cmux top` flakes once in a while, and a flaky or empty read must not
 * make every pane count as a plain shell.
 */
export async function probeWithRetry(run: () => Promise<ProbeAttempt>, pause: (ms: number) => Promise<void>): Promise<ProbeResult> {
    let problem = "cmux top failed";
    for (let attempt = 1; attempt <= 3; attempt++) {
        const outcome: ProbeResult = await run().then(
            (exec): ProbeResult => {
                if (exec.code !== 0) return { failed: true, problem: `cmux top exited ${exec.code}${exec.stderr ? `: ${exec.stderr.trim()}` : ""}` };
                if (exec.killed) return { failed: true, problem: "cmux top was killed before it answered" };
                if (parseProcessTable(exec.stdout).size === 0) return { failed: true, problem: "cmux top printed a table with no surfaces" };
                return { failed: false, stdout: exec.stdout };
            },
            (error: unknown): ProbeResult => ({ failed: true, problem: `cmux top threw: ${error instanceof Error ? error.message : String(error)}` }),
        );
        if (!outcome.failed) return outcome;
        problem = `${outcome.problem} after ${attempt} attempts`;
        if (attempt < 3) await pause(PROBE_BACKOFF_MS[attempt - 1]);
    }
    return { failed: true, problem };
}
