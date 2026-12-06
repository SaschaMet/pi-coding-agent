import path from "node:path";
import { HARD_CLASSES, SOFT_CLASSES, trustStorePaths } from "./mandate-file.ts";
import { protectedConfigEntry } from "./protected-config.ts";
import { splitShellWords, type ShellWord } from "../../security/guard-core.ts";
import { policy } from "../../security/policy.ts";

// The effect classifier: sorts one shell text into the mandate's effect classes.
// Pure on purpose — string and path math only, no fs, no process, no env — so the
// decision procedure can call it anywhere and tests can pin it without a machine.
// It is defence in depth, not the boundary: a misjudged command still runs inside
// the write fence. Anything it cannot see into is `opaque`, never silently clean.

/** Every effect class the mandate knows, hard and soft together. */
export type EffectClass = (typeof HARD_CLASSES)[number] | (typeof SOFT_CLASSES)[number];

/** One simple command after unwrapping: what runs, where, with which effects. */
export interface SegmentInfo {
	argv: string[];
	cwd: string | undefined;
	classes: EffectClass[];
	paths: string[];
}

/** The verdict for a whole command line. */
export interface Classified {
	classes: Set<EffectClass>;
	why: string[];
	segments: SegmentInfo[];
	networkCreds: boolean;
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);
const INTERPRETERS = new Set(["node", "perl", "ruby", "php", "deno", "bun", "osascript"]);
const AGENT_LAUNCH = new Set(["pi", "claude", "codex", "gemini", "opencode", "cmux", "tmux", "screen", "open"]);
const PRIVILEGE_ANY = new Set(["sudo", "su", "doas", "chown"]);
// Programs that hand their operands to a shell or another program; the inner
// command is invisible to the classifier.
const OPERAND_RUNNERS = new Set([
	"caffeinate", "arch", "script", "xcrun", "stdbuf", "setsid", "flock", "watch",
	"sandbox-exec", "taskpolicy", "gtimeout", "parallel", "at", "batch", "chroot",
	"shortcuts", "automator",
]);
const CONTAINERS = new Set(["docker", "podman", "nerdctl", "colima", "orb", "limactl"]);
const DELETE_TOOLS = new Set(["rm", "rmdir", "unlink", "shred", "truncate"]);
const TRASH_MOVERS = new Set(["mv", "cp", "ln"]);
const PACKAGE_TOOLS = new Set(["npx", "pnpm", "yarn", "make", "just", "cargo", "pytest", "vitest"]);
const UPLOAD_TOOLS = new Set(["scp", "sftp", "nc", "ncat", "socat"]);
const TRUST_COMMANDS = new Set(["crontab", "launchctl", "security"]);
// Wrappers whose only job is to run a command that follows them.
const WRAPPERS = new Set(["env", "timeout", "nice", "nohup", "time", "command", "exec"]);
// Compound-command keywords the splitter hands down as segment heads; the real
// command follows them, so they strip like wrappers.
const KEYWORD_STRIP = new Set(["if", "then", "elif", "else", "do", "while", "until", "!"]);
// Keywords that open a construct whose body the classifier cannot read into.
// The closers end one and run nothing alone; `[[` and `}` already fail the
// dirty-program check.
const KEYWORD_OPAQUE = new Set(["case", "select", "function", "coproc", "done", "fi", "esac", "in", "for"]);

// Git global options that take no value and change neither which repo nor
// which config git uses. An option that points git at the cwd as the git dir
// (--bare) or at agent-chosen config is not on this list: a folder the agent
// can write may hold a planted git dir whose config runs programs.
export const GIT_NO_VALUE_OPTIONS = new Set([
	"-p", "-P", "--paginate", "--no-pager", "--no-replace-objects", "--literal-pathspecs",
	"--no-literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs",
	"--no-optional-locks", "--no-advice", "--no-lazy-fetch",
]);
// Separate from guard-core.ts's same-named set: its walk skips option values for deny-matching, this walk decides which words are refspecs.
export const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source", "--shallow-file"]);
// Separate from guard-core.ts's copy; --repo is deliberately absent so the configured-remote check sees the destination repository (fix 12a).
const PUSH_OPTIONS_WITH_VALUE = new Set(["-o", "--push-option", "--receive-pack", "--exec"]);
const KNOWN_GIT = new Set([
	"status", "log", "diff", "add", "commit", "fetch", "pull", "push", "merge", "rebase", "branch",
	"checkout", "restore", "switch", "stash", "tag", "remote", "worktree", "clean", "reset", "reflog",
	"gc", "update-ref", "filter-branch", "filter-repo", "rm", "clone", "init", "ls-remote", "show", "rev-parse",
	"config", "bisect", "submodule", "difftool", "apply", "am", "archive", "bundle", "cherry",
	"cherry-pick", "describe", "format-patch", "grep", "notes", "revert", "shortlog", "sparse-checkout",
	"stage", "var", "verify-commit", "verify-tag", "whatchanged", "help", "maintenance", "for-each-ref",
	"fsck", "hash-object", "ls-files", "ls-tree", "merge-base", "name-rev", "pack-objects", "prune",
	"prune-packed", "read-tree", "replace", "send-email", "show-branch", "show-index", "show-ref",
	"symbolic-ref", "unpack-objects", "update-index", "update-server-info", "upload-archive",
	"upload-pack", "verify-pack", "annotate", "blame", "count-objects", "instaweb", "merge-file",
	"merge-index", "merge-tree", "stripspace", "bugreport", "diagnose", "get-tar-commit-id", "rerere",
	"scalar",
]);

// Default-deny inside git: only these subcommands may run, and only with the
// options listed below. Every other subcommand is opaque — git resolves an
// unlisted subcommand to an alias or a built-in that can run a program, and the
// option surface of the dangerous ones (rebase, difftool, mergetool, bisect,
// filter-branch, submodule, config, am, apply, archive, grep, daemon, instaweb,
// clean, credential, send-email, request-pull, gc, maintenance, …) cannot be
// bounded here. The class rules below still run on top, so a denied subcommand
// keeps the class it had and only ever asks more.
const GIT_SUBCOMMAND_ALLOW = new Set([
	"status", "log", "diff", "show", "rev-parse", "branch", "switch", "checkout", "fetch",
	"pull", "push", "merge", "add", "commit", "restore", "stash", "tag", "remote", "worktree",
	"ls-files", "merge-base",
]);

// The subcommands whose first operand names a repository git would open.
const REMOTE_SUBCOMMANDS = new Set(["fetch", "pull", "push", "ls-remote"]);

