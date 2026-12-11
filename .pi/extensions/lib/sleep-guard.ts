/**
 * The sleep rule for bash and run_outside_sandbox commands: how long one command would block
 * on purpose, and the refusal text while this session has worker panes open. A worker dialog
 * waits until someone answers it, so a long sleep delays your reaction to it (spec
 * cmux-reliability, task 349c); cmux_orchestrate wait is the sanctioned way to wait. Pure: no
 * cmux call, no I/O — tool-guards.ts owns the open-worker count and applies the rule.
 */
import { allSegments, bareName } from "./cmux-guard.ts";
import type { Token } from "./bash-mutations.ts";

/** The most one command may sleep while worker panes are open: the shortest wait budget, so anything longer has a better tool. */
export const SLEEP_LIMIT_SECONDS = 90;

// Words that wrap the real command: strip them (plus their flags and duration operands) to find it. gtimeout is GNU timeout.
const WRAPPERS = new Set(["timeout", "gtimeout", "nice", "nohup", "env", "command", "time", "caffeinate", "sudo", "exec", "stdbuf", "arch", "builtin"]);
// Runners that execute their argument once per input or per found file: a sleep behind them
// repeats an uncountable number of times, so it is unbounded.
const REPEATERS = new Set(["xargs", "parallel"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "csh", "tcsh", "fish"]);
const NOISE = new Set(["{", "}", "(", ")"]);
// Words that open or close a compound block: they never run a command themselves, the word after them does.
const BLOCK_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "!", "function", "esac"]);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
// Value flags keyed by the wrapper they belong to: the same letters are booleans elsewhere
// (`sudo -n` non-interactive, `-k` reset timestamp, `-s` shell; `caffeinate -s` system sleep,
// `-u` user active), so a set shared by every wrapper would read the wrapped command as a
// flag's value and hide it. A wrapper not listed has no value flags.
const WRAPPER_VALUE_FLAGS: Record<string, Set<string>> = {
    sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-U", "-T", "-r", "-t", "-a", "--user", "--group"]),
    timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
    gtimeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
    nice: new Set(["-n", "--adjustment"]),
    env: new Set(["-u", "-C", "-S", "--unset", "--chdir"]),
    caffeinate: new Set(["-t", "-w"]),
    stdbuf: new Set(["-i", "-o", "-e"]),
};
const DURATION_WORD = /^\d+(?:\.\d+)?[smhd]?$/;
const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
// A for-loop word the guard can count as one pass: bash iterates unknown values otherwise. A `{`
// word is a brace range, countable only when BRACE_RANGE matches it.
const PLAIN_WORD = /^[^$*?{\[`]+$/;
// Redirections carry no duration; a bare operator's next word is its target.
const REDIRECT_TOKEN = /[<>]/;
const BARE_REDIRECT = /^(?:\d*>{1,2}|&>{1,2})$/;

/** Seconds one `sleep` argument names; Infinity for `infinity`; undefined when unreadable. */
function sleepArgSeconds(word: string): number | undefined {
    const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(word);
    if (match) return Number(match[1]) * (match[2] === "" ? 1 : UNIT_SECONDS[match[2]]);
    if (word === "infinity") return Infinity;
    return undefined;
}

/** The seconds the `sleep` arguments after `from` sum to; undefined when one is unreadable. */
function sleepArgs(words: Token[], from: number): number | undefined {
    let total = 0;
    let i = from;
    while (i < words.length) {
        const word = words[i];
        if (!word.quoted && REDIRECT_TOKEN.test(word.value)) {
            i += BARE_REDIRECT.test(word.value) ? 2 : 1;
            continue;
        }
        // A subshell or case arm closes with `)`: glued to the last word or standing alone, it is
        // punctuation around the duration, not part of it.
        if (!word.quoted && NOISE.has(word.value)) {
            i++;
            continue;
        }
        const seconds = sleepArgSeconds(word.quoted ? word.value : word.value.replace(/[)]+$/, ""));
        if (seconds === undefined) return undefined;
        total += seconds;
        i++;
    }
    return total;
}

/** Seconds a `-t` flag names (`read -t N`, `caffeinate -t N`); 0 without one; undefined when its value is unreadable. */
function dashTSeconds(words: Token[]): number | undefined {
    let total = 0;
    for (let i = 0; i < words.length; i++) {
        if (words[i].quoted) continue;
        const glued = /^-t(\d+(?:\.\d+)?)$/.exec(words[i].value);
        if (glued) {
            total += Number(glued[1]);
            continue;
        }
        if (words[i].value !== "-t") continue;
        const value = words[i + 1];
        if (value === undefined || !/^\d+(?:\.\d+)?$/.test(value.value)) return undefined;
        total += Number(value.value);
        i++;
    }
    return total;
}

/** Index of the first case-arm pattern's closing `)` after `from`; undefined when the case has no arm. */
function caseArmEnd(words: Token[], from: number): number | undefined {
    const arm = words.findIndex((candidate, k) => k > from && !candidate.quoted && candidate.value.endsWith(")"));
    return arm < 0 ? undefined : arm;
}

/** Whether an unquoted word can never start the command: block words, punctuation, assignments, flags, durations. */
function isPrefixNoise(word: Token): boolean {
    return (
        BLOCK_KEYWORDS.has(word.value) ||
        NOISE.has(word.value) ||
        // A word ending in `)` opens a case arm or names a function (`w()`); it runs nothing.
        word.value.endsWith(")") ||
        ASSIGNMENT.test(word.value) ||
        word.value.startsWith("-") ||
        DURATION_WORD.test(word.value)
    );
}

/** Index and name of the command word: past block words, wrappers (with their value flags), their flags, duration operands and assignments. */
function commandWord(words: Token[]): { at: number; name: string } | undefined {
    let i = 0;
    let wrapper: string | undefined;
    while (i < words.length) {
        const word = words[i];
        const name = bareName(word.value);
        if (word.quoted) return { at: i, name };
        // `function NAME { … }` defines the name, it does not run it: both words are skipped.
        if (word.value === "function" && words[i + 1] !== undefined) {
            i += 2;
            continue;
        }
        // `case SUBJECT in PATTERN)` runs what follows the first arm pattern, not the subject.
        if (word.value === "case") {
            const arm = caseArmEnd(words, i);
            if (arm === undefined) return undefined;
            i = arm + 1;
            continue;
        }
        // Inside a wrapper prefix, a value flag of that wrapper is followed by its operand, not the wrapped command.
        if (wrapper !== undefined && WRAPPER_VALUE_FLAGS[wrapper]?.has(word.value) && words[i + 1] !== undefined) {
            i += 2;
            continue;
        }
        if (isPrefixNoise(word)) {
            i++;
            continue;
        }
        if (WRAPPERS.has(name)) {
            wrapper = name;
            i++;
            continue;
        }
        return { at: i, name };
    }
    return undefined;
}

/** How one simple command blocks: seconds plus whether it blocks at all, or "unbounded" when unmeasurable. */
type PartBlocking = { seconds: number; sleeping: boolean } | "unbounded";

/** A repeater's verdict when it runs a sleeping command (uncountable repeats), else undefined. */
function repeatedSleep(words: Token[], command: { at: number; name: string }): PartBlocking | undefined {
    if (REPEATERS.has(command.name)) {
        const inner = partSeconds(words.slice(command.at + 1));
        return inner === "unbounded" || inner.sleeping ? "unbounded" : { seconds: 0, sleeping: false };
    }
    if (command.name === "find") return findExecSleep(words, command);
    return undefined;
}

/**
 * `find -exec/-execdir CMD ;` runs CMD once per found file: a sleeping CMD is unbounded.
 * The `\;` terminator reaches the tokenizer as a lone backslash word, `+` as a plus word.
 */
function findExecSleep(words: Token[], command: { at: number; name: string }): PartBlocking | undefined {
    const flag = words.findIndex((word, i) => i > command.at && !word.quoted && (word.value === "-exec" || word.value === "-execdir"));
    if (flag < 0) return undefined;
    const terminator = words.findIndex((word, i) => i > flag && !word.quoted && (word.value === "\\" || word.value === "+"));
    const end = terminator > flag ? terminator : words.length;
    const inner = partSeconds(words.slice(flag + 1, end));
    return inner === "unbounded" || inner.sleeping ? "unbounded" : undefined;
}

/** The blocking of one simple command (one background part of a segment). */
function partSeconds(words: Token[]): PartBlocking {
    const command = commandWord(words);
    // The wrapper prefix can hold a duration of its own: `caffeinate -t N` keeps the machine awake N seconds whatever it wraps.
    const prefix = dashTSeconds(words.slice(0, command?.at ?? words.length));
    if (prefix === undefined) return "unbounded";
    if (command === undefined) return prefix > 0 ? { seconds: prefix, sleeping: true } : { seconds: 0, sleeping: false };
    const repeated = repeatedSleep(words, command);
    if (repeated !== undefined) return repeated;
    if (command.name === "while" || command.name === "until") {
        // The condition runs on every pass: a sleeping condition makes the whole loop unbounded.
        const condition = partSeconds(words.slice(command.at + 1));
        return condition === "unbounded" || condition.sleeping ? "unbounded" : { seconds: 0, sleeping: false };
    }
    const body = bodySeconds(words, command);
    if (body === undefined) return prefix > 0 ? { seconds: prefix, sleeping: true } : { seconds: 0, sleeping: false };
    if (body === "unbounded") return "unbounded";
    return { seconds: prefix + body.seconds, sleeping: body.sleeping || prefix > 0 };
}

/** The command word's own blocking: `sleep` arguments, a `read -t` value, an unquoted `-c` script; undefined when the command blocks on its own. */
function bodySeconds(words: Token[], command: { at: number; name: string }): PartBlocking | undefined {
    if (command.name === "sleep") {
        const args = sleepArgs(words, command.at + 1);
        if (args === undefined) return "unbounded";
        return { seconds: args, sleeping: true };
    }
    if (command.name === "read") {
        const t = dashTSeconds(words.slice(command.at + 1));
        if (t === undefined) return "unbounded";
        return { seconds: t, sleeping: t > 0 };
    }
    // An unquoted `-c` script: allSegments recursed into the quoted form already, this one it cannot see.
    const flag = words[command.at + 1];
    if (SHELLS.has(command.name) && flag !== undefined && !flag.quoted && flag.value === "-c" && words[command.at + 2] !== undefined && !words[command.at + 2].quoted) {
        return partSeconds(words.slice(command.at + 2));
    }
    return undefined;
}

/** bash runs the words after a background `&` as their own command, within one tokenizer segment. */
function backgroundParts(words: Token[]): Token[][] {
    const parts: Token[][] = [[]];
    for (const word of words) {
        if (!word.quoted && word.value === "&") parts.push([]);
        else parts[parts.length - 1].push(word);
    }
    return parts.filter((part) => part.length > 0);
}

type Loop = { iterations: number | "unbounded" };
type LoopState = { pending: Loop | undefined; active: Loop[] };

// A brace range over integers only: bash (4+) and zsh expand `{a..b}` and `{a..b..step}` to every
// value from a to b in steps of step. Any other brace item (`{a,b}`, `{1..$n}`) leaves the shell
// to pick the values, so the guard cannot count it.
const BRACE_RANGE = /^\{(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?\}$/;

/** Passes one `for … in` item iterates: 1 for a quoted or literal word, floor(|b−a|/step)+1 for a numeric brace range (a 0 step reads as 1, the way bash 5 expands it); undefined when the shell picks the values. */
function forItemPasses(item: Token): number | undefined {
    if (item.quoted) return 1;
    const range = BRACE_RANGE.exec(item.value);
    if (range === null) return PLAIN_WORD.test(item.value) ? 1 : undefined;
    const step = range[3] === undefined ? 1 : Number(range[3]);
    return Math.floor(Math.abs(Number(range[2]) - Number(range[1])) / (step === 0 ? 1 : Math.abs(step))) + 1;
}

/** Strips leading `do`/`done` and updates the loop state they open or close; returns the segment body. */
function applyLoopKeywords(words: Token[], state: LoopState): Token[] {
    let at = 0;
    while (at < words.length && !words[at].quoted && (words[at].value === "do" || words[at].value === "done")) {
        if (words[at].value === "do") {
            if (state.pending !== undefined) {
                state.active.push(state.pending);
                state.pending = undefined;
            }
        } else {
            state.active.pop();
            state.pending = undefined;
        }
        at++;
    }
    return words.slice(at);
}

/** The loop a `for`/`while`/`until`/`select` header opens; undefined when the segment opens none. */
function pendingLoop(body: Token[]): Loop | undefined {
    const head = body[0];
    if (head === undefined || head.quoted) return undefined;
    if (head.value === "for") {
        const items = body[2]?.value === "in" ? body.slice(3) : [];
        if (items.length === 0) return { iterations: "unbounded" };
        // Each item names its own passes: a quoted or literal word one, a numeric brace range
        // floor(|b−a|/step)+1; bash picks the values for anything else.
        let iterations = 0;
        for (const item of items) {
            const passes = forItemPasses(item);
            if (passes === undefined) return { iterations: "unbounded" };
            iterations += passes;
        }
        return { iterations };
    }
    if (head.value === "while" || head.value === "until" || head.value === "select") return { iterations: "unbounded" };
    return undefined;
}

/** Adds the segment's sleeping parts to the total under its loops' iteration counts. */
function addSegment(total: { seconds: number; unbounded: boolean }, body: Token[], loops: Loop[]): void {
    const iterations: number | "unbounded" = loops.some((loop) => loop.iterations === "unbounded")
        ? "unbounded"
        : loops.reduce((product, loop) => product * (loop.iterations as number), 1);
    for (const part of backgroundParts(body)) {
        const blocking = partSeconds(part);
        if (blocking === "unbounded") {
            total.unbounded = true;
            continue;
        }
        if (!blocking.sleeping) continue;
        // A sleep in a while/until body runs an unknown number of times: the block is unbounded.
        if (iterations === "unbounded") {
            total.unbounded = true;
            continue;
        }
        total.seconds += blocking.seconds * iterations;
    }
}

/**
 * Seconds the command would block on purpose: every `sleep` argument summed (suffixes, decimals,
 * several arguments and commands), `read -t`/`caffeinate -t` values, sleeps behind wrappers
 * (their value flags — each set belongs to its own wrapper, so a boolean flag of another one
 * cannot eat the sleep — skipped) and inside `bash|sh|zsh -c`, `( )`, `$( )` and loop-held bodies,
 * compound one-liners (a sleep after `if`/`then`/`else`/`elif`/`!`, in a `case` arm, or in a
 * one-line function body — a body or arm runs at least once), background sleeps, sleeps repeated
 * by `xargs`, `find -exec/-execdir` or `parallel`; Infinity when unbounded (a `while`/`until`
 * body or condition, a `for` loop with an item whose passes the shell picks: a quoted or
 * literal word is one pass, a numeric brace range `{a..b..step}` is floor(|b−a|/step)+1 passes,
 * anything else (`{a,b}`, `{1..$n}`, a glob) is unbounded, `sleep infinity`, an unreadable
 * duration, a repeater) and for a command the tokenizer cannot parse that mentions sleep.
 * 0 when nothing sleeps.
 */
export function blockingSeconds(command: string): number {
    const segments = allSegments(command);
    if (segments === null) {
        // Fail closed: the tokenizer cannot read this command, and it mentions sleep.
        return /\bsleep\b/.test(command) ? Infinity : 0;
    }
    const total = { seconds: 0, unbounded: false };
    // A loop header is pending until its `do`; the body is active until its `done`.
    const state: LoopState = { pending: undefined, active: [] };
    for (const words of segments) {
        const body = applyLoopKeywords(words, state);
        const header = pendingLoop(body);
        if (header !== undefined) state.pending = header;
        if (body.length === 0) continue;
        // A pending header already binds the segments between it and its `do`: allSegments emits
        // an extracted eval/-c/$() body exactly there, and nothing else can sit in that gap.
        const loops = state.pending === undefined ? state.active : [...state.active, state.pending];
        addSegment(total, body, loops);
    }
    return total.unbounded ? Infinity : total.seconds;
}

/** Why the command is refused while this session has worker panes open; undefined when it may run. */
export function sleepRefusal(command: string, openWorkers: number): string | undefined {
    if (openWorkers <= 0) return undefined;
    const seconds = blockingSeconds(command);
    if (seconds <= SLEEP_LIMIT_SECONDS) return undefined;
    const duration = seconds === Infinity ? "an unbounded time" : `${seconds} s`;
    return (
        `[SLEEP] This command would block ${duration} on purpose while this session has ${openWorkers} open worker pane${openWorkers === 1 ? "" : "s"}. ` +
        "A worker dialog waits until someone answers it, so a long sleep delays your reaction to it. " +
        "Poll with cmux_orchestrate wait (timeoutSeconds 10, 30, 60 or 90), repeated; or close the workers first."
    );
}
