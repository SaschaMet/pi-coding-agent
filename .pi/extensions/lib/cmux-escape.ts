/**
 * Pure escape detection for cmux. The terminal app is not inside the sandbox, so a
 * command that cmux starts or types into a plain shell runs with no sandbox and no pi
 * guard. This file only parses text; the probe (`cmux top`) and the dialog live in the
 * tool-guards extension. No `pi`, no `ctx`, no I/O.
 */
import type { Token } from "./bash-mutations.ts";
import { allSegments, bareName, cmuxInvocations, commandWordAfterWrapper, isCommandWrapper, stripComments, type CmuxInvocation } from "./cmux-guard.ts";
import { AGENT_SPAWNED_ENV } from "./subagent-tag.ts";

export type SurfaceKind = "shell" | "agent" | "ambiguous";

export type EscapeFinding = {
    kind: "exec" | "unsandboxed-agent" | "typed-shell" | "program";
    /** True: never a dialog, always a block. */
    hard: boolean;
    /** The exact text that would run, shown to the human. */
    text: string;
    why: string;
};

export type BootVerdict = "boot" | "unsandboxed" | "other";

// Names `cmux top` reports for an agent session (pi itself runs as `node`).
const AGENT_PROCESSES = new Set(["node", "pi", "claude", "codex", "gemini", "opencode"]);
const AGENT_PROGRAMS = new Set(["pi", "claude", "codex", "gemini", "opencode", "npm", "npx", "node"]);

const MODEL_LITERAL = /^[A-Za-z0-9][A-Za-z0-9._/:-]*$/;
const MODEL_VARIABLE = /^\$(?:WORKER_MODEL|\{WORKER_MODEL(?::\?)?\})$/;
const MODEL_ROLE_SUBSTITUTION =
    /^\$\(~\/\.pi\/agent\/bin\/model-role -- [a-z][a-z0-9-]{0,31}(?: --fallback(?: \d+)?| --chain| --thinking [a-z]{3,8})*\)$/;
const LEVEL = /^[a-z]{3,8}$/;
const ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;

const modelOk = (token: string, assigned: ReadonlyMap<string, string>): boolean => {
    if (MODEL_LITERAL.test(token)) return true;
    if (!MODEL_VARIABLE.test(token)) return false;
    const value = assigned.get("WORKER_MODEL");
    return value !== undefined && (MODEL_LITERAL.test(value) || MODEL_ROLE_SUBSTITUTION.test(value));
};

/** Whether the whole token list is one of the accepted agent boot lines. */
function isBootGrammar(tokens: string[], assigned: ReadonlyMap<string, string>): boolean {
    let i = tokens[0] === "CMUX_PI_HOOKS_DISABLED=1" ? 1 : 0;
    const program = tokens[i++];
    if (program === "codex" || program === "gemini") return i === tokens.length;
    // No npm branch: `npm run agent` runs the agent-writable package.json and src, outside the sandbox.
    if (program !== "pi" && program !== "claude") return false;
    while (i < tokens.length) {
        const flag = tokens[i++];
        if (program === "pi" && (flag === "--no-session" || flag === "--private")) continue;
        if (flag === "--model" && i < tokens.length && modelOk(tokens[i++], assigned)) continue;
        if (program === "pi" && flag === "--thinking" && i < tokens.length && LEVEL.test(tokens[i++])) continue;
        if (program === "claude" && flag === "--permission-mode" && tokens[i++] === "auto") continue;
        return false;
    }
    return true;
}

const hasUnsandboxedFlag = (tokens: string[]) =>
    tokens.some(
        (token, i) =>
            token === "--no-sandbox" ||
            token === "--dangerously-skip-permissions" ||
            token.includes("bypassPermissions") ||
            (token === "--permission-mode" && tokens[i + 1] !== "auto"),
    );

/** The refusal both agent tools give a command that would start an agent without its sandbox. */
export const UNSANDBOXED_AGENT_REFUSAL =
    "the command would start an agent program without its sandbox, or names the agent-spawn marker; agents never start unsandboxed agents";