// Per allowed subcommand, the options daily work needs in their exact spelling.
// Every entry sits in exactly one of three lists, because git does not read a
// value the same way from every option and the walk must not swallow a word git
// would read as an option of its own:
//   `flags`    take no value at all, so the word after them is read on.
//   `values`   take a separate value: `--opt value`, `--opt=value`, `-ovalue`.
//   `attached` take their value only glued to them (`--opt=value`) or none at
//     all; git refuses a separate word, so the word after them is read on.
// Any other `-` word is opaque, which kills abbreviations
// (`--upl`), attached short values (`-xCMD`) and unknown options structurally.
// Options that can run or name a program are simply not listed: `--upload-pack`,
// `--receive-pack`, `--exec`, `-x`, `--extcmd`, `-c`, `--config`, `--config-env`,
// any `--editor`-ish flag, `--ext-diff`, `--textconv`, `--open-files-in-pager`,
// `-O`, `--output`, `--sendmail-cmd`, `--to-cmd`, `--cc-cmd`, `--header-cmd`,
// `--template`, `-s`/`--strategy` on merge. `--signoff` is fine and listed.
interface GitSubOptions {
	flags: readonly string[];
	values: readonly string[];
	attached: readonly string[];
}
const GIT_SUBCOMMAND_OPTIONS: Record<string, GitSubOptions> = {
	status: { flags: ["-s", "--short", "-b", "--branch", "--porcelain", "-u", "--untracked-files", "-v", "--verbose", "-z", "--ignored", "--column", "--no-ahead-behind", "--show-stash"], values: [], attached: [] },
	log: { flags: ["--oneline", "--stat", "--graph", "--decorate", "--all", "--branches", "--tags", "--remotes", "--no-merges", "--reverse", "--first-parent", "--follow", "--left-right", "--boundary", "--name-only", "--name-status", "--patch", "-p", "--no-pager", "--abbrev-commit", "--no-abbrev-commit", "--date-order", "--topo-order", "--no-color", "--color"], values: ["-n", "--max-count", "--author", "--grep", "--since", "--until", "--after", "--before", "--skip"], attached: ["--format", "--pretty", "--abbrev"] },
	diff: { flags: ["--stat", "--cached", "--staged", "--name-only", "--name-status", "--patch", "-p", "--summary", "--shortstat", "--dirstat", "--numstat", "-w", "--ignore-all-space", "--ignore-space-change", "--ignore-blank-lines", "--exit-code", "--quiet", "--minimal", "--histogram", "--patience", "--function-context", "--word-diff", "--no-color", "--color", "--no-ext-diff", "--no-textconv"], values: [], attached: ["--unified"] },
	show: { flags: ["--stat", "--name-only", "--name-status", "--oneline", "--patch", "-p", "--no-pager", "--no-color", "--abbrev-commit"], values: [], attached: ["--format", "--pretty"] },
	"rev-parse": { flags: ["--verify", "--quiet", "--short", "--symbolic", "--abbrev-ref", "--is-bare-repository", "--show-toplevel", "--show-prefix", "--show-cdup", "--no-color"], values: ["--git-path"], attached: ["--abbrev"] },
	branch: { flags: ["-d", "--delete", "-D", "--force", "-f", "--force-delete", "-a", "--all", "-r", "--remotes", "-v", "--verbose", "-l", "--list", "--show-current", "--merged", "--no-merged", "--color", "--no-color", "-q", "--quiet", "-m", "-M", "-c", "-C", "--move", "--copy", "-t", "--track"], values: ["--contains", "--no-contains", "--set-upstream-to"], attached: [] },
	switch: { flags: ["-f", "--force", "-q", "--quiet", "--track", "--no-track", "-t", "--guess", "--no-guess", "--discard-changes", "--no-discard-changes", "-m", "--merge", "--no-warn", "-d", "--detach"], values: ["-c", "-C", "--conflict"], attached: [] },
	checkout: { flags: ["-f", "--force", "-q", "--quiet", "--track", "--no-track", "-t", "--ours", "--theirs", "--merge", "--ignore-other-worktrees", "--ignore-skip-worktree-bits", "--no-overlay", "--progress", "--no-progress", "--detach", "--patch", "-p"], values: ["-b", "-B", "--conflict"], attached: [] },
	fetch: { flags: ["--all", "-f", "--force", "-p", "--prune", "--tags", "--no-tags", "--unshallow", "--refetch", "-v", "--verbose", "-q", "--quiet"], values: ["--depth", "--jobs", "--filter"], attached: [] },
	pull: { flags: ["--ff-only", "--ff", "--no-ff", "--rebase", "--no-rebase", "-f", "--force", "--stat", "--summary", "--no-stat", "--no-verify", "--verify", "-v", "--verbose", "-q", "--quiet", "--no-color"], values: [], attached: [] },
	push: { flags: ["-v", "--verbose", "-q", "--quiet", "--porcelain", "-u", "--set-upstream", "-f", "--force", "--force-with-lease", "--no-force", "-d", "--delete", "--mirror", "--all", "--tags", "-n", "--dry-run", "--no-verify", "--signed", "--thin", "--no-thin"], values: ["-o", "--push-option"], attached: [] },
	merge: { flags: ["--ff-only", "--ff", "--no-ff", "--squash", "--no-commit", "--no-edit", "--edit", "--no-verify", "--verify", "-q", "--quiet", "-v", "--verbose", "--stat", "--summary", "--no-stat", "--no-log", "--progress", "--no-progress", "--no-ff", "--allow-empty-message"], values: ["-m", "--message", "-F", "--file"], attached: [] },
	add: { flags: ["-A", "--all", "-n", "--dry-run", "-f", "--force", "-u", "--update", "-v", "--verbose", "-q", "--quiet", "--renormalize", "--ignore-errors", "--sparse", "--chmod-x", "--no-ignore-errors", "--intent-to-add"], values: ["--chmod"], attached: [] },
	commit: { flags: ["-a", "--all", "--amend", "--allow-empty", "--allow-empty-message", "-s", "--signoff", "-q", "--quiet", "-v", "--verbose", "--no-empty"], values: ["-m", "--message", "-F", "--file", "--cleanup", "--author", "--date"], attached: [] },
	restore: { flags: ["--staged", "--worktree", "--ours", "--theirs", "--quiet", "-q", "--progress", "--no-progress", "--ignore-skip-worktree-bits", "--no-overlay"], values: ["-s", "--source", "--conflict"], attached: [] },
	stash: { flags: ["-u", "--include-untracked", "-a", "--all", "--patch", "-p", "--keep-index", "--no-keep-index", "-q", "--quiet"], values: [], attached: [] },
	tag: { flags: ["-l", "--list", "-n", "--format", "--contains", "--no-contains", "--merged", "--no-merged", "-a", "--annotate", "-q", "--quiet"], values: [], attached: [] },
	remote: { flags: ["-v", "--verbose", "-q", "--quiet"], values: [], attached: [] },
	worktree: { flags: [], values: [], attached: [] },
	"ls-files": { flags: ["-c", "--cached", "-s", "--stage", "-m", "--modified", "-d", "--deleted", "--others", "--ignored", "--error-unmatch", "-z", "--full-name"], values: ["--exclude", "--exclude-per-directory"], attached: [] },
	"merge-base": { flags: ["--all", "--octopus", "--independent"], values: [], attached: [] },
};

// The `set` forms that change no environment: they set shell options that
// neither export variables nor run code. Any other form can, so it asks.
const SET_NO_EFFECT_FORMS = new Set(["-e", "-u", "-x", "+x", "-o pipefail", "-eu", "-euo pipefail"]);

const NPM_SCRIPT_SUBS = new Set(["run", "test", "start", "exec", "i", "install", "ci", "publish", "init", "link", "rebuild", "restart", "stop"]);
const NPM_SAFE_SUBS = new Set([
	"ls", "list", "view", "v", "info", "outdated", "doctor", "ping", "whoami", "fund", "explain",
	"search", "org", "team", "access", "repo", "deprecate", "dist-tag", "owner", "profile", "help",
]);

// The only programs a mandate call may run without a dialog: the ones the
// classifier models flag by flag, plus tools that only read or make plain
// files. Anything else may run code with the fence's credentials, so it asks.
const KNOWN_PROGRAMS = new Set([
	"git", "gh", "cd", "printf", "set", "chmod", "bash", "sh",
	"rm", "rmdir", "unlink", "shred", "truncate", "mv", "cp", "ln",
	"ls", "cat", "head", "tail", "wc", "grep", "echo", "pwd", "test", "true", "false",
	"diff", "uniq", "cut", "tr", "basename", "dirname", "realpath", "stat", "file",
	"du", "date", "mkdir", "touch", "which",
]);

// The mandate's pass shape: only these two programs, and only these operators
// between the commands. `&&`, `||` and `;` join commands that each run to
// completion, and a newline does the same; a pipe, a redirect, a background job
// and a subshell each run their parts somewhere the classifier does not model.
// The gate restricts which programs and operators may be present; it does not
// replace the git and gh class logic below it.
const MANDATE_PROGRAMS = new Set(["git", "gh"]);
const MANDATE_OPERATORS = new Set(["&&", "||", ";"]);
const OPERATOR_CHARS = ";&|<>()";

/** Why the text is not a git/gh-only call, or undefined when it is one. */
function mandateShapeOpaque(text: string): string | undefined {
	// bash splits a word on a space and a tab and on nothing else. A CR, a VT, a
	// FF, a NBSP or a line separator is ordinary text inside a word, so `cat<CR>/x`
	// is one word naming a file bash runs, while a splitter reading every JS
	// whitespace as a blank would cut it into a program and an operand.
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (char !== "\t" && char !== "\n" && (char < " " || char > "~")) return "a character outside printable text";
	}
	let inSingle = false;
	let inDouble = false;
	// A line start is clean while only unescaped spaces and tabs followed the last
	// unescaped newline: the only place a `#` opens a comment.
	let lineStartClean = true;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		const wasLineStart = lineStartClean;
		if (char === "\n") lineStartClean = true;
		else if (char !== " " && char !== "\t") lineStartClean = false;
		if (inSingle) {
			if (char === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (char === "\\") i++;
			else if (char === '"') inDouble = false;
			continue;
		}
		if (char === "\\") {
			i++;
			continue;
		}
		if (char === "'") {
			inSingle = true;
			continue;
		}
		if (char === '"') {
			inDouble = true;
			continue;
		}
		// A `#` at a clean line start opens a comment whose body bash never reads.
		// Every other `#` already asked in the scan above, so no comment body can
		// hide an operator here.
		if (char === "#" && wasLineStart) {
			while (i + 1 < text.length && text[i + 1] !== "\n") i++;
			continue;
		}
		if (!OPERATOR_CHARS.includes(char)) continue;
		let end = i;
		while (end < text.length && OPERATOR_CHARS.includes(text[end])) end++;
		const operator = text.slice(i, end);
		if (!MANDATE_OPERATORS.has(operator)) return `the operator ${operator}`;
		i = end - 1;
	}
	return undefined;
}

