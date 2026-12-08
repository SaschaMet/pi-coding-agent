import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The pure matchers and probes behind the graphify-first guard: which bash
 * commands count as a search, which count as real graphify usage, and whether
 * a built graph exists.
 */

/** The raw word match, kept as the fail-closed fallback for unparseable commands. */
const TEXT_SEARCH = /\b(?:grep|rg|ag|ack|find)\b/;

/** A graphify subcommand that reads the built graph. */
const GRAPHIFY_SUBCOMMAND = /\bgraphify\s+(?:query|path|explain|add)\b/;

/**
 * A graphify run that rebuilds the graph. Version and help probes must not lift
 * the guard, so the flag has to end the word: `--update-config` is not `--update`.
 */
const GRAPHIFY_UPDATE = /\bgraphify\b[^\n]*--update(?![\w-])/;

/** Program words that run a text or file search. */
const SEARCH_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "find", "fd"]);

/** Tools that can read their input from a pipe instead of searching paths. */
const GREP_FAMILY = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);

/** Programs whose string arguments and heredoc bodies are shell code; matched with the raw regex. */
const SHELL_PROGRAMS = new Set(["bash", "sh", "zsh", "dash", "eval"]);

/** `VAR=value` assignments in front of the program word. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Redirection words (`>out`, `2>&1`, `<file`); a bare operator consumes the next word. */
const REDIRECT = /^\d*[<>]/;
const REDIRECT_BARE = /^\d*(?:>{1,2}|<)&?$/;

const WHITESPACE = new Set([" ", "\t", "\r"]);

