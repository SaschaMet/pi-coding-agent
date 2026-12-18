// Evaluator for policy.ts. No PI, erasable TypeScript only, so plain `node` can run it from
// the Claude hook and the git hook. Its one file read is the word list a policy rule names.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Policy, ScanScope, WordRunPattern } from "./policy.ts";

export interface ToolCall {
	tool: string;
	input: Record<string, unknown>;
	cwd: string;
	home: string;
	/** The current branch of `dir`, or of the session folder when no folder is given. */
	getCurrentBranch?: (dir?: string) => string | undefined;
}

// Every deny names the kind of check that produced it, so a caller can skip whole kinds
// (a human session stands the git, stash and rm kinds down; push stays on) without re-running the rest.
export type DenyKind =
	| "credential-path"
	| "env-dump"
	| "dotenv"
	| "command-rule"
	| "git"
	| "stash"
	| "push"
	| "rm"
	| "unchecked";

export type Decision = { decision: "allow" } | { decision: "deny"; reason: string; kind: DenyKind };

// The kinds a human session stands down; the one source for the set the security guard passes.
export const HUMAN_STAND_DOWN_KINDS: ReadonlySet<DenyKind> = new Set<DenyKind>(["git", "stash", "rm"]);

export const PATH_KEYS = ["path", "file_path", "filePath", "notebook_path"] as const;
const SHELL_TOOLS = new Set(["bash", "powershell", "run_outside_sandbox"]);
// Glob-valued inputs only get the .env check: listing *.pem is not reading it.
const GLOB_KEYS: Record<string, string[]> = { grep: ["glob"], find: ["pattern"], glob: ["pattern"] };
// Bridges serve tools as mcp__<server>__<tool> (claude-bridge: mcp__custom-tools__bash); the rules follow the tool.
const MCP_TOOL_RE = /^mcp__.+__([^_].*)$/;

export function canonicalToolName(name: string): string {
	const lower = name.toLowerCase();
	return MCP_TOOL_RE.exec(lower)?.[1] ?? lower;
}

const ALLOW: Decision = { decision: "allow" };
const deny = (reason: string, kind: DenyKind): Decision => ({ decision: "deny", reason, kind });

// The skip set threaded through the evaluator; undefined means nothing is skipped.
type SkipKinds = ReadonlySet<DenyKind> | undefined;
// "unchecked" is never skipped: it marks input the guard could not read or bound (too deep, too
// large, too many git words, no command string), and skipping it would let such input through.
const isSkipped = (skip: SkipKinds, kind: DenyKind): boolean => kind !== "unchecked" && skip !== undefined && skip.has(kind);
// A deny a caller skips is not returned, so evaluation goes on with the remaining checks.
const denyUnlessSkipped = (reason: string, kind: DenyKind, skip: SkipKinds): Decision | undefined =>
	isSkipped(skip, kind) ? undefined : deny(reason, kind);

const BOUNDARY_BEFORE = String.raw`(?:^|[\s"'` + "`" + String.raw`=<>|;&(:/\\])`;
// In bash a backslash escapes the next character, so `\.env` is regex text, not a path.
// PowerShell and path inputs keep it: there it is the Windows separator.
const SH_BOUNDARY_BEFORE = String.raw`(?:^|[\s"'` + "`" + String.raw`=<>|;&(:/])`;
const BOUNDARY_AFTER = String.raw`(?=$|[\s"'` + "`" + String.raw`;|&<>)/\\])`;
const envRegExp = (before: string): RegExp =>
	new RegExp(
		before + String.raw`\.env((?:\.[A-Za-z0-9_-]+)*)(\.?[*?\[][^\s"'` + "`" + String.raw`;|&<>)]*)?` + BOUNDARY_AFTER,
		"gi",
	);
const ENV_RE = envRegExp(BOUNDARY_BEFORE);
const SH_ENV_RE = envRegExp(SH_BOUNDARY_BEFORE);

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function envReason(): string {
	return ".env files are blocked for agents. Use .env.example for shape, or ask the user.";
}

/** True when the text names a `.env` file that is not an allowed example file. */
export function mentionsBlockedEnvFile(text: string, policy: Policy, envRe = ENV_RE): boolean {
	const allowed = new Set(policy.envAllowedSuffixes.map((s) => s.toLowerCase()));
	for (const match of text.matchAll(envRe)) {
		const [, suffix, glob] = match;
		if (glob) return true;
		const parts = suffix ? suffix.slice(1).split(".") : [];
		if (parts.length !== 1 || !allowed.has(parts[0].toLowerCase())) return true;
	}
	return false;
}

function expandHome(input: string, home: string): string {
	if (input === "~") return home;
	if (input.startsWith("~/")) return path.join(home, input.slice(2));
	return input.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
}