// One quote-aware pass over the raw text, with bash's quote model: `'…'` holds
// no escapes, and a backslash escapes the next char inside double quotes and in
// bare text. The splitter's quote model and bash's differ on `$'…'`, escapes
// before `#`, and words that expand later, so anything the scan cannot match to
// bash exactly asks.
function strictScanOpaque(text: string): boolean {
	let inSingle = false;
	let inDouble = false;
	// A line start is clean while only unescaped spaces and tabs followed the
	// last unescaped newline; that is the only place a `#` starts a comment.
	let lineStartClean = true;
	// The index of the char the last backslash ate, so a later rule does not read
	// an escaped operator as a real one.
	let escapedAt = -1;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		const wasLineStart = lineStartClean;
		if (char === "\n") lineStartClean = true;
		else if (char !== " " && char !== "\t") lineStartClean = false;
		if (inSingle) {
			if (char === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			// Inside double quotes a backslash escapes the next char; `$` and a
			// backtick still expand.
			if (char === "\\") i++;
			else if (char === '"') inDouble = false;
			else if (char === "$" || char === "`") return true;
			continue;
		}
		if (char === "\\") {
			escapedAt = i + 1;
			i++;
			continue;
		}
		if (char === "'") {
			inSingle = true;
			continue;
		}
		if (char === '"') {
			inDouble = true;
			continue;
		}
		// `$` or a backtick outside single quotes: the shell builds the word at run
		// time. This one rule closes `$'…'`, `$"…"`, `$[…]`, `${…}`, `$(…)` and
		// plain variables; `<(` and `>(` are already caught by `(`.
		if (char === "$" || char === "`") return true;
		// Only `(` opens a construct: every subshell, `(( ))` and function
		// definition has one, while a bare `)` is a case-pattern terminator the
		// splitter already handles. Firing on `)` would judge `case ... in pat)`
		// as a construct and drop the body's class.
		if (char === "(") return true;
		// `<<` covers `<<`, `<<-` and `<<<`: here-docs and here-strings. `<>`
		// opens a file for reading and writing.
		if (char === "<" && (text[i + 1] === "<" || text[i + 1] === ">")) return true;
		// `>|` is bash's clobber redirect: the pipe ends the word, so bash reads the
		// target as a new command and it never reaches the path check.
		if (char === ">" && text[i + 1] === "|") return true;
		// bash expands `~+` and `~-` to the current and the previous folder.
		if (char === "~" && (text[i + 1] === "+" || text[i + 1] === "-")) return true;
		// Globs and braces expand in any word, including option words: a brace in
		// an option word becomes a real flag at run time.
		if (char === "*" || char === "?" || char === "[" || char === "]" || char === "{" || char === "}") return true;
		// A `#` starts a comment only at a clean line start: an escaped blank or a
		// backslash-newline before it makes bash read it as text, and the old
		// comment skip is where the scan and bash disagreed. The comment's content
		// is ignored up to the next newline, quotes included; a comment line ending
		// in a backslash asks, because bash does not continue a comment but the
		// splitter might. Every other `#` asks.
		if (char === "#") {
			if (!wasLineStart) return true;
			let end = i + 1;
			let last = "";
			while (end < text.length && text[end] !== "\n") {
				last = text[end];
				end++;
			}
			if (last === "\\") return true;
			i = end - 1;
			continue;
		}
		if (char === "&") {
			// `&&` is a separator.
			if (text[i + 1] === "&") {
				i++;
				continue;
			}
			// A fd dup is `>&` or `<&` with an unescaped operator and at least one
			// descriptor after the `&`, up to the word end: `2>&1`, `>&2` and `2>&-`
			// are dups. An escaped `>` or `<` is text, so the `&` backgrounds the
			// segment, and `>& word` or `>&file` is a file redirect in bash.
			if ((text[i - 1] === ">" || text[i - 1] === "<") && escapedAt !== i - 1) {
				let end = i + 1;
				while (end < text.length && /[0-9-]/.test(text[end])) end++;
				const next = text[end];
				if (
					end > i + 1 &&
					(next === undefined ||
						next === " " ||
						next === "\t" ||
						next === "\n" ||
						next === ";" ||
						next === "|" ||
						(next === "&" && text[end + 1] === "&"))
				) {
					i = end - 1;
					continue;
				}
			}
			// Backgrounding, `|&`, `&>` and `&>>`.
			return true;
		}
	}
	return false;
}

const baseName = (word: string): string => word.slice(word.lastIndexOf("/") + 1);