const GLOB = /[*?[]/;

/** One parsed simple command: its words and whether a pipe feeds it. */
interface Segment {
    words: string[];
    afterPipe: boolean;
    /** Runs in a subshell (a pipe stage, a background job, a `( … )`/`$( … )` body): its assignments never reach later commands. */
    subshell?: boolean;
}

interface ParseResult {
    ok: boolean;
    segments: Segment[];
    /** A heredoc feeding a shell contained a raw search word; the caller fails closed. */
    shellHeredocSearch: boolean;
}

const FAIL: ParseResult = { ok: false, segments: [], shellHeredocSearch: false };

/** A substitution body plus the offset just past its closing token. */
interface Extracted {
    body: string;
    end: number;
}

/** Finds the body and end of a `$( … )` / `( … )` group starting at `open` (the paren). */
function extractParen(text: string, open: number): Extracted | undefined {
    let depth = 0;
    let i = open;
    while (i < text.length) {
        const c = text[i];
        if (c === "\\") {
            i += 2;
            continue;
        }
        if (c === "'") {
            const end = text.indexOf("'", i + 1);
            if (end === -1) return undefined;
            i = end + 1;
            continue;
        }
        if (c === '"') {
            i++;
            while (i < text.length) {
                const d = text[i];
                if (d === "\\") {
                    i += 2;
                    continue;
                }
                if (d === '"') {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        if (c === "(") {
            depth++;
            i++;
            continue;
        }
        if (c === ")") {
            depth--;
            if (depth === 0) return { body: text.slice(open + 1, i), end: i + 1 };
            i++;
            continue;
        }
        i++;
    }
    return undefined;
}

/** Finds the body and end of a `… ` backtick substitution starting at `tick`. */
function extractBacktick(text: string, tick: number): Extracted | undefined {
    let i = tick + 1;
    while (i < text.length) {
        const c = text[i];
        if (c === "\\") {
            i += 2;
            continue;
        }
        if (c === "'") {
            const end = text.indexOf("'", i + 1);
            if (end === -1) return undefined;
            i = end + 1;
            continue;
        }
        if (c === '"') {
            i++;
            while (i < text.length) {
                const d = text[i];
                if (d === "\\") {
                    i += 2;
                    continue;
                }
                if (d === '"') {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }
        if (c === "`") return { body: text.slice(tick + 1, i), end: i + 1 };
        i++;
    }
    return undefined;
}

/**
 * Splits a command line into simple commands. Pipe, semicolon, and background
 * separators end a command; `$(…)`, backticks, and subshells parse as nested
 * commands; comments run to end of line; heredoc bodies are skipped. Unbalanced
 * quotes or substitutions fail the parse so the caller can fail closed.
 */
function parseSegments(text: string): ParseResult {
    const segments: Segment[] = [];
    let words: string[] = [];
    let word = "";
    let inWord = false;
    let afterPipe = false;
    let awaitHeredocDelim = false;
    let heredocTabs = false;
    let shellHeredocSearch = false;
    // `ownerWords` snapshots the command that owns each heredoc, so only a heredoc
    // feeding shell code gets its body scanned.
    const heredocs: Array<{ delim: string; stripTabs: boolean; ownerWords: string[] }> = [];

    const flushWord = () => {
        if (!inWord) return;
        if (awaitHeredocDelim) {
            heredocs.push({ delim: word, stripTabs: heredocTabs, ownerWords: [...words] });
            awaitHeredocDelim = false;
        } else {
            words.push(word);
        }
        word = "";
        inWord = false;
    };

    const flushSegment = (nextAfterPipe: boolean, subshell = false) => {
        flushWord();
        if (words.length > 0) {
            segments.push({ words, afterPipe, subshell: subshell || afterPipe });
            words = [];
        }
        afterPipe = nextAfterPipe;
    };

    /** Parses a substitution body and merges its commands into the result. */
    const mergeNested = (body: string): boolean => {
        const nested = parseSegments(body);
        if (!nested.ok) return false;
        segments.push(...nested.segments.map(segment => ({ ...segment, subshell: true })));
        if (nested.shellHeredocSearch) shellHeredocSearch = true;
        return true;
    };

    let i = 0;
    while (i < text.length) {
        const ch = text[i];

        if (ch === "'") {
            const end = text.indexOf("'", i + 1);
            if (end === -1) return FAIL;
            word += text.slice(i + 1, end);
            inWord = true;
            i = end + 1;
            continue;
        }

        if (ch === '"') {
            i++;
            inWord = true;
            let closed = false;
            while (i < text.length) {
                const c = text[i];
                if (c === "\\") {
                    if (i + 1 >= text.length) return FAIL;
                    if (text[i + 1] !== "\n") word += text[i + 1];
                    i += 2;
                    continue;
                }
                if (c === '"') {
                    closed = true;
                    i++;
                    break;
                }
                if (c === "`") {
                    const sub = extractBacktick(text, i);
                    if (sub === undefined) return FAIL;
                    if (!mergeNested(sub.body)) return FAIL;
                    // A `$` placeholder keeps the word unexpandable, so a path mixing
                    // quoted text with substitution output resolves inside (fail closed).
                    word += "$";
                    i = sub.end;
                    continue;
                }
                if (c === "$" && text[i + 1] === "(") {
                    const sub = extractParen(text, i + 1);
                    if (sub === undefined) return FAIL;
                    if (!mergeNested(sub.body)) return FAIL;
                    word += "$";
                    i = sub.end;
                    continue;
                }
                word += c;
                i++;
            }
            if (!closed) return FAIL;
            continue;
        }

        if (ch === "\\") {
            if (i + 1 >= text.length) return FAIL;
            if (text[i + 1] !== "\n") word += text[i + 1];
            inWord = true;
            i += 2;
            continue;
        }

        if (ch === "`") {
            const sub = extractBacktick(text, i);
            if (sub === undefined) return FAIL;
            if (!mergeNested(sub.body)) return FAIL;
            word += "$";
            inWord = true;
            i = sub.end;
            continue;
        }

        if (ch === "$" && text[i + 1] === "(") {
            const sub = extractParen(text, i + 1);
            if (sub === undefined) return FAIL;
            if (!mergeNested(sub.body)) return FAIL;
            word += "$";
            inWord = true;
            i = sub.end;
            continue;
        }

        // Process substitution: `<(…)` and `>(…)` run a nested command whose output
        // stands in for a filename, so its body parses like any other substitution.
        if ((ch === "<" || ch === ">") && text[i + 1] === "(") {
            const sub = extractParen(text, i + 1);
            if (sub === undefined) return FAIL;
            if (!mergeNested(sub.body)) return FAIL;
            i = sub.end;
            continue;
        }

        if (ch === "(" && !inWord) {
            const sub = extractParen(text, i);
            if (sub === undefined) return FAIL;
            if (!mergeNested(sub.body)) return FAIL;
            i = sub.end;
            continue;
        }

        if (WHITESPACE.has(ch)) {
            flushWord();
            i++;
            continue;
        }

        if (ch === "\n") {
            flushSegment(false);
            i++;
            while (heredocs.length > 0) {
                const hd = heredocs.shift()!;
                let j = i;
                let found = false;
                let bodyEnd = i;
                while (j < text.length) {
                    const nl = text.indexOf("\n", j);
                    const lineEnd = nl === -1 ? text.length : nl;
                    let line = text.slice(j, lineEnd);
                    if (hd.stripTabs) line = line.replace(/^\t+/, "");
                    if (line === hd.delim) {
                        found = true;
                        bodyEnd = j;
                        j = lineEnd + 1;
                        break;
                    }
                    if (nl === -1) break;
                    j = lineEnd + 1;
                }
                if (!found) return FAIL;
                // Fail closed: a heredoc feeding a shell is shell code, so its body
                // gets the raw matcher instead of the parser.
                if (isShellOwner(hd.ownerWords) && TEXT_SEARCH.test(text.slice(i, bodyEnd))) {
                    shellHeredocSearch = true;
                }
                i = j;
            }
            continue;
        }

        if (ch === ";") {
            flushWord();
            flushSegment(false);
            i++;
            continue;
        }

        if (ch === "&") {
            // `2>&1` keeps the & inside the redirect word; a standalone & ends the command.
            if (inWord && (word.endsWith(">") || word.endsWith("<"))) {
                word += ch;
                i++;
                continue;
            }
            flushWord();
            // A single `&` backgrounds the command into a subshell; `&&` does not.
            flushSegment(false, text[i + 1] !== "&");
            i++;
            if (text[i] === "&") i++;
            continue;
        }

        if (ch === "|") {
            flushWord();
            if (text[i + 1] === "|") {
                flushSegment(false);
                i += 2;
            } else {
                flushSegment(true, true);
                i++;
            }
            continue;
        }

        if (ch === "#" && !inWord) {
            const nl = text.indexOf("\n", i);
            i = nl === -1 ? text.length : nl;
            continue;
        }

        if (ch === "<" && text[i + 1] === "<" && !inWord) {
            i += 2;
            let stripTabs = false;
            if (text[i] === "-") {
                stripTabs = true;
                i++;
            }
            let delim = "";
            let quoted = false;
            let attached = false;
            while (i < text.length) {
                const c = text[i];
                if (WHITESPACE.has(c) || c === "\n" || c === ";" || c === "|" || c === "&") break;
                if (!quoted && (c === "'" || c === '"') && delim === "") {
                    quoted = true;
                    attached = true;
                    i++;
                    continue;
                }
                if (quoted && (c === "'" || c === '"')) {
                    attached = true;
                    i++;
                    break;
                }
                delim += c;
                attached = true;
                i++;
            }
            if (attached) {
                heredocs.push({ delim, stripTabs, ownerWords: [...words] });
            } else {
                awaitHeredocDelim = true;
                heredocTabs = stripTabs;
            }
            continue;
        }

        word += ch;
        inWord = true;
        i++;
    }

    flushSegment(false);
    if (awaitHeredocDelim) return FAIL;
    return { ok: true, segments, shellHeredocSearch };
}

/** Drops redirection words (`2>&1`, `> out.txt`) and heredoc tokens from a command's words. */
function dropRedirections(words: string[]): string[] {
    const kept: string[] = [];
    for (let i = 0; i < words.length; i++) {
        const word = words[i];
        if (word.startsWith("<<")) continue;
        if (REDIRECT.test(word)) {
            if (REDIRECT_BARE.test(word) && i + 1 < words.length) i++;
            continue;
        }
        kept.push(word);
    }
    return kept;
}

/** True when the command that owns a heredoc runs shell code on the heredoc body. */
function isShellOwner(ownerWords: string[]): boolean {
    return SHELL_PROGRAMS.has(resolveProgram(dropRedirections(ownerWords)).program);
}

/** Resolves `~`, `$HOME`, `$TMPDIR`, and `${TMPDIR}`; anything else with a `$` stays unexpanded. */
function expandVar(name: string): string {
    if (name === "HOME") return os.homedir();
    // Bash inherits pi's environment: with no TMPDIR here, `$TMPDIR` is empty in the shell too.
    if (name === "TMPDIR" && process.env.TMPDIR !== undefined) return process.env.TMPDIR;
    return "$";
}

const VAR_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/** Builtins whose `NAME=value` arguments assign like a bare assignment. */
const DECLARE_BUILTINS = new Set(["export", "readonly", "declare", "local", "typeset"]);

/** Replaces only the variables this command line assigned; `$HOME`/`$TMPDIR` stay for `expandVar`. */
function substituteAssigned(word: string, vars: ReadonlyMap<string, string>): string {
    return word.replace(VAR_REF, (match, braced: string | undefined, bare: string | undefined) => {
        const value = vars.get((braced ?? bare)!);
        return value === undefined ? match : value;
    });
}

/** What the command line has assigned so far, and whether any value can still be trusted. */
interface AssignedVars {
    vars: Map<string, string>;
    seen: Set<string>;
    /** Set by `eval`, `source`, `.`, or an `IFS` change: no recorded value is reliable after that. */
    distrustAll: boolean;
}

const NAME_WORD = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Records the variables a command line assigns before it searches, so a poll like
 * `F=$TMPDIR/run.log; until grep -q DONE "$F"; do sleep 2; done` resolves `$F` to
 * the temp file instead of failing closed. Only a standalone assignment in the
 * current shell counts: a `VAR=x cmd` prefix is expanded after the arguments, and a
 * pipe stage, background job, or `( … )`/`$( … )` body runs in a subshell. Any other
 * write to a name (a second assignment, `+=`, `for`, `read`, `unset`, `printf -v`)
 * poisons it to `$`, which resolves inside the cwd; so does a value with whitespace,
 * which the unquoted shell would split into several paths. `eval`, `source`, `.`,
 * and an `IFS` change poison everything. Control flow is not tracked; the declared
 * `# no-graphify` marker already covers anyone set on skipping the graph.
 */
function collectAssignment(words: string[], subshell: boolean, state: AssignedVars): void {
    const poison = (name: string) => {
        state.vars.set(name, "$");
        state.seen.add(name);
    };
    const poisonAll = () => {
        state.distrustAll = true;
        for (const name of state.vars.keys()) state.vars.set(name, "$");
    };
    const first = words[0] ?? "";
    if (first === "eval" || first === "source" || first === ".") {
        poisonAll();
        return;
    }
    for (let i = 0; i < words.length; i++) {
        const target = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/.exec(words[i]);
        if (target?.[1] === "IFS") poisonAll();
        if (target?.[2] === "+") poison(target[1]);
        if ((words[i] === "for" || words[i] === "select") && i + 1 < words.length) poison(words[i + 1]);
        if (words[i] === "-v" && i + 1 < words.length && NAME_WORD.test(words[i + 1])) poison(words[i + 1]);
    }
    if (["read", "mapfile", "readarray", "getopts", "unset"].includes(first)) {
        for (const word of words.slice(1)) if (NAME_WORD.test(word)) poison(word);
        return;
    }
    let start = 0;
    if (DECLARE_BUILTINS.has(first)) {
        start = 1;
        while (start < words.length && words[start].startsWith("-")) start++;
    }
    const assignments = words.slice(start);
    const standalone = assignments.length > 0 && assignments.every(word => ASSIGNMENT.test(word));
    for (const word of assignments) {
        if (!ASSIGNMENT.test(word)) continue;
        const eq = word.indexOf("=");
        const name = word.slice(0, eq);
        const value = substituteAssigned(word.slice(eq + 1), state.vars);
        if (!standalone || subshell || state.distrustAll || state.seen.has(name) || /\s/.test(value)) {
            poison(name);
            continue;
        }
        state.seen.add(name);
        state.vars.set(name, value);
    }
}

/**
 * Resolves one path operand against the cwd. Globs and unexpandable variables
 * count as inside: the shell would expand them in the cwd, so the guard fails closed.
 */
function resolvesInsideCwd(operand: string, cwd: string): boolean {
    if (operand === "" || GLOB.test(operand)) return true;
    let expanded = operand;
    if (expanded.startsWith("~")) {
        if (expanded === "~" || expanded.startsWith("~/")) {
            expanded = path.join(os.homedir(), expanded.slice(1));
        } else {
            return true;
        }
    }
    expanded = expanded
        .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => expandVar(name))
        .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => expandVar(name));
    if (expanded.includes("$")) return true;
    const resolved = path.resolve(cwd, expanded);
    if (resolved === cwd || resolved.startsWith(cwd + path.sep)) return true;
    // An ancestor of the cwd contains the working directory, so searching it reaches the repo.
    if (resolved === "/" || cwd.startsWith(resolved + path.sep)) return true;
    return false;
}

/**
 * Installed package code is not repository source: the graph describes the repo's
 * own files, so a resolved path with a node_modules segment is not a repo search.
 * Resolving first keeps a path that walks back out of node_modules counted.
 *
 * The carve-out applies only to a literal operand. A variable or a glob can expand
 * into a path that walks back into source, so an operand that is not literal stays
 * a repo search and fails closed. The check reads the path relative to the cwd, so
 * a checkout that lives under some node_modules folder is still guarded.
 */
function resolvesInsideRepo(operand: string, cwd: string): boolean {
    if (!resolvesInsideCwd(operand, cwd)) return false;
    if (operand.includes("$") || GLOB.test(operand)) return true;
    const relative = path.relative(cwd, path.resolve(cwd, operand));
    return !relative.split(path.sep).includes("node_modules");
}

/**
 * Grep-family argument walk: flags first, then the pattern, then the paths.
 * `-e PATTERN` and `-f FILE` bind the next word; `--` ends the flags. Once a
 * flag has bound the pattern, every positional word is a path.
 */
function isGrepLikeSearch(args: string[], mayFilter: boolean, cwd: string): boolean {
    const positional: string[] = [];
    let flags = true;
    let patternBound = false;
    let i = 0;
    while (i < args.length) {
        const arg = args[i];
        if (flags && arg === "--") {
            flags = false;
            i++;
            continue;
        }
        if (flags && arg.startsWith("--")) {
            if (arg === "--regexp" || arg === "--file") {
                patternBound = true;
                i += 2;
                continue;
            }
            if (arg.startsWith("--regexp=") || arg.startsWith("--file=")) {
                patternBound = true;
                i++;
                continue;
            }
            i++;
            continue;
        }
        if (flags && arg.startsWith("-") && arg.length > 1) {
            const cluster = arg.slice(1);
            const bind = cluster.search(/[ef]/);
            if (bind === cluster.length - 1) i++;
            if (bind !== -1) patternBound = true;
            i++;
            continue;
        }
        positional.push(arg);
        i++;
    }
    const paths = patternBound ? positional : positional.slice(1);
    if (paths.length === 0) {
        // No path operand: a permitted filter reads piped output; anything else searches the cwd.
        return !mayFilter;
    }
    return paths.some(p => resolvesInsideRepo(p, cwd));
}

/** `find` takes its paths before the expression, so the first `-` word ends them. */
function isFindSearch(args: string[], cwd: string): boolean {
    const paths: string[] = [];
    for (const arg of args) {
        if (arg === "--" || arg.startsWith("-")) break;
        paths.push(arg);
    }
    if (paths.length === 0) return true;
    return paths.some(p => resolvesInsideRepo(p, cwd));
}

/** The program word of a command plus its arguments, with wrappers stripped off. */
interface ResolvedProgram {
    program: string;
    rest: string[];
    viaXargs: boolean;
}

/**
 * Strips assignments and wrapper commands (env, sudo, xargs, …) to expose the
 * program word. The basename makes absolute program paths (`/usr/bin/grep`)
 * resolve to their tool name; `viaXargs` marks an xargs wrapper, whose stdin
 * becomes file arguments instead of filter input.
 */
function resolveProgram(args: string[]): ResolvedProgram {
    let i = 0;
    let viaXargs = false;
    while (i < args.length) {
        const arg = args[i];
        if (ASSIGNMENT.test(arg)) {
            i++;
            continue;
        }
        if (arg === "timeout") {
            i++;
            if (i < args.length && /^\d+(\.\d+)?[a-zA-Z]*$/.test(args[i])) i++;
            continue;
        }
        if (arg === "env") {
            i++;
            while (i < args.length && (ASSIGNMENT.test(args[i]) || args[i].startsWith("-"))) i++;
            continue;
        }
        if (arg === "xargs" || arg === "nice" || arg === "command" || arg === "sudo") {
            if (arg === "xargs") viaXargs = true;
            i++;
            while (i < args.length && args[i].startsWith("-")) i++;
            continue;
        }
        // Control keywords: the command behind them is what runs, and still gets checked.
        if (arg === "do" || arg === "then" || arg === "else" || arg === "!" || arg === "if" || arg === "elif" || arg === "while" || arg === "until") {
            i++;
            continue;
        }
        break;
    }
    return { program: path.basename(args[i] ?? ""), rest: args.slice(i + 1), viaXargs };
}

/**
 * Decides whether one simple command is a search: pipe filters (a grep-family
 * tool with no path operand behind a pipe) and searches whose every path
 * resolves outside the cwd are plumbing, not repo searches.
 */
function isSearchSegment(words: string[], afterPipe: boolean, cwd: string): boolean {
    const args = dropRedirections(words);
    const { program, rest, viaXargs } = resolveProgram(args);

    // Shell code in a -c string or eval word: scan it with the raw matcher, fail closed.
    if (SHELL_PROGRAMS.has(program)) return rest.some(arg => TEXT_SEARCH.test(arg));

    // fd and git grep never read stdin, so the pipe-filter exemption never applies;
    // behind xargs the stdin became file arguments, so it does not apply either.
    if (GREP_FAMILY.has(program)) return isGrepLikeSearch(rest, afterPipe && !viaXargs, cwd);
    if (program === "fd") return isGrepLikeSearch(rest, false, cwd);
    if (program === "find") return isFindSearch(rest, cwd);
    if (program === "git") {
        let a = 0;
        while (a < rest.length && rest[a].startsWith("-")) a++;
        if (rest[a] === "grep") return isGrepLikeSearch(rest.slice(a + 1), false, cwd);
    }
    // Fail closed: an unrecognized command that still names a search tool.
    return args.some(arg => SEARCH_PROGRAMS.has(path.basename(arg)));
}

/** True when the command runs a text or file search of the working directory. */
export function isTextSearchCommand(command: string, cwd: string): boolean {
    const parsed = parseSegments(command);
    if (!parsed.ok) return TEXT_SEARCH.test(command);
    if (parsed.shellHeredocSearch) return true;
    const state: AssignedVars = { vars: new Map(), seen: new Set(), distrustAll: false };
    for (const segment of parsed.segments) {
        const words = segment.words.map(word => substituteAssigned(word, state.vars));
        if (isSearchSegment(words, segment.afterPipe, cwd)) return true;
        collectAssignment(dropRedirections(words), segment.subshell === true, state);
    }
    return false;
}

/**
 * True when a native grep or find tool call searches the working directory. The tool
 * layer expands a home marker and strips a leading at-sign before the guard sees the
 * path, so a path holding either, a variable, or a glob counts as inside: fail closed.
 */
export function isRepoToolSearch(input: unknown, cwd: string): boolean {
    const raw = (input as { path?: unknown } | null | undefined)?.path;
    if (typeof raw !== "string" || raw === "") return true;
    if (raw.includes("$") || raw.startsWith("~") || raw.startsWith("@")) return true;
    return resolvesInsideRepo(raw, cwd);
}

/** True for real graphify usage; false for version/help probes and `which graphify`. */
export function isGraphifyUse(command: string): boolean {
    return GRAPHIFY_SUBCOMMAND.test(command) || GRAPHIFY_UPDATE.test(command);
}

/** True when the command carries the declared-skip bypass marker. */
export function hasBypassMarker(command: string): boolean {
    return command.includes("# no-graphify");
}

/** True when the working directory holds a built graphify graph. */
export function graphExists(cwd: string): boolean {
    return fs.existsSync(path.join(cwd, "graphify-out", "graph.json"));
}