/** bash reads `c"mux"` and `'pi` as the bare name, so a token counts by its name with quotes stripped. */
const unquoteToken = (token: string): string => token.replace(/^["']+/, "").replace(/["']+$/, "");

/**
 * True when the text could start an agent program without its sandbox, or names the spawn marker.
 * Positions do not matter: any token may be the program and any other the flag, quotes stripped and
 * compared by base name, so `bash -c 'pi --no-sandbox'` and `~/.local/bin/pi --no-sandbox` match.
 */
export function launchesUnsandboxedAgent(command: string): boolean {
    if (command.includes(AGENT_SPAWNED_ENV)) return true;
    const tokens = command.split(/\s+/).filter(Boolean).map(unquoteToken);
    return tokens.some((token) => AGENT_PROGRAMS.has(bareName(token))) && hasUnsandboxedFlag(tokens);
}

/**
 * Classifies text that cmux would run or type. `assigned` holds the variable
 * assignments of the same bash command; only `WORKER_MODEL` counts.
 */
export function parseBootCommand(text: string, assigned: ReadonlyMap<string, string>): BootVerdict {
    const quoted = text.match(/^(["'])([\s\S]*)\1$/);
    const body = quoted ? quoted[2] : text;
    const loose = body.split(/\s+/).filter(Boolean);
    const program = loose.find((token) => !ASSIGNMENT.test(token));
    if (program !== undefined && AGENT_PROGRAMS.has(program) && hasUnsandboxedFlag(loose)) return "unsandboxed";
    if (/[\n\r\t]/.test(body)) return "other";
    return isBootGrammar(body.split(" "), assigned) ? "boot" : "other";
}

const SURFACE_REF = /^surface:\d+$/;

/**
 * Maps each surface in a `cmux top --all --processes --format tsv` table to shell, agent or
 * ambiguous. cmux lists the same process rows under every surface that reports the same tty,
 * so a surface is agent only when some agent process reaches it and no other surface; when
 * every agent process it reaches is shared, the surface is ambiguous: its kind is unproven,
 * and callers must treat it as a shell until this session proves otherwise.
 */
export function parseProcessTable(tsv: string): Map<string, SurfaceKind> {
    // One PID can be listed under several surfaces: keep every parent, never let a row win.
    const processes = new Map<string, { parents: Set<string>; name: string }>();
    const surfaces = new Set<string>();
    for (const line of tsv.split("\n")) {
        const cols = line.split("\t");
        // cpu, mem, procs, type, ref-or-pid, parent, label
        if (cols.length < 7) continue;
        const [, , , type, id, parent] = cols.map((col) => col.trim());
        const name = cols[6].trim();
        if (type === "process") {
            const process = processes.get(id) ?? { parents: new Set<string>(), name };
            process.parents.add(parent);
            processes.set(id, process);
            for (const ref of process.parents) if (SURFACE_REF.test(ref)) surfaces.add(ref);
        } else if (SURFACE_REF.test(id)) {
            surfaces.add(id);
        }
    }
    // The surfaces each agent process reaches, through every parent chain.
    const reach = new Map<string, Set<string>>();
    for (const [id, process] of processes) {
        if (!AGENT_PROCESSES.has(process.name)) continue;
        reach.set(id, surfacesReached(id, process, processes));
    }
    const kinds = new Map<string, SurfaceKind>();
    for (const surface of surfaces) {
        const visitors = [...reach.values()].filter((surfacesReached) => surfacesReached.has(surface));
        // Agent needs an agent process that reaches no other surface; shared ones leave the kind unproven.
        kinds.set(surface, visitors.some((surfacesReached) => surfacesReached.size === 1) ? "agent" : visitors.length > 0 ? "ambiguous" : "shell");
    }
    return kinds;
}

/** The surfaces one agent process reaches through every parent chain: a bounded, cycle-safe walk. */
function surfacesReached(id: string, process: { parents: Set<string>; name: string }, processes: ReadonlyMap<string, { parents: Set<string>; name: string }>): Set<string> {
    const seen = new Set<string>([id]);
    const reached = new Set<string>();
    let frontier = [...process.parents];
    for (let hops = 0; hops < 64 && frontier.length > 0; hops++) {
        const next: string[] = [];
        for (const parent of frontier) {
            if (SURFACE_REF.test(parent)) {
                reached.add(parent);
                continue;
            }
            if (seen.has(parent)) continue;
            seen.add(parent);
            for (const grandparent of processes.get(parent)?.parents ?? []) next.push(grandparent);
        }
        frontier = next;
    }
    return reached;
}

// Verb → the flag that picks the pane. Same set the target guard checks.
const TYPING_VERBS = new Map([
    ["send", "--surface"],
    ["send-key", "--surface"],
    ["paste", "--surface"],
    ["paste-buffer", "--surface"],
    ["send-panel", "--panel"],
    ["send-key-panel", "--panel"],
]);
const KEY_VERBS = new Set(["send-key", "send-key-panel"]);
const SAFE_KEYS = new Set(["enter", "ctrl+c"]);
// Each of these runs or installs a command outside nono and has no orchestration use.
const HARD_VERBS = new Set([
    "sudo",
    "hooks",
    "automation",
    "popup",
    "pipe-pane",
    "claude-teams",
    "codex-teams",
    "omo",
    "omx",
    "omc",
    "coderouter",
    "cr",
    "fork",
    "restore",
]);
const KNOWN_VERBS = new Set([...TYPING_VERBS.keys(), ...HARD_VERBS, "set-hook", "surface", "respawn-pane", "new-surface", "set-buffer", "close-surface"]);
// Flags that take a value; every other flag is boolean, so the text after it stays text.
const VALUE_FLAGS = new Set(["--surface", "--panel", "--pane", "--workspace", "--window", "--name", "--id-format", "--socket", "--command", "--shell"]);
const OWN_PANE = /^\$\{?CMUX_(?:SURFACE|PANEL|TAB)_ID(?::\?[^}]*)?\}?$/;
const VARIABLE = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?::\?[^}]*)?\})$/;

type Target =
    | { kind: "own" }
    | { kind: "ref"; ref: string }
    | { kind: "new" }
    | { kind: "unresolved"; value: string };
type Binding = { refs: string[] } | { fresh: true };

/** Variable writes a command makes outside the binding sites the guard recognizes. */
type Writes = { written: Set<string>; global: boolean };

type TypingUse = {
    verb: string;
    keys: boolean;
    /** The typed text; undefined when the content is unknown (stdin, a buffer). */
    text: string | undefined;
    /** Content the command line still shows for an unknown use (an `echo` pipe, a `set-buffer`). */
    resolved: string | undefined;
    targets: Target[];
    boot: boolean;
    unsandboxed: boolean;
    /** A `--force` flag is present: the text goes through an open dialog whatever the pane. */
    force: boolean;
    /** The use sits inside a loop or function body, which may run more than once. */
    repeated: boolean;
    /** The variable values bound when the use runs: a later assignment does not reach back. */
    values: Map<string, string>;
};

const verbOf = (words: Token[], at: number, end: number): number => {
    for (let j = at + 1; j < end; j++) {
        const value = words[j].value;
        if (KNOWN_VERBS.has(value)) return j;
        if (value.startsWith("-")) continue;
        // The value of a global option (`--socket /s`).
        if (j - 1 > at && words[j - 1].value.startsWith("-")) continue;
        return -1;
    }
    return -1;
};

/** Every value of `flag` before `--`, in `--flag v` and `--flag=v` form. */
function flagValues(rest: Token[], flag: string): string[] {
    const values: string[] = [];
    for (let i = 0; i < rest.length; i++) {
        const value = rest[i].value;
        if (value === "--") break;
        if (value === flag) values.push(rest[i + 1]?.value ?? "");
        else if (value.startsWith(`${flag}=`)) values.push(value.slice(flag.length + 1));
    }
    return values;
}

/** Words that are neither flags nor flag values; everything after `--` counts. */
function positionals(rest: Token[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < rest.length; i++) {
        const value = rest[i].value;
        if (value === "--") {
            out.push(...rest.slice(i + 1).map((word) => word.value));
            break;
        }
        if (value.startsWith("-") && value.length > 1) {
            if (VALUE_FLAGS.has(value)) i++;
            continue;
        }
        out.push(value);
    }
    return out;
}