// Chars that make a word a variable, glob or brace pattern rather than a name.
const DIRTY_WORD = /[$*?[\]{}]/;
// A /dev path the shell can open as a network socket (`/dev/tcp/host/port`) sends
// data to the network; only the known device files stay clean.
const DEV_DEVICE = /^\/dev\/(null|stdin|stdout|stderr|fd\/\d+)$/;
// A program word the classifier cannot take at face value: quotes, shell syntax,
// or a path to an executable — the runner snapshots a lone script call and judges
// its text instead, so the invocation itself never needs to pass clean.
const DIRTY_PROGRAM = /[\s$*?[\]{}<>;|&"'`]/;
const PATH_SHAPED_PROGRAM = /^(\/|\.\.?\/)/;
const EXTENSION_PROGRAM = /\.[A-Za-z0-9]+$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// A set-id mode token: letters only from the ugoa set, one +/-/=, an s somewhere.
const SET_ID_MODE = /^[ugoa]*[+\-=]?[ugoa]*s[ugoa]*$/;
// A short flag cluster ("-sd") hides real flags; a long option in single-dash form
// ("-delete") must not be torn apart, so clusters are matched only where a flag matters.
const hasShort = (args: readonly string[], letter: string): boolean =>
	args.some((arg) => arg === `-${letter}` || (/^-[a-z]+$/i.test(arg) && arg.includes(letter)));

const addClass = (classes: Map<EffectClass, string>, cls: EffectClass, reason: string): void => {
	if (!classes.has(cls)) classes.set(cls, reason);
};

/** `~` expands against the given home; a `~otheruser` form cannot be resolved here. */
function resolveArg(word: string, at: string, home: string): string | undefined {
	if (word === "~") return path.resolve(home);
	if (word.startsWith("~/")) return path.resolve(home, word.slice(2));
	if (word.startsWith("~")) return undefined;
	return path.resolve(at, word);
}

/** The trust-store location a resolved path falls into, if any. */
function trustStoreHit(resolved: string, home: string): string | undefined {
	for (const store of trustStorePaths(home)) {
		if (resolved === store || resolved.startsWith(store + "/")) return store;
	}
	const gitInternals = /(^|\/)\.git\/(hooks|config)(\/|$)/.exec(resolved);
	if (gitInternals) return gitInternals[0];
	const audit = /(^|\/)\.pi\/skill-audit(\/|$)/.exec(resolved);
	if (audit) return audit[0];
	const entry = protectedConfigEntry(resolved, path.join(home, ".pi", "agent"));
	if (entry) return `.pi/${entry}`;
	return undefined;
}

function isProtectedRef(ref: string): boolean {
	// git resolves a destination that misses refs/ against the remote's refs, so
	// heads/main can still name the default branch: both prefixes strip before
	// the compare. The branch list is the machine-wide policy's, not a copy.
	const name = ref.replace(/^refs\//, "").replace(/^heads\//, "");
	return policy.protectedBranches.some((pattern) =>
		pattern.endsWith("/*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern);
}

interface Unwrapped {
	argv: string[];
	/** An env assignment sat before the command: the shell grows a new environment. */
	assignments: boolean;
	/** A wrapper appeared in a form the classifier cannot confidently strip. */
	unsure: boolean;
}

// Strip the wrapper words so the inner command decides the classes. Wrappers nest.
function unwrapWrappers(words: string[]): Unwrapped {
	const argv = [...words];
	let assignments = false;
	let unsure = false;
	for (;;) {
		if (argv.length === 0) return { argv, assignments, unsure };
		const first = argv[0];
		if (ASSIGNMENT.test(first)) {
			assignments = true;
			argv.shift();
			continue;
		}
		// A construct keyword in program position only prefixes the command.
		if (KEYWORD_STRIP.has(first)) {
			argv.shift();
			continue;
		}
		const base = baseName(first);
		if (!WRAPPERS.has(base)) return { argv, assignments, unsure };
		if (base === "env") {
			argv.shift();
			// env flags and assignments both grow or edit the child environment.
			if (argv.length > 0 && argv[0].startsWith("-")) unsure = true;
			continue;
		}
		if (base === "timeout") {
			if (argv.length < 2 || !/^[0-9]/.test(argv[1])) {
				// A form that cannot be unwrapped: stop at once with unsure, or the
				// loop would spin on the unchanged argv forever.
				return { argv, assignments, unsure: true };
			}
			argv.splice(0, 2);
			continue;
		}
		if (base === "nice") {
			if (argv[1] === "-n" && argv.length >= 3) argv.splice(0, 3);
			else if (argv.length >= 2 && !argv[1].startsWith("-")) argv.shift();
			// A form that cannot be unwrapped: stop at once with unsure, or the
			// loop would spin on the unchanged argv forever.
			else return { argv, assignments, unsure: true };
			continue;
		}
		// nohup, time, command, exec: the next word is the command.
		argv.shift();
		if (argv.length > 0 && argv[0].startsWith("-")) unsure = true;
	}
}

// A redirect operator can be glued to its target (`>~/.zshrc`, `2>~/.zshrc`);
// the shell still treats the operator as a word boundary, so the word splits
// the same way and the target reaches the path check. A quoted operator is
// text, and a number before it is a file descriptor. The split keeps the
// quote mask so later checks can tell an unquoted operator from quoted text.
function splitAttachedRedirects(words: ShellWord[]): ShellWord[] {
	const out: ShellWord[] = [];
	for (const word of words) {
		let operator = -1;
		for (let j = 0; j < word.text.length && operator === -1; j++) {
			if (word.unquoted[j] === "1" && "<>".includes(word.text[j])) operator = j;
		}
		if (operator === -1) {
			out.push(word);
			continue;
		}
		const prefix = word.text.slice(0, operator);
		if (prefix !== "" && !/^\d+$/.test(prefix)) out.push({ text: prefix, unquoted: word.unquoted.slice(0, operator) });
		let end = operator;
		while (end < word.text.length && word.unquoted[end] === "1" && "<>".includes(word.text[end])) end++;
		out.push({ text: word.text.slice(operator, end), unquoted: word.unquoted.slice(operator, end) });
		const target = word.text.slice(end);
		if (target !== "") out.push({ text: target, unquoted: word.unquoted.slice(end) });
	}
	return out;
}

// The operator tokens the redirect loop in classifyCommand handles; any other
// word holding an unquoted `<` or `>` is a word the shell would split
// differently than the classifier reads it, so it fails closed.
const REDIRECT_TOKENS = new Set([">", ">>", "<"]);

function hasUnquotedRedirectChar(word: ShellWord): boolean {
	for (let i = 0; i < word.text.length; i++) {
		if (word.unquoted[i] === "1" && (word.text[i] === "<" || word.text[i] === ">")) return true;
	}
	return false;
}

// An approval comes as the long flag, the short flag or the =value form; all
// three are a pull-request merge from the mandate's point of view.
export const isApproveFlag = (arg: string): boolean => arg === "--approve" || arg === "-a" || arg.startsWith("--approve=");

/** The gh api path of a PR merge endpoint, the one write form that is only pr-merge. Capture groups name owner, repo and PR number for the mandate's merge view. */
export const GH_MERGE_PATH = /^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge$/;

// A file argument on a gh subcommand uploads that file's content.
function ghFileUpload(args: string[], classes: Map<EffectClass, string>): void {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "-F" || arg === "--body-file" || arg === "--notes-file") {
			if (args[i + 1] !== undefined && args[i + 1] !== "-") {
				addClass(classes, "upload", "sends a file's content");
				return;
			}
			continue;
		}
		// The value can be glued to the flag with `=` or onto the short form.
		if (arg.startsWith("--body-file=") || arg.startsWith("--notes-file=") || /^-F.+/.test(arg)) {
			addClass(classes, "upload", "sends a file's content");
			return;
		}
	}
}

// gh api's read-only flags, with whether the next word is the flag's value.
const GH_API_READONLY: Array<[string, boolean]> = [
	["--jq", true], ["-q", true], ["--template", true], ["-t", true], ["--cache", true],
	["--header", true], ["-H", true], ["--preview", true], ["-p", true], ["--hostname", true],
	["--paginate", false], ["--slurp", false], ["--include", false], ["-i", false],
	["--silent", false], ["--verbose", false],
];

/** The one gh api write that is only a merge; data fields and other writes stay opaque. */
function ghApiClasses(args: string[], classes: Map<EffectClass, string>): void {
	let method = "GET";
	let hasData = false;
	let apiPath: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!arg.startsWith("-")) {
			if (apiPath === undefined) apiPath = arg;
			continue;
		}
		// gh accepts the method attached, with `=`, or as a separate word; every
		// spelling makes the same request.
		if (arg === "-X" || arg === "--method") {
			method = (args[i + 1] ?? "GET").toUpperCase();
			i++;
			continue;
		}
		if (arg.startsWith("--method")) {
			method = arg.slice(8).replace(/^=/, "").toUpperCase();
			continue;
		}
		if (arg.startsWith("-X")) {
			method = arg.slice(2).replace(/^=/, "").toUpperCase();
			continue;
		}
		if (/^-[fF]/.test(arg) || arg.startsWith("--field") || arg.startsWith("--raw-field") || arg.startsWith("--input")) {
			// A field or input file turns even a GET into a write, and the field
			// content (a GraphQL mutation) is data the classifier cannot read.
			hasData = true;
			if (arg === "-f" || arg === "-F" || arg === "--field" || arg === "--raw-field" || arg === "--input") i++;
			continue;
		}
		let readOnly = false;
		for (const [flag, value] of GH_API_READONLY) {
			if (arg === flag || arg.startsWith(flag + "=")) {
				if (value && arg === flag) i++;
				readOnly = true;
				break;
			}
		}
		if (readOnly) continue;
		// An attached short flag carries its value in the same word.
		if (arg.length > 2 && /^-[qtHp]/.test(arg)) continue;
		// Any other flag could change the request.
		addClass(classes, "opaque", "gh api flag the classifier does not know");
	}
	if (method !== "GET" && method !== "HEAD") {
		if (method === "PUT" && apiPath !== undefined && GH_MERGE_PATH.test(apiPath)) {
			addClass(classes, "pr-merge", "merges a pull request");
		} else if (method === "DELETE") {
			addClass(classes, "delete", "deletes an object through the api");
		} else {
			addClass(classes, "opaque", "gh api with a write method");
		}
	} else if (hasData) {
		addClass(classes, "opaque", "gh api with data or an input file");
	}
}

// The gh subcommands that only read. Every other subcommand of these families
// writes, and a write the class table does not name asks: gh resolves what it
// does not know to an alias, which runs any command.
const GH_PR_READ = new Set(["view", "list", "diff", "checks", "status"]);
const GH_ISSUE_READ = new Set(["view", "list", "status"]);
const GH_LABEL_READ = new Set(["list"]);
const GH_REPO_READ = new Set(["view", "list"]);
const GH_GIST_READ = new Set(["view", "list"]);
const GH_RELEASE_READ = new Set(["view", "list"]);

function ghClasses(sub: string, args: string[], classes: Map<EffectClass, string>): void {
	switch (sub) {
		case "pr": {
			// gh reads -R/--repo between the command and its subcommand; any other
			// flag there hides the subcommand, so it fails closed.
			let j = 0;
			while (j < args.length && args[j].startsWith("-")) {
				const arg = args[j];
				if (arg === "-R" || arg === "--repo") j += 2;
				else if (arg.startsWith("--repo=") || /^-R.+/.test(arg)) j++;
				else {
					addClass(classes, "opaque", "a flag before the gh subcommand");
					return;
				}
			}
			const prSub = args[j];
			if (prSub === "merge") {
				addClass(classes, "pr-merge", "merges a pull request");
				// --delete-branch makes gh run a branch -D and delete the remote branch;
				// the =value spelling is the same flag.
				if (args.some((a) => a === "--delete-branch" || a.startsWith("--delete-branch=")) || hasShort(args, "d")) {
					addClass(classes, "unrecoverable", "merge deletes the branch afterwards");
				}
			} else if (prSub === "review") {
				if (args.some(isApproveFlag)) addClass(classes, "pr-merge", "approves a pull request");
				else addClass(classes, "opaque", "a gh pr write the class table does not name");
			} else if (prSub === "close") {
				addClass(classes, "delete", "closes a pull request");
			} else if (!GH_PR_READ.has(prSub ?? "")) {
				addClass(classes, "opaque", "a gh pr write the class table does not name");
			}
			return;
		}
		case "issue": {
			if (args[0] === "close" || args[0] === "delete") addClass(classes, "delete", "closes or deletes an issue");
			else if (!GH_ISSUE_READ.has(args[0] ?? "")) addClass(classes, "opaque", "a gh issue write the class table does not name");
			return;
		}
		case "label": {
			if (args[0] === "delete") addClass(classes, "delete", "deletes a label");
			else if (!GH_LABEL_READ.has(args[0] ?? "")) addClass(classes, "opaque", "a gh label write the class table does not name");
			return;
		}
		case "api":
			ghApiClasses(args, classes);
			return;
		case "secret":
		case "variable":
		case "ruleset":
			addClass(classes, "opaque", `${sub} reads or writes machine secrets or rules`);
			return;
		case "workflow":
			if (args[0] === "run") addClass(classes, "opaque", "workflow run starts a workflow");
			return;
		case "repo":
			if (args[0] === "edit") addClass(classes, "opaque", "repo edit changes repository settings");
			else if (args[0] === "delete") addClass(classes, "unrecoverable", "deletes a repository");
			else if (!GH_REPO_READ.has(args[0] ?? "")) addClass(classes, "opaque", "a gh repo write the class table does not name");
			return;
		case "alias":
		case "extension":
			// An alias or extension can be any command at all.
			addClass(classes, "opaque", `${sub} can stand for any command`);
			return;
		case "gist":
			if (args[0] === "create" || args[0] === "edit") addClass(classes, "upload", "publishes a gist");
			else if (!GH_GIST_READ.has(args[0] ?? "")) addClass(classes, "opaque", "a gh gist write the class table does not name");
			return;
		case "release":
			if (args[0] === "create" || args[0] === "upload") addClass(classes, "upload", "publishes release files");
			else if (args[0] === "delete") addClass(classes, "unrecoverable", "deletes a release");
			else if (!GH_RELEASE_READ.has(args[0] ?? "")) addClass(classes, "opaque", "a gh release write the class table does not name");
			return;
		default:
			// gh resolves unknown subcommands to aliases, which run arbitrary commands.
			addClass(classes, "opaque", "unknown gh subcommand (an alias)");
	}
}

