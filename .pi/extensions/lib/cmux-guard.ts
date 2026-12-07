/**
 * Pure cmux pane check behind the tool-guards extension: a command that types
 * into, opens, or moves a pane must name its target. No `pi`, no events.
 */
import { tokenizeCommand, type Token } from "./bash-mutations.ts";

// cmux takes global options before the verb (`cmux --socket /s send`).
const CMUX_PREFIX = String.raw`\bcmux\s+(?:-\S*\s+(?:[^-\s]\S*\s+)?)*`;
// Heredoc bodies stop only on typing: task files often name other cmux verbs in prose.
const TYPES_INTO_PANE = new RegExp(`${CMUX_PREFIX}(?:send|paste|[$\`])`);
const TOUCHES_PANES = new RegExp(
    `${CMUX_PREFIX}(?:send|paste|new-|workspace|move-|split-off|drag-surface|open|browser|markdown|diff|ssh|mosh|tab-action|join-pane|swap-pane|break-pane|rpc|vm|tmux|local-|recover|restore-session|vault|session|[$\`./~])`,
);
// Bash runs `"cmux"` and `c\mux` as cmux, so the quick checks ignore quotes and backslashes.
const matchesLoosely = (pattern: RegExp, text: string) => pattern.test(text.replace(/[\\'"]/g, ""));
// Verb → the flag that picks the pane; without it cmux falls back to the caller's or the focused pane.
const TYPING_VERBS = new Map([
    ["send", "--surface"],
    ["send-key", "--surface"],
    ["paste", "--surface"],
    ["paste-buffer", "--surface"],
    ["send-panel", "--panel"],
    ["send-key-panel", "--panel"],
]);
// Open or move a pane: allowed only inside the caller's own workspace.
const PLACING_VERBS = new Set([
    "new-split",
    "new-pane",
    "new-surface",
    "split-off",
    "drag-surface-to-split",
    "open",
    "diff",
    "markdown",
    "ssh-session-attach",
]);
// Create a workspace or window, or move a pane out of the caller's workspace.
// `rpc` reaches the raw API; pane swaps and joins may cross workspaces, which a literal ref cannot show.
const LEAVING_VERBS = new Set([
    "new-workspace",
    "new-window",
    "move-tab-to-new-workspace",
    "move-surface",
    "move-workspace-to-window",
    "join-pane",
    "swap-pane",
    "break-pane",
    "ssh",
    "ssh-tmux",
    "mosh",
    "mosh-tmux",
    "tmux",
    "local-tmux",
    "local-zellij",
    "vm",
    "recover",
    "restore-session",
    "rpc",
]);
const BROWSER_OPENERS = new Set(["open", "open-split", "new"]);
// Words that run the next word as the command: `timeout 5 cmux .` still opens a workspace.
export const COMMAND_WRAPPERS = new Set([
    "timeout",
    "env",
    "nohup",
    "sudo",
    "exec",
    "command",
    "time",
    "nice",
    "xargs",
    "stdbuf",
    "arch",
    "caffeinate",
    "coproc",
    "builtin",
    "script",
]);
/** The program name a word could name: bash drops backslashes, reads a path by its basename, and `(`, `$(`, a backtick and `{` are separators glued to it. */
export const bareName = (value: string): string =>
    value.replace(/\\/g, "").replace(/^\$/, "").replace(/^(?:\$\(|[(`{])+/, "").replace(/^.*\//, "").replace(/[)`]+$/, "");
/** Whether a word names a wrapper, by its bare name: `/usr/bin/time`, `\nohup` and `(nohup` count; an option never does. */
export const isCommandWrapper = (value: string): boolean => !value.startsWith("-") && COMMAND_WRAPPERS.has(bareName(value));
// The word list cannot tell a wrapper's option value from the command it wraps, so the table names the flags whose next word is a value.
const WRAPPER_VALUE_FLAGS = new Map<string, ReadonlySet<string>>([
    ["timeout", ["-s", "--signal", "-k", "--kill-after", "--duration"]],
    ["env", ["-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-P"]],
    [
        "sudo",
        [
            "-u",
            "--user",
            "-g",
            "--group",
            "-C",
            "--close-from",
            "-D",
            "--chdir",
            "-r",
            "--role",
            "-t",
            "--type",
            "-T",
            "--command-timeout",
            "-p",
            "--prompt",
            "-a",
            "--auth",
            "-U",
            "--other-user",
            "-h",
            "--host",
        ],
    ],
    ["nice", ["-n", "--adjustment", "--adjust"]],
    ["exec", ["-a", "--argv0"]],
    ["time", ["-o", "--output", "-f", "--format", "-a", "--append"]],
    ["xargs", ["-I", "-i", "-L", "-l", "-n", "-P", "-p", "-s", "-S", "-d", "-E", "-e"]],
    ["stdbuf", ["-o", "-e", "-i"]],
    ["arch", ["-arch", "-d", "-e"]],
    ["caffeinate", ["-w", "-t", "-W", "-T"]],
    ["script", ["-c"]],
].map(([name, flags]) => [name, new Set(flags)] as [string, ReadonlySet<string>]));
// Numbers and `NAME=value` assignments never start the command.
const SKIPPED_PREFIX_WORD = /^(?:\d+[smhd]?|[A-Za-z_]\w*=)/;

/** Index of the command word after wrappers, their flags and flag values, starting the walk at `from`; undefined when the walk cannot decide; -1 when the walk stays undecided because `script` runs every flagless word after it. */
export function commandWordAfterWrapper(words: Token[], from: number): number | undefined {
    let i = from;
    while (i < words.length) {
        const value = words[i].value;
        if (SKIPPED_PREFIX_WORD.test(value)) {
            i++;
            continue;
        }
        if (value === "--") {
            i++;
            continue;
        }
        if (!isCommandWrapper(value)) return i;
        const name = bareName(value);
        // `script` only documents its operands, so after it every flagless word stays a command candidate.
        if (name === "script" && i === from) {
            i++;
            while (i < words.length && words[i].value.startsWith("-") && words[i].value !== "--") {
                if (words[i].value === "-c" && words[i + 1] !== undefined) return i + 1;
                i++;
            }
            return -1;
        }
        // `coproc [NAME] { command; }` / `coproc [NAME] (command)`: the command follows an optional NAME and the brace.
        if (name === "coproc") {
            i++;
            if (words[i] === undefined) return undefined;
            if (words[i].value !== "{" && !words[i].value.startsWith("(") && words[i + 1] !== undefined && (words[i + 1].value === "{" || words[i + 1].value.startsWith("("))) i++;
            if (words[i]?.value === "{") i++;
            return i < words.length ? i : undefined;
        }
        i++;
        const valueFlags = WRAPPER_VALUE_FLAGS.get(name);
        while (i < words.length) {
            const flag = words[i].value;
            // `command -v cmux` only prints a path, it does not run cmux.
            if (name === "command" && (flag === "-v" || flag === "-V")) return undefined;
            // A glued `-S…` / `--split-string=…` carries its value in the same word: the walk treats it as `-S` with that value.
            if (name === "env" && (/^-S./.test(flag) || flag.startsWith("--split-string="))) {
                i++;
                continue;
            }
            // `env -S` and `script -c` take the whole command as one value; callers treat the value's first word as the command.
            if ((name === "env" && (flag === "-S" || flag === "--split-string")) || (name === "script" && flag === "-c")) return i + 1;
            if (flag === "--") {
                i++;
                break;
            }
            // A glued form like `-o0` or `-I{}` is a plain flag: only the separate spelling takes the next word as its value.
            if (valueFlags?.has(flag) && words[i + 1] !== undefined) {
                i += 2;
                continue;
            }
            if (!flag.startsWith("-")) break;
            i++;
        }
    }
    return undefined;
}
const PANE_FLAGS = ["--surface", "--panel", "--pane"] as const;
// Any wrapper (`timeout 5`, `sudo`, `(`, `$(`, `\`) may precede cmux, so every word is a candidate.
const CMUX_WORD = /(?:^|[/(`{])cmux$/;
export const isCmuxWord = (value: string) => CMUX_WORD.test(value.replace(/\\/g, "").replace(/^\$/, ""));
const SUBSTITUTION = /\$\(|`/;
const TEXT_COMMANDS = new Set(["echo", "printf"]);
const SHELL_WORD = /(?:^|\/)(?:bash|sh|zsh|dash|ksh|csh|tcsh|fish)$/;
// The flags whose next word is a value, so they cannot be the `-c` that carries the command.
const SHELL_VALUE_FLAGS = new Set(["-O", "+O", "-o", "--rcfile", "--init-file"]);
const LINE_CONTINUATION = /\\\r?\n/g;
const TARGET_FLAGS = ["--surface", "--workspace", "--panel", "--window"] as const;
// The tokenizer drops empty quoted words, so `--surface ""` is caught on the raw text.
const EMPTY_TARGET = /--(surface|workspace|panel|pane|window)(?:=|\s+)(?:""|'')(?=\s|$)/;
const GUARDED_VALUE = /^\$\{(?:[A-Za-z_]\w*|\d+):\?[^}]*\}$/;
const CMUX_VALUE = /^\$\{?CMUX_(?:SURFACE|WORKSPACE|PANEL|TAB)_ID\}?$/;
const OWN_WORKSPACE = /^\$\{?CMUX_WORKSPACE_ID\}?$/;
// `<<<` is a here-string, not a heredoc; it stays and makes the tokenizer refuse.
const HEREDOC_START = /(?<!<)<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/;

const targetOk = (value: string) =>
    value !== "" && (!/[$`]/.test(value) || GUARDED_VALUE.test(value) || CMUX_VALUE.test(value));

/** Drops heredoc bodies; a failure names why the command cannot be checked. */
function stripHeredocBodies(command: string): { text: string } | { failure: string } {
    const kept: string[] = [];
    let endTag: string | undefined;
    for (const line of command.split("\n")) {
        if (endTag !== undefined) {
            if (line.trim() === endTag) endTag = undefined;
            else if (matchesLoosely(TYPES_INTO_PANE, line)) return { failure: "a heredoc body contains a cmux send" };
            continue;
        }
        const start = line.match(HEREDOC_START);
        if (start) endTag = start[2];
        kept.push(start ? line.replace(HEREDOC_START, "") : line);
    }
    return endTag === undefined ? { text: kept.join("\n") } : { failure: `the heredoc <<${endTag} never ends` };
}

/** Every value of `flag` (repeated flags are all checked) between `from` and `to`. */
function flagValues(words: Token[], from: number, to: number, flag: string): string[] {
    const values: string[] = [];
    for (let i = from; i < to; i++) {
        const { value } = words[i];
        if (value === flag) values.push(words[i + 1]?.value ?? "");
        else if (value.startsWith(`${flag}=`)) values.push(value.slice(flag.length + 1));
    }
    return values;
}

/** Start of the command that word `i` belongs to: after the last background `&`. */
export const commandStart = (words: Token[], i: number) => words.slice(0, i).map((word) => word.value).lastIndexOf("&") + 1;

/** End of a cmux invocation's flags: the next background `&`, the next cmux word that runs as a command, or `--` (text follows); a cmux word that is only text stays inside. */
function invocationEnd(words: Token[], from: number): number {
    const end = words.findIndex(
        (word, i) => i >= from && (word.value === "&" || word.value === "--" || (isCmuxWord(word.value) && runsAsCommand(words, i))),
    );
    return end < 0 ? words.length : end;
}

type VerbKind = "typing" | "placing" | "leaving" | "computed";
type Verb = { at: number; name: string; kind: VerbKind };

const hasWord = (words: Token[], from: number, value: string) =>
    words.slice(from, invocationEnd(words, from)).some((word) => word.value === value);

/** Whether the cmux word at `at` is the command itself, not an argument (`grep "cmux" .pi/`). */
function startsCommand(words: Token[], at: number): boolean {
    for (let k = at - 1; k >= commandStart(words, at); k--) {
        const { value } = words[k];
        const wrapperPart = isCommandWrapper(value) || value.startsWith("-") || /^\d+[smhd]?$/.test(value) || /^[A-Za-z_]\w*=/.test(value);
        if (!wrapperPart) return false;
    }
    return true;
}

/** The guarded verb after the cmux word at `at`, past global options and their values. */
function verbAfter(words: Token[], at: number): Verb | undefined {
    for (let j = at + 1; j < words.length; j++) {
        const { value } = words[j];
        const verb = (kind: VerbKind): Verb => ({ at: j, name: value, kind });
        if (TYPING_VERBS.has(value)) return verb("typing");
        if (LEAVING_VERBS.has(value)) return verb("leaving");
        if (PLACING_VERBS.has(value)) return verb("placing");
        // Subcommands may follow options: `cmux workspace --json create`.
        if (value === "workspace") return hasWord(words, j + 1, "create") ? verb("leaving") : undefined;
        if (value === "browser") {
            const opens = words.slice(j + 1, invocationEnd(words, j + 1)).some((word) => BROWSER_OPENERS.has(word.value));
            return opens ? verb("placing") : undefined;
        }
        if (value === "session") return hasWord(words, j + 1, "move") ? verb("leaving") : undefined;
        if (value === "vault") return hasWord(words, j + 1, "--open") ? verb("leaving") : undefined;
        if (value === "tab-action") {
            const actions = flagValues(words, j + 1, invocationEnd(words, j + 1), "--action");
            if (actions.includes("move-to-new-workspace")) return verb("leaving");
            return actions.some((action) => action.startsWith("new-")) ? verb("placing") : undefined;
        }
        // A computed word may expand to any verb.
        if (SUBSTITUTION.test(value) || value.includes("$")) return verb("computed");
        if (value.startsWith("-")) continue;
        // A plain word is the value of the option before it, or the command: `cmux <path>` opens a new workspace.
        const opensPath = /^[./~]/.test(value) && startsCommand(words, at);
        if (j - 1 === at || !words[j - 1].value.startsWith("-")) return opensPath ? verb("leaving") : undefined;
    }
    return undefined;
}

/** `--help` prints usage and changes nothing; as a flag's value (`--name --help`) it is just text. */
const asksForHelp = (words: Token[], verb: Verb, end: number) =>
    words.slice(verb.at + 1, end).some((word, k) => word.value === "--help" && !words[verb.at + k].value.startsWith("-"));

const unsafeReason = (flag: string, value: string) =>
    `[CMUX] ${flag} is ${JSON.stringify(value)}. Each bash call is a fresh shell: variables from earlier calls are empty, and an empty target falls back to the user's focused pane or a pane outside this workspace. Write ${flag} "\${W:?}" (bash then stops if W is empty) or the literal ref (surface:N).`;

const foreignReason = (flag: string, value: string) =>
    `[CMUX] ${flag} is ${JSON.stringify(value)}: a new pane must open in the caller's workspace. Leave --workspace out or write --workspace "$CMUX_WORKSPACE_ID", and drop --window.`;

const leavingReason = (name: string) =>
    `[CMUX] cmux ${name} creates a workspace or window, or moves a pane out of the caller's workspace and its sidebar group. Split the caller's workspace instead: cmux new-split right --surface "$CMUX_SURFACE_ID". A separate workspace only on the user's explicit request: ask the user to run it.`;

function checkVerb(words: Token[], verb: Verb, end: number): string | undefined {
    const values = (flag: string) => flagValues(words, verb.at + 1, end, flag);
    if (verb.kind === "leaving") return leavingReason(verb.name);
    if (verb.kind === "computed") {
        return `[CMUX] Cannot check cmux ${verb.name}: the command name or an option value is computed. Write the cmux command and its options literally.`;
    }
    if (verb.kind === "placing") {
        const foreign = values("--workspace").find((value) => !OWN_WORKSPACE.test(value));
        if (foreign !== undefined) return foreignReason("--workspace", foreign);
        const window = values("--window")[0];
        if (window !== undefined) return foreignReason("--window", window);
        for (const flag of PANE_FLAGS) {
            const unsafe = values(flag).find((value) => !targetOk(value));
            if (unsafe !== undefined) return unsafeReason(flag, unsafe);
        }
        return undefined;
    }
    const required = TYPING_VERBS.get(verb.name) as string;
    if (values(required).length === 0) {
        return `[CMUX] cmux ${verb.name} needs ${required}: without it cmux types into the caller's own pane ($CMUX_SURFACE_ID) or the focused pane. Pass ${required} surface:N or "\${W:?}".`;
    }
    for (const flag of TARGET_FLAGS) {
        const unsafe = values(flag).find((value) => !targetOk(value));
        if (unsafe !== undefined) return unsafeReason(flag, unsafe);
    }
    return undefined;
}

/** Text that bash runs as its own command: a substitution, `bash -c "…"`, `eval …`, or an `env -S` split string. */
function innerCommand(words: Token[], i: number, source: string): string | undefined {
    const word = words[i].value;
    const name = bareName(word);
    if (SHELL_WORD.test(word)) {
        // The `-c` that carries the body may follow other flags, whose values must be skipped.
        for (let j = i + 1; j < words.length; j++) {
            const flag = words[j].value;
            if (SHELL_VALUE_FLAGS.has(flag)) {
                j++;
                continue;
            }
            if (!flag.startsWith("-") || flag === "--") break;
            if (!flag.startsWith("--") && flag.includes("c")) return words[j + 1]?.value;
        }
    }
    if (name === "env") return envSplitString(words, i);
    if (name === "coproc") {
        // The wrapped command: after an optional NAME, `{ … ; }` or `( … )`; a glued `(` belongs to the command word.
        let j = i + 1;
        if (words[j] === undefined) return undefined;
        if (words[j].value !== "{" && !words[j].value.startsWith("(") && words[j + 1] !== undefined && (words[j + 1].value === "{" || words[j + 1].value.startsWith("("))) j++;
        if (words[j]?.value === "{") j++;
        if (words[j] === undefined) return undefined;
        const body = words.slice(j).map((w) => w.value);
        body[0] = body[0].replace(/^\(/, "");
        return body.join(" ");
    }
    if (name === "eval") return words.slice(i + 1).map((w) => w.value).join(" ");
    // Bash runs a substitution even inside double quotes or an echo, but a backslash-escaped one stays literal.
    if (SUBSTITUTION.test(word) && word.length < source.length) {
        const opener = lastOpener(word, words[i].quoted);
        if (opener !== undefined || /(?<!\\)`/.test(word)) return word;
    }
    return undefined;
}

/** The command that `env -S` / `env --split-string` runs: its value, split on spaces by the caller; a glued `-S…` carries the value in the flag word. */
function envSplitString(words: Token[], i: number): string | undefined {
    if (bareName(words[i].value) !== "env") return undefined;
    const flag = words[i + 1]?.value;
    if (flag === "-S" || flag === "--split-string") return words[i + 2]?.value;
    if (flag === undefined) return undefined;
    if (flag.startsWith("--split-string=")) return flag.slice("--split-string=".length);
    if (/^-S./.test(flag)) return flag.slice(2);
    return undefined;
}

function checkSegment(words: Token[], source: string): string | undefined {
    for (let i = 0; i < words.length; i++) {
        const inner = innerCommand(words, i, source);
        const innerReason = inner === undefined ? undefined : checkCmuxSurface(inner);
        if (innerReason) return innerReason;
        if (!isCmuxWord(words[i].value)) continue;
        const verb = verbAfter(words, i);
        if (verb === undefined) continue;
        const start = commandStart(words, i);
        if (start < i && TEXT_COMMANDS.has(words[start].value)) continue;
        const end = invocationEnd(words, verb.at + 1);
        if (asksForHelp(words, verb, end)) continue;
        const reason = checkVerb(words, verb, end);
        if (reason) return reason;
    }
    return undefined;
}

/** Drops unquoted `# …` comments: a trailing note such as `# default is "Don't allow"` would otherwise open a quote. A comment ends at its newline even when a backslash precedes it, so this runs before line continuations are joined. Backslash-escaped quotes never open or close a quote here. */
export function stripComments(command: string): string {
    let out = "";
    let quote: string | undefined;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quote === "'") {
            if (ch === "'") quote = undefined;
            out += ch;
        } else if (ch === "\\") {
            // `\'`, `\"` and `\\` stay literal: the next character cannot open or close a quote.
            out += ch + (command[i + 1] ?? "");
            if (i + 1 < command.length) i++;
        } else if (quote !== undefined) {
            if (ch === quote) quote = undefined;
            out += ch;
        } else if (ch === "'" || ch === '"') {
            quote = ch;
            out += ch;
        } else if (ch === "#" && (i === 0 || /[\s;&|(]/.test(command[i - 1]))) {
            while (i < command.length && command[i] !== "\n") i++;
            if (i < command.length) out += "\n";
            continue;
        } else {
            out += ch;
        }
    }
    return out;
}

// A cmux word after one of these still starts the command: `if cmux …`, `do cmux …`.
const COMMAND_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{"]);

/** `\'` and `\"` are literal quotes outside single quotes (also inside `$'…'`), so they must not open or close a quote for the tokenizer. */
function neutralizeEscapedQuotes(text: string): string {
    let out = "";
    let quote: "single" | "double" | "ansi" | undefined;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote === "single") {
            if (ch === "'") quote = undefined;
            out += ch;
        } else if (quote === "ansi") {
            if (ch === "\\" && text[i + 1] === "\\") {
                out += "\\\\";
                i++;
                continue;
            }
            if (ch === "\\" && text[i + 1] === "'") {
                out += "\u0001";
                i++;
                continue;
            }
            if (ch === "'") quote = undefined;
            out += ch;
        } else if (ch === "\\" && text[i + 1] === "\\") {
            // Outside single quotes `\\` is one escaped backslash; it cannot open or close a quote.
            out += "\\\\";
            i++;
        } else if (ch === "\\" && (text[i + 1] === "'" || text[i + 1] === '"')) {
            out += text[i + 1] === "'" ? "\u0001" : "\u0002";
            i++;
        } else if (quote === "double") {
            if (ch === '"') quote = undefined;
            out += ch;
        } else if (ch === "$" && text[i + 1] === "'") {
            quote = "ansi";
            out += "$'";
            i++;
        } else if (ch === "'") {
            quote = "single";
            out += ch;
        } else if (ch === '"') {
            quote = "double";
            out += ch;
        } else {
            out += ch;
        }
    }
    return out;
}

/** Substitution openers: `$(`, `` ` `` and the process substitutions `<(` / `>(`; `${ ` and `${|` open a function substitution (bash 5.3) that closes at `}`. */
const PAREN_OPENERS = ["$(", "<(", ">("];
const FUNCTION_OPENERS = ["${", "${|"];
const CLOSER_OF: Record<string, string> = { "$(": ")", "<(": ")", ">(": ")", "`": "`", "${": "}", "${|": "}" };
const closerOf = (opener: string) => CLOSER_OF[opener] ?? ")";

type Opener = { at: number; len: number; closer: string };

/** The last opener in the word: `$(` and `` ` `` count inside quotes, process substitutions only unquoted, a backslash-escaped opener never, and `${` only when a space follows (else it is a parameter expansion). */
function lastOpener(word: string, quoted: boolean): Opener | undefined {
    const candidates: Opener[] = [];
    for (const opener of PAREN_OPENERS) {
        if (quoted && opener !== "$(") continue;
        const at = word.lastIndexOf(opener);
        // `$((` opens arithmetic, not a command: a substitution nested in it is read on its own.
        if (at >= 0 && word[at - 1] !== "\\" && !(opener === "$(" && word[at + 2] === "(")) candidates.push({ at, len: opener.length, closer: ")" });
    }
    for (const opener of FUNCTION_OPENERS) {
        const at = word.lastIndexOf(opener);
        if (at < 0 || word[at - 1] === "\\") continue;
        const after = word.slice(at + opener.length);
        if (opener === "${" && after !== "" && !/^\s/.test(after)) continue;
        candidates.push({ at, len: opener.length, closer: "}" });
    }
    candidates.sort((a, b) => b.at - a.at);
    return candidates[0];
}

function opensSubstitution(word: string, quoted: boolean): string | undefined {
    const opener = lastOpener(word, quoted);
    const tick = word.lastIndexOf("`");
    const tickOpens = tick >= 0 && !(tick > 0 && word.lastIndexOf("`", tick - 1) >= 0);
    if (opener === undefined) return tickOpens ? "`" : undefined;
    if (tick > opener.at && tickOpens) return "`";
    return word.includes(opener.closer, opener.at + opener.len) ? undefined : word.slice(opener.at, opener.at + opener.len);
}

/** The body of a substitution this word fully contains (`$(…)`, `` … ``, `<(…)`, `${ … }`), else undefined. */
function closedSubstitutionBody(word: string, quoted: boolean): string | undefined {
    const opener = lastOpener(word, quoted);
    const tick = word.lastIndexOf("`");
    if (opener === undefined) {
        if (tick < 0) return undefined;
    } else if (tick > opener.at) {
        const open = word.indexOf("`");
        const close = word.indexOf("`", open + 1);
        return close < 0 ? undefined : word.slice(open + 1, close);
    } else {
        const close = word.indexOf(opener.closer, opener.at + opener.len);
        return close < 0 ? undefined : word.slice(opener.at + opener.len, close);
    }
    const open = word.indexOf("`");
    const close = word.indexOf("`", open + 1);
    return close < 0 ? undefined : word.slice(open + 1, close);
}

/** Every simple command of `rawCommand`, including `$(…)`, `bash -c` and `eval` bodies, with each body before the command that holds it; an `env -S` split string follows the command that passes it, since it is an argument, not a body; null when it cannot be parsed. */
export function allSegments(rawCommand: string): Token[][] | null {
    // Comments are stripped before backslash-newlines are joined: a comment ends at its newline even when a backslash precedes it.
    const command = stripComments(rawCommand).replace(LINE_CONTINUATION, "");
    const stripped = stripHeredocBodies(command);
    if (!("text" in stripped)) return null;
    const neutral = neutralizeEscapedQuotes(stripped.text);
    const segments = tokenizeCommand(stripComments(neutral));
    if (segments === null) return null;
    const all: Token[][] = [];
    for (const words of segments) {
        const deferred: Token[][] = [];
        // Bodies first: a `WORKER_MODEL="$(…)"` assignment must win over the pieces of its own body.
        for (let i = 0; i < words.length; i++) {
            // An unquoted `$(cmux …)` splits into words, and bash runs the whole substitution, so its body runs to the end of the segment.
            const open = opensSubstitution(words[i].value, words[i].quoted);
            if (open) {
                const at = words[i].value.lastIndexOf(open) + open.length;
                const rest = words.slice(i + 1);
                const values = rest.map((word) => word.value);
                // The tokenizer glues whatever follows a closing quote onto the quoted word; at the end of a substitution that is the closing delimiter, which belongs to the command, not the body.
                const last = rest.length - 1;
                if (last >= 0 && rest[last].quoted && values[last].endsWith(closerOf(open))) {
                    values[last] = values[last].slice(0, -1);
                }
                const body = [words[i].value.slice(at), ...values].join(" ");
                const bodySegments = allSegments(body);
                if (bodySegments) all.push(...bodySegments);
                continue;
            }
            // Bash runs a substitution even when it sits whole inside one (quoted) word; only its body is a command, not the word itself.
            const closed = closedSubstitutionBody(words[i].value, words[i].quoted);
            if (closed !== undefined) {
                const bodySegments = allSegments(closed);
                if (bodySegments) all.push(...bodySegments);
                continue;
            }
            // `env -S` runs its value as a separate command after this one.
            const split = envSplitString(words, i);
            if (split !== undefined) {
                const splitSegments = allSegments(split);
                if (splitSegments) deferred.push(...splitSegments);
                continue;
            }
            const inner = innerCommand(words, i, neutral);
            const innerSegments = inner === undefined ? undefined : allSegments(inner);
            if (innerSegments) all.push(...innerSegments);
        }
        all.push(words);
        all.push(...deferred);
    }
    return all;
}

export type CmuxInvocation = { words: Token[]; at: number; end: number };

/** Whether the cmux word at `at` runs as a command (not `echo cmux …` or `grep cmux …`). */
function runsAsCommand(words: Token[], at: number): boolean {
    let from = commandStart(words, at);
    while (from < at && COMMAND_KEYWORDS.has(words[from].value)) from++;
    const commandAt = commandWordAfterWrapper(words, from);
    // -1: a wrapper whose operands the table cannot model (script) — a cmux word anywhere after it is the command.
    return commandAt === -1 || commandAt === at;
}

/** Each cmux command in `segments`: its words, the cmux word's index, and the index where its arguments end. */
export function cmuxInvocations(segments: Token[][]): CmuxInvocation[] {
    const found: CmuxInvocation[] = [];
    for (const words of segments) {
        for (let at = 0; at < words.length; at++) {
            if (!isCmuxWord(words[at].value) || !runsAsCommand(words, at)) continue;
            // `--` ends flags, not the command: its tail is still this invocation's text; a later cmux word ends it only when it runs as a command.
            let end = words.findIndex((word, i) => i > at && (word.value === "&" || (isCmuxWord(word.value) && runsAsCommand(words, i))));
            if (end < 0) end = words.length;
            found.push({ words, at, end });
        }
    }
    return found;
}

/** Reason to block a cmux command that types into, opens, or moves a pane unsafely, else undefined. */
export function checkCmuxSurface(rawCommand: string): string | undefined {
    const command = rawCommand.replace(LINE_CONTINUATION, "");
    if (!matchesLoosely(TOUCHES_PANES, command)) return undefined;
    const empty = command.match(EMPTY_TARGET);
    if (empty) return unsafeReason(`--${empty[1]}`, "");
    const stripped = stripHeredocBodies(command);
    const segments = "text" in stripped ? tokenizeCommand(stripped.text) : null;
    if (segments === null) {
        // The tokenizer refuses a here-string and an unparsable quote alike, so that branch names both.
        const cause = "failure" in stripped ? stripped.failure : "the command has a here-string (<<<) or a quote the guard cannot parse";
        return `[CMUX] Cannot check this cmux send: ${cause}. Send in a separate command with --surface surface:N or "\${W:?}".`;
    }
    for (const words of segments) {
        const reason = checkSegment(words, command);
        if (reason) return reason;
    }
    return undefined;
}
