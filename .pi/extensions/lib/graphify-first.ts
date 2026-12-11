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
 * What one command line is judged against. `dir` is where the shell currently is
 * (undefined once a `cd` target cannot be known).
 */
interface Scope {
    root: string;
    realRoot: string;
    dir: string | undefined;
    dirNote: string;
    /** CDPATH is set (in the environment or on the command line): a bare relative `cd` target may resolve elsewhere. */
    cdpath: boolean;
    /** An earlier command of the line runs `ln`, `cp`, or `mv`, so a path that does not exist yet may become a link into the repo. */
    linkMaker: boolean;
}

/** A verdict: whether the command searches the repo, plus the input the guard could not see when that is the reason. */
interface Found {
    search: boolean;
    unseen?: string;
}

const NO: Found = { search: false };
const YES: Found = { search: true };
const unseenFound = (unseen: string): Found => ({ search: true, unseen });

/** The first operand that counts as a search; the order keeps the first unseen label. */
function firstSearch(operands: string[], scope: Scope): Found {
    for (const operand of operands) {
        const found = resolvesInsideRepo(operand, scope);
        if (found.search) return found;
    }
    return NO;
}

const CD_TARGET_NOTE = "the cd target";
const XARGS_NOTE = "the file list xargs reads from stdin";
const CREATED_LINK_NOTE = "a link this command line creates";
const VARIABLE_WORD = /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/;

/** The link-free form of the cwd; the cwd itself when it cannot be resolved. */
function makeScope(cwd: string): Scope {
    let realRoot = cwd;
    try {
        realRoot = fs.realpathSync(cwd);
    } catch {
        // An unresolvable cwd is compared as written.
    }
    return { root: cwd, realRoot, dir: cwd, dirNote: CD_TARGET_NOTE, cdpath: !!process.env.CDPATH, linkMaker: false };
}

/** Only a plain variable name is safe to echo; any other word becomes a fixed label. */
function unseenLabel(word: string): string {
    return VARIABLE_WORD.test(word) ? word : "a computed path";
}

/** `~` and `~/x` expand; `~user` cannot be resolved here. */
function expandHome(word: string): string | undefined {
    if (!word.startsWith("~")) return word;
    if (word === "~" || word.startsWith("~/")) return path.join(os.homedir(), word.slice(1));
    return undefined;
}

/**
 * The real path of a target that may not exist yet: links resolve through the
 * deepest existing ancestor, and the missing tail is appended as written.
 */
function realish(target: string): string {
    let existing = target;
    let tail = "";
    while (existing !== path.dirname(existing)) {
        try {
            return path.join(fs.realpathSync(existing), tail);
        } catch {
            tail = path.join(path.basename(existing), tail);
            existing = path.dirname(existing);
        }
    }
    return target;
}

/** True when every link on the path resolves; a missing tail means a command could still create it. */
function resolvable(target: string): boolean {
    try {
        fs.realpathSync(target);
        return true;
    } catch {
        return false;
    }
}

/**
 * Inside one form of the root: the root, below it, or an ancestor (which contains
 * the working directory, so searching it reaches the repo). A literal operand
 * below a node_modules segment is installed package code, not repository source.
 */
