// Pure evaluator for policy.ts. No PI, no filesystem, erasable TypeScript only,
// so plain `node` can run it from the Claude hook and the git hook.
import path from "node:path";
import type { Policy } from "./policy.ts";

export interface ToolCall {
	tool: string;
	input: Record<string, unknown>;
	cwd: string;
	home: string;
	getCurrentBranch?: () => string | undefined;
}

export type Decision = { decision: "allow" } | { decision: "deny"; reason: string };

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
const deny = (reason: string): Decision => ({ decision: "deny", reason });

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
	if (mentionsBlockedEnvFile(value, policy)) return deny(envReason());
	const credential = credentialPathReason(value, call, policy);
	return credential ? deny(credential) : ALLOW;
}

/**
 * A word with quotes removed. `unquoted[i]` is "1" when the shell would expand
 * `text[i]` as a glob or brace, else "0". A string, not an array: brace
 * expansion copies words, and string slices and joins stay cheap.
 */
export interface ShellWord {
	text: string;
	unquoted: string;
}

const isUnquoted = (word: ShellWord, i: number): boolean => word.unquoted[i] === "1";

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
	let word: ShellWord = { text: "", unquoted: "" };
	let inWord = false;
	let quote: "'" | '"' | undefined;
	let quoteAt = 0;
	let blockComment = false;
	const add = (char: string, unquoted: boolean) => {
		word.text += char;
		word.unquoted += unquoted ? "1" : "0";
		inWord = true;
	};
	const endWord = () => {
		if (inWord) words.push(word);
		word = { text: "", unquoted: "" };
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
				if (continuation !== -1) i = continuation, dropped = true;
				else if (escape === "`" || /[$`"\\\n]/.test(command[i + 1] ?? "")) add(command[++i] ?? "", false);
				else add(char, false);
			} else add(char, false);
		} else if (char === "'" || char === '"') {
			quote = char;
			quoteAt = i;
			inWord = true;
		} else if (char === escape && i + 1 < command.length) {
			const continuation = continuationEnd(command, i, tool);
			if (continuation !== -1) i = continuation, dropped = true; // the word is not ended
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
	subcommand: string;
	args: string[];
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
	return { invocations: starts.flatMap((start) => parseGit(words, start) ?? []), tooMany: false };
}

function parseGit(words: string[], start: number): GitInvocation | undefined {
	let i = start + 1;
	while (i < words.length && words[i].startsWith("-")) {
		const option = words[i];
		i += GIT_OPTIONS_WITH_VALUE.has(option) ? 2 : 1;
	}
	if (i >= words.length) return undefined;
	return { subcommand: words[i], args: words.slice(i + 1) };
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
const STASH_RULE_HOME = "Rule: security guard in .pi/security/guard-core.ts (no setting; see docs/reference/gates-and-guards.md).";

// `2>&1` reaches the guard as the word `2>`, `> file` as `>` then `file`, `ref>file` as one word.
// Only an unquoted `<` or `>` redirects: a quoted one is text (`--author="A <a@b.c>"`), and dropping
// it would hide `-n` from the commit rule or `push` from the push rule. A number before the operator
// is the file descriptor; an operator that ends the word takes the next word as its target.
function withoutRedirects(words: ShellWord[]): string[] {
	const kept: string[] = [];
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		let operator = -1;
		for (let j = 0; j < word.text.length && operator === -1; j++) {
			if (isUnquoted(word, j) && "<>".includes(word.text[j])) operator = j;
		}
		if (operator === -1) {
			kept.push(word.text);
			continue;
		}
		const argument = word.text.slice(0, operator);
		if (argument !== "" && !/^\d+$/.test(argument)) kept.push(argument);
		const last = word.text.length - 1;
		if (isUnquoted(word, last) && "<>".includes(word.text[last])) i++;
	}
	return kept;
}

function stashDecision(args: string[]): Decision {
	if (args.length === 0) return ALLOW;
	const [verb, ...rest] = args;
	if (verb === "clear")
		return deny(`git stash clear drops every stash. Run git stash list and delete one by ref: git stash drop stash@{N} with the N that list shows. ${STASH_RULE_HOME}`);
	// A verb or ref built at run time can expand to a bare verb, or to nothing, which is the bare form again.
	if (/[$`]/.test(verb))
		return deny(`The git stash verb is built at run time, so it may expand to pop, apply or drop. Type the verb, run git stash list, and name the stash: git stash pop stash@{N}. ${STASH_RULE_HOME}`);
	if (!STASH_REF_VERBS.has(verb)) return ALLOW;
	let ref: string | undefined;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (STASH_OPTIONS_WITH_VALUE.has(arg)) i++;
		else if (STASH_FLAGS.has(arg) || arg.startsWith("--conflict=")) continue;
		else if (arg.startsWith("-"))
			return deny(
				`Unknown option '${arg}' on git stash ${verb}: it may take the next word as its value, which then only looks like a stash ref. Drop it or spell it out, run git stash list, then name the ref: git stash ${verb} stash@{N}. ${STASH_RULE_HOME}`,
			);
		else if (arg !== "") {
			ref = arg;
			break;
		}
	}
	if (ref === undefined)
		return deny(
			`Bare 'git stash ${verb}' takes the newest stash (stash@{0}), which may be the user's own work. Run git stash list, then ${verb} the ref you created: git stash ${verb} stash@{N} with the N that list shows. ${STASH_RULE_HOME}`,
		);
	if (/[$`]/.test(ref))
		return deny(`The git stash ${verb} ref is built at run time and may expand to nothing, which is the bare form. Run git stash list, then type the ref: git stash ${verb} stash@{N}. ${STASH_RULE_HOME}`);
	// Git looks a bare name up in .git/<name> first, so `stash` and `refs/stash` are the whole stack: pop takes stash@{0} from it.
	if (/^(refs\/)?stash$/.test(ref))
		return deny(`'${ref}' is the whole stash stack, not one stash: git takes stash@{0} from it. Run git stash list and give the number: git stash ${verb} stash@{N}. ${STASH_RULE_HOME}`);
	// Anything else may be a word the shell keeps from git (a comment, find's `\;`), which hides the bare verb.
	if (!STASH_REF.test(ref))
		return deny(
			`'${ref}' is not a stash ref: only stash@{N} or a commit id names one stash. Run git stash list and use the number it shows: git stash ${verb} stash@{N}. ${STASH_RULE_HOME}`,
		);
	return ALLOW;
}

function pushDecision(args: string[], call: ToolCall, policy: Policy): Decision {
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
	const current = (): string | undefined => call.getCurrentBranch?.();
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

function gitDecision(words: ShellWord[], call: ToolCall, policy: Policy): Decision {
	const texts = words.map((word) => word.text);
	const setsHooksEnv = texts.some((word) => /^GIT_CONFIG_/.test(word) && HOOKS_PATH_RE.test(word));
	// A redirect before the verb (`git 2>/dev/null stash pop`) would otherwise be read as the subcommand.
	const { invocations, tooMany } = findGits(withoutRedirects(words));
	if (tooMany)
		return deny(
			`This command names git more than ${MAX_GIT_WORDS} times, and the guard checks at most ${MAX_GIT_WORDS}. Split it into separate commands. ${SPLITTER_RULE_HOME}`,
		);
	if (invocations.length === 0) return setsHooksEnv ? deny("Overriding core.hooksPath skips the security git hook.") : ALLOW;

	if (texts.includes("--no-verify")) return deny("--no-verify skips git hooks and is blocked. Remove it and fix what the hook reports.");
	if (texts.some((word) => HOOKS_PATH_RE.test(word))) {
		// The read-only exception holds when every config invocation only reads.
		const configs = invocations.filter((git) => git.subcommand === "config");
		const readOnly =
			configs.length > 0 &&
			configs.every((git) => git.args.some((arg) => CONFIG_READ_FLAGS.has(arg)) && !git.args.some((arg) => CONFIG_WRITE_FLAGS.has(arg)));
		if (!readOnly || setsHooksEnv) return deny("Changing core.hooksPath skips the security git hook.");
	}
	// Every invocation is checked: an allowed push must not hide a later `git commit -n`.
	for (const git of invocations) {
		let verdict: Decision = ALLOW;
		if (git.subcommand === "commit" && commitSkipsHooks(git.args))
			verdict = deny("git commit -n skips git hooks and is blocked. Remove -n and fix what the hook reports.");
		else if (git.subcommand === "config" && changesHookConfig(git.args)) verdict = deny("Changing core or include settings can drop the security git hook.");
		else if (git.subcommand === "push") verdict = pushDecision(git.args, call, policy);
		else if (git.subcommand === "stash") verdict = stashDecision(git.args);
		if (verdict.decision === "deny") return verdict;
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

const MAX_SHELL_DEPTH = 3;
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);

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
});

const joinWords = (...parts: ShellWord[]): ShellWord => ({
	text: parts.reduce((text, part) => text + part.text, ""),
	unquoted: parts.reduce((unquoted, part) => unquoted + part.unquoted, ""),
});

const literal = (text: string): ShellWord => ({ text, unquoted: "0".repeat(text.length) });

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
		if (!words) return deny("Brace expansion is too complex to check.");
		const hit = words.some(
			(w) => dotGlobHitsEnv(w, powershell ? "/\\" : "/") || mentionsBlockedEnvFile(w.text, policy, powershell ? ENV_RE : SH_ENV_RE),
		);
		if (hit) return deny(envReason());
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
	/** The `docker inspect` format given in the run of options from here. */
	format: (string | undefined)[];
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
	const format = new Array<string | undefined>(n + 1).fill(undefined);
	const safeCompose = new Array<boolean>(n + 1).fill(false);
	for (let j = n - 1; j >= 0; j--) {
		const word = words[j];
		envOnly[j] = ENV_OPTIONS_WITH_VALUE.has(word) ? envOnly[j + 2] : (word.startsWith("-") || isAssignment(word)) && envOnly[j + 1];
		if (!word.startsWith("-")) continue;
		if (word === "-f" || word === "--format") format[j] = words[j + 1] ?? "";
		else if (word.startsWith("--format=")) format[j] = word.slice("--format=".length);
		else if (/^-f./.test(word)) format[j] = word.slice(2);
		else format[j] = format[j + 1];
		safeCompose[j] = COMPOSE_CONFIG_SAFE_FLAGS.has(word.split("=")[0]) || safeCompose[j + 1];
	}
	return {
		lastNonFlag,
		envOnly,
		format,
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

function dockerDump(words: string[], from: number, scan: DumpScan): string | undefined {
	const i = scan.dockerSkip[from];
	if (words[i] === "compose") return composeDump(words, i + 1, scan);
	const inspect = words[i] === "container" ? i + 1 : i;
	if (words[inspect] !== "inspect") return undefined;
	const format = scan.format[inspect + 1];
	const showsEnv = format === undefined || /config|env/i.test(format) || !SAFE_INSPECT_FORMAT_RE.test(format);
	return showsEnv ? "docker inspect" : undefined;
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

function evaluateShellCommand(command: string, call: ToolCall, policy: Policy, depth = 0): Decision {
	if (depth > MAX_SHELL_DEPTH) return deny("Nested shell -c is too deep to check.");
	if (command.length > policy.maxScanChars) return deny("Command is too large to check.");
	const tool = call.tool.toLowerCase();
	if (mentionsBlockedEnvFile(command, policy, tool === "bash" ? SH_ENV_RE : ENV_RE)) return deny(envReason());
	if (credentialCommandRegex(call, policy).test(command)) return deny("Command touches a credential path.");
	for (const rule of commandRules(policy)) {
		// A rule may carry g or y; reset so a shared regex never resumes from an earlier match.
		rule.regex.lastIndex = 0;
		if (rule.regex.test(command)) return deny(`Blocked: ${rule.name}.`);
	}
	const split = splitShellWords(command, tool);
	// Input the splitter cannot read fails closed, and each reason names the fix.
	if (split.blockComment) return deny(`A PowerShell block comment (<# ... #>) cannot be checked. Use # line comments. ${SPLITTER_RULE_HOME}`);
	if (split.parenHashQuote)
		return deny(
			`A # right after ) starts a comment in bash only after a subshell or a case pattern, and this line holds a quote. Move the comment to its own line. ${SPLITTER_RULE_HOME}`,
		);
	// Backslashes and quotes are dropped first: \g\i\t, g''it and g"i"t all spell git.
	if (split.openQuote && MENTIONS_GIT_RE.test(command.slice(split.openQuote.at - 1).replace(/['"\\]/g, "")))
		return deny(
			`Unclosed ${split.openQuote.quote} quote at character ${split.openQuote.at}: the text after it mentions git and cannot be checked. Close the quote (an apostrophe inside a # comment is fine), or write the text to a file with the write tool. ${SPLITTER_RULE_HOME}`,
		);
	const parsed = split.commands;
	const commands = parsed.map((words) => words.map((word) => word.text));
	if (commands.some((words) => words.some((word) => /^GIT_CONFIG_GLOBAL=/.test(word))))
		return deny("Hiding the global git config skips the security git hook. To search for it, drop the '='.");
	if (hidesHome(commands) && invokesGit(commands, depth))
		return deny("Hiding HOME hides ~/.gitconfig and skips the security git hook.");
	for (const [index, words] of commands.entries()) {
		for (const word of parsed[index]) {
			const decision = envWordDecision(word, policy, tool);
			if (decision) return decision;
		}
		if (findHitsEnvFile(words) || nameFilterHitsEnvFile(words, policy)) return deny(envReason());
		const dump = dumpsEnvironment(words, tool);
		if (dump)
			return deny(`'${dump}' prints all environment variables, which can hold secrets. Read only the variable you need by name.`);
		const inner = shellDashC(words);
		if (inner !== undefined) {
			const decision = evaluateShellCommand(inner, call, policy, depth + 1);
			if (decision.decision === "deny") return decision;
		}
		// The git rules read the quote mask too, so a quoted `<` is not mistaken for a redirect.
		const git = gitDecision(parsed[index], call, policy);
		if (git.decision === "deny") return git;
		const rm = rmDecision(words, call, policy);
		if (rm.decision === "deny") return rm;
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

/** Names the secret patterns found in the text; never returns the matched values. */
export function scanText(text: string, policy: Policy): ScanResult {
	if (text.length > policy.maxScanChars) return { blocked: [], warned: [], tooLarge: true };
	const result: ScanResult = { blocked: [], warned: [], tooLarge: false };
	for (const pattern of secretPatterns(policy)) {
		if (!pattern.regex.test(text)) continue;
		(pattern.mode === "block" ? result.blocked : result.warned).push(pattern.name);
	}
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
}

export function evaluateToolCall(original: ToolCall, policy: Policy): Decision {
	const tool = canonicalToolName(original.tool);
	// The shell checks read call.tool (bash or powershell rules), so they get the canonical name too.
	const call = tool === original.tool ? original : { ...original, tool };
	if (SHELL_TOOLS.has(tool)) {
		const command = call.input.command;
		// A shell call whose command cannot be read is not checked, so it fails closed.
		return typeof command === "string" ? evaluateShellCommand(command, call, policy) : deny("Shell call without a command string.");
	}

	for (const key of PATH_KEYS) {
		const value = call.input[key];
		if (typeof value !== "string" || !value) continue;
		const decision = evaluatePathInput(value, call, policy);
		if (decision.decision === "deny") return decision;
	}
	for (const key of GLOB_KEYS[tool] ?? []) {
		const value = call.input[key];
		if (typeof value === "string" && mentionsBlockedEnvFile(value, policy)) return deny(envReason());
	}
	return ALLOW;
}