function isWithin(target: string, root: string): boolean {
	const relative = path.relative(root, target);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function credentialPathReason(input: string, call: ToolCall, policy: Policy): string | undefined {
	const resolved = path.resolve(call.cwd, expandHome(input, call.home));
	const blocked =
		policy.credentialHomeDirs.some((dir) => isWithin(resolved, path.join(call.home, dir))) ||
		policy.credentialHomeFiles.some((file) => resolved === path.join(call.home, file)) ||
		policy.credentialExtensions.some((ext) => resolved.toLowerCase().endsWith(ext)) ||
		resolved.split(path.sep).some((segment) => policy.credentialDirNames.includes(segment));
	return blocked ? `Credential path '${input}' is blocked for agents.` : undefined;
}

// Compiled once per policy object (and home): the regex is built from policy lists, not from the
// command. It carries no g/y flag, so sharing it keeps no lastIndex state between calls.
const credentialRegexes = new WeakMap<Policy, Map<string, RegExp>>();

function credentialCommandRegex(call: ToolCall, policy: Policy): RegExp {
	let byHome = credentialRegexes.get(policy);
	if (!byHome) {
		byHome = new Map();
		credentialRegexes.set(policy, byHome);
	}
	let regex = byHome.get(call.home);
	if (!regex) {
		regex = buildCredentialCommandRegex(call, policy);
		byHome.set(call.home, regex);
	}
	return regex;
}

function buildCredentialCommandRegex(call: ToolCall, policy: Policy): RegExp {
	const home = String.raw`(?:~|\$HOME|\$\{HOME\}|` + escapeRegExp(call.home) + ")";
	const homeEntries = [...policy.credentialHomeDirs, ...policy.credentialHomeFiles].map(escapeRegExp).join("|");
	const extensions = policy.credentialExtensions.map((ext) => escapeRegExp(ext.slice(1))).join("|");
	const dirs = policy.credentialDirNames.map(escapeRegExp).join("|");
	return new RegExp(
		[
			BOUNDARY_BEFORE + home + "/(?:" + homeEntries + ")" + BOUNDARY_AFTER,
			// No path prefix: it may be empty, so it never decides a match, and on a long
			// run of path characters it made each start position rescan the run.
			String.raw`[\w-]\.(?:` + extensions + ")" + BOUNDARY_AFTER,
			BOUNDARY_BEFORE + "(?:" + dirs + ")/",
		].join("|"),
		"i",
	);
}

function evaluatePathInput(value: string, call: ToolCall, policy: Policy): Decision {
	if (mentionsBlockedEnvFile(value, policy)) return deny(envReason(), "dotenv");
	const credential = credentialPathReason(value, call, policy);
	return credential ? deny(credential, "credential-path") : ALLOW;
}

/**
 * A word with quotes removed. `unquoted[i]` is "1" when `text[i]` was typed outside
 * quotes and not escaped, so the shell may expand it ($, glob, brace), else "0".
 * `double[i]` is "1" when `text[i]` sat inside double quotes, where the shell still
 * expands `$` and backticks; single quotes and escapes keep it "0" or absent.
 * A string, not an array: brace expansion copies words, and string slices and joins stay cheap.
 */
export interface ShellWord {
	text: string;
	unquoted: string;
	double?: string;
}

const isUnquoted = (word: ShellWord, i: number): boolean => word.unquoted[i] === "1";
const isDoubleQuoted = (word: ShellWord, i: number): boolean => word.double?.[i] === "1";

/**
 * Splits a shell command into simple commands (on `; & | ( )` and newlines),
 * each a list of words with quotes removed. A speed bump, not a parser:
 * obfuscated commands such as `$(printf ...)` pass.
 */
export function splitShellCommands(command: string): string[][] {
	return splitShellWords(command).commands.map((words) => words.map((word) => word.text));
}

export interface SplitResult {
	commands: ShellWord[][];
	/** The quote still open at the end of input, and where it opened. */
	openQuote?: { quote: string; at: number };
	/** PowerShell `<#` outside a quote: not skippable safely. */
	blockComment: boolean;
	/** A `#` right after `)` on a line that holds a quote: bash may read a comment there, the splitter cannot tell. */
	parenHashQuote: boolean;
}

// `\` + newline (PowerShell: backtick + LF or CRLF) outside single quotes is a line continuation:
// the shell drops the pair and the word goes on. Returns the index of the last dropped char, or -1.
function continuationEnd(command: string, i: number, tool: string, quote?: string): number {
	if (tool === "powershell")
		return quote ? -1 : command.startsWith("\r\n", i + 1) ? i + 2 : command[i + 1] === "\n" ? i + 1 : -1;
	return command[i + 1] === "\n" ? i + 1 : -1;
}

// A `#` starts a comment only at a word start, after a separator the shell itself splits on.
// Not the whole of \s: bash splits no word on CR, VT, FF or U+00A0, so `true\r#;` must not open a comment.
function commentStartsBefore(tool: string): RegExp {
	return tool === "powershell" ? /[ \t\r\n;&|({]/ : /[ \t\n;&|(]/;
}

// PowerShell escapes with a backtick; a backslash there is the path separator.
export function splitShellWords(command: string, tool = "bash"): SplitResult {
	const escape = tool === "powershell" ? "`" : "\\";
	const commentBefore = commentStartsBefore(tool);
	// Only for a command that holds `)` (a dropped continuation may sit before the `#`): whether each line holds a quote.
	const lineHasQuote = command.includes(")") ? command.split("\n").map((line) => /['"]/.test(line)) : undefined;
	let parenHashQuote = false;
	let line = 0;
	let prev = " ";
	const commands: ShellWord[][] = [];
	let words: ShellWord[] = [];
	let word: ShellWord = { text: "", unquoted: "", double: "" };
	let inWord = false;
	let quote: "'" | '"' | undefined;
	let quoteAt = 0;
	let blockComment = false;
	const add = (char: string, unquoted: boolean, double = false) => {
		word.text += char;
		word.unquoted += unquoted ? "1" : "0";
		word.double += double ? "1" : "0";
		inWord = true;
	};
	const endWord = () => {
		if (inWord) words.push(word);
		word = { text: "", unquoted: "", double: "" };
		inWord = false;
	};
	const endCommand = () => {
		endWord();
		if (words.length) commands.push(words);
		words = [];
	};
	for (let i = 0; i < command.length; i++) {
		let from = i;
		let dropped = false;
		const char = command[i];
		if (quote) {
			if (char === quote) quote = undefined;
			else if (char === escape && quote === '"') {
				// `\` + newline inside double quotes is dropped as well; in single quotes it stays literal.
				const continuation = continuationEnd(command, i, tool, quote);
				// Inside double quotes bash drops the backslash only before these characters.
				if (continuation !== -1) {
					i = continuation;
					dropped = true;
				}
				else if (escape === "`" || /[$`"\\\n]/.test(command[i + 1] ?? "")) add(command[++i] ?? "", false);
				else add(char, false);
			} else add(char, false, quote === '"');
		} else if (char === "'" || char === '"') {
			quote = char;
			quoteAt = i;
			inWord = true;
		} else if (char === escape && i + 1 < command.length) {
			const continuation = continuationEnd(command, i, tool);
			if (continuation !== -1) {
				i = continuation;
				dropped = true;
			} // the word is not ended
			else add(command[++i], false);
		} else if (char === "#" && !inWord && commentBefore.test(prev)) {
			// Comment to the newline (the newline still ends the command). Not after `)`: `$(x)#a` is one word.
			while (i + 1 < command.length && command[i + 1] !== "\n") i++;
		} else if (char === "#" && !inWord && prev === ")") {
			// Bash reads a comment here after a subshell or a case pattern, but a word after `$(x)`. Text is the
			// safe reading, unless a quote on this line then swallows the next line: that fails closed.
			if (lineHasQuote?.[line]) parenHashQuote = true;
			add(char, true);
		} else if (char === "<" && tool === "powershell" && command[i + 1] === "#") {
			blockComment = true;
			add(char, true);
		} else if (/[;&|()\n]/.test(char)) {
			endCommand();
		} else if (/\s/.test(char)) {
			endWord();
		} else {
			add(char, true);
		}
		// The character before this one; a dropped continuation does not change it, so `#` still follows the `)`.
		if (!dropped) prev = command[i];
		// Every branch: count the line breaks this step passed, skipped or consumed.
		for (; from <= i; from++) if (command[from] === "\n") line++;
	}
	endCommand();
	// The offset is 1-based: the column an editor shows.
	return { commands, openQuote: quote ? { quote, at: quoteAt + 1 } : undefined, blockComment, parenHashQuote };
}

const baseName = (word: string): string => word.slice(word.lastIndexOf("/") + 1);

function globToRegExp(glob: string): RegExp {
	return new RegExp("^" + glob.split("*").map(escapeRegExp).join(".*") + "$");
}

function isProtectedBranch(branch: string, policy: Policy): boolean {
	// git resolves a push destination against the remote's refs, so the same
	// branch arrives in more than one spelling: heads/main and main both name
	// refs/heads/main. A destination under refs/ that is neither heads/ nor
	// tags/ is a ref the protected list cannot name, so it is protected
	// outright rather than compared.
	if (branch.startsWith("refs/tags/")) return false; // a tag is not a branch, whatever its name
	if (branch.startsWith("refs/") && !branch.startsWith("refs/heads/")) return true;
	const name = branch.replace(/^refs\/heads\//, "").replace(/^heads\//, "");
	return policy.protectedBranches.some((pattern) => globToRegExp(pattern).test(name));
}

// --attr-source and --shallow-file take a separate value: git reads the next word as
// the option's value, so without them the word after them is skipped alone and the
// subcommand is misplaced (the value may itself be `push`).
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source", "--shallow-file"]);
const PUSH_OPTIONS_WITH_VALUE = new Set(["--repo", "-o", "--push-option", "--receive-pack", "--exec"]);
const COMMIT_SHORT_WITH_VALUE = new Set(["m", "F", "C", "c", "t"]);
const COMMIT_SHORT_ATTACHED_ONLY = new Set(["S", "u"]);
const CONFIG_WRITE_FLAGS = new Set(["--unset", "--unset-all", "--add", "--replace-all", "--remove-section", "--rename-section", "--edit", "-e", "set", "unset"]);
const CONFIG_READ_FLAGS = new Set(["--get", "--get-all", "--get-regexp", "get"]);
const HOOKS_PATH_RE = /core\.hookspath/i;

interface GitInvocation {
	/** Index of the `git` word in the list parseGit read. */
	start: number;
	/** "" when no subcommand follows the options (`xargs git -c k=v` reads it from stdin). */
	subcommand: string;
	args: string[];
	/** The global options between `git` and the subcommand, value words included. */
	options: string[];
}

const MAX_GIT_WORDS = 16; // each invocation reads its own args: an unbounded count is quadratic
// The rule is code without a setting; a human who wants it changed starts here.
const SPLITTER_RULE_HOME = "Rule: shell splitter in .pi/security/guard-core.ts (no setting; see docs/reference/gates-and-guards.md).";
// `git` as a word (`git push`, a line break, then `git push`), not inside `digital`, `github`, `.git` or `git-commit`.
const MENTIONS_GIT_RE = /(?:^|[^\w./-])git(?![\w-])/;

/** One invocation per word named `git` (`sudo -u git git push` has two); `tooMany` past MAX_GIT_WORDS. */
function findGits(words: string[]): { invocations: GitInvocation[]; tooMany: boolean } {
	const starts: number[] = [];
	for (let i = 0; i < words.length; i++) {
		if (baseName(words[i]) !== "git") continue;
		if (starts.length === MAX_GIT_WORDS) return { invocations: [], tooMany: true };
		starts.push(i);
	}
	return { invocations: starts.map((start) => parseGit(words, start)), tooMany: false };
}

function parseGit(words: string[], start: number): GitInvocation {
	let i = start + 1;
	while (i < words.length && words[i].startsWith("-")) {
		const option = words[i];
		i += GIT_OPTIONS_WITH_VALUE.has(option) ? 2 : 1;
	}
	// No subcommand still counts: the options alone can make git run a program.
	return { start, subcommand: words[i] ?? "", args: words.slice(i + 1), options: words.slice(start + 1, i) };
}

// These stash verbs consume a stash. Bare, each takes stash@{0}, the newest —
// after a failed `git stash` that is the user's own work, so a ref is required.
const STASH_REF_VERBS = new Set(["pop", "apply", "drop"]);
// The no-value options of pop, apply and drop (`git stash <verb> -h`); `--conflict` takes one.
const STASH_FLAGS = new Set(["-q", "--quiet", "--no-quiet", "--index", "--no-index", "-p", "--patch", "--no-patch", "--"]);
const STASH_OPTIONS_WITH_VALUE = new Set(["--conflict"]);
// The two spellings that name one stash; a number alone, `HEAD`, a comment or a find `\;` do not.
const STASH_REF = /^(?:refs\/)?stash@\{\d+\}$|^[0-9a-fA-F]{4,40}$/;
// The rule is code without a setting; a human who wants it changed starts here.
const GIT_RULE_HOME = "Rule: security guard in .pi/security/guard-core.ts (no setting; see docs/reference/gates-and-guards.md).";

// `2>&1` reaches the guard as the word `2>`, `> file` as `>` then `file`, `ref>file` as one word.
// Only an unquoted `<` or `>` redirects: a quoted one is text (`--author="A <a@b.c>"`), and dropping
// it would hide `-n` from the commit rule or `push` from the push rule. A number before the operator
// is the file descriptor; an operator that ends the word takes the next word as its target.
function withoutRedirects(words: ShellWord[]): ShellWord[] {
	const kept: ShellWord[] = [];
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		let operator = -1;
		for (let j = 0; j < word.text.length && operator === -1; j++) {
			if (isUnquoted(word, j) && "<>".includes(word.text[j])) operator = j;
		}
		if (operator === -1) {
			kept.push(word);
			continue;
		}
		const argument = word.text.slice(0, operator);
		if (argument !== "" && !/^\d+$/.test(argument)) kept.push(sliceWord(word, 0, operator));
		const last = word.text.length - 1;
		if (isUnquoted(word, last) && "<>".includes(word.text[last])) i++;
	}
	return kept;
}

function stashDecision(args: string[]): Decision {
	// Every deny here is the stash kind; the local keeps the kind on each refusal.
	const deny = (reason: string): Decision => ({ decision: "deny", reason, kind: "stash" });
	if (args.length === 0) return ALLOW;
	const [verb, ...rest] = args;
	if (verb === "clear")
		return deny(`git stash clear drops every stash. Run git stash list and delete one by ref: git stash drop stash@{N} with the N that list shows. ${GIT_RULE_HOME}`);
	// A verb or ref built at run time can expand to a bare verb, or to nothing, which is the bare form again.
	if (/[$`]/.test(verb))
		return deny(`The git stash verb is built at run time, so it may expand to pop, apply or drop. Type the verb, run git stash list, and name the stash: git stash pop stash@{N}. ${GIT_RULE_HOME}`);
	if (!STASH_REF_VERBS.has(verb)) return ALLOW;
	let ref: string | undefined;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (STASH_OPTIONS_WITH_VALUE.has(arg)) i++;
		else if (STASH_FLAGS.has(arg) || arg.startsWith("--conflict=")) continue;
		else if (arg.startsWith("-"))
			return deny(
				`Unknown option '${arg}' on git stash ${verb}: it may take the next word as its value, which then only looks like a stash ref. Drop it or spell it out, run git stash list, then name the ref: git stash ${verb} stash@{N}. ${GIT_RULE_HOME}`,
			);
		else if (arg !== "") {
			ref = arg;
			break;
		}
	}
	if (ref === undefined)
		return deny(
			`Bare 'git stash ${verb}' takes the newest stash (stash@{0}), which may be the user's own work. Run git stash list, then ${verb} the ref you created: git stash ${verb} stash@{N} with the N that list shows. ${GIT_RULE_HOME}`,
		);
	if (/[$`]/.test(ref))
		return deny(`The git stash ${verb} ref is built at run time and may expand to nothing, which is the bare form. Run git stash list, then type the ref: git stash ${verb} stash@{N}. ${GIT_RULE_HOME}`);
	// Git looks a bare name up in .git/<name> first, so `stash` and `refs/stash` are the whole stack: pop takes stash@{0} from it.
	if (/^(refs\/)?stash$/.test(ref))
		return deny(`'${ref}' is the whole stash stack, not one stash: git takes stash@{0} from it. Run git stash list and give the number: git stash ${verb} stash@{N}. ${GIT_RULE_HOME}`);
	// Anything else may be a word the shell keeps from git (a comment, find's `\;`), which hides the bare verb.
	if (!STASH_REF.test(ref))
		return deny(
			`'${ref}' is not a stash ref: only stash@{N} or a commit id names one stash. Run git stash list and use the number it shows: git stash ${verb} stash@{N}. ${GIT_RULE_HOME}`,
		);
	return ALLOW;
}

export const PUSH_CHECKOUT_UNRESOLVED =
	"The push runs in a checkout the guard cannot resolve to a plain folder (-C, --git-dir, GIT_DIR= or an earlier cd must name a literal path), so the branch it would push is unknown. Name the checkout by a literal path.";

/** Where a push runs when the command moves it away from the session folder. */
interface PushCheckout {
	dir?: string;
	unresolvable?: boolean;
	/** Shell state the guard cannot follow was touched; unlike `unresolvable`, a later cd does not clear it. */
	poisoned?: boolean;
}

// The splitter drops grouping and the operator between two commands, so `(cd a) && git push`,
// `cd a || git push` and `cd a && git push` read alike. A push after a cd is therefore judged in
// both folders: the one the cd names and the one the session stands in.
const SESSION_FOLDER = undefined;

// A folder word counts as literal only when the shell would not rewrite it: no expansion
// outside single quotes, no unquoted glob, no `~user`, and not `cd -`.
function literalDir(word: ShellWord | undefined, base: string, home: string): string | undefined {
	if (!word || word.text === "" || word.text === "-") return undefined;
	for (let i = 0; i < word.text.length; i++) {
		const char = word.text[i];
		const unquoted = isUnquoted(word, i);
		if ((unquoted || isDoubleQuoted(word, i)) && (char === "$" || char === "`")) return undefined;
		if (unquoted && "*?[{".includes(char)) return undefined;
	}
	if (isUnquoted(word, 0) && word.text.startsWith("~") && word.text !== "~" && !word.text.startsWith("~/")) return undefined;
	return path.resolve(base, expandHome(word.text, home));
}

const GIT_DIR_ENV_RE = /^GIT_DIR\+?=/;
const SHELL_STATE_RE = /GIT_DIR|CDPATH/;
const DIR_CHANGERS = new Set(["cd", "pushd", "popd"]);
// Words that may stand before a cd in one segment as the splitter returns it.
const CD_CARRIERS = new Set(["{", "(", "!", "if", "then", "else", "elif", "do", "while", "until", "builtin", "command", "time"]);

/** Folds one command segment into where a later push runs: a literal `cd` moves it, anything unreadable makes it unknown. */
function trackCheckout(segment: ShellWord[], checkout: PushCheckout, call: ToolCall): void {
	const first = segment[0]?.text ?? "";
	// GIT_DIR can reach the environment in many spellings (export, set -a, read, printf -v, eval),
	// and CDPATH changes where a relative cd lands. Neither can be followed, and no later cd undoes it.
	if (segment.some((word) => SHELL_STATE_RE.test(word.text))) {
		checkout.poisoned = true;
		return;
	}
	const changesDir = DIR_CHANGERS.has(first) || (CD_CARRIERS.has(first) && segment.some((word) => DIR_CHANGERS.has(word.text)));
	if (!changesDir) return;
	// Only a plain leading cd is followed: pushd and popd keep a stack, and a cd behind a
	// keyword or wrapper (`{ cd x`, `then cd x`, `builtin cd x`) is not read.
	if (first !== "cd") {
		checkout.unresolvable = true;
		return;
	}
	const target = segment.slice(1).find((word) => !/^(?:--|-[LPe@]+)$/.test(word.text));
	const dir = target === undefined ? call.home : literalDir(target, checkout.dir ?? call.cwd, call.home);
	const relativeToUnknown = checkout.unresolvable === true && target !== undefined && !path.isAbsolute(expandHome(target.text, call.home));
	if (dir === undefined || relativeToUnknown) {
		checkout.unresolvable = true;
		return;
	}
	checkout.dir = dir;
	checkout.unresolvable = false;
}

/**
 * Every folder whose branch a push may send, or "unresolvable". Git reads the branch from its git
 * dir: the last --git-dir, else GIT_DIR, resolved in the folder the -C chain ends in; without
 * either, that folder itself. A work tree (--work-tree, GIT_WORK_TREE) never decides the branch.
 */
function pushFolders(prefix: ShellWord[], options: ShellWord[], outer: PushCheckout, call: ToolCall): (string | undefined)[] | "unresolvable" {
	if (outer.poisoned) return "unresolvable";
	// Each entry is a folder the invocation may stand in; a relative path is resolved against all of them.
	let dirs: string[] = outer.dir === undefined ? [call.cwd] : [outer.dir, call.cwd];
	let baseKnown = outer.unresolvable !== true;
	let moved = false;
	const step = (word: ShellWord | undefined): boolean => {
		const absolute = word !== undefined && path.isAbsolute(expandHome(word.text, call.home));
		if (!absolute && !baseKnown) return false;
		const next = dirs.map((base) => literalDir(word, base, call.home));
		if (next.some((dir) => dir === undefined)) return false;
		dirs = absolute ? [next[0] as string] : (next as string[]);
		baseKnown = true;
		moved = true;
		return true;
	};
	let gitDir: ShellWord | undefined;
	for (const word of prefix) {
		if (GIT_DIR_ENV_RE.test(word.text)) gitDir = sliceWord(word, word.text.indexOf("=") + 1);
	}
	for (let i = 0; i < options.length; i++) {
		const text = options[i].text;
		if (text === "-C") {
			if (!step(options[++i])) return "unresolvable";
		} else if (text === "--git-dir") {
			gitDir = options[++i];
			if (gitDir === undefined) return "unresolvable";
		} else if (text.startsWith("--git-dir=")) gitDir = sliceWord(options[i], text.indexOf("=") + 1);
		// --bare makes the folder git stands in its git dir, wherever a later -C goes.
		else if (text === "--bare") return "unresolvable";
		else if (GIT_OPTIONS_WITH_VALUE.has(text)) i++;
	}
	if (gitDir !== undefined) {
		if (!step(gitDir)) return "unresolvable";
		// `<checkout>/.git` may be a file (a linked worktree); the checkout folder names the same branch.
		return dirs.map((dir) => (path.basename(dir) === ".git" ? path.dirname(dir) : dir));
	}
	if (moved) return dirs;
	if (outer.unresolvable) return "unresolvable";
	return outer.dir === undefined ? [SESSION_FOLDER] : [outer.dir, SESSION_FOLDER];
}

/** The push rule in every folder the push may run in; the first refusal wins. */
function pushDecisionEverywhere(args: string[], call: ToolCall, policy: Policy, folders: (string | undefined)[] | "unresolvable"): Decision {
	if (folders === "unresolvable") return pushDecision(args, call, policy, { unresolvable: true });
	for (const dir of folders) {
		const verdict = pushDecision(args, call, policy, { dir });
		if (verdict.decision === "deny") return verdict;
	}
	return ALLOW;
}

function pushDecision(args: string[], call: ToolCall, policy: Policy, checkout: PushCheckout = {}): Decision {
	// Every deny here is the push kind; the local keeps the kind on each refusal.
	const deny = (reason: string): Decision => ({ decision: "deny", reason, kind: "push" });
	// An unknown checkout means an unknown branch, so nothing below could be judged.
	if (checkout.unresolvable) return deny(PUSH_CHECKOUT_UNRESOLVED);
	let force = false;
	let lease = false;
	let includes = false;
	let deleting = false;
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			positionals.push(...args.slice(i + 1));
			break;
		}
		if (PUSH_OPTIONS_WITH_VALUE.has(arg)) i++;
		else if (arg === "--force") force = true;
		else if (arg === "--force-with-lease" || arg.startsWith("--force-with-lease=")) lease = true;
		else if (arg === "--force-if-includes") includes = true;
		else if (arg === "--delete") deleting = true;
		else if (arg === "--mirror" || arg === "--all" || arg === "--branches")
			return deny(`git push ${arg} can overwrite protected branches.`);
		else if (/^-[a-zA-Z]+$/.test(arg)) {
			if (arg.includes("f")) force = true;
			if (arg.includes("d")) deleting = true;
			if (arg.endsWith("o")) i++;
		} else if (!arg.startsWith("-")) positionals.push(arg);
	}
	if (force || (includes && !lease)) return deny("Force push is blocked. Use --force-with-lease on a feature branch.");

	const refspecs = positionals.slice(1);
	const current = (): string | undefined => call.getCurrentBranch?.(checkout.dir);
	const targets: string[] = [];
	if (refspecs.length === 0) {
		const branch = current();
		if (!branch) return deny("git push without a refspec: the current branch is unknown.");
		targets.push(branch);
	}
	for (const refspec of refspecs) {
		if (refspec.startsWith("+")) return deny("Force push (+refspec) is blocked.");
		// A target built at run time cannot be checked here, so it fails closed.
		if (/[$`]/.test(refspec)) return deny("git push target is built at run time. Type the branch name.");
		const colon = refspec.indexOf(":");
		const source = colon === -1 ? refspec : refspec.slice(0, colon);
		const destination = colon === -1 ? "" : refspec.slice(colon + 1);
		let target = destination || source;
		if (target === "HEAD" || target === "@") {
			const branch = current();
			if (!branch) return deny("git push HEAD: the current branch is unknown.");
			target = branch;
		}
		targets.push(target);
	}
	const hit = targets.find((target) => isProtectedBranch(target, policy));
	if (!hit) return ALLOW;
	return deny(
		deleting || refspecs.some((r) => r.startsWith(":"))
			? `Deleting protected branch '${hit}' is blocked.`
			: `Direct push to protected branch '${hit}' is blocked. Use a feature branch and a PR.`,
	);
}

function commitSkipsHooks(args: string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") return false;
		if (!/^-[a-zA-Z]+$/.test(arg)) continue;
		for (let j = 1; j < arg.length; j++) {
			const flag = arg[j];
			if (flag === "n") return true;
			if (COMMIT_SHORT_ATTACHED_ONLY.has(flag)) break;
			if (COMMIT_SHORT_WITH_VALUE.has(flag)) {
				if (j === arg.length - 1) i++;
				break;
			}
		}
	}
	return false;
}

// The exec actions of find and fd: git's subcommand and options arrive from the command's output.
// fd runs commands with -x/--exec/-X/--exec-batch instead of find's -exec/-execdir/-ok/-okdir.
const STDIN_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir", "-x", "--exec", "-X", "--exec-batch"]);

/** Why an earlier word feeds this git invocation from another command's output, or undefined. */
function stdinFedReason(texts: string[], start: number, subcommand: string): string | undefined {
	const feeder = (name: string) =>
		`The git subcommand and options are built at run time by ${name} from another command's output, so the guard cannot check them. Type the subcommand and the options plainly. ${GIT_RULE_HOME}`;
	// A plain lowercase subcommand is fixed text the feeder cannot replace (`xargs git add`).
	// A subcommand with program options keeps the check: the feeder can append option words
	// after it (`echo --upload-pack=/x | xargs git fetch origin`).
	const plain = /^[a-z][a-z-]*$/.test(subcommand);
	if (plain && !SUBCOMMAND_PROGRAMS.has(subcommand)) return undefined;
	for (let i = 0; i < start; i++) {
		const name = baseName(texts[i]);
		if (name === "xargs" || name === "parallel") return feeder(name);
		if ((name === "find" || name === "fd") && texts.slice(i + 1).some((word) => STDIN_EXEC_FLAGS.has(word))) return feeder(name);
	}
	return undefined;
}

function gitDecision(words: ShellWord[], call: ToolCall, policy: Policy, skip: SkipKinds, checkout: PushCheckout = {}): Decision {
	const texts = words.map((word) => word.text);
	const setsHooksEnv = texts.some((word) => /^GIT_CONFIG_/.test(word) && HOOKS_PATH_RE.test(word));
	// A redirect before the verb (`git 2>/dev/null stash pop`) would otherwise be read as the subcommand.
	const kept = withoutRedirects(words);
	const keptTexts = kept.map((word) => word.text);
	const { invocations, tooMany } = findGits(kept.map((word) => word.text));
	if (tooMany) {
		const d = denyUnlessSkipped(
			`This command names git more than ${MAX_GIT_WORDS} times, and the guard checks at most ${MAX_GIT_WORDS}. Split it into separate commands. ${SPLITTER_RULE_HOME}`,
			"unchecked",
			skip,
		);
		if (d) return d;
	}
	if (invocations.length === 0) {
		if (setsHooksEnv) {
			const d = denyUnlessSkipped("Overriding core.hooksPath skips the security git hook.", "git", skip);
			if (d) return d;
		}
		return ALLOW;
	}

	if (texts.includes("--no-verify")) {
		const d = denyUnlessSkipped("--no-verify skips git hooks and is blocked. Remove it and fix what the hook reports.", "git", skip);
		if (d) return d;
	}
	if (texts.some((word) => HOOKS_PATH_RE.test(word))) {
		// The read-only exception holds when every config invocation only reads.
		const configs = invocations.filter((git) => git.subcommand === "config");
		const readOnly =
			configs.length > 0 &&
			configs.every((git) => git.args.some((arg) => CONFIG_READ_FLAGS.has(arg)) && !git.args.some((arg) => CONFIG_WRITE_FLAGS.has(arg)));
		if (!readOnly || setsHooksEnv) {
			const d = denyUnlessSkipped("Changing core.hooksPath skips the security git hook.", "git", skip);
			if (d) return d;
		}
	}
	// Every invocation is checked: an allowed push must not hide a later `git commit -n`.
	for (const git of invocations) {
		let verdict: Decision = ALLOW;
		// A program key, a hidden option or a program-running subcommand option makes the whole
		// invocation untrustworthy, so its reason is the one to fix first.
		const end = git.start + 1 + git.options.length;
		const program =
			hiddenOptionReason(kept.slice(git.start + 1, end), kept[end]) ??
			programOptionReason(git.options) ??
			subcommandProgramReason(git.subcommand, kept.slice(end + 1)) ??
			stdinFedReason(keptTexts, git.start, git.subcommand);
		if (program) verdict = deny(program, "git");
		else if (git.subcommand === "commit" && commitSkipsHooks(git.args))
			verdict = deny("git commit -n skips git hooks and is blocked. Remove -n and fix what the hook reports.", "git");
		else if (git.subcommand === "config" && changesHookConfig(git.args)) verdict = deny("Changing core or include settings can drop the security git hook.", "git");
		else if (git.subcommand === "push")
			verdict = pushDecisionEverywhere(git.args, call, policy, pushFolders(kept.slice(0, git.start), kept.slice(git.start + 1, end), checkout, call));
		else if (git.subcommand === "stash") verdict = stashDecision(git.args);
		// A skipped kind (a human session's git, stash, push or rm) is not returned; the next
		// invocation is still checked.
		if (verdict.decision === "deny" && !isSkipped(skip, verdict.kind)) return verdict;
	}
	return ALLOW;
}

const INCLUDE_KEY_RE = /^include(?:if\..+)?\.path$/i;
const SECTION_OPS = new Set(["--remove-section", "--rename-section", "remove-section", "rename-section"]);

// Dropping [core] or adding an include overrides core.hooksPath without naming it.
function changesHookConfig(args: string[]): boolean {
	if (args.some((arg, i) => SECTION_OPS.has(arg) && args[i + 1]?.toLowerCase() === "core")) return true;
	const readOnly = args.some((arg) => CONFIG_READ_FLAGS.has(arg)) && !args.some((arg) => CONFIG_WRITE_FLAGS.has(arg));
	return !readOnly && args.some((arg) => INCLUDE_KEY_RE.test(arg));
}

// The shell expands these before git runs, so one word the guard sees may reach git as several.
const SHELL_EXPANDS = new Set(["$", "`", "{", "*", "?", "["]);
// After a subcommand a `{` counts only inside a real brace group (`{a,b}`, `{x..y}`): `HEAD@{1}` stays text.
const ARG_EXPANDS = new Set(["$", "`", "*", "?", "["]);
// A word that starts with one of these can expand into option words of its own (PowerShell `@a` splats an array).
const HIDDEN_START = new Set(["$", "`", "@"]);

/** True when an unquoted character of the word is one the shell expands before git runs. */
function hasUnquotedExpand(word: ShellWord, expands: ReadonlySet<string>): boolean {
	for (let i = 0; i < word.text.length; i++) if (isUnquoted(word, i) && expands.has(word.text[i])) return true;
	return false;
}

/** Why a word before the git subcommand may expand into an option the guard never sees, or undefined. */
function hiddenOptionReason(region: ShellWord[], subcommand: ShellWord | undefined): string | undefined {
	// A quoted value word stays one word and git reads it as that value, so only the subcommand word is read for its start.
	const startsHidden =
		subcommand !== undefined && (HIDDEN_START.has(subcommand.text[0]) || (subcommand.text[0] === "{" && isUnquoted(subcommand, 0)));
	const hides =
		startsHidden ||
		region.some((word) => {
			if (word.text[0] === "@" && isUnquoted(word, 0)) return true;
			if (hasUnquotedExpand(word, SHELL_EXPANDS)) return true;
			// Quotes stop word splitting, not an option name built at run time: "--$OPT".
			if (!word.text.startsWith("-")) return false;
			const equals = word.text.indexOf("=");
			return /[$`]/.test(equals === -1 ? word.text : word.text.slice(0, equals));
		});
	// A quoted array expansion ("$@", "${A[@]}") splits into several words, so it can carry option
	// words even inside quotes. `$VAR@text` (an email) is a value, not an expansion.
	if (region.some((word) => /\$(?:@|\{[^}]*@)/.test(word.text)))
		return `A word between git and its subcommand is an array expansion ($@, \${A[@]}), which expands to several words and may carry an option such as -c that makes git run a program. Write the options and the subcommand plainly. ${GIT_RULE_HOME}`;
	if (!hides) return undefined;
	return `A word between git and its subcommand is built by the shell at run time ($VAR, \`cmd\`, {a,b}, a glob, @array), so it may expand to an option such as -c that makes git run a program. Type the options and the subcommand plainly; quote a value built at run time ("$VAR"). If git is only a search word here, write it as [g]it or start the next word with ./. ${GIT_RULE_HOME}`;
}

// Config that makes git run a program, or pull in config, URLs, templates or helpers that do. A program
// git starts is out of the guard's view: an alias can hide a force push. git lowercases section
// and name; the subsection between them is free text and never decides.
const PROGRAM_CONFIG_SECTIONS = new Set(["alias", "hook", "include", "includeif", "pager", "url"]);
const PROGRAM_CONFIG_NAMES = new Set([
	"sshcommand",
	"fsmonitor",
	"editor",
	"askpass",
	"gitproxy",
	"alternaterefscommand",
	"external",
	"textconv",
	"command",
	"cmd",
	"helper",
	"program",
	"defaultkeycommand",
	"clean",
	"smudge",
	"process",
	"driver",
	"url",
	"pushurl",
	"receivepack",
	"uploadpack",
	"vcs",
	"packobjectshook",
	"recentobjectshook",
	"difffilter",
	"tunnel",
	"sendmailcmd",
	"tocmd",
	"cccmd",
	"headercmd",
	"smtpserver",
	"browser",
	"viewer",
	"httpd",
	"templatedir",
	"path",
]);
// The name runs a program in this section only: core.pager does, color.pager is a boolean.
const PROGRAM_CONFIG_SECTION_NAMES = new Set(["core.pager", "protocol.allow", "ssh.variant", "submodule.update"]);
// git accepts only these characters in section and name. Any other one is refused by git or
// rewritten by the shell first ($VAR, {a,b}, a glob), so the key git gets is unknown here.
const CONFIG_KEY_PART_RE = /^[a-z0-9-]*$/;
// A Map, not an object literal: a key such as alias.constructor must not read Object.prototype.
const PROGRAM_CONFIG_HINTS = new Map([
	["pager", " For no pager, use git --no-pager or GIT_PAGER=cat."],
	["editor", " Pass -m or --no-edit instead, or set GIT_EDITOR=true (GIT_SEQUENCE_EDITOR for rebase -i) for this command."],
	["helper", " An empty value (credential.helper=, which resets the helpers) is denied too; ask the user to run it."],
	["fsmonitor", " Turning it off (core.fsmonitor=false) is denied too; ask the user to run it."],
]);

/** Why these git global options make git run a program, or undefined. */
function programOptionReason(options: string[]): string | undefined {
	// The same walk as parseGit's: both skip the value word of GIT_OPTIONS_WITH_VALUE, and must stay in step.
	for (let i = 0; i < options.length; i++) {
		const option = options[i];
		if (option.startsWith("--exec-path="))
			return `git --exec-path=<dir> runs git's helper programs from <dir>, which the guard cannot check. Drop it; a bare --exec-path only prints the path. ${GIT_RULE_HOME}`;
		let flag = option;
		let spec: string | undefined;
		if (option === "-c" || option === "--config-env") spec = options[++i];
		else if (option.startsWith("--config-env=")) {
			flag = "--config-env";
			spec = option.slice("--config-env=".length);
		} else {
			if (GIT_OPTIONS_WITH_VALUE.has(option)) i++;
			continue;
		}
		if (spec === undefined) continue;
		// -c splits at the first `=`; --config-env at the last, as git does. No `=`: the whole spec is the key.
		const equals = flag === "-c" ? spec.indexOf("=") : spec.lastIndexOf("=");
		const key = (equals === -1 ? spec : spec.slice(0, equals)).toLowerCase();
		const dot = key.indexOf(".");
		const section = dot === -1 ? key : key.slice(0, dot);
		const name = key.slice(key.lastIndexOf(".") + 1);
		if (!CONFIG_KEY_PART_RE.test(section) || !CONFIG_KEY_PART_RE.test(name))
			return `The git config key '${key}' after ${flag} holds a character git refuses, so the shell may rewrite it ($VAR, {a,b}, a glob) into a key that runs a program. Type the key plainly. ${GIT_RULE_HOME}`;
		if (PROGRAM_CONFIG_SECTIONS.has(section) || PROGRAM_CONFIG_NAMES.has(name) || PROGRAM_CONFIG_SECTION_NAMES.has(`${section}.${name}`))
			return `git ${flag} ${key} makes git run a program the guard cannot check.${PROGRAM_CONFIG_HINTS.get(name) ?? PROGRAM_CONFIG_HINTS.get(section) ?? ""} Drop the option, or ask the user to run the command. ${GIT_RULE_HOME}`;
	}
	return undefined;
}

// Merge strategies git ships; any other name runs git-merge-<name> from the exec path or PATH.
const BUILTIN_STRATEGIES = new Set(["ort", "recursive", "resolve", "octopus", "ours", "subtree"]);

interface SubcommandPrograms {
	/** Long options that run or name a program; git also takes any unique prefix. */
	long: readonly string[];
	/** Their short letters; git bundles them (`-qc`) and takes attached values (`-xCMD`). */
	short: string;
	/** Real options that are a prefix of a denied one: an exact match wins in git too. */
	exact?: readonly string[];
	/** A verb that runs a command (`bisect run`, `submodule foreach`). */
	verb?: string;
	/** `-s` names the merge strategy here (on cherry-pick and revert it is --signoff). */
	strategyShort?: boolean;
	strategyLong?: boolean;
}

// A Map: a subcommand such as `constructor` must not read Object.prototype.
const SUBCOMMAND_PROGRAMS = new Map<string, SubcommandPrograms>([
	["clone", { long: ["--config", "--template", "--upload-pack"], short: "cu" }],
	["init", { long: ["--template"], short: "" }],
	["fetch", { long: ["--upload-pack"], short: "" }],
	["pull", { long: ["--upload-pack"], short: "", strategyShort: true, strategyLong: true }],
	["ls-remote", { long: ["--upload-pack"], short: "u" }],
	["push", { long: ["--receive-pack", "--exec"], short: "" }],
	["archive", { long: ["--exec"], short: "" }],
	["rebase", { long: ["--exec"], short: "x", strategyShort: true, strategyLong: true }],
	["difftool", { long: ["--extcmd"], short: "x" }],
	["grep", { long: ["--open-files-in-pager"], short: "O" }],
	["send-email", { long: ["--sendmail-cmd", "--to-cmd", "--cc-cmd", "--header-cmd", "--smtp-server"], short: "", exact: ["--to", "--cc"] }],
	["merge", { long: [], short: "", strategyShort: true, strategyLong: true }],
	["cherry-pick", { long: [], short: "", strategyLong: true }],
	["revert", { long: [], short: "", strategyLong: true }],
	["bisect", { long: [], short: "", verb: "run" }],
	["submodule", { long: [], short: "", verb: "foreach" }],
]);

/** Why an argument after a subcommand with program options may expand into an option word, or undefined. */
function argExpandsReason(subcommand: string, word: ShellWord): string | undefined {
	const hides =
		(word.text[0] === "@" && isUnquoted(word, 0)) ||
		hasUnquotedExpand(word, ARG_EXPANDS) ||
		// Double quotes stop word splitting but not expansion: "$X" and `cmd` still expand.
		[...word.text].some((char, i) => (char === "$" || char === "`") && isDoubleQuoted(word, i)) ||
		// An option name built at run time: "-$X", --"$OPT", -`cmd`.
		(word.text.startsWith("-") && /[$`]/.test(word.text)) ||
		// A brace group with an unquoted `,` or `..` inside expands; `HEAD@{1}` stays text.
		findBraceGroup(word, 0) !== undefined;
	if (!hides) return undefined;
	return `git ${subcommand} ${word.text} is built by the shell at run time ($VAR, \`cmd\`, {a,b}, a glob, @array), so it may expand to an option such as --upload-pack that makes git run a program. Write the arguments plainly; on these subcommands a double-quoted value like "$VAR" is denied too. ${GIT_RULE_HOME}`;
}

/** Why an option after the git subcommand makes git run a program, or undefined. */
function subcommandProgramReason(subcommand: string, args: ShellWord[]): string | undefined {
	const rules = SUBCOMMAND_PROGRAMS.get(subcommand);
	if (!rules) return undefined;
	const reason = (option: string) =>
		`git ${subcommand} ${option} makes git run a program the guard cannot check. Drop the option, or ask the user to run the command. ${GIT_RULE_HOME}`;
	const strategyReason = (value: string | undefined) =>
		value === undefined || BUILTIN_STRATEGIES.has(value)
			? undefined
			: `git ${subcommand} strategy '${value}' runs git-merge-${value}, a program the guard cannot check. Use one of git's own strategies (${[...BUILTIN_STRATEGIES].join(", ")}). ${GIT_RULE_HOME}`;
	let verbChecked = false;
	// No `--` break: git gives a value-taking option the next word whatever it is, so the word
	// after it is read as an option again (`git fetch -o -- --upload-pack=/tmp/x /tmp/repo`).
	// This fails closed: a real `--` on a listed subcommand only adds false positives.
	for (let i = 0; i < args.length; i++) {
		const word = args[i];
		const arg = word.text;
		// The shell expands the word before git reads it: `{--upload-pack=/x,origin}` splits into an
		// option and a repo, and `"$X"` or `$(cat f)` is built at run time.
		const expands = argExpandsReason(subcommand, word);
		if (expands) return expands;
		// `--` is the end-of-options marker, not an option: skip it, but keep scanning the words
		// after it, because a `--` that is a value is followed by the option git reads next.
		if (arg === "--") continue;
		if (arg.startsWith("--")) {
			const equals = arg.indexOf("=");
			const name = equals === -1 ? arg : arg.slice(0, equals);
			if (rules.exact?.includes(name)) continue;
			if (rules.long.some((option) => option.startsWith(name))) return reason(name);
			if (rules.strategyLong && "--strategy".startsWith(name)) {
				const value = equals === -1 ? args[++i]?.text : arg.slice(equals + 1);
				if (name !== "--strategy") return reason(name);
				const strategy = strategyReason(value);
				if (strategy) return strategy;
			}
			// push: git gives --repo/--push-option the next word whatever it is, so the scan skips
			// that value like pushDecision does; a denied option never reaches this skip. With
			// `=value` the value is already in this word, so the next word is scanned again.
			if (subcommand === "push" && equals === -1 && PUSH_OPTIONS_WITH_VALUE.has(name)) i++;
			continue;
		}
		if (/^-[A-Za-z]/.test(arg)) {
			for (let j = 1; j < arg.length; j++) {
				if (rules.short.includes(arg[j])) return reason(`-${arg[j]}`);
				if (rules.strategyShort && arg[j] === "s") {
					const strategy = strategyReason(j + 1 < arg.length ? arg.slice(j + 1) : args[++i]?.text);
					if (strategy) return strategy;
					break;
				}
			}
			if (subcommand === "push" && PUSH_OPTIONS_WITH_VALUE.has(arg)) i++;
			continue;
		}
		if (rules.verb !== undefined && !verbChecked) {
			if (arg === rules.verb) return reason(arg);
			verbChecked = true;
		}
	}
	return undefined;
}

const MAX_SHELL_DEPTH = 3;
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);

// Environment twins of the program keys and --exec-path. GIT_EDITOR, GIT_SEQUENCE_EDITOR and
// GIT_PAGER stay allowed: they are the sanctioned route where the -c form is denied.
const GIT_PROGRAM_ENV_RE = /^(?:GIT_(?:SSH(?:_COMMAND|_VARIANT)?|EXEC_PATH|PROXY_COMMAND|ASKPASS|EXTERNAL_DIFF|TEMPLATE_DIR|ALLOW_PROTOCOL|CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+|SYSTEM))|SSH_ASKPASS)\+?=/;
// The same variables without the `=`: a setter builtin sets them bare anywhere in its command.
const PROGRAM_ENV_NAMES =
	"(?:GIT_(?:SSH(?:_COMMAND|_VARIANT)?|EXEC_PATH|PROXY_COMMAND|ASKPASS|EXTERNAL_DIFF|TEMPLATE_DIR|ALLOW_PROTOCOL|CONFIG_(?:PARAMETERS|COUNT|KEY_\\d+|VALUE_\\d+|SYSTEM|GLOBAL))|SSH_ASKPASS)";
const BARE_PROGRAM_ENV_RE = new RegExp(`^${PROGRAM_ENV_NAMES}$`);
// A parameter assignment `${NAME=…}` or `${NAME:=…}` sets the variable too, behind a `:` or any word.
const PROGRAM_ENV_ASSIGN_RE = new RegExp(`\\$\\{${PROGRAM_ENV_NAMES}:?=`);
const ENV_SETTER_BUILTINS = new Set(["export", "read", "declare", "typeset", "local", "readonly", "printf", "mapfile", "readarray", "for", "select"]);
// Words a compound command can put before the setter: the setter still runs.
const COMMAND_LEADERS = new Set(["!", "{", "if", "then", "elif", "else", "while", "until", "do", "time", "builtin", "command"]);
// An assignment word before the setter (`IFS= read …`, `X=1 export …`) does not change the setter.
const ASSIGNMENT_WORD_RE = /^[A-Za-z_]\w*\+?=/;

/** Why a setter builtin or a parameter assignment sets a program-env variable, or undefined. */
function bareProgramEnvReason(commands: string[][]): string | undefined {
	const reason = (setter: string, name: string) =>
		`${setter} ${name} sets a variable git reads a program or config from, without the '=' the word check reads. Drop it, or ask the user to run the command. GIT_EDITOR, GIT_SEQUENCE_EDITOR and GIT_PAGER stay allowed. To search for the name, write it without the setter in front. ${GIT_RULE_HOME}`;
	for (const words of commands) {
		const assigned = words.find((word) => PROGRAM_ENV_ASSIGN_RE.test(word));
		if (assigned !== undefined) return reason(":", assigned);
		let i = 0;
		while (COMMAND_LEADERS.has(words[i] ?? "") || ASSIGNMENT_WORD_RE.test(words[i] ?? "")) i++;
		const setter = baseName(words[i] ?? "");
		if (!ENV_SETTER_BUILTINS.has(setter)) continue;
		// A nameref (`declare -n r=GIT_SSH_COMMAND`) names the variable after the last `=`.
		const name = words.find((word) => BARE_PROGRAM_ENV_RE.test(word.slice(word.lastIndexOf("=") + 1)));
		if (name === undefined) continue;
		return reason(setter, name);
	}
	return undefined;
}

/** The `-c` command string of a sh/bash/zsh/dash call in this simple command, if there is one. */
function shellDashC(words: string[]): string | undefined {
	const start = words.findIndex((word) => SHELLS.has(baseName(word)));
	if (start === -1) return undefined;
	for (let i = start + 1; i < words.length; i++) {
		const arg = words[i];
		if (arg === "-o" || arg === "+o") i++;
		// Lookahead form: `^-[a-zA-Z]*c[a-zA-Z]*$` backtracks once per `c` and is quadratic on one long word.
		else if (/^-(?=[a-zA-Z]*c)[a-zA-Z]*$/.test(arg)) return words[i + 1] ?? "";
		else if (!/^[-+]/.test(arg)) return undefined;
	}
	return undefined;
}

function invokesGit(commands: string[][], depth: number): boolean {
	return commands.some((words) => {
		const { invocations, tooMany } = findGits(words);
		if (invocations.length > 0 || tooMany) return true;
		const inner = shellDashC(words);
		return inner !== undefined && depth < MAX_SHELL_DEPTH && invokesGit(splitShellCommands(inner), depth + 1);
	});
}

/**
 * `dropsHome[j]`: the `env` arguments starting at word j drop HOME (`-i`, `-`, `-u HOME`).
 * One backward pass, because a run of dash words such as `-/env` would otherwise be
 * rescanned once per `env`.
 */
function envDropsHomeFrom(words: string[]): boolean[] {
	const dropsHome = new Array<boolean>(words.length + 2).fill(false);
	for (let j = words.length - 1; j >= 0; j--) {
		const arg = words[j];
		if (arg === "-" || arg === "--ignore-environment" || /^-(?=[a-z]*i)[a-z]*$/.test(arg)) dropsHome[j] = true;
		else if (arg === "-uHOME" || arg === "--unset=HOME") dropsHome[j] = true;
		else if (arg === "-u" || arg === "--unset") dropsHome[j] = words[j + 1] === "HOME" || dropsHome[j + 2];
		else dropsHome[j] = arg.startsWith("-") && dropsHome[j + 1];
	}
	return dropsHome;
}

// Without HOME, git cannot find ~/.gitconfig and so skips the global core.hooksPath.
function hidesHome(commands: string[][]): boolean {
	return commands.some((words) => {
		const lastHome = words.lastIndexOf("HOME");
		let dropsHome: boolean[] | undefined;
		return words.some(
			(word, i) =>
				/^HOME=/.test(word) ||
				(word === "unset" && lastHome > i) ||
				(baseName(word) === "env" && (dropsHome ??= envDropsHomeFrom(words))[i + 1]),
		);
	});
}

function normalizeRmTarget(target: string, home: string): string {
	let normalized = target.replace(/^\$\{?HOME\}?(?=\/|$)/, "~");
	if (normalized === home || normalized.startsWith(home + "/")) normalized = "~" + normalized.slice(home.length);
	if (normalized.length <= 1) return normalized;
	// A loop, not `/\/+$/`: that regex is quadratic on a long run of `/` inside a word,
	// and this runs on every word of the command.
	let end = normalized.length;
	while (end > 0 && normalized[end - 1] === "/") end--;
	return normalized.slice(0, end) || "/";
}

const rmRegexes = new WeakMap<Policy, { flag: RegExp; dangerous: RegExp }>();

function rmRegexesFor(policy: Policy): { flag: RegExp; dangerous: RegExp } {
	let compiled = rmRegexes.get(policy);
	if (!compiled) {
		compiled = { flag: new RegExp(policy.rmFlag), dangerous: new RegExp(policy.rmDangerousTarget) };
		rmRegexes.set(policy, compiled);
	}
	return compiled;
}

function rmDecision(words: string[], call: ToolCall, policy: Policy): Decision {
	// Every deny here is the rm kind; the local keeps the kind on the refusal.
	const deny = (reason: string): Decision => ({ decision: "deny", reason, kind: "rm" });
	const { flag, dangerous } = rmRegexesFor(policy);
	// A dangerous target starts with `/` or `~`, never `-`, so an `rm`'s first dangerous
	// target is simply the first dangerous word after it. One backward pass finds them all.
	const nextDanger = new Array<number>(words.length + 1).fill(-1);
	for (let i = words.length - 1; i >= 0; i--) {
		nextDanger[i] = dangerous.test(normalizeRmTarget(words[i], call.home)) ? i : nextDanger[i + 1];
	}
	// A later `rm` with no `--` before it sees a subset of the earlier one's flags and
	// targets, so only the first `rm` after the start or after each `--` needs a check.
	let covered = false;
	for (let start = 0; start < words.length; start++) {
		if (words[start] === "--") covered = false;
		if (covered || baseName(words[start]) !== "rm") continue;
		covered = true;
		const hit = nextDanger[start + 1];
		if (hit === -1) continue;
		let forced = false;
		for (let i = start + 1; i < words.length && words[i] !== "--" && !forced; i++) {
			forced = words[i].startsWith("-") && flag.test(words[i]);
		}
		if (forced) return deny(`Destructive delete of '${words[hit]}' is blocked. Delete a narrower path.`);
	}
	return ALLOW;
}

const MAX_BRACE_WORDS = 64;
const GLOB_CHARS = new Set(["*", "?", "["]);
// Bash sequences hold integers or single letters; a step only thins the range.
const SEQUENCE_RE = /^(?:-?\d+\.\.-?\d+|([A-Za-z])\.\.([A-Za-z]))(?:\.\.-?\d+)?$/;

const sliceWord = (word: ShellWord, start: number, end?: number): ShellWord => ({
	text: word.text.slice(start, end),
	unquoted: word.unquoted.slice(start, end),
	double: word.double?.slice(start, end),
});

const joinWords = (...parts: ShellWord[]): ShellWord => ({
	text: parts.reduce((text, part) => text + part.text, ""),
	unquoted: parts.reduce((unquoted, part) => unquoted + part.unquoted, ""),
	double: parts.some((part) => part.double === undefined) ? undefined : parts.map((part) => part.double ?? "").join(""),
});

const literal = (text: string): ShellWord => ({ text, unquoted: "0".repeat(text.length), double: "0".repeat(text.length) });

interface BraceGroup {
	start: number;
	end: number;
	choices: ShellWord[];
}

// Numbers cannot spell a file name, so one digit stands in for a number range.
// A letter range keeps every letter in it, ignoring the step, which fails closed.
function sequenceChoices(inner: ShellWord): ShellWord[] | undefined {
	const match = inner.unquoted.includes("0") ? null : SEQUENCE_RE.exec(inner.text);
	if (!match) return undefined;
	if (!match[1]) return [literal("0")];
	const [low, high] = [match[1].charCodeAt(0), match[2].charCodeAt(0)].sort((a, b) => a - b);
	return Array.from({ length: high - low + 1 }, (_, k) => literal(String.fromCharCode(low + k)));
}

/** The first unquoted `{a,b}` or `{x..y}` group at or after `from`; `${VAR}` and nested groups are not expanded. */
function findBraceGroup(word: ShellWord, from: number): BraceGroup | undefined {
	for (let open = word.text.indexOf("{", from); open !== -1; open = word.text.indexOf("{", open + 1)) {
		if (!isUnquoted(word, open) || word.text[open - 1] === "$") continue;
		const bounds = [open];
		let close = -1;
		for (let i = open + 1; i < word.text.length && close === -1; i++) {
			if (!isUnquoted(word, i)) continue;
			const char = word.text[i];
			if (char === "{") break;
			if (char === ",") bounds.push(i);
			else if (char === "}") close = i;
		}
		if (close === -1) continue;
		bounds.push(close);
		const choices =
			bounds.length > 2
				? bounds.slice(1).map((end, k) => sliceWord(word, bounds[k] + 1, end))
				: sequenceChoices(sliceWord(word, open + 1, close));
		if (choices) return { start: open, end: close + 1, choices };
	}
	return undefined;
}

/**
 * Brace expansion, one level deep; undefined past MAX_BRACE_WORDS results.
 * The result count is checked before any word is built, so a crafted group
 * cannot make the check slow or run out of memory.
 */
function expandBraces(word: ShellWord): ShellWord[] | undefined {
	const groups: BraceGroup[] = [];
	let count = 1;
	for (let group = findBraceGroup(word, 0); group; group = findBraceGroup(word, group.end)) {
		count *= group.choices.length;
		if (count > MAX_BRACE_WORDS) return undefined;
		groups.push(group);
	}
	let results = [literal("")];
	let cursor = 0;
	for (const group of groups) {
		const between = sliceWord(word, cursor, group.start);
		results = results.flatMap((result) => group.choices.map((choice) => joinWords(result, between, choice)));
		cursor = group.end;
	}
	const rest = sliceWord(word, cursor);
	return results.map((result) => joinWords(result, rest));
}

// The shell's `*` and `?` skip a leading dot, so only a glob whose fixed start is
// a dot can reach the file: `.e*` can, `*env` cannot.
function dotGlobHitsEnv(word: ShellWord, separators: string): boolean {
	let segment = word.text.length;
	while (segment > 0 && !separators.includes(word.text[segment - 1])) segment--;
	let glob = segment;
	while (glob < word.text.length && !(isUnquoted(word, glob) && GLOB_CHARS.has(word.text[glob]))) glob++;
	if (glob === word.text.length) return false;
	// An `=` before the glob ends a `NAME=` or `--opt=` prefix; one inside `[...]` belongs to the glob.
	const start = Math.max(segment, word.text.lastIndexOf("=", glob) + 1);
	const prefix = word.text.slice(start, glob).toLowerCase();
	return prefix.startsWith(".") && (".env".startsWith(prefix) || prefix.startsWith(".env."));
}

/** Checks a word as the shell would expand it: split at redirects, braces expanded, unquoted globs matched. */
function envWordDecision(word: ShellWord, policy: Policy, tool: string): Decision | undefined {
	// `cat .e*>&2` holds a file glob and a redirect in one word; each piece can name a file.
	const pieces: ShellWord[] = [];
	let start = 0;
	for (let i = 0; i <= word.text.length; i++) {
		if (i < word.text.length && !(isUnquoted(word, i) && "<>".includes(word.text[i]))) continue;
		if (i > start) pieces.push(sliceWord(word, start, i));
		start = i + 1;
	}
	const powershell = tool === "powershell";
	for (const piece of pieces) {
		const words = expandBraces(piece);
		if (!words) return deny("Brace expansion is too complex to check.", "unchecked");
		const hit = words.some(
			(w) => dotGlobHitsEnv(w, powershell ? "/\\" : "/") || mentionsBlockedEnvFile(w.text, policy, powershell ? ENV_RE : SH_ENV_RE),
		);
		if (hit) return deny(envReason(), "dotenv");
	}
	return undefined;
}

const FIND_PATTERN_FLAGS = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename"]);
const ENV_PROBES = [".env", ".env.local", ".env.production", "./a/.env"];

/** The pattern index after one `?`, `[...]`, escaped, or literal element matches `char`; -1 when it does not. */
function matchGlobElement(pattern: string, p: number, char: string): number {
	const element = pattern[p];
	if (element === "?") return p + 1;
	if (element === "\\" && p + 1 < pattern.length) return pattern[p + 1] === char ? p + 2 : -1;
	if (element === "[") {
		let i = p + 1;
		const negate = pattern[i] === "!" || pattern[i] === "^";
		if (negate) i++;
		const first = i;
		let hit = false;
		for (; i < pattern.length && (pattern[i] !== "]" || i === first); i++) {
			if (pattern[i + 1] === "-" && pattern[i + 2] !== undefined && pattern[i + 2] !== "]") {
				if (pattern[i] <= char && char <= pattern[i + 2]) hit = true;
				i += 2;
			} else if (pattern[i] === char) hit = true;
		}
		if (i < pattern.length) return hit !== negate ? i + 1 : -1;
	}
	return element === char ? p + 1 : -1;
}

// Iterative wildcard match in O(pattern x text): a regex here backtracks for
// seconds on a run of `*`, and the Claude hook allows the call when it times out.
function globMatch(pattern: string, text: string): boolean {
	let p = 0;
	let t = 0;
	let star = -1;
	let mark = 0;
	while (t < text.length) {
		if (pattern[p] === "*") {
			star = p++;
			mark = t;
			continue;
		}
		const next = p < pattern.length ? matchGlobElement(pattern, p, text[t]) : -1;
		if (next !== -1) {
			p = next;
			t++;
		} else if (star !== -1) {
			p = star + 1;
			t = ++mark;
		} else return false;
	}
	while (pattern[p] === "*") p++;
	return p === pattern.length;
}

// find globs match dotfiles, unlike the shell, so `-name '*env'` reaches the file.
function findHitsEnvFile(words: string[]): boolean {
	const start = words.findIndex((word) => baseName(word) === "find");
	if (start === -1) return false;
	return words.some((word, i) => {
		const pattern = words[i + 1];
		if (i <= start || !FIND_PATTERN_FLAGS.has(word) || pattern === undefined) return false;
		return ENV_PROBES.some((probe) => globMatch(pattern.toLowerCase(), probe));
	});
}

const WRAPPERS = new Set(["sudo", "nohup", "nice", "time", "exec", "xargs", "timeout", "env", "command"]);
const VARIABLE_LISTERS = new Set(["export", "declare", "typeset"]);
const ENV_OPTIONS_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir"]);
const COMPOSE_OPTIONS_WITH_VALUE = new Set([
	"-f",
	"--file",
	"-p",
	"--project-name",
	"--profile",
	"--env-file",
	"--project-directory",
	"--ansi",
	"--progress",
	"--parallel",
]);
const COMPOSE_CONFIG_SAFE_FLAGS = new Set(["--services", "--volumes", "--profiles", "--images", "--networks", "--hash", "-q", "--quiet"]);
const DOCKER_OPTIONS_WITH_VALUE = new Set(["-c", "--context", "-H", "--host", "-l", "--log-level", "--config", "--tlscacert", "--tlscert", "--tlskey"]);
// Literal text and `{{.Field.Path}}` or `{{json .Field.Path}}` actions only: `$`, a bare `.`,
// and template functions can print the whole object, environment included.
const SAFE_INSPECT_FORMAT_RE = /^(?:[^{}]|\{\{\s*(?:json\s+)?(?:\.[A-Za-z_]\w*)+\s*\}\})*$/;
const POWERSHELL_ENV_DRIVE_RE = /^env:[\\/]?\*?$/i;
// Reserved words open a compound command; the command itself comes after them.
const RESERVED_WORDS = new Set(["{", "}", "!", "if", "then", "elif", "else", "fi", "do", "done", "while", "until"]);
// Values that filter by file name: `\.env` there names the file, so the backslash stays a boundary.
const NAME_FILTER_FLAGS = new Set(["-regex", "-iregex", "-g", "--glob", "--iglob", "--include"]);

const isAssignment = (word: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);

function nameFilterHitsEnvFile(words: string[], policy: Policy): boolean {
	return words.some((word, i) => {
		const equals = word.indexOf("=");
		const value = NAME_FILTER_FLAGS.has(word)
			? words[i + 1]
			: equals > 0 && NAME_FILTER_FLAGS.has(word.slice(0, equals))
				? word.slice(equals + 1)
				: undefined;
		return value !== undefined && mentionsBlockedEnvFile(value, policy);
	});
}

// Any path from /proc to an environ file, such as /proc/self/task/1/environ. indexOf keeps it linear.
function readsProcEnviron(word: string): boolean {
	const lower = word.toLowerCase();
	const proc = lower.indexOf("/proc/");
	return proc !== -1 && lower.indexOf("/environ", proc) !== -1;
}

// Every word after a wrapper counts: option values cannot be told apart from
// the command without a flag table per tool, and those tables drift.
function commandStarts(words: string[]): number[] {
	let start = words.findIndex((word) => !isAssignment(word) && !RESERVED_WORDS.has(word));
	// `function NAME { body; }`: the body's first command follows the name and the brace.
	if (words[start] === "function") {
		start += 2;
		while (start < words.length && RESERVED_WORDS.has(words[start])) start++;
		if (start >= words.length) return [];
	}
	if (start === -1) return [];
	const name = baseName(words[start]);
	const later = (match: (word: string) => boolean) => words.some((word, i) => i > start && match(word));
	const wraps =
		(WRAPPERS.has(name) && !(name === "command" && /^-[vV]$/.test(words[start + 1] ?? ""))) ||
		((name === "docker" || name === "docker-compose") && later((word) => word === "exec" || word === "run")) ||
		(name === "kubectl" && later((word) => word === "exec"));
	return wraps ? words.map((_, i) => i).slice(start) : [start];
}

/**
 * Per-command lookups for the dump checks, each indexed by the word to start from and
 * built in one backward pass. Every word after a wrapper is a command start, so scanning
 * forward from each start is quadratic on a run of dash words such as `sudo -/env … x`
 * (`baseName("-/env")` is `env`, and it starts with `-`, so a forward scan does not stop).
 */
interface DumpScan {
	/** The last word that does not start with `-`; -1 when every word does. */
	lastNonFlag: number;
	/** `env` arguments from here hold only options and `NAME=value` words. */
	envOnly: boolean[];
	/** A safe `docker compose config` flag sits in the run of options from here. */
	safeCompose: boolean[];
	/** The first word after docker or compose options from here. */
	dockerSkip: number[];
	composeSkip: number[];
}

function scanForDumps(words: string[]): DumpScan {
	const n = words.length;
	const isOption = (j: number): boolean => j < n && words[j].startsWith("-");
	const skipOptions = (withValue: Set<string>): number[] => {
		const next = Array.from({ length: n + 2 }, (_, j) => j);
		for (let j = n - 1; j >= 0; j--) if (isOption(j)) next[j] = next[j + (withValue.has(words[j]) ? 2 : 1)];
		return next;
	};
	let lastNonFlag = n - 1;
	while (lastNonFlag >= 0 && isOption(lastNonFlag)) lastNonFlag--;
	const envOnly = new Array<boolean>(n + 2).fill(true);
	const safeCompose = new Array<boolean>(n + 1).fill(false);
	for (let j = n - 1; j >= 0; j--) {
		const word = words[j];
		envOnly[j] = ENV_OPTIONS_WITH_VALUE.has(word) ? envOnly[j + 2] : (word.startsWith("-") || isAssignment(word)) && envOnly[j + 1];
		if (!word.startsWith("-")) continue;
		safeCompose[j] = COMPOSE_CONFIG_SAFE_FLAGS.has(word.split("=")[0]) || safeCompose[j + 1];
	}
	return {
		lastNonFlag,
		envOnly,
		safeCompose,
		dockerSkip: skipOptions(DOCKER_OPTIONS_WITH_VALUE),
		composeSkip: skipOptions(COMPOSE_OPTIONS_WITH_VALUE),
	};
}

function composeDump(words: string[], from: number, scan: DumpScan): string | undefined {
	const i = scan.composeSkip[from];
	const subcommand = words[i];
	if (subcommand !== "config" && subcommand !== "convert") return undefined;
	return scan.safeCompose[i + 1] ? undefined : `docker compose ${subcommand}`;
}

/** The management words before `inspect` whose objects carry env, driver options or config payloads. */
const INSPECT_OBJECT_WORDS = new Set(["container", "image", "volume", "service", "config", "plugin"]);

function dockerDump(words: string[], from: number, scan: DumpScan): string | undefined {
	const i = scan.dockerSkip[from];
	if (words[i] === "compose") return composeDump(words, i + 1, scan);
	const inspect = INSPECT_OBJECT_WORDS.has(words[i]) ? i + 1 : i;
	if (words[inspect] !== "inspect") return undefined;
	// Every format flag is judged, wherever it stands; none at all prints the whole object.
	const formats = inspectFormats(words, inspect);
	if (formats === undefined || formats.length === 0) return "docker inspect";
	for (const format of formats) {
		if (!SAFE_INSPECT_FORMAT_RE.test(format)) return "docker inspect";
		const risk = inspectFormatRisk(format);
		if (risk !== undefined) return risk === "" ? "docker inspect" : `docker inspect ${risk}`;
	}
	return undefined;
}

/** Every -f/--format value among the words after the inspect word; undefined when a short cluster hides one. */
function inspectFormats(words: string[], inspect: number): string[] | undefined {
	const formats: string[] = [];
	for (let j = inspect + 1; j < words.length; j++) {
		const word = words[j];
		// `--` ends docker's options: every word after it is an object name, not a flag.
		if (word === "--") break;
		if (word === "-f" || word === "--format") {
			formats.push(words[j + 1] ?? "");
			j++;
			continue;
		}
		if (word.startsWith("--format=")) {
			formats.push(word.slice("--format=".length));
			continue;
		}
		// pflag reads -sf X and -sfX as -s plus -f X, so the cluster's tail (or the next word) is the format.
		if (/^-s*f/.test(word)) {
			const rest = word.replace(/^-s*f/, "");
			formats.push(rest || (words[j + 1] ?? ""));
			if (!rest) j++;
			continue;
		}
		// Any other short cluster holding an f makes the format unreadable: fail closed.
		if (/^-[^-]/.test(word) && word.includes("f")) return undefined;
		if (/^-f./.test(word)) formats.push(word.slice(2));
	}
	return formats;
}

const INSPECT_TOP_LEVEL_SAFE = new Set(["Id", "Name", "Image", "Created", "Path", "RestartCount", "Driver", "Platform", "Mountpoint"]);
const INSPECT_CONFIG_SAFE = new Set(["Image", "Hostname", "User", "WorkingDir"]);

/** The leaking field of one dotted inspect path, or undefined when the path is safe. */
function inspectPathRisk(path: string[]): string | undefined {
	const field = `.${path.join(".")}`;
	// Env and LogConfig hold the environment and log tokens; Spec, Options, LogDriver and Log hold
	// service/config/secret specs, volume and network driver options (CIFS passwords) and health-check output.
	for (const segment of path) if (/^(env|logconfig|spec|options|logdriver|log)$/i.test(segment)) return field;
	// Config and ContainerConfig hold the environment; only these four fields stay safe.
	if (/^(config|containerconfig)$/i.test(path[0]) && !INSPECT_CONFIG_SAFE.has(path[1] ?? "")) return field;
	if (path.length === 1 && !INSPECT_TOP_LEVEL_SAFE.has(path[0])) return field;
	return undefined;
}

/** The first leaking field of a format, "" when it names no field at all, undefined when safe. */
function inspectFormatRisk(format: string): string | undefined {
	const paths = [...format.matchAll(/\{\{\s*(?:json\s+)?\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\}\}/g)].map((m) => m[1].split("."));
	if (paths.length === 0) return "";
	for (const path of paths) {
		const risk = inspectPathRisk(path);
		if (risk !== undefined) return risk;
	}
	return undefined;
}

function dumpAt(words: string[], start: number, scan: DumpScan): string | undefined {
	const name = baseName(words[start]);
	const from = start + 1;
	const onlyFlags = scan.lastNonFlag < from;
	if (name === "printenv" && onlyFlags) return "printenv";
	if (name === "env" && scan.envOnly[from]) return "env";
	if (VARIABLE_LISTERS.has(name) && onlyFlags) return name;
	if (name === "set" && from === words.length) return "set";
	if (name === "docker") return dockerDump(words, from, scan);
	if (name === "docker-compose") return composeDump(words, from, scan);
	return undefined;
}

/** The dump command when this simple command prints all environment variables. */
function dumpsEnvironment(words: string[], tool: string): string | undefined {
	if (words.some((word) => /debug:dotenv/i.test(word))) return "debug:dotenv";
	if (words.some(readsProcEnviron)) return "/proc/…/environ";
	if (tool === "powershell" && words.some((word) => POWERSHELL_ENV_DRIVE_RE.test(word))) return "env:";
	const scan = scanForDumps(words);
	for (const start of commandStarts(words)) {
		const dump = dumpAt(words, start, scan);
		if (dump) return dump;
	}
	return undefined;
}

export const NOTHING_RAN = "No part of the command ran.";
export const SEGMENT_TEXT_LIMIT = 120;
export const WRITE_TOOL_HINT = "To store text, use the write tool.";
const INSPECT_FORMAT_HINT = "Use --format with named fields such as {{.State.Status}} or {{.HostConfig.RestartPolicy.Name}}.";

/** True when a quoted heredoc started by cat or tee, with no pipe into another program, holds a docker inspect dump. */
function heredocStoresDump(command: string): boolean {
	const lines = command.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.includes("|")) continue;
		const head = baseName(line.trim().split(/\s+/)[0] ?? "");
		if (head !== "cat" && head !== "tee") continue;
		const tag = /<<-?\s*(["'])([A-Za-z_]\w*)\1/.exec(line)?.[2];
		if (tag === undefined) continue;
		// One pass per body: an unclosed heredoc ends the scan, a closed one resumes after its tag.
		let j = i + 1;
		while (j < lines.length && lines[j].trim() !== tag) j++;
		if (j >= lines.length) return false;
		if (/docker\s+inspect/.test(lines.slice(i + 1, j).join(" "))) return true;
		i = j;
	}
	return false;
}

function dumpReason(dump: string, command: string): string {
	let reason: string;
	if (dump === "docker inspect")
		reason = `'docker inspect' without a --format that names fields prints the whole object, environment included. ${INSPECT_FORMAT_HINT}`;
	else if (dump.startsWith("docker inspect "))
		reason = `'docker inspect' field ${dump.slice("docker inspect ".length)} can print the environment or other secrets. ${INSPECT_FORMAT_HINT}`;
	else reason = `'${dump}' prints all environment variables, which can hold secrets. Read only the variable you need by name.`;
	// A heredoc that only stores text should have used the write tool, not a dump command.
	if (dump.startsWith("docker inspect") && heredocStoresDump(command)) reason += ` ${WRITE_TOOL_HINT}`;
	return reason;
}

/** Names the refused segment by position and count; a secret-shaped segment is named by its number only. */
function segmentReason(reason: string, index: number, count: number, words: string[], policy: Policy): string {
	const text = words.join(" ");
	const scan = scanText(text, policy);
	const hides = scan.blocked.length > 0 || scan.warned.length > 0;
	const shown = hides ? "" : text.length > SEGMENT_TEXT_LIMIT ? `${text.slice(0, SEGMENT_TEXT_LIMIT)}…` : text;
	const head = `${reason} Refused segment ${index + 1} of ${count}`;
	return shown ? `${head}: ${shown}. ${NOTHING_RAN}` : `${head}. ${NOTHING_RAN}`;
}

/** Whole-command checks that run before any segment is judged. */
function commandPrelude(commands: string[][], depth: number, skip: SkipKinds): Decision | undefined {
	if (commands.some((words) => words.some((word) => /^GIT_CONFIG_GLOBAL\+?=/.test(word)))) {
		const d = denyUnlessSkipped("Hiding the global git config skips the security git hook. To search for it, drop the '='.", "git", skip);
		if (d) return d;
	}
	const programEnv = commands.flat().find((word) => GIT_PROGRAM_ENV_RE.test(word));
	if (programEnv !== undefined) {
		const d = denyUnlessSkipped(
			`${programEnv.slice(0, programEnv.indexOf("=")).replace(/\+$/, "")} makes git run a program or read config the guard cannot check. Drop it, or ask the user to run the command. GIT_EDITOR, GIT_SEQUENCE_EDITOR and GIT_PAGER stay allowed (GIT_EDITOR=true git rebase --continue). To search for the name, drop the '='. ${GIT_RULE_HOME}`,
			"git",
			skip,
		);
		if (d) return d;
	}
	const bareProgramEnv = bareProgramEnvReason(commands);
	if (bareProgramEnv !== undefined) {
		const d = denyUnlessSkipped(bareProgramEnv, "git", skip);
		if (d) return d;
	}
	if (hidesHome(commands) && invokesGit(commands, depth)) {
		const d = denyUnlessSkipped("Hiding HOME hides ~/.gitconfig and skips the security git hook.", "git", skip);
		if (d) return d;
	}
	return undefined;
}

function evaluateSegment(
	segmentWords: ShellWord[],
	command: string,
	call: ToolCall,
	policy: Policy,
	tool: string,
	depth: number,
	skip: SkipKinds,
	checkout: PushCheckout,
): Decision {
	const words = segmentWords.map((w) => w.text);
	// A bare git word in PowerShell may take its arguments from a grouping expression
	// (`git ('-c','core.sshCommand=x') fetch origin`): the splitter ends the command at `(`.
	if (tool === "powershell" && words.length === 1 && baseName(words[0]) === "git") {
		const d = denyUnlessSkipped(
			`A bare git word in PowerShell may take its options and subcommand from a grouping expression like ('-c','core.sshCommand=x'). Write the options and the subcommand plainly. ${SPLITTER_RULE_HOME}`,
			"unchecked",
			skip,
		);
		if (d) return d;
	}
	for (const word of segmentWords) {
		const decision = envWordDecision(word, policy, tool);
		if (decision && decision.decision === "deny" && !isSkipped(skip, decision.kind)) return decision;
	}
	if (findHitsEnvFile(words) || nameFilterHitsEnvFile(words, policy)) {
		const d = denyUnlessSkipped(envReason(), "dotenv", skip);
		if (d) return d;
	}
	const dump = dumpsEnvironment(words, tool);
	if (dump) {
		const d = denyUnlessSkipped(dumpReason(dump, command), "env-dump", skip);
		if (d) return d;
	}
	const inner = shellDashC(words);
	if (inner !== undefined) {
		const decision = evaluateShellCommand(inner, call, policy, depth + 1, skip, checkout);
		if (decision.decision === "deny" && !isSkipped(skip, decision.kind)) return decision;
	}
	// The git rules read the quote mask too, so a quoted `<` is not mistaken for a redirect.
	const git = gitDecision(segmentWords, call, policy, skip, checkout);
	if (git.decision === "deny") return git;
	const rm = rmDecision(words, call, policy);
	if (rm.decision === "deny" && !isSkipped(skip, rm.kind)) return rm;
	return ALLOW;
}

function evaluateShellCommand(command: string, call: ToolCall, policy: Policy, depth = 0, skip: SkipKinds = undefined, outer: PushCheckout = {}): Decision {
	if (depth > MAX_SHELL_DEPTH) {
		const d = denyUnlessSkipped("Nested shell -c is too deep to check.", "unchecked", skip);
		if (d) return d;
	}
	if (command.length > policy.maxScanChars) {
		const d = denyUnlessSkipped("Command is too large to check.", "unchecked", skip);
		if (d) return d;
	}
	const tool = call.tool.toLowerCase();
	if (mentionsBlockedEnvFile(command, policy, tool === "bash" ? SH_ENV_RE : ENV_RE)) {
		const d = denyUnlessSkipped(envReason(), "dotenv", skip);
		if (d) return d;
	}
	if (credentialCommandRegex(call, policy).test(command)) {
		const d = denyUnlessSkipped("Command touches a credential path.", "credential-path", skip);
		if (d) return d;
	}
	for (const rule of commandRules(policy)) {
		// A rule may carry g or y; reset so a shared regex never resumes from an earlier match.
		rule.regex.lastIndex = 0;
		if (rule.regex.test(command)) {
			const d = denyUnlessSkipped(`Blocked: ${rule.name}.`, "command-rule", skip);
			if (d) return d;
		}
	}
	const split = splitShellWords(command, tool);
	// Input the splitter cannot read fails closed, and each reason names the fix.
	if (split.blockComment) {
		const d = denyUnlessSkipped(`A PowerShell block comment (<# ... #>) cannot be checked. Use # line comments. ${SPLITTER_RULE_HOME}`, "unchecked", skip);
		if (d) return d;
	}
	if (split.parenHashQuote) {
		const d = denyUnlessSkipped(
			`A # right after ) starts a comment in bash only after a subshell or a case pattern, and this line holds a quote. Move the comment to its own line. ${SPLITTER_RULE_HOME}`,
			"unchecked",
			skip,
		);
		if (d) return d;
	}
	// Backslashes and quotes are dropped first: \g\i\t, g''it and g"i"t all spell git.
	if (split.openQuote && MENTIONS_GIT_RE.test(command.slice(split.openQuote.at - 1).replace(/['"\\]/g, ""))) {
		const d = denyUnlessSkipped(
			`Unclosed ${split.openQuote.quote} quote at character ${split.openQuote.at}: the text after it mentions git and cannot be checked. Close the quote (an apostrophe inside a # comment is fine), or write the text to a file with the write tool. ${SPLITTER_RULE_HOME}`,
			"unchecked",
			skip,
		);
		if (d) return d;
	}
	const parsed = split.commands;
	const commands = parsed.map((words) => words.map((word) => word.text));
	const prelude = commandPrelude(commands, depth, skip);
	if (prelude) return prelude;
	// A nested shell starts where its caller stands; its own cd does not leak back out.
	const checkout: PushCheckout = { ...outer };
	for (const [index, words] of commands.entries()) {
		const decision = evaluateSegment(parsed[index], command, call, policy, tool, depth, skip, checkout);
		trackCheckout(parsed[index], checkout, call);
		if (decision.decision !== "deny") continue;
		// A skipped kind is not returned; the next segment is still checked.
		if (isSkipped(skip, decision.kind)) continue;
		// Only the outer command names a refused segment; a nested bash -c deny passes up.
		if (depth > 0 || commands.length < 2) return decision;
		return deny(segmentReason(decision.reason, index, commands.length, words, policy), decision.kind);
	}
	return ALLOW;
}

export interface ScanResult {
	blocked: string[];
	warned: string[];
	tooLarge: boolean;
}

const compiledCommandRules = new WeakMap<Policy, { name: string; regex: RegExp }[]>();

function commandRules(policy: Policy): { name: string; regex: RegExp }[] {
	let compiled = compiledCommandRules.get(policy);
	if (!compiled) {
		compiled = policy.commandRules.map((r) => ({ name: r.name, regex: new RegExp(r.source, r.flags) }));
		compiledCommandRules.set(policy, compiled);
	}
	return compiled;
}

const compiledPatterns = new WeakMap<Policy, { name: string; mode: string; regex: RegExp }[]>();

function secretPatterns(policy: Policy): { name: string; mode: string; regex: RegExp }[] {
	let compiled = compiledPatterns.get(policy);
	if (!compiled) {
		compiled = policy.secretPatterns.map((p) => ({ name: p.name, mode: p.mode, regex: new RegExp(p.source, p.flags) }));
		compiledPatterns.set(policy, compiled);
	}
	return compiled;
}

const loadedWordLists = new WeakMap<WordRunPattern, ReadonlySet<string>>();

/**
 * The rule's word list, read once. Throws when the file is missing or is not exactly
 * wordCount unique lower-case words, so every caller fails closed instead of scanning
 * with a partial list. Only a good list is cached, so a broken one fails every scan.
 */
function wordListOf(rule: WordRunPattern): ReadonlySet<string> {
	const cached = loadedWordLists.get(rule);
	if (cached) return cached;
	let text: string;
	try {
		text = fs.readFileSync(fileURLToPath(new URL(rule.wordListFile, import.meta.url)), "utf8");
	} catch (error) {
		throw new Error(`${rule.name} word list ${rule.wordListFile} is unreadable (${error instanceof Error ? error.message : String(error)})`);
	}
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const words = new Set(lines);
	if (lines.length !== rule.wordCount || words.size !== rule.wordCount || lines.some((word) => !/^[a-z]+$/.test(word))) {
		throw new Error(`${rule.name} word list ${rule.wordListFile} must hold ${rule.wordCount} unique lower-case words`);
	}
	loadedWordLists.set(rule, words);
	return words;
}

/** A token that only marks a list item: a bullet, or 1 to numberMarkerMaxDigits marker digits and one marker end. */
function isListMarker(token: string, rule: WordRunPattern): boolean {
	if (rule.bulletMarkers.includes(token)) return true;
	const last = token.length - 1;
	if (last < 1 || last > rule.numberMarkerMaxDigits || !rule.numberMarkerEnds.includes(token[last])) return false;
	for (let i = 0; i < last; i++) if (!rule.numberMarkerDigits.includes(token[i])) return false;
	return true;
}

/**
 * A token's word with leading opening quotes and trailing closing marks stripped, and which
 * side was stripped: an opening quote starts a fresh run, a closing mark ends the run after the word.
 */
function tokenWord(token: string, rule: WordRunPattern): { word: string; opens: boolean; closes: boolean } {
	let start = 0;
	while (start < token.length && rule.openingQuotes.includes(token[start])) start++;
	let end = token.length;
	while (end > start && rule.closingMarks.includes(token[end - 1])) end--;
	return { word: token.slice(start, end), opens: start > 0, closes: end < token.length };
}

/**
 * True when minRun list words in a row hold at least minDistinct distinct words. List markers
 * are skipped; a leading opening quote starts a fresh run; trailing closing marks end the run
 * after the word; any other character touching a word breaks the run. One pass over the tokens
 * with a window of minRun, so the cost is linear in the text; a regex over repeated word groups
 * would backtrack.
 */
function hasWordRun(text: string, rule: WordRunPattern): boolean {
	const words = wordListOf(rule);
	const window: string[] = [];
	const counts = new Map<string, number>();
	const clear = (): void => {
		window.length = 0;
		counts.clear();
	};
	const token = /\S+/g;
	for (let match = token.exec(text); match !== null; match = token.exec(text)) {
		const raw = match[0].toLowerCase();
		if (isListMarker(raw, rule)) continue;
		const { word, opens, closes } = tokenWord(raw, rule);
		if (opens) clear();
		if (!words.has(word)) {
			clear();
			continue;
		}
		window.push(word);
		counts.set(word, (counts.get(word) ?? 0) + 1);
		if (window.length > rule.minRun) {
			const dropped = window.shift() as string;
			const left = (counts.get(dropped) ?? 1) - 1;
			if (left === 0) counts.delete(dropped);
			else counts.set(dropped, left);
		}
		if (window.length === rule.minRun && counts.size >= rule.minDistinct) return true;
		if (closes) clear();
	}
	return false;
}

/**
 * Names the secret patterns found in the text; never returns the matched values.
 * The scope decides the mode of a rule that differs by scope; the default is the stricter prompt scope.
 */
export function scanText(text: string, policy: Policy, scope: ScanScope = "prompt"): ScanResult {
	if (text.length > policy.maxScanChars) return { blocked: [], warned: [], tooLarge: true };
	const result: ScanResult = { blocked: [], warned: [], tooLarge: false };
	for (const pattern of secretPatterns(policy)) {
		if (!pattern.regex.test(text)) continue;
		(pattern.mode === "block" ? result.blocked : result.warned).push(pattern.name);
	}
	const seed = policy.seedPhrase;
	if (hasWordRun(text, seed)) (seed.modes[scope] === "block" ? result.blocked : result.warned).push(seed.name);
	return result;
}

export function isScanBlocked(scan: ScanResult): boolean {
	return scan.tooLarge || scan.blocked.length > 0;
}

export function scanBlockMessage(scan: ScanResult, policy: Policy): string {
	if (scan.tooLarge) return "Blocked: the text is too large to scan for secrets. Split it up.";
	return `Blocked: possible secret (${scan.blocked.join(", ")}). ${policy.rotateSentence}`;
}

export function scanWarnMessage(scan: ScanResult): string {
	return `Warning: possible secret (${scan.warned.join(", ")}). Check it is not a real key.`;
}

/** Throws when the policy cannot work: a regex that does not compile, or a known-bad call it allows. */
export function checkPolicy(policy: Policy): void {
	for (const entry of [...policy.secretPatterns, ...policy.commandRules]) new RegExp(entry.source, entry.flags);
	new RegExp(policy.rmFlag);
	new RegExp(policy.rmDangerousTarget);
	const probe = evaluateToolCall({ tool: "read", input: { path: ".env" }, cwd: "/", home: "/nonexistent" }, policy);
	if (probe.decision !== "deny") throw new Error("policy check failed: reading .env is not denied");
	const programProbe = evaluateToolCall(
		{ tool: "bash", input: { command: "git -c core.sshCommand=x fetch origin" }, cwd: "/", home: "/nonexistent" },
		policy,
	);
	if (programProbe.decision !== "deny") throw new Error("policy check failed: a git -c option that runs a program is not denied");
	for (const command of ["git stash pop", "git stash apply", "git stash drop", "git stash clear", "git stash pop 2>&1", "git stash pop # note"]) {
		const stashProbe = evaluateToolCall({ tool: "bash", input: { command }, cwd: "/", home: "/nonexistent" }, policy);
		if (stashProbe.decision !== "deny")
			throw new Error(`policy check failed: bare git stash pop is not denied, nor a bare stash verb like it (${command})`);
	}
	for (const command of [
		"# it's\ngit push --force origin main",
		"git push \\\n--force origin feature/x",
		"sudo -u git git push --force origin main",
		"(true)#'\ngit push --force origin main #'",
		"true\r#;git push --force origin main",
		"echo $(true)\\\n#'\n' ; git push --force origin main #'",
	]) {
		const shapeProbe = evaluateToolCall({ tool: "bash", input: { command }, cwd: "/", home: "/nonexistent" }, policy);
		if (shapeProbe.decision !== "deny") throw new Error("policy check failed: a comment, a line continuation or a second git word hides a force push");
	}
	// Loads the word list, so sync refuses to ship a policy whose list is missing or wrong.
	wordListOf(policy.seedPhrase);
}

export function evaluateToolCall(original: ToolCall, policy: Policy, options?: { skipKinds?: ReadonlySet<DenyKind> }): Decision {
	const skip = options?.skipKinds;
	const tool = canonicalToolName(original.tool);
	// The shell checks read call.tool (bash or powershell rules), so they get the canonical name too.
	const call = tool === original.tool ? original : { ...original, tool };
	if (SHELL_TOOLS.has(tool)) {
		const command = call.input.command;
		// A shell call whose command cannot be read is not checked, so it fails closed.
		if (typeof command !== "string") return denyUnlessSkipped("Shell call without a command string.", "unchecked", skip) ?? ALLOW;
		return evaluateShellCommand(command, call, policy, 0, skip);
	}

	for (const key of PATH_KEYS) {
		const value = call.input[key];
		if (typeof value !== "string" || !value) continue;
		const decision = evaluatePathInput(value, call, policy);
		if (decision.decision === "deny" && !isSkipped(skip, decision.kind)) return decision;
	}
	for (const key of GLOB_KEYS[tool] ?? []) {
		const value = call.input[key];
		if (typeof value === "string" && mentionsBlockedEnvFile(value, policy)) {
			const d = denyUnlessSkipped(envReason(), "dotenv", skip);
			if (d) return d;
		}
	}
	return ALLOW;
}