/** Push flags and refspecs decide between a normal push, a forced one and a delete. */
function gitPushClasses(args: string[], classes: Map<EffectClass, string>): void {
	const flags: string[] = [];
	const refspecs: string[] = [];
	let remote: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			refspecs.push(...args.slice(i + 1));
			break;
		}
		if (arg.startsWith("-")) {
			flags.push(arg);
			if (PUSH_OPTIONS_WITH_VALUE.has(arg)) i++;
			continue;
		}
		if (remote === undefined) remote = arg;
		else refspecs.push(arg);
	}
	if (flags.includes("-d") || flags.includes("--delete")) {
		addClass(classes, "unrecoverable", "push deletes a remote ref");
		return;
	}
	// --repo aims the push at a repository the text does not verify; the option
	// walk already marks it opaque, so stop here and do not read the remaining
	// words as refspecs of a repository we cannot name.
	if (flags.some((f) => f === "--repo" || f.startsWith("--repo="))) {
		addClass(classes, "opaque", "push --repo aims at a repository the text does not verify");
		return;
	}
	const forced = flags.some((f) => f === "-f" || f.startsWith("--force"))
		|| refspecs.some((r) => r.startsWith("+"));
	const mass = flags.includes("--mirror") || flags.includes("--all") || flags.includes("--tags");
	if (forced || mass) addClass(classes, "default-push", "forced, whole-repo or all-tags push");
	// A bare push, or one aimed at HEAD, lands on whatever branch is checked out
	// when the command runs — the text cannot name that branch, so it gets the
	// guarded default-branch class like every other unknowable.
	if (refspecs.length === 0) addClass(classes, "default-push", "destination branch is decided at run time");
	for (const refspec of refspecs) {
		if (refspec.startsWith(":")) {
			addClass(classes, "unrecoverable", "push deletes a remote ref");
			continue;
		}
		const body = refspec.startsWith("+") ? refspec.slice(1) : refspec;
		const dst = body.includes(":") ? body.slice(body.indexOf(":") + 1) : body;
		if (dst.startsWith("refs/") && !dst.startsWith("refs/heads/") && !dst.startsWith("refs/tags/")) {
			// A fully-qualified destination outside heads/ and tags/ lands in a
			// namespace with no rule here; treat it like the guarded default.
			addClass(classes, "default-push", `pushes the ref ${dst}`);
		} else if (isProtectedRef(dst)) addClass(classes, "default-push", `pushes the protected ref ${dst}`);
		else if (dst === "HEAD" || dst === "@") addClass(classes, "default-push", "destination branch is decided at run time");
	}
}

// A remote operand that is not a configured remote name: `.`, a path, a URL, an
// ext:: or a file:// transport. git would open it as a local or arbitrary
// repository, whose config and hooks then apply. A configured remote name is a
// plain identifier; the classifier cannot read the config, so it reads the shape.
function isLocalTransportRemote(operand: string): boolean {
	if (operand === "." || operand === "..") return true;
	if (operand.startsWith("/") || operand.startsWith("./") || operand.startsWith("../") || operand.startsWith("~/")) return true;
	if (operand.includes("://")) return true;
	if (operand.startsWith("ext::")) return true;
	// In the remote position a colon is a URL (scp-like host:path, user@host:path).
	if (operand.includes(":")) return true;
	return false;
}

// git tag's list form: `-l`/`--list`, or no positional tag name. A create (a
// positional name without -l) and a delete (-d/--delete) are not the list form.
function gitTagListForm(args: readonly string[]): boolean {
	if (args.includes("-d") || args.includes("--delete")) return false;
	const hasList = args.includes("-l") || args.includes("--list");
	const hasPositional = args.some((a) => !a.startsWith("-"));
	return hasList || !hasPositional;
}

// git remote's read forms: `-v`/`--verbose` (or bare) lists the remotes, and
// `get-url` reads one. Any other remote subcommand is a write or unlisted.
function gitRemoteReadForm(args: readonly string[]): boolean {
	if (args[0] === "get-url") return true;
	if (args[0] !== undefined && !args[0].startsWith("-")) return false;
	return args.every((a) => a === "-v" || a === "--verbose");
}

// Walk one allowed subcommand's arguments. A `-` word off the subcommand's
// option list is opaque; a separate-value option consumes its value so the value
// is not read as an option or operand; after a bare `--` every word is an
// operand. Returns the operands, so the remote rule can read the first one.
function gitOptionWalk(sub: string, args: readonly string[], classes: Map<EffectClass, string>): string[] {
	const spec = GIT_SUBCOMMAND_OPTIONS[sub] ?? { flags: [], values: [], attached: [] };
	const operands: string[] = [];
	let i = 0;
	while (i < args.length) {
		const word = args[i];
		if (word === "--") {
			operands.push(...args.slice(i + 1));
			break;
		}
		if (word.length < 2 || word[0] !== "-") {
			operands.push(word);
			i++;
			continue;
		}
		// A numeric shorthand (-5, -1) is the -n count; it runs nothing.
		if (/^-[0-9]+$/.test(word)) {
			i++;
			continue;
		}
		let consumed = false;
		for (const value of spec.values) {
			if (word === value) {
				i += 2;
				consumed = true;
				break;
			}
			if (value.startsWith("--")) {
				if (word.startsWith(value + "=")) {
					i++;
					consumed = true;
					break;
				}
			} else if (word.length > value.length && word.startsWith(value)) {
				i++;
				consumed = true;
				break;
			}
		}
		if (consumed) continue;
		// An attached-only option takes its value glued to it or none at all, so
		// the word after it stays readable: git would read it as an option.
		for (const value of spec.attached) {
			if (word === value || word.startsWith(value + "=")) {
				i++;
				consumed = true;
				break;
			}
		}
		if (consumed) continue;
		if (spec.flags.includes(word)) {
			i++;
			continue;
		}
		addClass(classes, "opaque", `the git ${sub} option ${word} is not on the allow-list`);
		i++;
	}
	return operands;
}

/**
 * Walks past the global options git takes and reports where the subcommand sits.
 * One walk serves the three callers that need it — the remote-operand picker, the
 * mandate push check and the classifier's git case — each reading the signals it
 * needs:
 * - `at`: the subcommand index (argv.length when the argv ends inside options).
 * - `sawOpaqueOption` / `cdTarget`: a global option that can set config, programs
 *   or the git dir, and the first -C's target.
 * - `unplaceableOption`: an option not known to take no value and not a known
 *   value option; git would read its value as the subcommand, so the word after
 *   it cannot be trusted (the mandate push check fails closed on it).
 */