function classifyText(text: string, assigned: ReadonlyMap<string, string>, where: string): EscapeFinding | undefined {
    const verdict = parseBootCommand(text, assigned);
    if (verdict === "boot") return undefined;
    if (verdict === "unsandboxed") {
        return {
            kind: "unsandboxed-agent",
            hard: false,
            text,
            why: `${where} starts an agent with the sandbox or its permission checks switched off`,
        };
    }
    return { kind: "exec", hard: false, text, why: `${where} runs a command outside the sandbox` };
}

function resolveTargets(rest: Token[], flag: string, vars: ReadonlyMap<string, Binding>, writes: Writes): Target[] {
    const values = flagValues(rest, flag);
    if (values.length === 0) return [{ kind: "unresolved", value: "" }];
    const targets: Target[] = [];
    for (const value of values) {
        const name = value.match(VARIABLE);
        const binding = name ? vars.get(name[1] ?? name[2]) : undefined;
        if (SURFACE_REF.test(value)) targets.push({ kind: "ref", ref: value });
        else if (OWN_PANE.test(value)) {
            // The same command can rewrite the "own pane" variable, so trust it only when nothing wrote it.
            const own = value.match(/CMUX_(?:SURFACE|PANEL|TAB)_ID/)?.[0];
            const written = writes.global || (own !== undefined && (vars.has(own) || writes.written.has(own)));
            targets.push(written ? { kind: "unresolved", value } : { kind: "own" });
        } else if (binding && "refs" in binding) targets.push(...binding.refs.map((ref): Target => ({ kind: "ref", ref })));
        else if (binding) targets.push({ kind: "new" });
        else targets.push({ kind: "unresolved", value });
    }
    return targets;
}

function typingUse(verb: string, rest: Token[], vars: ReadonlyMap<string, Binding>, assigned: ReadonlyMap<string, string>, writes: Writes, repeated: boolean): TypingUse {
    const targets = resolveTargets(rest, TYPING_VERBS.get(verb) as string, vars, writes);
    const words = positionals(rest);
    const keys = KEY_VERBS.has(verb);
    // `--force` types through an open dialog, so it never rides on the pane's kind.
    const dash = rest.findIndex((word) => word.value === "--");
    const force = rest.some((word, i) => word.value === "--force" && (dash < 0 || i < dash));
    // `paste -` reads stdin and `paste-buffer` a stored buffer: the content is not on the command line.
    const unknown = verb === "paste-buffer" || (verb === "paste" && (words.length === 0 || words[0] === "-"));
    const text = unknown ? undefined : words.join(" ");
    const verdict = text === undefined || keys ? "other" : parseBootCommand(text, assigned);
    return { verb, keys, text, resolved: undefined, targets, boot: verdict === "boot", unsandboxed: verdict === "unsandboxed", force, repeated, values: new Map(assigned) };
}