function insideBy(root: string, target: string, literal: boolean): boolean {
    const inside = target === root || target.startsWith(root + path.sep) || target === "/" || root.startsWith(target + path.sep);
    if (!inside) return false;
    return !literal || !path.relative(root, target).split(path.sep).includes("node_modules");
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
function resolvesInsideRepo(operand: string, scope: Scope): Found {
    // Globs and unexpandable variables expand inside the cwd in the shell, so they fail closed.
    if (operand === "" || GLOB.test(operand)) return YES;
    const home = expandHome(operand);
    if (home === undefined) return YES;
    const expanded = home.replace(VAR_REF, (_m, braced: string | undefined, bare: string | undefined) => expandVar((braced ?? bare)!));
    if (expanded.includes("$")) return unseenFound(unseenLabel(operand));
    if (scope.dir === undefined && !path.isAbsolute(expanded)) return unseenFound(scope.dirNote);
    const resolved = path.resolve(scope.dir ?? scope.root, expanded);
    const literal = !operand.includes("$");
    if (insideBy(scope.root, resolved, literal) || insideBy(scope.realRoot, realish(resolved), literal)) return YES;
    // A missing path is a plain poll target unless this same line can create a link there.
    return scope.linkMaker && !resolvable(resolved) ? unseenFound(CREATED_LINK_NOTE) : NO;
}

/** A search with no path operand reads the directory the shell is in. */
function currentDirInside(scope: Scope): Found {
    if (scope.dir === undefined) return unseenFound(scope.dirNote);
    return insideBy(scope.root, scope.dir, false) || insideBy(scope.realRoot, realish(scope.dir), false) ? YES : NO;
}

/**
 * Grep-family argument walk: flags first, then the pattern, then the paths.
 * `-e PATTERN` and `-f FILE` bind the next word; `--` ends the flags. Once a
 * flag has bound the pattern, every positional word is a path.
 */
function grepPathOperands(args: string[]): string[] {
    const positional: string[] = [];
    let flags = true;
    let patternBound = false;
    let i = 0;
    while (i < args.length) {
        const arg = args[i];
        if (flags && arg === "--") {
            flags = false;
        } else if (flags && arg.startsWith("--")) {
            const binds = arg === "--regexp" || arg === "--file";
            if (binds || arg.startsWith("--regexp=") || arg.startsWith("--file=")) patternBound = true;
            if (binds) i++;
        } else if (flags && arg.startsWith("-") && arg.length > 1) {
            const cluster = arg.slice(1);
            const bind = cluster.search(/[ef]/);
            if (bind === cluster.length - 1) i++;
            if (bind !== -1) patternBound = true;
        } else {
            positional.push(arg);
        }
        i++;
    }
    return patternBound ? positional : positional.slice(1);
}

/** Judges a grep-family search; `fromXargs` marks stdin that became file arguments the guard cannot see. */
function isGrepLikeSearch(args: string[], mayFilter: boolean, scope: Scope, fromXargs = false): Found {
    const paths = grepPathOperands(args);
    if (paths.length === 0) {
        if (fromXargs) return unseenFound(XARGS_NOTE);
        // No path operand: a permitted filter reads piped output; anything else searches the cwd.
        return mayFilter ? NO : currentDirInside(scope);
    }
    return firstSearch(paths, scope);
}

/** `find` takes its paths before the expression, so the first `-` word ends them. */
function isFindSearch(args: string[], scope: Scope): Found {
    const paths: string[] = [];
    for (const arg of args) {
        if (arg === "--" || arg.startsWith("-")) break;
        paths.push(arg);
    }
    if (paths.length === 0) return currentDirInside(scope);
    return firstSearch(paths, scope);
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
        // `command` and `builtin` both run the word behind them in the current shell.
        if (arg === "xargs" || arg === "nice" || arg === "command" || arg === "builtin" || arg === "sudo") {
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
function isSearchSegment(words: string[], afterPipe: boolean, scope: Scope, depth: number): Found {
    const args = dropRedirections(words);
    const { program, rest, viaXargs } = resolveProgram(args);

    if (SHELL_PROGRAMS.has(program)) return isShellSearch(program, rest, scope, depth);

    // fd and git grep never read stdin, so the pipe-filter exemption never applies;
    // behind xargs the stdin became file arguments, so it does not apply either.
    if (GREP_FAMILY.has(program)) return isGrepLikeSearch(rest, afterPipe && !viaXargs, scope, viaXargs);
    if (program === "fd") return isGrepLikeSearch(rest, false, scope);
    if (program === "find") return isFindSearch(rest, scope);
    if (program === "git") {
        const found = isGitGrep(args, rest, scope);
        if (found !== undefined) return found;
    }
    // Fail closed: an unrecognized command that still names a search tool.
    return { search: args.some(arg => SEARCH_PROGRAMS.has(path.basename(arg))) };
}

/** Git options and variables that point `git grep` at a work tree other than the shell's folder. */
const GIT_OWN_TREE_OPTION = /^(?:-C|--work-tree|--git-dir)/;
const GIT_OWN_TREE_ENV = /^GIT_(?:DIR|WORK_TREE)=/;

/** `git grep` searches the tracked files of the shell's folder; undefined when the command is not `git grep`. */
function isGitGrep(args: string[], rest: string[], scope: Scope): Found | undefined {
    let a = 0;
    while (a < rest.length && rest[a].startsWith("-")) a++;
    if (rest[a] !== "grep") return undefined;
    // Its own work tree may be the repo while the shell sits elsewhere, so it fails closed.
    if (rest.slice(0, a).some(opt => GIT_OWN_TREE_OPTION.test(opt)) || args.some(arg => GIT_OWN_TREE_ENV.test(arg))) return YES;
    return isGrepLikeSearch(rest.slice(a + 1), false, scope);
}

/** How many `bash -c` layers are read before the guard gives up and counts the command as a search. */
export const MAX_SHELL_DEPTH = 3;

const SHELL_C_FLAG = /^-[A-Za-z]*c[A-Za-z]*$/;

/** Shell options that take the next word as their value. */
const SHELL_OPTION_WITH_VALUE = new Set(["-o", "+o", "-O", "+O"]);

const OPTION_WORD = /^[-+]/;

/**
 * The word bash runs for `-c`: the first non-option word after the flag. Undefined when
 * none remains or a script operand stands before the flag, so the caller falls back to
 * the raw match instead of judging the wrong word.
 */
function shellCommandBody(rest: string[]): string | undefined {
    let flag = -1;
    for (let i = 0; i < rest.length && flag === -1; i++) {
        if (SHELL_C_FLAG.test(rest[i])) flag = i;
        else if (!OPTION_WORD.test(rest[i])) return undefined;
        else if (SHELL_OPTION_WITH_VALUE.has(rest[i])) i++;
    }
    if (flag === -1) return undefined;
    // A cluster such as `-co` also takes a value word.
    let j = flag + 1 + (/[oO]/.test(rest[flag]) ? 1 : 0);
    while (j < rest.length && OPTION_WORD.test(rest[j])) {
        if (rest[j] === "--") {
            j++;
            break;
        }
        j += SHELL_OPTION_WITH_VALUE.has(rest[j]) ? 2 : 1;
    }
    return rest[j];
}

/**
 * A shell program: with `-c BODY` the body is judged like a command line of its own,
 * starting where the shell is now (a `cd` inside it never leaks out). `eval` and a
 * shell without `-c` keep the raw match, fail closed.
 */
function isShellSearch(program: string, rest: string[], scope: Scope, depth: number): Found {
    const body = program === "eval" ? undefined : shellCommandBody(rest);
    if (body === undefined) return { search: rest.some(arg => TEXT_SEARCH.test(arg)) };
    if (depth >= MAX_SHELL_DEPTH) return YES;
    return verdictIn(body, { ...scope }, depth + 1);
}

const CD_FLAGS = new Set(["-P", "-L", "-e", "-@"]);

/** Where `cd ARGS` leads, link-free; undefined when the target is not known to the guard. */
function cdTarget(args: string[], scope: Scope): string | undefined {
    let i = 0;
    while (i < args.length && CD_FLAGS.has(args[i])) i++;
    if (args[i] === "--") i++;
    const operand = args[i];
    scope.dirNote = CD_TARGET_NOTE;
    if (operand === undefined) return realish(os.homedir());
    if (operand === "-") return undefined;
    if (operand.includes("$") || operand.includes("`") || GLOB.test(operand)) {
        if (VARIABLE_WORD.test(operand)) scope.dirNote = `${CD_TARGET_NOTE} ${operand}`;
        return undefined;
    }
    const home = expandHome(operand);
    if (home === undefined || (scope.dir === undefined && !path.isAbsolute(home))) return undefined;
    // Bash searches CDPATH before the current folder for a bare relative target.
    if (scope.cdpath && !/^(?:\/|\.{1,2}(?:\/|$))/.test(home)) return undefined;
    try {
        return fs.realpathSync(path.resolve(scope.dir ?? scope.root, home));
    } catch {
        return undefined;
    }
}

/** Words that open a branch or loop: a `cd` behind one may never run. */
const CONTROL_KEYWORDS = new Set(["if", "then", "elif", "else", "do", "while", "until"]);

const FUNCTION_HEADER = /^[A-Za-z_][\w.-]*\(\)$/;

/**
 * Drops the opener of a brace group or function definition (`{`, `f() {`, `function f {`).
 * The parser keeps these bodies as ordinary segments, so the caller must know the
 * command sits inside one: a `cd` there may or may not move the outer shell.
 */
function stripGroupOpener(words: string[]): { words: string[]; grouped: boolean } {
    let i = 0;
    if (words[0] === "function") i = 2;
    else if (FUNCTION_HEADER.test(words[0] ?? "") || words[1] === "{") i = 1;
    while (words[i] === "{") i++;
    return { words: words.slice(i), grouped: i > 0 };
}

/**
 * `cd` moves the shell only where it surely runs in the current shell. Inside a
 * subshell, pipe stage, brace group, function, or a branch or loop it may or may not
 * move it, so the folder becomes unknown (fail closed). `pushd`/`popd` are not followed.
 */
function trackDir(words: string[], uncertain: boolean, scope: Scope): void {
    const { program, rest } = resolveProgram(dropRedirections(words));
    const moves = program === "cd" || program === "pushd" || program === "popd";
    if (!moves) return;
    if (program === "cd" && !uncertain) {
        scope.dir = cdTarget(rest, scope);
        return;
    }
    // cdTarget also words the note for the unknown folder.
    if (program === "cd") cdTarget(rest, scope);
    scope.dir = undefined;
}

/** `ln`, `cp`, and `mv` can create the link a later command in the same line follows. */
const LINK_MAKERS = new Set(["ln", "cp", "mv"]);

/** The search verdict for one command line against a scope that follows its `cd` commands. */
function verdictIn(command: string, scope: Scope, depth: number): Found {
    const parsed = parseSegments(command);
    if (!parsed.ok) return { search: TEXT_SEARCH.test(command) };
    if (parsed.shellHeredocSearch) return YES;
    const state: AssignedVars = { vars: new Map(), seen: new Set(), distrustAll: false };
    for (const segment of parsed.segments) {
        const words = segment.words.map(word => substituteAssigned(word, state.vars));
        if (words.some(word => /^CDPATH=/.test(word))) scope.cdpath = true;
        const found = isSearchSegment(words, segment.afterPipe, scope, depth);
        if (found.search) return found;
        collectAssignment(dropRedirections(words), segment.subshell === true, state);
        const group = stripGroupOpener(words);
        const uncertain = segment.subshell === true || group.grouped || CONTROL_KEYWORDS.has(words[0]);
        trackDir(group.words, uncertain, scope);
        if (LINK_MAKERS.has(resolveProgram(dropRedirections(words)).program)) scope.linkMaker = true;
    }
    return NO;
}

/**
 * Whether the command runs a text or file search of the working directory, plus,
 * when the only reason is input the guard cannot see, a short label for it.
 */
export function textSearchVerdict(command: string, cwd: string): { search: boolean; unseen?: string } {
    return verdictIn(command, makeScope(cwd), 0);
}

/** True when the command runs a text or file search of the working directory. */
export function isTextSearchCommand(command: string, cwd: string): boolean {
    return textSearchVerdict(command, cwd).search;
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
    return resolvesInsideRepo(raw, makeScope(cwd)).search;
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