export function gitSubcommandAt(argv: readonly string[], from = 1): {
	at: number;
	sawOpaqueOption: boolean;
	cdTarget: string | undefined;
	unplaceableOption: boolean;
} {
	let at = from;
	let sawOpaqueOption = false;
	let cdTarget: string | undefined;
	let unplaceableOption = false;
	while (at < argv.length && argv[at].startsWith("-") && argv[at] !== "--") {
		const opt = argv[at];
		if (GIT_OPTIONS_WITH_VALUE.has(opt)) {
			if (opt === "-C") {
				if (cdTarget !== undefined) sawOpaqueOption = true;
				else cdTarget = argv[at + 1];
			} else {
				sawOpaqueOption = true;
			}
			at += 2;
		} else {
			if (!GIT_NO_VALUE_OPTIONS.has(opt)) sawOpaqueOption = true;
			if (!opt.includes("=") && !GIT_NO_VALUE_OPTIONS.has(opt)) unplaceableOption = true;
			at += 1;
		}
	}
	return { at, sawOpaqueOption, cdTarget, unplaceableOption };
}

// The subcommands whose first operand names a repository. The decision reads the
// configured remote names itself; this only picks the operands out of a git argv,
// past the global options git takes, the way the classifier finds the subcommand.
// An empty list means the command names no remote and git would default.
export function gitRemoteOperands(argv: readonly string[]): readonly string[] | undefined {
	if (argv[0] !== "git") return undefined;
	const { at } = gitSubcommandAt(argv, 1);
	const sub = argv[at] ?? "";
	if (!REMOTE_SUBCOMMANDS.has(sub)) return undefined;
	return gitOptionWalk(sub, argv.slice(at + 1), new Map<EffectClass, string>());
}

// The default-deny gate inside git: an allowlisted subcommand with allowlisted
// options, and for fetch/pull/push a remote operand that is a configured remote
// name. A subcommand off the allow-list, a read form this does not name, an
// option off its list, or a local-transport remote is opaque.
function gitSubcommandGate(sub: string, args: readonly string[], classes: Map<EffectClass, string>): void {
	if (!GIT_SUBCOMMAND_ALLOW.has(sub)) {
		addClass(classes, "opaque", `git ${sub} is not a subcommand the allow-list names`);
		return;
	}
	if (sub === "stash" && args[0] !== "list" && args[0] !== "show") {
		addClass(classes, "opaque", "git stash only allows the list and show forms");
		return;
	}
	if (sub === "worktree" && args[0] !== "list") {
		addClass(classes, "opaque", "git worktree only allows the list form");
		return;
	}
	if (sub === "tag" && !gitTagListForm(args)) {
		addClass(classes, "opaque", "git tag only allows the list form");
		return;
	}
	if (sub === "remote" && !gitRemoteReadForm(args)) {
		addClass(classes, "opaque", "git remote only allows the -v and get-url forms");
		return;
	}
	const operands = gitOptionWalk(sub, args, classes);
	if ((sub === "fetch" || sub === "pull" || sub === "push") && operands[0] !== undefined && isLocalTransportRemote(operands[0])) {
		addClass(classes, "opaque", `the git ${sub} remote ${operands[0]} is not a configured remote name`);
	}
}

function gitClasses(sub: string, args: string[], classes: Map<EffectClass, string>): void {
	switch (sub) {
		case "push":
			gitPushClasses(args, classes);
			return;
		case "branch": {
			const force = args.includes("--force") || args.includes("--force-delete") || hasShort(args, "f");
			const deletes = args.includes("-d") || args.includes("-D") || args.includes("--delete") || hasShort(args, "d");
			if (args.includes("-D") || (deletes && force)) {
				addClass(classes, "unrecoverable", "force-deletes a branch");
			} else if (deletes) {
				addClass(classes, "merged-cleanup", "deletes a merged branch");
			}
			return;
		}
		case "checkout": {
			// A path checkout discards local changes; a branch checkout does not.
			if (args.includes("--") || args.some((a) => !a.startsWith("-") && (a === "." || a === ".." || a.includes("/")))) {
				addClass(classes, "unrecoverable", "checks out paths over local changes");
			}
			return;
		}
		case "restore": {
			if (!args.includes("--staged") || args.includes("--worktree")) {
				addClass(classes, "unrecoverable", "restore without --staged discards changes");
			}
			return;
		}
		case "stash": {
			if (args[0] === "drop" || args[0] === "clear") addClass(classes, "unrecoverable", "drops a stash");
			return;
		}
		case "reflog": {
			if (args[0] === "expire") addClass(classes, "unrecoverable", "expires reflog entries");
			return;
		}
		case "gc": {
			if (args.some((a) => a.startsWith("--prune"))) addClass(classes, "unrecoverable", "prunes objects");
			return;
		}
		case "update-ref": {
			if (args.includes("-d") || args.includes("--delete") || hasShort(args, "d")) {
				addClass(classes, "unrecoverable", "deletes a ref");
			}
			return;
		}
		case "filter-branch":
		case "filter-repo":
			addClass(classes, "unrecoverable", "rewrites history");
			return;
		case "clean":
			addClass(classes, "unrecoverable", "discards untracked files");
			return;
		case "reset":
			if (args.includes("--hard")) addClass(classes, "unrecoverable", "discards uncommitted changes");
			return;
		case "worktree": {
			if (args[0] === "remove" && (args.includes("--force") || hasShort(args, "f"))) {
				addClass(classes, "unrecoverable", "force-removes a worktree");
			}
			return;
		}
		case "rm":
			addClass(classes, "delete", "git rm removes files");
			return;
		case "tag": {
			if (args.includes("-d") || args.includes("--delete") || hasShort(args, "d")) {
				addClass(classes, "delete", "deletes a tag");
			}
			return;
		}
		case "remote": {
			if (args[0] === "prune") addClass(classes, "merged-cleanup", "prunes merged remote refs");
			if (args[0] === "remove" || args[0] === "rm") addClass(classes, "delete", "removes a remote");
			if (args[0] === "add" || args[0] === "set-url") addClass(classes, "upload", "points a remote at a new url");
			return;
		}
		case "config": {
			const reads = args.some((a) => a === "--get" || a === "--get-all" || a === "--get-regexp" || a === "--list" || a === "-l" || a === "get");
			const operands = args.filter((a) => !a.startsWith("-"));
			if (args.includes("--global") || args.includes("--system") || (!reads && operands.length >= 2)) {
				addClass(classes, "trust-store", "writes git configuration");
			}
			return;
		}
		case "rebase":
		case "difftool": {
			if (args.some((a) => a === "-x" || a === "--exec" || a.startsWith("--extcmd"))) {
				addClass(classes, "opaque", "git runs a command per step or diff");
			}
			return;
		}
		case "clone":
		case "init":
			// A new repo's config, hooks and template come from the call: `clone -c`
			// and `--config` run a program, and `--template` installs hooks git runs.
			addClass(classes, "opaque", "a new repo's config and hooks come from the call");
			return;
		case "ls-remote": {
			// -u is --upload-pack on this subcommand (on push it is --set-upstream).
			if (args.includes("-u") || args.some((a) => a.startsWith("--upload-pack"))) {
				addClass(classes, "opaque", "git runs a custom upload-pack");
			}
			return;
		}
		case "fetch": {
			if (args.some((a) => a.startsWith("--upload-pack"))) {
				addClass(classes, "opaque", "git runs a custom upload-pack");
			}
			return;
		}
		case "bisect": {
			if (args[0] === "run") addClass(classes, "opaque", "bisect runs a command per step");
			return;
		}
		case "submodule": {
			if (args[0] === "foreach") addClass(classes, "opaque", "submodule foreach runs a command");
			return;
		}
		default:
			if (!KNOWN_GIT.has(sub)) addClass(classes, "opaque", "unknown git subcommand (an alias)");
	}
}

const MAX_DEPTH = 3;