const COMMAND_PREFIX = /^(?:\$\(|[(`{])+/;
// A computed command name (`$o`, `$(echo osascript)`, a backtick word) can name any program, and the
// guard cannot resolve it, so naming a sandbox-breaking program anywhere in the loose text blocks.
const COMPUTED_COMMAND = /^(?:\$(?!')|`)/;
const NAMED_PROGRAM = /\b(?:cmux|osascript|osacompile|launchctl|crontab|batch)\b/;
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{"]);
const ESCAPE_PROGRAMS = new Set(["osascript", "launchctl", "crontab", "at", "osacompile", "batch"]);
const OPEN_APP_OPERAND = /\.(command|terminal|app|tool|workflow|scpt)(\/\.?)?$/i;
const OPEN_APP_FLAGS = /^-[A-Za-z]*[ab][A-Za-z]*$/;

/** Words that never name a command: shell keywords, braces, and `f()`-style function headers. */
const NOISE_WORDS = new Set([
    ...KEYWORDS,
    "esac",
    ";;",
    "{",
    "}",
    "in",
    "then",
    "else",
    "elif",
    "fi",
    "done",
    "select",
]);
const FUNCTION_HEADER = /\)$/;

/**
 * Strips only the leading words before the command word (keywords, `f()` headers, `function NAME`,
 * the `case … in` prefix): never a word after it, never an unquoted `!`, so typed text and option
 * values survive for the invocation scan.
 */
function stripNoise(words: Token[]): Token[] {
    const command = commandWordIndex(words);
    if (command === undefined) return words;
    return words.filter((word, i) => i >= command.at || (!word.quoted && word.value === "!"));
}

/** The word that names the command, past keywords, assignments, flags and numbers. */
function commandWordIndex(words: Token[]): { at: number; name: string } | undefined {
    for (let i = 0; i < words.length; i++) {
        let value = words[i].value.replace(/\\/g, "").replace(/^\$/, "").replace(COMMAND_PREFIX, "");
        const assignment = value.match(ASSIGNMENT);
        // `W=$(osascript …)` runs the substitution; a plain assignment runs nothing.
        if (assignment) {
            if (!/^(?:\$\(|`)/.test(assignment[2])) continue;
            value = assignment[2].replace(COMMAND_PREFIX, "");
        }
        if (value === "" || FUNCTION_HEADER.test(value) || value.startsWith("-") || /^\d+[smhd]?$/.test(value)) continue;
        if (value === "case") {
            // A `case` arm's command follows `in` and the `pattern)` words.
            while (i + 1 < words.length && words[i + 1].value !== "in") i++;
            i++;
            while (i + 1 < words.length && /\)$/.test(words[i + 1].value)) i++;
            continue;
        }
        if (NOISE_WORDS.has(value)) continue;
        if (value === "function") {
            // `function NAME {` : the next word is the function's name, not a command.
            i++;
            continue;
        }
        return { at: i, name: value.replace(/^.*\//, "").replace(/[)`]+$/, "") };
    }
    return undefined;
}

/** The bare program name a word could name: no backslash, dollar, path, quote or trailing paren. */
const candidateName = (word: Token): string =>
    word.value.replace(/\\/g, "").replace(/^\$/, "").replace(COMMAND_PREFIX, "").replace(/^.*\//, "").replace(/[)`]+$/, "");

/** bash treats a lone `-` as stdin and `5`/`5s` as a duration, not as programs. */
const flagOrNumber = (word: Token): boolean => {
    const value = word.value.replace(/\\/g, "");
    return (value.startsWith("-") && value.length > 1) || /^\d+[smhd]?$/.test(value);
};

/** bash runs the words after a background `&` as their own command, inside one tokenizer segment. */
function splitBackground(words: Token[]): Token[][] {
    const parts: Token[][] = [[]];
    for (const word of words) {
        if (word.value === "&") parts.push([]);
        else parts[parts.length - 1].push(word);
    }
    return parts.filter((part) => part.length > 0);
}

function programFinding(words: Token[], loose: string): EscapeFinding | undefined {
    for (const part of splitBackground(words)) {
        const finding = programFindingOfPart(part, loose);
        if (finding) return finding;
    }
    return undefined;
}

function programFindingOfPart(words: Token[], loose: string): EscapeFinding | undefined {
    const command = commandWordIndex(words);
    if (!command) return undefined;
    const text = words.map((word) => word.value).join(" ");
    // `script` takes an optional operand before the command, which the wrapper table cannot model,
    // so after it every flagless word stays a candidate, as before.
    const starts =
        command.name === "script"
            ? words.map((_, i) => i).filter((i) => i > command.at && !flagOrNumber(words[i]))
            : [commandWordAfterWrapper(words, command.at)].filter((i): i is number => i !== undefined);
    for (const start of starts) {
        const word = words[start];
        let name = start === command.at ? command.name : candidateName(word);
        let args = words.slice(start + 1).map((word) => word.value);
        // `env -S` and `script -c` pass the whole command as one option value: its first
        // space-separated part names the program, the rest are that program's arguments.
        if (word.value.includes(" ")) {
            const parts = word.value.trim().split(/\s+/);
            name = candidateName({ ...word, value: parts[0] });
            args = [...parts.slice(1), ...args];
        }
        const why = `${name} starts programs or app windows outside the sandbox`;
        if (ESCAPE_PROGRAMS.has(name)) return { kind: "program", hard: true, text, why };
        if (name === "open" && args.some((arg) => OPEN_APP_FLAGS.test(arg) || OPEN_APP_OPERAND.test(arg))) {
            return { kind: "program", hard: true, text, why };
        }
    }
    // A computed name (a variable like `$o`, a substitution like `$(echo osascript)`) hides which
    // program runs, so a sandbox-breaking program named anywhere in the loose command text blocks.
    if (COMPUTED_COMMAND.test(words[command.at].value) && NAMED_PROGRAM.test(loose)) {
        return {
            kind: "program",
            hard: true,
            text,
            why: "the command name is computed (a variable or a substitution) so the guard cannot tell what runs, and the command names a program outside the sandbox",
        };
    }
    return undefined;
}

/**
 * The end of a cmux invocation: a `&` starts a new command, but a `cmux` word after typed text or
 * another argument belongs to this command, so the flags after it still pick the pane.
 */
function invocationEndAt(words: Token[], at: number): number {
    let end = at + 1;
    while (end < words.length) {
        if (words[end].value === "&") return end;
        end++;
    }
    return words.length;
}

type Scan = {
    uses: TypingUse[];
    findings: EscapeFinding[];
    respawned: Set<string>;
    buffer?: string;
    /** Names the command rewrites another way; `rewritten` means it may rewrite any name. */
    written: Set<string>;
    rewritten: boolean;
    /** Functions the command defines, and those whose body prints nothing the guard must read. */
    defined: Set<string>;
    readable: Set<string>;
    /** Text that sits between single quotes in the command: bash types it as written. */
    literal: Set<string>;
    /** The command holds a backtick bash would run, so a backtick in typed text may be live. */
    liveBacktick: boolean;
};

const emptyScan = (): Scan => ({
    uses: [],
    findings: [],
    respawned: new Set(),
    written: new Set(),
    rewritten: false,
    defined: new Set(),
    readable: new Set(),
    literal: new Set(),
    liveBacktick: false,
});

function inspect(invocation: CmuxInvocation, vars: ReadonlyMap<string, Binding>, assigned: ReadonlyMap<string, string>, writes: Writes, scan: Scan, repeated: boolean): void {
    const { words, at } = invocation;
    const end = invocationEndAt(words, at);
    const argv = words.slice(at, end);
    const text = argv.map((word) => word.value).join(" ");
    const args = words.slice(at + 1, end);
    // `--help` asks for help only before `--` and when it is not the value of a value-taking flag.
    const dash = args.findIndex((word) => word.value === "--");
    const help = args.findIndex(
        (word, i) => word.value === "--help" && (dash < 0 || i < dash) && (i === 0 || !VALUE_FLAGS.has(args[i - 1].value)),
    );
    if (help >= 0) return;

    const verbAt = verbOf(words, at, end);
    const verb = verbAt < 0 ? undefined : words[verbAt].value;
    const rest = verbAt < 0 ? args : words.slice(verbAt + 1, end);
    const hard = (why: string): void => {
        scan.findings.push({ kind: "exec", hard: true, text, why });
    };

    for (const flag of ["--command", "--shell"]) {
        for (const value of flagValues(args, flag)) {
            const finding = classifyText(value, assigned, `cmux ${flag}`);
            if (finding) scan.findings.push(finding);
        }
    }

    if (verb === undefined) return;
    if (HARD_VERBS.has(verb)) return hard(`cmux ${verb} runs or installs a command outside the sandbox`);
    if (verb === "set-buffer") {
        // The buffer a later `paste-buffer` types; the paste use resolves its content from here.
        scan.buffer = positionals(rest).join(" ");
        return;
    }
    if (verb === "close-surface" || verb === "respawn-pane") {
        for (const target of resolveTargets(rest, "--surface", vars, writes)) {
            if (target.kind === "ref") scan.respawned.add(target.ref);
        }
        if (verb === "close-surface") return;
    }
    if (verb === "set-hook") {
        if (!rest.some((word) => word.value === "--list" || word.value === "--unset")) hard("cmux set-hook installs a command that cmux runs outside the sandbox");
        return;
    }
    if (verb === "surface") {
        const names = rest.map((word) => word.value);
        if (names.includes("resume") && names.includes("set")) hard("cmux surface resume set stores a command that cmux runs outside the sandbox");
        const dash = rest.findIndex((word) => word.value === "--");
        if (names.includes("new-terminal") && dash >= 0) {
            const finding = classifyText(rest.slice(dash + 1).map((word) => word.value).join(" "), assigned, "cmux surface new-terminal");
            if (finding) scan.findings.push(finding);
        }
        return;
    }
    if (verb === "respawn-pane") {
        const command = positionals(rest).join(" ");
        const finding = command === "" ? undefined : classifyText(command, assigned, "cmux respawn-pane");
        if (finding) scan.findings.push(finding);
        return;
    }
    if (verb === "new-surface" && flagValues(rest, "--provider").length > 0) {
        scan.findings.push({ kind: "exec", hard: false, text, why: "cmux new-surface --provider starts a provider's command outside the sandbox" });
        return;
    }
    if (TYPING_VERBS.has(verb)) scan.uses.push(typingUse(verb, rest, vars, assigned, writes, repeated));
}

/**
 * Variable bindings and boot-model assignments a segment makes, applied in source order. A name the
 * command writes anywhere else never binds, and a `for NAME in` loop over other values unbinds.
 */
function applyAssignments(words: Token[], vars: Map<string, Binding>, assigned: Map<string, string>, written: ReadonlySet<string>): void {
    if (words[0]?.value === "for" && words[2]?.value === "in") {
        const name = words[1].value;
        const values = words.slice(3).map((word) => word.value);
        if (!written.has(name) && values.length > 0 && values.every((value) => SURFACE_REF.test(value))) vars.set(name, { refs: values });
        else vars.delete(name);
        assigned.delete(name);
        return;
    }
    // Only a segment made of assignments alone binds: a prefix assignment before a command applies to
    // that command's environment, not to the text this guard sees, so it records nothing. An unquoted
    // substitution runs to the end of the segment, so its assignment still binds.
    const first = words[0]?.value.match(ASSIGNMENT);
    const substitution = first !== null && /^(?:\$\(|`)/.test(first[2]);
    if (!substitution && !words.every((word) => ASSIGNMENT.test(word.value))) return;
    const limit = substitution ? 1 : words.length;
    for (let i = 0; i < limit; i++) {
        const [, name, value] = words[i].value.match(ASSIGNMENT) as RegExpMatchArray;
        if (written.has(name)) {
            assigned.delete(name);
            vars.delete(name);
            continue;
        }
        assigned.set(name, value);
        if (SURFACE_REF.test(value)) vars.set(name, { refs: [value] });
        else if (/^(?:\$\(|`)cmux$/.test(value)) vars.set(name, { fresh: true });
        else vars.delete(name);
    }
}

// Names that can rewrite any variable, not only the ones the command line shows.
const GLOBAL_REWRITERS = new Set(["source", "eval", "."]);
const PLUS_ASSIGN = /^([A-Za-z_]\w*)\+=/;
const ARRAY_WRITE = /^([A-Za-z_]\w*)\[/;
const GLUED_PRINTF_V = /^-v([A-Za-z_]\w*)$/;
const BARE_NAME = /^[A-Za-z_]\w*$/;

/** Whether `words[i]` is in command position: at the start or after a keyword or wrapper chain. */
function isCommandPosition(words: Token[], i: number): boolean {
    for (let k = i - 1; k >= 0; k--) {
        const value = words[k].value;
        if (value.startsWith("-") || /^\d+[smhd]?$/.test(value) || ASSIGNMENT.test(value)) continue;
        return isCommandWrapper(value) || KEYWORDS.has(value);
    }
    return true;
}

/**
 * Names whose binding the command destroys: the bare name appears as an unquoted word outside its
 * one binding site (a whole-assignment segment, a `for NAME in` header, or index 0 of a segment),
 * and not as a `$NAME`/`${NAME…}` read. Quoted words never count, so prose that merely mentions
 * "source" or "x += 1" stays harmless. `trap`, `source`, `eval` and `.` can rewrite anything.
 */
function analyzeWrites(segments: Token[][]): Writes {
    const written = new Set<string>();
    let global = false;
    for (const words of segments) {
        const forHeader = words[0]?.value === "for" && words[2]?.value === "in";
        const allAssignments = words.length > 0 && words.every((word) => ASSIGNMENT.test(word.value));
        // A loop over anything but literal refs binds its variable to text the guard cannot read.
        if (forHeader && !words.slice(3).every((word) => SURFACE_REF.test(word.value))) written.add(words[1].value);
        for (let i = 0; i < words.length; i++) {
            const word = words[i];
            if (!word.quoted && word.value === "trap") global = true;
            // `read` with no name sets REPLY, `mapfile` and `readarray` with no name set MAPFILE.
            if (!word.quoted && word.value === "read") written.add("REPLY");
            if (!word.quoted && (word.value === "mapfile" || word.value === "readarray")) written.add("MAPFILE");
            const plus = word.value.match(PLUS_ASSIGN);
            if (plus) {
                written.add(plus[1]);
                continue;
            }
            // Quoted or not: the name part of an assignment word is never prose, and `W[0]="surface:5"` moves a binding.
            if (ARRAY_WRITE.test(word.value)) {
                written.add((word.value.match(ARRAY_WRITE) as RegExpMatchArray)[1]);
                continue;
            }
            if (ASSIGNMENT.test(word.value)) {
                const name = (word.value.match(ASSIGNMENT) as RegExpMatchArray)[1];
                // Binding sites: a whole-assignment segment, the `for NAME in` header, a prefix assignment.
                if (allAssignments || i === 0 || (forHeader && i === 1)) continue;
                written.add(name);
                continue;
            }
            if (word.quoted) continue;
            if (forHeader && i <= 2) continue;
            const glued = word.value.match(GLUED_PRINTF_V);
            if (glued) {
                written.add(glued[1]);
                continue;
            }
            if (word.value === "-v" && words[i + 1] !== undefined && !words[i + 1].quoted && BARE_NAME.test(words[i + 1].value)) {
                written.add(words[i + 1].value);
                i++;
                continue;
            }
            if (GLOBAL_REWRITERS.has(word.value) && isCommandPosition(words, i)) {
                global = true;
                continue;
            }
            if (BARE_NAME.test(word.value)) written.add(word.value);
        }
    }
    return { written, global };
}

/** bash drops a backslash-newline and reads `c"mux"` or `o"sa"script` as one name, so the quick screens must see the text the shell sees. */
const neutralText = (command: string) => command.replace(/\\\r?\n/g, "").replace(/[\\'"]/g, "");
const QUICK = /cmux|osascript|osacompile|launchctl|crontab|\bat\b|\bbatch\b|\bopen\b/i;

// Programs whose name in command position forces a full parse even when the quick tokenizer refuses.
const MUST_PARSE_NAMES = new Set(["cmux", "osascript", "osacompile", "launchctl", "crontab", "open", "at", "batch"]);

/** A must-parse name in command position: at the start of a command, or after a wrapper chain. */
function namesMustParseProgram(loose: string): boolean {
    for (const chunk of loose.split(/[;&|(\n]/)) {
        // Bash reads `<` and `>` as word separators and takes what follows as a redirection's target or a
        // here-string's text, never as a command: `osascript<<<x` names osascript, `read a <<< "open"` names read.
        const words = chunk.replace(/[<>][\s\S]*$/, "").trim().split(/\s+/).filter(Boolean);
        if (words.length === 0) continue;
        const tokens = words.map((value) => ({ value, quoted: false }) as Token);
        const at = commandWordAfterWrapper(tokens, 0);
        if (at === undefined) continue;
        const name = bareName(tokens[at].value);
        if (MUST_PARSE_NAMES.has(name)) return true;
    }
    return false;
}

// An `echo`/`printf` piped into `cmux paste -` puts the typed content on the command line after all.
const PIPE_TEXT = /(?:^|[;|&\n])\s*(?:echo|printf)\s+([^;|&\n]+?)\s*\|\s*cmux\s+paste\b/g;

/** Lines the shell (or an agent's prompt) sees as their own line: real newlines and typed `\n`/`\r`. */
const LINE_SPLIT = /\r\n|\n|\r|\\n|\\r/;
// Text the guard cannot read line by line: a byte escape (`\x2f`, `\04`; the tokenizer drops the `$'…'` quotes
// around it) or a control character, raw or once the values on the command line are filled in.
const COMPUTED_TEXT = /\\x[0-9a-fA-F]{1,2}|\\[0-7]{1,3}/;
const CONTROL_TEXT = /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/;
// Every expansion of typed text: a parameter expansion (a special or positional parameter before a name), a
// command substitution or a backtick substitution.
const EXPANSION = /\$\{[^}]*\}|\$[0-9@*#$?!_-]+|\$[A-Za-z_]\w*|\$\([\s\S]*?\)|`[^`]*`/g;
// Parameter expansions that only read a variable (a name that starts with a letter), its length or an empty
// default: any other form adds text of its own, and `$_` and `_NAME` are special.
const READ_ONLY = /^\$(?:([A-Za-z]\w*)|\{#?([A-Za-z]\w*)(?::\?[^}]*)?(?::?-)?\})$/;
// A call of a bare command name with plain words: it names no file, variable or special character, so a command
// the shell does not know prints nothing (each bash call is a fresh shell: the skill's `$(ts)` tag).
const PLAIN_CALL = /^\$\(\s*[A-Za-z_][\w-]*(?:\s+[\w.+-]+)*\s*\)$/;
// A value bash uses as written: no command substitution, no other variable inside, and not an array literal.
const PLAIN_VALUE = /^(?!\()[^`$]*$/;
// Slash lines an agent answers itself without dropping back to its shell.
const ALLOWED_SLASH = /^\/(?:clear|compact|model)\b|^\/skill:/;
// Keys that end an agent session, not only its current turn.
const KILL_KEYS = new Set(["ctrl+d", "ctrl+\\", "ctrl+z"]);

/** What an expansion of typed text adds, or undefined when the guard cannot read it. */
function expansionValue(token: string, scan: Scan, values: ReadonlyMap<string, string>): string | undefined {
    if (scan.rewritten) return undefined;
    const read = token.match(READ_ONLY);
    if (read !== null) {
        const name = read[1] ?? read[2];
        if (scan.written.has(name)) return undefined;
        const value = values.get(name);
        return value !== undefined && !PLAIN_VALUE.test(value) ? undefined : (value ?? "");
    }
    // A backtick bash does not run (inside single quotes, or after a backslash) types as written.
    if (token.startsWith("`")) return scan.liveBacktick ? undefined : "";
    const call = token.match(/^\$\(\s*([A-Za-z_][\w-]*)/);
    if (call !== null && scan.defined.has(call[1])) return scan.readable.has(call[1]) ? "" : undefined;
    return PLAIN_CALL.test(token) ? "" : undefined;
}

/** The typed text as the agent receives it once the values on the command line are filled in; undefined when a part is computed. */
function resolvedText(text: string, scan: Scan, values: ReadonlyMap<string, string>): string | undefined {
    let out = "";
    let last = 0;
    for (const match of text.matchAll(EXPANSION)) {
        const at = match.index ?? last;
        // An escaped `\$` is a dollar sign, not an expansion.
        if (text[at - 1] === "\\") {
            out += text.slice(last, at + match[0].length);
            last = at + match[0].length;
            continue;
        }
        const value = expansionValue(match[0], scan, values);
        if (value === undefined) return undefined;
        out += text.slice(last, at) + value;
        last = at + match[0].length;
    }
    return out + text.slice(last);
}

/** Readable typed text: no byte escape or control character, raw or after the values on the command line are filled in. */
function readableText(text: string, scan: Scan, values: ReadonlyMap<string, string>): string | undefined {
    if (COMPUTED_TEXT.test(text) || CONTROL_TEXT.test(text)) return undefined;
    if (scan.literal.has(text)) return text;
    const resolved = resolvedText(text, scan, values);
    return resolved !== undefined && (COMPUTED_TEXT.test(resolved) || CONTROL_TEXT.test(resolved)) ? undefined : resolved;
}

/** Whether the command holds a backtick bash would run: outside single quotes and not after a backslash. */
function liveBacktick(command: string): boolean {
    let quoted = false;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quoted) {
            if (ch === "'") quoted = false;
        } else if (ch === "\\") i++;
        else if (ch === "'") quoted = true;
        else if (ch === "`") return true;
    }
    return false;
}

// Where a typed line starts for the agent: past spaces, the typed `\t` escape, and backslashes bash drops before a `!`.
const lineStart = (line: string) => line.trimStart().replace(/^(?:\\t)+/, "").replace(/^\\+/, "");
const isShellLine = (text: string) => text.split(LINE_SPLIT).some((line) => lineStart(line).startsWith("!"));
const endsAgent = (text: string) => text.split(LINE_SPLIT).some((line) => lineStart(line).startsWith("/") && !ALLOWED_SLASH.test(lineStart(line)));

/** Why text typed to an agent may run a shell line, or holds a value the guard cannot read; undefined when it is plain. */
function textRisk(text: string, scan: Scan, values: ReadonlyMap<string, string>): string | undefined {
    if (COMPUTED_TEXT.test(text) || CONTROL_TEXT.test(text)) {
        return 'text with a byte escape or a control character can expand to a "!" or command line inside the agent; write the text without escapes';
    }
    const resolved = readableText(text, scan, values);
    if (resolved === undefined) {
        return 'text holds a value the guard cannot read (a variable the command rewrites or computes, an expansion with a default, or a substitution that names a file, a variable or a special character), so a "!" or command line may reach the agent. Write the text literally, or use only variables this command sets to a plain value';
    }
    return isShellLine(resolved) ? 'text with a line starting with "!" runs a shell line inside the agent' : undefined;
}

function scanCommand(command: string): Scan | undefined {
    // Comments go first, as in the parse: a comment ends at its newline, so a backslash before that newline joins nothing.
    const source = stripComments(command);
    const loose = neutralText(source);
    if (!QUICK.test(loose)) return emptyScan();
    const scan = emptyScan();
    // Text between single quotes is typed as written; a backtick outside single quotes may be live.
    scan.literal = new Set([...source.matchAll(/'[^']*'/g)].map((match) => match[0].slice(1, -1)));
    scan.liveBacktick = liveBacktick(source);
    const segments = allSegments(command);
    if (segments === null) {
        if (namesMustParseProgram(loose)) {
            scan.findings.push({
                kind: "program",
                hard: true,
                text: command,
                why: "the command cannot be parsed (an unterminated heredoc, a here-string, or a backslash-escaped quote), so the guard cannot tell whether it runs a command outside the sandbox. Put that text in a file instead of the command line.",
            });
        }
        return scan;
    }
    // Writes: names the command rewrites anywhere, and whether it can rewrite any variable at all.
    const writes = analyzeWrites(segments);
    scan.written = writes.written;
    scan.rewritten = writes.global;
    const functions = definedFunctions(segments);
    scan.defined = functions.defined;
    scan.readable = functions.readable;
    const depths = blockDepths(segments);
    const pipes = [...loose.matchAll(PIPE_TEXT)].map((match) => match[1].trim());
    const vars = new Map<string, Binding>();
    const assigned = new Map<string, string>();
    segments.forEach((words, s) => {
        if (!writes.global) applyAssignments(words, vars, assigned, writes.written);
        const program = programFinding(words, loose);
        if (program) scan.findings.push(program);
        const stripped = stripNoise(words);
        // A block that runs more than once (a loop or function body), or a wrapper that repeats a command
        // (`xargs`), presses its keys on every pass.
        const commandAt = commandWordIndex(words)?.at ?? words.length;
        const opener = words.findIndex((word, i) => !word.quoted && leadsCommand(words, i) && (word.value === "do" || word.value === "{"));
        const viaXargs = words.some((word) => bareName(word.value) === "xargs");
        const repeated = depths[s] > 0 || viaXargs || (opener >= 0 && opener < commandAt);
        for (const invocation of cmuxInvocations([stripped])) inspect(invocation, vars, assigned, writes, scan, repeated);
    });
    // Resolve the content of unknown uses from what the command line shows: an `echo` pipe, a buffer.
    let pipe = 0;
    for (const use of scan.uses) {
        if (use.text !== undefined) continue;
        if (use.verb === "paste") use.resolved = pipes[pipe++];
        else if (use.verb === "paste-buffer") use.resolved = scan.buffer;
    }
    return scan;
}

const onlySafeKeys = (use: TypingUse) => use.keys && use.text !== undefined && use.text.split(" ").every((key) => SAFE_KEYS.has(key.toLowerCase()));
const needsKind = (use: TypingUse) => !use.boot && !onlySafeKeys(use);

/** The literal `surface:N` targets whose kind the verdict needs: typing verbs with non-boot text. */
export function literalSurfaceRefs(command: string): string[] {
    const refs = new Set<string>();
    for (const use of scanCommand(command)?.uses ?? []) {
        if (!needsKind(use)) continue;
        for (const target of use.targets) if (target.kind === "ref") refs.add(target.ref);
    }
    return [...refs];
}

/** Whether the word at `i` leads a command: first of its segment, or right after a keyword, a brace, a function header or an opener. */
const leadsCommand = (words: Token[], i: number): boolean =>
    i === 0 || (!words[i - 1].quoted && (NOISE_WORDS.has(words[i - 1].value) || FUNCTION_HEADER.test(words[i - 1].value) || /^[(`$]/.test(words[i - 1].value)));

/**
 * How many blocks that run more than once (`do … done`, `{ … }`) are open at each segment: a key pressed
 * inside one may arrive on every pass. Block words count only in command position: `echo done` is data.
 */
function blockDepths(segments: Token[][]): number[] {
    let depth = 0;
    return segments.map((words) => {
        const open = depth;
        for (let i = 0; i < words.length; i++) {
            const word = words[i];
            if (word.quoted || !leadsCommand(words, i)) continue;
            if (word.value === "do" || word.value === "{") depth++;
            else if (word.value === "done" || word.value === "}") depth = Math.max(depth - 1, 0);
        }
        return open;
    });
}

const FUNCTION_WORD = /^[A-Za-z_]\w*\(\)$/;

/** The function a segment defines (`name() {`, `name () {`, `function name {`), else undefined. */
function definedFunction(words: Token[]): string | undefined {
    const [head, second, third] = words;
    if (head === undefined || head.quoted) return undefined;
    if (second?.value === "{" && FUNCTION_WORD.test(head.value)) return head.value.slice(0, -2);
    if (second?.value === "()" && third?.value === "{" && BARE_NAME.test(head.value)) return head.value;
    if (head.value === "function" && second !== undefined && !second.quoted) {
        if (FUNCTION_WORD.test(second.value)) return second.value.slice(0, -2);
        if (BARE_NAME.test(second.value)) return second.value;
    }
    return undefined;
}

// What a function body must not hold for its output to count as readable: a `!` or slash line, a backtick, a byte
// escape or a control character.
const UNREADABLE_BODY = /^[!/]|`|\\x[0-9a-fA-F]|\\[0-7]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

/** The functions the command defines, and those whose body up to the matching brace holds nothing unreadable. */
function definedFunctions(segments: Token[][]): { defined: Set<string>; readable: Set<string> } {
    const defined = new Set<string>();
    const readable = new Set<string>();
    segments.forEach((words, s) => {
        const name = definedFunction(words);
        if (name === undefined) return;
        defined.add(name);
        const brace = words.findIndex((word) => !word.quoted && word.value === "{");
        const body: Token[] = [];
        let depth = 0;
        let opened = brace >= 0;
        let closed = false;
        for (let t = s; t < segments.length && !closed; t++) {
            for (const word of t === s ? words.slice(brace + 1) : segments[t]) {
                if (!word.quoted && word.value === "{") {
                    if (opened) depth++;
                    opened = true;
                    continue;
                }
                if (opened && !word.quoted && word.value === "}") {
                    if (depth === 0) closed = true;
                    else depth--;
                    continue;
                }
                if (opened) body.push(word);
            }
        }
        if (closed && body.every((word) => !UNREADABLE_BODY.test(word.value))) readable.add(name);
    });
    return { defined, readable };
}

function typedFindings(use: TypingUse, kinds: ReadonlyMap<string, SurfaceKind>, interrupted: ReadonlySet<string>, scan: Scan): EscapeFinding[] {
    const shown = use.text ?? "(content read from stdin or a buffer)";
    if (use.unsandboxed) {
        return [{ kind: "unsandboxed-agent", hard: false, text: shown, why: `cmux ${use.verb} types an agent start with the sandbox or its permission checks switched off` }];
    }
    if (use.boot) return [];
    const findings: EscapeFinding[] = [];
    for (const target of use.targets) {
        if (use.force) {
            // `--force` types through an open dialog, so a pane's kind cannot vouch for the text.
            findings.push({ kind: "typed-shell", hard: false, text: shown, why: `cmux ${use.verb} --force types through an open dialog, whatever the pane holds` });
            continue;
        }
        if (target.kind === "own") continue;
        const wasInterrupted = target.kind === "ref" && interrupted.has(target.ref);
        const kind: SurfaceKind = target.kind === "ref" ? (kinds.get(target.ref) ?? "shell") : "shell";
        if (kind === "agent" && !wasInterrupted) {
            if (!use.keys) {
                // Every Enter starts a new prompt line, so any line can be a `!` shell line; a value the guard
                // cannot read can expand to one.
                const text = use.text ?? use.resolved;
                const why = text === undefined ? undefined : textRisk(text, scan, use.values);
                if (why !== undefined) findings.push({ kind: "typed-shell", hard: false, text: shown, why: `cmux ${use.verb} ${why}` });
            }
            continue;
        }
        if (onlySafeKeys(use)) continue;
        if (wasInterrupted) {
            findings.push({ kind: "typed-shell", hard: false, text: shown, why: `cmux ${use.verb} types into ${target.ref}, which this command may have interrupted back to a shell` });
            continue;
        }
        const where =
            target.kind === "ref"
                ? kind === "ambiguous"
                    ? `${target.ref}, a pane whose process rows another pane also lists, so whether it runs an agent is unproven`
                    : `${target.ref}, a plain shell`
                : target.kind === "new"
                  ? "a new pane, a plain shell"
                  : `target ${JSON.stringify(target.value)} that is not a literal surface:N`;
        const fix = target.kind === "unresolved" ? " Paste the literal surface:N, or assign it in the same command (W=surface:N)." : "";
        findings.push({ kind: "typed-shell", hard: false, text: shown, why: `cmux ${use.verb} types into ${where}, outside the sandbox.${fix}` });
    }
    return findings;
}

/**
 * The surfaces each use interrupts back to a shell: two or more `ctrl+c` (twice inside a loop or function
 * body, and toward every surface the command names when the target is not a literal ref), one
 * `ctrl+d`/`ctrl+\`/`ctrl+z`, a slash line off the agent's own command allow-list, unknown or computed text, or
 * a `respawn-pane` or `close-surface` aimed at it. A use's own interruption does not change its own pane's kind.
 */
function computeMarks(scan: Scan): { perUse: string[][]; scanLevel: Set<string> } {
    const scanLevel = new Set<string>(scan.respawned);
    const ctrlC = new Map<string, number>();
    // A key or text sent to a target that is not a literal ref may reach any surface the command names.
    const named = [...new Set(scan.uses.flatMap((use) => use.targets.flatMap((target) => (target.kind === "ref" ? [target.ref] : []))))];
    const perUse = scan.uses.map((use) => {
        const marks: string[] = [];
        const targets = use.targets.flatMap((target) => (target.kind === "ref" ? [target.ref] : named));
        if (use.keys) {
            const keys = (use.text ?? "").split(/\s+/).map((key) => key.toLowerCase());
            const presses = keys.filter((key) => key === "ctrl+c").length * (use.repeated ? 2 : 1);
            for (const ref of targets) {
                if (presses > 0) ctrlC.set(ref, (ctrlC.get(ref) ?? 0) + presses);
                if (keys.some((key) => KILL_KEYS.has(key))) marks.push(ref);
            }
            return marks;
        }
        const text = use.text ?? use.resolved;
        for (const ref of targets) {
            const readable = text === undefined ? undefined : readableText(text, scan, use.values);
            if (readable === undefined || endsAgent(readable)) marks.push(ref);
        }
        return marks;
    });
    for (const [ref, count] of ctrlC) if (count >= 2) scanLevel.add(ref);
    return { perUse, scanLevel };
}

/** Everything in `command` that would run outside the sandbox. Empty: nothing found. */
export function findEscapes(command: string, kinds: ReadonlyMap<string, SurfaceKind>): EscapeFinding[] {
    const scan = scanCommand(command);
    if (!scan) return [];
    const { perUse, scanLevel } = computeMarks(scan);
    return [
        ...scan.findings,
        ...scan.uses.flatMap((use, i) => typedFindings(use, kinds, new Set([...scanLevel, ...perUse.filter((_, j) => j !== i).flat()]), scan)),
    ];
}