function classifyCommand(
	argv: string[],
	at: string,
	home: string,
	depth: number,
	out: { classes: Map<EffectClass, string>; network: boolean },
	segments: SegmentInfo[],
	prevLastWord: ShellWord | undefined,
): string {
	// Returns the cwd the next segment starts from.
	const classes = new Map<EffectClass, string>();
	let nextCwd: string | undefined;
	let cwd: string | undefined = at;
	const program = argv[0];
	const args = argv.slice(1);
	const base = baseName(program);

	if (DIRTY_PROGRAM.test(program) || program.startsWith("-") || PATH_SHAPED_PROGRAM.test(program) || EXTENSION_PROGRAM.test(program)) {
		addClass(classes, "opaque", "the command word is not a plain program");
	}
	// A keyword that cannot be stripped heads a construct the classifier cannot
	// read into; alone it is a closer and runs nothing.
	if (KEYWORD_OPAQUE.has(program) && argv.length > 1) {
		addClass(classes, "opaque", "a shell keyword heads the command");
	}

	// A word naming an interpreter, agent or privilege escaler counts in any
	// position: it may be the operand of a runner the classifier cannot unwrap.
	for (let i = 0; i < argv.length; i++) {
		const word = baseName(argv[i]);
		if (INTERPRETERS.has(word) || /^python\d*$/.test(word)) {
			addClass(classes, "opaque", `${word} runs code from arguments`);
		} else if (AGENT_LAUNCH.has(word)) {
			addClass(classes, "agent-launch", `${word} launches an agent or terminal`);
		} else if (PRIVILEGE_ANY.has(word)) {
			addClass(classes, "privilege", `${word} needs or grants privilege`);
		} else if (word === "awk" || word === "sed") {
			// awk's system() and sed's e command run shell commands.
			const programArg = argv[i + 1] ?? "";
			if (/system\s*\(/.test(programArg) || /(^|[\s,;])e([\s=]|$)/.test(programArg)) {
				addClass(classes, "opaque", `${word} program runs commands`);
			}
		}
	}

	// Path arguments: operands and redirection targets, resolved against the
	// tracked cwd. A variable, glob or brace in one is a word the shell will build.
	const paths: string[] = [];
	const collectPath = (word: string): void => {
		if (DIRTY_WORD.test(word)) {
			addClass(classes, "opaque", "variable or glob in a path argument");
			return;
		}
		const resolved = resolveArg(word, at, home);
		if (resolved === undefined) {
			addClass(classes, "opaque", "path argument cannot be resolved");
			return;
		}
		// A /dev path the shell can open as a network socket (`/dev/tcp/host/port`)
		// sends data to the network; only the known device files stay clean.
		if (resolved.startsWith("/dev/") && !DEV_DEVICE.test(resolved)) {
			addClass(classes, "opaque", "a device path the classifier cannot read");
			return;
		}
		const store = trustStoreHit(resolved, home);
		if (store) addClass(classes, "trust-store", `touches the trust store ${store}`);
		if (resolved === path.join(home, ".Trash") || resolved.startsWith(path.join(home, ".Trash") + "/")) {
			addClass(classes, "delete", "moves a file to the Trash");
		}
		paths.push(resolved);
	};

	let hasStdinRedirect = false;
	const operands: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === ">" || arg === ">>" || arg === "<") {
			if (arg === "<") hasStdinRedirect = true;
			if (args[i + 1] !== undefined) collectPath(args[i + 1]);
			i++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		operands.push(arg);
	}

	switch (base) {
		case "cd": {
			const target = operands[0];
			if (target !== undefined) {
				if (DIRTY_WORD.test(target)) {
					addClass(classes, "opaque", "cd target cannot be resolved");
					cwd = undefined;
				} else {
					const resolved = resolveArg(target, at, home);
					if (resolved === undefined) {
						addClass(classes, "opaque", "cd target cannot be resolved");
						cwd = undefined;
					} else {
						nextCwd = resolved;
						collectPath(target);
					}
				}
			} else {
				nextCwd = path.resolve(home);
			}
			break;
		}
		case "export":
		case "eval":
		case "source":
		case ".":
			addClass(classes, "opaque", `${base} builds or runs code at run time`);
			break;
		case "declare":
		case "typeset":
		case "local":
		case "readonly":
		case "read":
		case "mapfile":
		case "readarray":
		case "trap":
		case "hash":
		case "enable":
		case "alias":
		case "unalias":
		case "shopt":
		case "unset":
		case "builtin":
			// These builtins set exported variables (GIT_SSH_COMMAND, GIT_DIR,
			// CDPATH), register code that runs later (trap), or rebind a program
			// name (hash -p, alias). A NAME=value word is already opaque for the
			// same reason; these set the same variables without one.
			addClass(classes, "opaque", `${base} builds the environment or code at run time`);
			break;
		case "pushd":
		case "popd":
			// They move the cwd in a way the tracker does not follow.
			addClass(classes, "opaque", `${base} moves the cwd in a way the tracker does not follow`);
			break;
		case "printf": {
			// printf -v assigns the formatted text to a variable; the value is
			// built at run time, like any assignment the classifier cannot see.
			if (args.some((a) => a === "-v" || a.startsWith("-v"))) {
				addClass(classes, "opaque", "printf -v assigns a variable the shell builds at run time");
			}
			break;
		}
		case "set": {
			// set -a exports every assignment; any form outside the no-effect
			// list can export variables or run code, so it asks.
			if (!SET_NO_EFFECT_FORMS.has(args.join(" "))) {
				addClass(classes, "opaque", "set changes shell options that can export variables or run code");
			}
			break;
		}
		case "xargs":
			addClass(classes, "opaque", "xargs runs its input as a program");
			break;
		case "chmod": {
			if (args.some((a) => SET_ID_MODE.test(a) && !a.startsWith("-"))) {
				addClass(classes, "privilege", "chmod sets a set-id bit");
			}
			break;
		}
		case "defaults": {
			if (operands[0] === "write") addClass(classes, "trust-store", "defaults write edits machine state");
			break;
		}
		case "find": {
			if (args.includes("-delete")) addClass(classes, "delete", "find -delete removes files");
			if (args.includes("-exec")) addClass(classes, "opaque", "find -exec runs a program");
			break;
		}
		case "rsync": {
			if (args.some((a) => a.startsWith("--delete"))) addClass(classes, "delete", "rsync --delete removes files");
			if (args.includes("-e") || args.includes("--rsh")) addClass(classes, "opaque", "rsync runs a remote shell");
			if (operands.some((o) => !o.startsWith("/") && o.includes(":") && o.indexOf(":") < o.indexOf("/"))) {
				addClass(classes, "upload", "rsync copies to a remote host");
			}
			break;
		}
		case "tar": {
			if (args.some((a) => a.startsWith("--to-command") || a.startsWith("--use-compress-program"))) {
				addClass(classes, "opaque", "tar runs a command per file");
			}
			break;
		}
		case "curl":
		case "wget": {
			// The data flags and their values can be glued to the flag, and the
			// method rides on -X/--request the same way.
			const data = args.some((a) =>
				/^-[dFT]/.test(a) || a.startsWith("--data") || a.startsWith("--form") || a.startsWith("--json") ||
				a.startsWith("--post") || a.startsWith("--upload-file") ||
				(base === "wget" && (a.startsWith("--body-file") || a.startsWith("--body-data"))));
			let method: string | undefined;
			for (let i = 0; i < args.length && method === undefined; i++) {
				const a = args[i];
				if (a === "-X" || a === "--request") method = args[i + 1] ?? "";
				else if (a.startsWith("-X")) method = a.slice(2);
				else if (a.startsWith("--request")) method = a.slice(9);
				else if (base === "wget" && a.startsWith("--method")) method = a.slice(8);
			}
			const request = (method ?? "GET").replace(/^=/, "").toUpperCase();
			if (data || (request !== "GET" && request !== "HEAD" && request !== "")) {
				addClass(classes, "upload", "sends data or files to a url");
			}
			break;
		}
		case "ssh": {
			// A command after the host is executed remotely; a bare login sends nothing.
			if (args.length >= 2) addClass(classes, "upload", "runs a command on a remote host");
			break;
		}
		case "npm": {
			const sub = operands[0];
			if (NPM_SCRIPT_SUBS.has(sub)) addClass(classes, "opaque", "npm runs a package script");
			else if (sub === "uninstall") addClass(classes, "delete", "uninstalls a package");
			else if (sub !== undefined && !NPM_SAFE_SUBS.has(sub)) addClass(classes, "opaque", "unknown npm subcommand (a script alias)");
			break;
		}
		case "pip": {
			if (operands[0] === "install") addClass(classes, "opaque", "installs code as a package");
			break;
		}
		case "brew": {
			if (operands[0] === "install") addClass(classes, "opaque", "installs code as a formula");
			if (operands[0] === "uninstall") addClass(classes, "delete", "uninstalls a formula");
			break;
		}
		case "go": {
			if (["run", "test", "generate"].includes(operands[0] ?? "")) addClass(classes, "opaque", "go runs or generates code");
			break;
		}
		case "gh": {
			// gh's global flags sit before the subcommand; only these take a value.
			let j = 0;
			while (j < args.length && args[j].startsWith("-")) {
				if (args[j] === "-R" || args[j] === "--repo" || args[j] === "--hostname") j++;
				j++;
			}
			const sub = args[j] ?? "";
			const subArgs = args.slice(j + 1);
			ghClasses(sub, subArgs, classes);
			// -F on gh api is a form field, not a file; everywhere else it uploads one.
			if (sub !== "api") ghFileUpload(subArgs, classes);
			out.network = true;
			break;
		}
		case "git": {
			// findGits-style: every word named git starts its own invocation.
			// The -C state is per segment, not per git word: git itself runs only
			// the first invocation, and a later git word is an operand whose -C
			// would overwrite the tracked cwd, so any -C after the first asks.
			let sawOpaqueOption = false;
			let cdTarget: string | undefined;
			for (let i = 0; i < argv.length; i++) {
				if (baseName(argv[i]) !== "git") continue;
				const walk = gitSubcommandAt(argv, i + 1);
				// Only -C is understood among value options; every other one can point
				// git at agent-chosen config, programs or git dirs, and an unlisted
				// option may take a value or run code.
				if (walk.sawOpaqueOption) sawOpaqueOption = true;
				if (walk.cdTarget !== undefined) {
					if (cdTarget !== undefined) sawOpaqueOption = true;
					else cdTarget = walk.cdTarget;
				}
				const j = walk.at;
				const sub = argv[j] ?? "";
				const rest = argv.slice(j + 1);
				// The fence opens credentials for network calls, so a global option that
				// can choose config, programs or git dirs must ask the human.
				if (sawOpaqueOption) addClass(classes, "opaque", "a git global option can set config, programs or the git dir");
				if (["fetch", "pull", "push", "ls-remote"].includes(sub)) out.network = true;
				if (cdTarget !== undefined) {
					if (DIRTY_WORD.test(cdTarget)) {
						addClass(classes, "opaque", "git -C target cannot be resolved");
						cwd = undefined;
					} else {
						const resolved = resolveArg(cdTarget, at, home);
						if (resolved === undefined) {
							addClass(classes, "opaque", "git -C target cannot be resolved");
							cwd = undefined;
						} else {
							// -C sets only this git call's own cwd; the shell stays where
							// it was, so the tracked cwd for later segments does not move.
							cwd = resolved;
						}
					}
				}
				gitSubcommandGate(sub, rest, classes);
				gitClasses(sub, rest, classes);
			}
			break;
		}
		default:
			if (SHELLS.has(base)) {
				if (argv.length === 3 && argv[1] === "-c" && depth < MAX_DEPTH) {
					// A lone -c string is parsed, not blanket-denied.
					const inner = classify(argv[2], at, home, depth + 1);
					const innerClasses = [...inner.classes];
					for (let i = 0; i < innerClasses.length; i++) {
						addClass(classes, innerClasses[i], inner.why[i] ?? innerClasses[i]);
					}
					out.network = out.network || inner.networkCreds;
					segments.push(...inner.segments);
				} else if (argv.length === 1 || hasStdinRedirect || args.length > 0 || depth >= MAX_DEPTH) {
					// Bare (reads stdin), redirected, flags or operands beyond -c. A script
					// call is always opaque: the runner snapshots a lone one and classifies
					// the script's text instead, so the outer call never passes clean.
					addClass(classes, "opaque", "a shell reads a script or stdin");
				}
			} else if (OPERAND_RUNNERS.has(base)) {
				addClass(classes, "opaque", `${base} runs its operands as a command`);
			} else if (CONTAINERS.has(base)) {
				const sub = operands[0] ?? "";
				const softDelete = sub === "rm" || sub === "rmi" || args.includes("prune") || (sub === "volume" && args.includes("rm"));
				if (softDelete) addClass(classes, "delete", "removes a container object");
				else addClass(classes, "opaque", "a container front-end can run anything");
			} else if (DELETE_TOOLS.has(base)) {
				addClass(classes, "delete", `${base} removes files`);
			} else if (TRASH_MOVERS.has(base)) {
				// The Trash check runs in collectPath on the operands.
			} else if (PACKAGE_TOOLS.has(base)) {
				addClass(classes, "opaque", `${base} runs package scripts or builds code`);
			} else if (UPLOAD_TOOLS.has(base)) {
				addClass(classes, "upload", `${base} sends data to a remote`);
			} else if (TRUST_COMMANDS.has(base)) {
				addClass(classes, "trust-store", `${base} edits machine state`);
			}
	}

	// Default-deny: a program the classifier does not model may run code with the
	// fence's credentials, so it asks. A lone closer (fi, done) runs nothing, and
	// a lone pure number is an fd-redirect artifact (`>&2`, `2>&1`), never a
	// program; both stay as today.
	// A lone number is an fd-redirect artifact (`>&2`, `2>&1` cut at the `&`) only
	// when the whole word is the number and the segment before it ended in an
	// unquoted redirect operator; a quoted one is text, a path whose last part is a
	// number is a file, and a number in program position anywhere else runs a
	// program named by that number from PATH.
	const fdArtifact =
		argv.length === 1 &&
		/^\d+$/.test(program) &&
		prevLastWord !== undefined &&
		(prevLastWord.text.endsWith(">") || prevLastWord.text.endsWith("<")) &&
		prevLastWord.unquoted.endsWith("1");
	const runsNothing = argv.length === 1 && (base === "fi" || base === "done" || fdArtifact);
	if (!KNOWN_PROGRAMS.has(base) && !runsNothing) {
		addClass(classes, "opaque", `${base} is not a program the mandate knows`);
	}

	// Operands become paths last, so the rules above read a plain operand list.
	for (const operand of operands) collectPath(operand);
	// A sync command that may delete: the flag only appears on sync scripts.
	if (argv.some((word) => word === "--allow-delete" || word.startsWith("--allow-delete=")) &&
		argv.some((word) => /sync/i.test(word))) {
		addClass(classes, "sync-delete", "sync command with --allow-delete");
	}

	segments.push({ argv, cwd, classes: [...classes.keys()], paths });
	mergeInto(out.classes, classes);
	return nextCwd ?? at;
}

function mergeInto(target: Map<EffectClass, string>, source: Map<EffectClass, string>): void {
	for (const [cls, reason] of source) addClass(target, cls, reason);
}

export function classify(text: string, cwd: string, home: string, depth = 0): Classified {
	const split = splitShellWords(text);
	if (split.openQuote || split.blockComment || split.parenHashQuote || strictScanOpaque(text)) {
		return {
			classes: new Set<EffectClass>(["opaque"]),
			why: ["text the classifier cannot match to bash's quoting"],
			segments: [],
			networkCreds: false,
		};
	}
	const shape = mandateShapeOpaque(text);
	const out = { classes: new Map<EffectClass, string>(), network: false };
	// The pass shape is a class the call gains, not a verdict that replaces the
	// rest: the segments below still classify, so a call keeps every class it had
	// and only ever asks more.
	if (shape !== undefined) addClass(out.classes, "opaque", shape);
	const segments: SegmentInfo[] = [];
	let at = cwd;
	let prevLastWord: ShellWord | undefined;
	for (const words of split.commands) {
		// The pass shape's other half: the program of every segment. A wrapper, a
		// construct keyword or any other program in that position runs code the
		// classifier does not model, so the call asks however clean the rest is.
		const program = words[0]?.text;
		if (program === undefined || !MANDATE_PROGRAMS.has(program)) {
			addClass(out.classes, "opaque", `${program ?? "an empty command"} is not git or gh`);
		}
		const splitWords = splitAttachedRedirects(words);
		const texts = splitWords.map((word) => word.text);
		const { argv, assignments, unsure } = unwrapWrappers(texts);
		if (assignments) addClass(out.classes, "opaque", "env assignments before the command");
		if (unsure) addClass(out.classes, "opaque", "a wrapper form that cannot be unwrapped");
		// A word the shell runs as a program must be plain text: a quoted or
		// escaped program word looks the same to the classifier, but bash runs a
		// program named by the text from PATH, and PATH can hold temp folders the
		// fence can write. The walk stops at the first word that is not an
		// assignment, a construct keyword or a wrapper: that word is the program.
		let programPos = true;
		for (const word of splitWords) {
			if (!programPos) break;
			if (word.unquoted.includes("0")) {
				addClass(out.classes, "opaque", "a program word is quoted or escaped");
				break;
			}
			if (ASSIGNMENT.test(word.text)) {
				programPos = false;
				continue;
			}
			if (KEYWORD_STRIP.has(word.text) || WRAPPERS.has(baseName(word.text))) continue;
			programPos = false;
		}
		// A word holding an unquoted redirect char that is not one of the operator
		// tokens the redirect loop handles fails closed: the shell would read it
		// differently than the classifier does.
		for (const word of splitWords) {
			if (hasUnquotedRedirectChar(word) && !REDIRECT_TOKENS.has(word.text)) {
				addClass(out.classes, "opaque", "a redirect word the classifier cannot split");
				break;
			}
		}
		if (argv.length === 0) {
			// A segment that unwraps to no program ran nothing only if every word
			// was a construct keyword; a bare wrapper (env, nohup, exec, time) is not.
			if (!splitWords.every((word) => KEYWORD_STRIP.has(word.text))) {
				addClass(out.classes, "opaque", "a wrapper with no command");
			}
		} else {
			at = classifyCommand(argv, at, home, depth, out, segments, prevLastWord);
		}
		prevLastWord = splitWords[splitWords.length - 1];
	}
	return {
		classes: new Set<EffectClass>(out.classes.keys()),
		why: [...out.classes.values()],
		segments,
		networkCreds: out.network,
	};
}
