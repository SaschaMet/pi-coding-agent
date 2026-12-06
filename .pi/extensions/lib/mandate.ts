import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, ModelSelectEvent } from "@earendil-works/pi-coding-agent";
import { evaluateToolCall, splitShellWords, type ShellWord } from "../../security/guard-core.ts";
import { policy } from "../../security/policy.ts";
import { isWithinRoot, resolvePathWithRealAncestor } from "./extension-helpers.ts";
import { leadEvidence, type LeadFacts } from "./sandbox-bash.ts";
import { defaultLocalRolesPath, defaultModelRolesPath, loadModelRoles, rolesForModel, type ModelRoles } from "./model-roles.ts";
import { GIT_NO_VALUE_OPTIONS, GIT_OPTIONS_WITH_VALUE, gitRemoteOperands } from "./command-effects.ts";
import { HARD_CLASSES, SOFT_CLASSES, snapshotFolder, type Mandate } from "./mandate-file.ts";
import { PROTECTED_CONFIG_ENTRIES } from "./protected-config.ts";

// The orchestrator proof, the session latch, and the session wiring behind
// them. The proof is a pure decision over facts the caller gathers fresh at
// every decision (flag, session facts, env, model, role files); only the latch
// carries state between calls. Fail closed: every missing marker, and every
// error folded into the facts, means the session is not the orchestrator.

// Flags that change how a push runs, not where it lands.
const PUSH_PLAIN_FLAGS = new Set([
	"-u", "--set-upstream", "-q", "--quiet", "-v", "--verbose", "--porcelain", "--follow-tags", "--atomic", "--no-verify",
]);

export interface ProofFacts {
	/** The --orchestrator CLI flag, true only in a session the human started. */
	flag: boolean;
	/** The human-presence evidence, exactly what leadEvidence judges. */
	lead: LeadFacts;
	/** The live process env: the exec-time markers a child cannot fake. */
	env: NodeJS.ProcessEnv;
	/** The /mandate off pause. */
	paused: boolean;
	/** True after any model_select fired once the session had started. */
	modelSwitched: boolean;
	/** The session's current model; undefined before the first turn. */
	model: { provider: string; id: string } | undefined;
	/** The loaded role files, or the load error (a session that cannot read them is not the orchestrator). */
	roles: ModelRoles | Error;
}

/** Whether this session may decide under the mandate, and if not, the first missing proof. */
export function orchestratorProof(facts: ProofFacts): { ok: true } | { ok: false; missing: string } {
	if (!facts.flag) return { ok: false, missing: "no --orchestrator flag" };
	const lead = leadEvidence(facts.lead);
	if (!lead.ok) return { ok: false, missing: lead.missing };
	if (facts.env.CMUX_PI_LEAD === "1") return { ok: false, missing: "a cmux lead" };
	if (facts.env.NONO_CAP_FILE) return { ok: false, missing: "runs inside the sandbox" };
	if (facts.paused) return { ok: false, missing: "mandate paused (/mandate off)" };
	if (facts.modelSwitched) return { ok: false, missing: "mandate ended: model switched" };
	if (facts.model === undefined) return { ok: false, missing: "no model" };
	const id = `${facts.model.provider}/${facts.model.id}`;
	if (!/^claude-fable-/.test(facts.model.id)) {
		return { ok: false, missing: `model ${id} is not a Fable model` };
	}
	if (facts.roles instanceof Error) {
		return { ok: false, missing: `model roles cannot be read (${facts.roles.message})` };
	}
	if (!rolesForModel(facts.roles, id).includes("orchestrator")) {
		return { ok: false, missing: `model ${id} is not an orchestrator model` };
	}
	return { ok: true };
}

export interface MandateLatchState {
	/** False until session_start arms the model_select listener. */
	armed: boolean;
	/** True after any model_select fired while armed. */
	switched: boolean;
	/** True after /mandate off until /mandate on. */
	paused: boolean;
}

/**
 * The session latch: the one-way "model switched" trip plus the /mandate off
 * pause. A model_select that arrives before session_start is the session's
 * start-up model resolution, not a mid-session switch, so it is ignored. Every
 * model_select after it trips the latch — even a switch back to the same model,
 * because the proof re-reads the session anyway and "switched away and back"
 * must not read as "never switched".
 */
export class MandateSession {
	private armed = false;
	private switched = false;
	private paused = false;

	sessionStart(): void {
		this.armed = true;
	}

	modelSelect(_event: { source: string }): void {
		if (!this.armed) return;
		this.switched = true;
	}

	off(): void {
		this.paused = true;
	}

	/**
	 * Re-arm only when the caller's proof — computed without the latch —
	 * passes for the current model: the human's "on" never overrides a session
	 * that still fails the pin.
	 */
	on(proofOk: boolean): void {
		if (!proofOk) return;
		this.armed = true;
		this.switched = false;
		this.paused = false;
	}

	state(): MandateLatchState {
		return { armed: this.armed, switched: this.switched, paused: this.paused };
	}
}

/**
 * The mandate's session wiring: the --orchestrator flag, the switch latch with
 * its session_start/model_select listeners, and a proof that re-reads the live
 * session (model, env, role files) on every call — only the latch state
 * persists. The extension keeps the /mandate command and the pass decision.
 */
export function wireMandate(pi: ExtensionAPI): {
	session: MandateSession;
	proofFor: (ctx: ExtensionContext, options?: { ignoreLatch?: boolean }) => { ok: true } | { ok: false; missing: string };
} {
	const session = new MandateSession();
	pi.registerFlag("orchestrator", {
		description: "Mark this session as the orchestrator whose mandate file may pass run_outside_sandbox dialogs",
		type: "boolean",
	});
	pi.on("session_start", async () => {
		session.sessionStart();
	});
	pi.on("model_select", async (event: ModelSelectEvent) => {
		session.modelSelect(event);
	});

	// A fact that cannot be read is a fact that fails the proof, never a crash.
	const safelyRead = <T,>(read: () => T, fallback: T): T => {
		try {
			return read();
		} catch {
			return fallback;
		}
	};

	// LeadFacts gathered exactly as sandbox_grant gathers them: the live env,
	// the session's UI and mode, the registered tools and the readable prompt.
	const leadFacts = (ctx: ExtensionContext): LeadFacts => ({
		env: process.env,
		hasUI: ctx.hasUI,
		mode: ctx.mode,
		tools: safelyRead(() => pi.getAllTools(), []),
		systemPrompt: safelyRead(() => ctx.getSystemPrompt(), undefined),
	});

	// The role files are loaded fresh at every decision, so a human edit lands
	// on the next look; a load failure is a missing proof, not a crash.
	const loadRoles = (): ModelRoles | Error => {
		try {
			return loadModelRoles(defaultModelRolesPath(), defaultLocalRolesPath());
		} catch (error) {
			return error instanceof Error ? error : new Error(String(error));
		}
	};

	const proofFor = (
		ctx: ExtensionContext,
		options: { ignoreLatch?: boolean } = {},
	): { ok: true } | { ok: false; missing: string } => {
		const latch = session.state();
		return orchestratorProof({
			flag: pi.getFlag("orchestrator") === true,
			lead: leadFacts(ctx),
			env: process.env,
			// /mandate on judges the session without the latch: a re-arm must
			// be possible exactly when everything else passes.
			paused: options.ignoreLatch ? false : latch.paused,
			modelSwitched: options.ignoreLatch ? false : latch.switched,
			model: ctx.model === undefined ? undefined : { provider: ctx.model.provider, id: ctx.model.id },
			roles: loadRoles(),
		});
	};

	return { session, proofFor };
}

export interface MandateClassifiedSegment {
	/** The tracked cwd of this segment (after cd and -C). */
	cwd: string;
	/** The classes this segment carries. */
	classes: readonly string[];
	/** The segment's path arguments, already absolute. */
	paths: readonly string[];
	/** The segment's words as the classifier split them; absent from minimal mocks. */
	argv?: readonly string[];
}

export interface MandateDecisionDeps {
	/** Loads the mandate file fresh; "no file" is the silent off state. */
	loadMandate: () => { ok: true; mandate: Mandate; sha256: string } | { ok: false; reason: string };
	/** The orchestrator proof for this session. */
	proof: () => { ok: true } | { ok: false; missing: string };
	/** Classifies the command text; segments and networkCreds are optional extras the caller may supply. */
	classify: (text: string, cwd: string) => {
		classes: readonly string[];
		networkCreds?: boolean;
		segments?: readonly MandateClassifiedSegment[];
	};
	/** The git checkout of a cwd, or undefined when it is not in one. */
	checkout: (cwd: string) => { top: string; commonDir: string } | undefined;
	/** The host platform: the fence's in-root denies exist only on macOS. */
	platform: string;
	/** The clock, for the rolling rate window. */
	now: () => number;
	/** The folder private script copies are written into; read per call. */
	snapshotDir?: () => string;
	/** One read-only `gh pr view` over the argv the check builds; the real reader runs gh outside every sandbox. */
	prView?: MandatePrView;
	/** The remote's default branch as git records it, or undefined when it cannot be read. */
	defaultBranchOf?: (cwd: string, remote: string) => string | undefined;
	/** The remote names this checkout configures, or undefined when the read fails. */
	configuredRemotesOf?: (cwd: string) => readonly string[] | undefined;
}

/** One read-only `gh pr view`: the argv after the gh binary, and the parsed `--json` fields or the failure. */
export type MandatePrView = (
	argv: readonly string[],
) => { ok: true; fields: Record<string, unknown> } | { ok: false; reason: string };

export type MandateDecisionResult =
	/** A miss with no reason is silent (no file): the dialog shows as today. */
	| { kind: "miss"; reason?: string }
	/** The script text itself is denied: the call is refused, not asked. */
	| { kind: "refuse"; reason: string }
	| {
			kind: "pass";
			classes: readonly string[];
			/** The repo entry that allowed the soft classes, else the checkout. */
			repo: string;
			/** The call's checkout top: the fence's write reach. */
			top: string;
			variant: "net" | "plain";
			mandateSha256: string;
			/** Present only when the call was a lone script invocation: the private copy that runs. */
			snapshot?: { file: string; sha256: string; runCommand: string };
			/** The command the fence runs when it differs from the typed one: a merge with its head pinned. */
			runCommand?: string;
		};

const HOUR_MS = 60 * 60 * 1000;

// The remote git uses when a command names none.
const DEFAULT_REMOTE = "origin";

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const SNAPSHOT_MAX_BYTES = 64 * 1024;

// Chars that make a script path a word the shell builds at run time instead
// of a name the runner can resolve itself.
const SCRIPT_DIRTY = /[$~*?`<>#]/;

// A script call the runner can replace with a checked copy: the whole command
// is `bash|sh <literal path> [args]` or `./<literal path> [args]`. Anything
// else — another shell, a wrapper, a flag, a second command, a path the
// runner cannot resolve literally — is judged as the typed command and keeps
// the classifier's own verdict.
interface ScriptInvocation {
	file: string;
	args: readonly string[];
}

// The word is a literal only when every character sat outside quotes and
// escapes; anything else the shell builds at run time.
const literalWord = (word: ShellWord): string | undefined => {
	if (word.text === "" || !/^1+$/.test(word.unquoted) || SCRIPT_DIRTY.test(word.text)) return undefined;
	return word.text;
};

// Args may be quoted (re-quoting them is the point), but an unquoted
// variable, substitution, redirect or glob would change meaning between the
// typed command and the copy — the shell would expand it, the copy would
// pass it literally — so the call is not snapshotted at all.
const argWord = (word: ShellWord): string | undefined => {
	for (let i = 0; i < word.text.length; i++) {
		if (word.unquoted[i] === "0") continue;
		const char = word.text[i];
		if (char === "$" || char === "`" || char === "<" || char === ">" || char === "*" || char === "?" || char === "[") {
			return undefined;
		}
		if (char === "~" && i === 0) return undefined;
	}
	return word.text;
};

/** The lone script invocation a snapshot can replace, or undefined. */
function scriptInvocation(command: string, cwd: string): ScriptInvocation | undefined {
	// A leading or trailing separator changes how the command runs (subshell,
	// background, pipe) while the word list looks unchanged, so it disqualifies.
	const trimmed = command.trim();
	if (trimmed === "" || /^[;&|()\n]/.test(trimmed) || /[;&|()\n]$/.test(trimmed)) return undefined;
	const split = splitShellWords(command);
	if (split.openQuote !== undefined || split.blockComment || split.parenHashQuote) return undefined;
	if (split.commands.length !== 1) return undefined;
	const words = split.commands[0];
	const head = words.length > 0 ? literalWord(words[0]) : undefined;
	if (head === undefined) return undefined;
	let scriptPath: string;
	let argStart: number;
	if (head === "bash" || head === "sh") {
		if (words.length < 2) return undefined;
		const candidate = literalWord(words[1]);
		// A flag is not a script path; those calls keep the typed-command route.
		if (candidate === undefined || candidate.startsWith("-")) return undefined;
		scriptPath = candidate;
		argStart = 2;
	} else if (head.startsWith("./")) {
		scriptPath = head;
		argStart = 1;
	} else {
		return undefined;
	}
	const args: string[] = [];
	for (const word of words.slice(argStart)) {
		const text = argWord(word);
		if (text === undefined) return undefined;
		args.push(text);
	}
	return { file: path.isAbsolute(scriptPath) ? scriptPath : path.resolve(cwd, scriptPath), args };
}

// One read of the script: no symlink (the link could point anywhere), a
// regular file, a hard size cap and strict UTF-8, so the checked bytes are
// exactly the bytes that run. Every problem is the class that fail-closes.
function readScriptText(file: string): { ok: true; text: string } | { ok: false } {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		const stats = fs.fstatSync(fd);
		if (!stats.isFile()) return { ok: false };
		if (stats.size > SNAPSHOT_MAX_BYTES) return { ok: false };
		// One byte over the cap is still read, so a file that grew between the
		// stat and the read is caught here and not excused by its old size.
		const buffer = Buffer.alloc(SNAPSHOT_MAX_BYTES + 1);
		const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
		if (read > SNAPSHOT_MAX_BYTES) return { ok: false };
		return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, read)) };
	} catch {
		return { ok: false };
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// A failed close cannot change the bytes already judged.
			}
		}
	}
}

// The branch a bare `git push` would push; without it every bare push is
// denied. Read from the call's cwd the same way the typed-command guard
// reads it, so a script line is judged exactly as the typed line would be.
function branchOf(cwd: string): string | undefined {
	try {
		const out = execFileSync("git", ["-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"], {
			encoding: "utf8",
			timeout: 2000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return out.trim() || undefined;
	} catch {
		return undefined;
	}
}

const quoteWord = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
// The private copy: a fresh random name, 0600 in a 0700 folder, written only
// after every check has passed, so no miss or refusal can ever leave one.
// Only these bytes, not the file the call named, reach the fence.
function writeSnapshot(
	text: string,
	args: readonly string[],
	folder: string,
): { file: string; sha256: string; runCommand: string } {
	const dir = path.resolve(folder);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.chmodSync(dir, 0o700);
	const file = path.join(dir, `${crypto.randomBytes(16).toString("hex")}.sh`);
	try {
		fs.writeFileSync(file, text, { mode: 0o600 });
		fs.chmodSync(file, 0o600);
	} catch (error) {
		// A half-written copy is not a checked one; leave nothing behind.
		try {
			fs.rmSync(file, { force: true });
		} catch {
			// The session-start sweep is the backstop.
			}
		throw error;
	}
	return {
		file,
		sha256: crypto.createHash("sha256").update(text).digest("hex"),
		runCommand: ["/bin/bash", quoteWord(file), ...args.map(quoteWord)].join(" "),
	};
}

const PR_JSON_FIELDS = "url,labels,files,changedFiles,headRefOid,baseRefName";
const GH_MERGE_PATH = /^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge$/;
const GITHUB_PR_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/\d+$/;
// A git object id: hex, long enough not to be a flag or a word. The value is
// pasted into the command the fence runs, so anything else is a refusal, not
// an injection surface.
const GIT_SHA = /^[0-9a-f]{6,64}$/i;

// One pr-merge form as the classifier saw it: which of the three shapes it
// is, the selector and repo flags the view argv carries verbatim, and the
// typed flags that skip review or pin a head.
interface MergeInvocation {
	kind: "merge" | "review" | "api";
	selector: string;
	repoArgs: readonly string[];
	typedRepo: string | undefined;
	auto: boolean;
	admin: boolean;
	hostname: string | undefined;
	matchHead: string | undefined;
	apiSha: string | undefined;
}

// The value flags gh's merge and review read: the next word (or the =value)
// belongs to the flag, not to the positional list, so the parser consumes it.
// A value flag the table does not know would shift the PR gh merges away
// from the one the check viewed, so the table is closed: anything else a
// word starting with `-` can be, an attached short form, or a second
// positional fails closed.
const PR_VALUE_FLAGS = new Set([
	"-R",
	"--repo",
	"--hostname",
	"--match-head-commit",
	"-t",
	"--subject",
	"-b",
	"--body",
	"-F",
	"--body-file",
	"-A",
	"--author-email",
]);
// Same short letter, different meaning per subcommand, so the no-value table
// is keyed by the subcommand the way gh keys its own flags.
const PR_NO_VALUE_FLAGS: Record<"merge" | "review", ReadonlySet<string>> = {
	merge: new Set(["--squash", "-s", "--merge", "-m", "--rebase", "-r", "--auto", "--admin", "--delete-branch", "-d"]),
	review: new Set(["--approve", "-a", "--comment", "-c", "--request-changes", "-r"]),
};

function mergeInvocation(argv: readonly string[]): MergeInvocation | undefined {
	const program = argv[0] ?? "";
	if (program !== "gh" && program.slice(program.lastIndexOf("/") + 1) !== "gh") return undefined;
	if (argv[1] === "pr" && (argv[2] === "merge" || argv[2] === "review")) {
		const kind = argv[2];
		let selector: string | undefined;
		const repoArgs: string[] = [];
		let typedRepo: string | undefined;
		let auto = false;
		let admin = false;
		let hostname: string | undefined;
		let matchHead: string | undefined;
		const takeValue = (flag: string, value: string): void => {
			if (flag === "-R" || flag === "--repo") {
				repoArgs.push(flag, value);
				typedRepo = value;
			} else if (flag === "--hostname") {
				hostname = value;
			} else if (flag === "--match-head-commit") {
				matchHead = value;
			}
		};
		for (let i = 3; i < argv.length; i++) {
			const arg = argv[i] ?? "";
			if (PR_VALUE_FLAGS.has(arg)) {
				takeValue(arg, argv[i + 1] ?? "");
				i++;
				continue;
			}
			const equals = arg.indexOf("=");
			if (arg.startsWith("--") && equals > 2 && PR_VALUE_FLAGS.has(arg.slice(0, equals))) {
				const flag = arg.slice(0, equals);
				const value = arg.slice(equals + 1);
				if (flag === "--repo") {
					repoArgs.push(arg);
					typedRepo = value;
			} else {
					takeValue(flag, value);
			}
				continue;
			}
			if (PR_NO_VALUE_FLAGS[kind].has(arg)) {
				if (arg === "--auto") auto = true;
				if (arg === "--admin") admin = true;
				continue;
			}
			// An unknown flag, an attached short form, a =value on a no-value
			// flag: none of these can be read safely.
			if (arg.startsWith("-")) return undefined;
			if (selector === undefined) {
				selector = arg;
				continue;
			}
			// A second positional names a second PR.
			return undefined;
		}
		if (selector === undefined) return undefined;
		return { kind, selector, repoArgs, typedRepo, auto, admin, hostname, matchHead, apiSha: undefined };
	}
	if (argv[1] === "api") {
		let method = "GET";
		let apiPath: string | undefined;
		let apiSha: string | undefined;
		const takeField = (value: string): void => {
			if (value.startsWith("sha=")) apiSha = value.slice(4);
		};
		for (let i = 2; i < argv.length; i++) {
			const arg = argv[i] ?? "";
			if (arg === "-X" || arg === "--method") {
				method = (argv[i + 1] ?? "GET").toUpperCase();
				i++;
				continue;
			}
			if (/^-X(.+)$/.test(arg)) {
				method = RegExp.$1.toUpperCase();
				continue;
			}
			if (/^--method=(.+)$/.test(arg)) {
				method = RegExp.$1.toUpperCase();
				continue;
			}
			if (arg === "-f" || arg === "-F" || arg === "--field" || arg === "--raw-field") {
				takeField(argv[i + 1] ?? "");
				i++;
				continue;
			}
			if (/^--(field|raw-field)=(.*)$/.test(arg)) {
				takeField(RegExp.$2);
				continue;
			}
			if (/^-[fF](.+)$/.test(arg)) {
				takeField(RegExp.$1);
				continue;
			}
			// With --input gh sends the file as the body and moves -f fields into the
			// query string, so a checked sha= would not be the one the merge carries.
			if (arg === "--input" || arg.startsWith("--input=")) return undefined;
			if (arg === "-H") {
				i++;
				continue;
			}
			if (/^-H(.+)$/.test(arg)) continue;
			// Any other flag can hide a value or a method the check cannot read.
			if (arg.startsWith("-")) return undefined;
			if (apiPath === undefined) {
				apiPath = arg;
				continue;
			}
			return undefined;
		}
		const match = apiPath === undefined ? undefined : GH_MERGE_PATH.exec(apiPath);
		// PUT is the one write method the merge path classifies under; anything
		// else here means the classifier and this parser disagree, which fails closed.
		if (match === null || match === undefined || method !== "PUT") return undefined;
		const repo = `${match[1]}/${match[2]}`;
		return {
			kind: "api",
			selector: `https://github.com/${repo}/pull/${match[3]}`,
			repoArgs: [],
			typedRepo: repo,
			auto: false,
			admin: false,
			hostname: undefined,
			matchHead: undefined,
			apiSha,
		};
	}
	return undefined;
}

// A comment can hide a second command behind the words the checks read, and
// the pinned command cannot carry one, so commented text fails closed.
function hasShellComment(text: string): boolean {
	let quote: "'" | '"' | undefined;
	let prev = " ";
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quote !== undefined) {
			if (char === quote) quote = undefined;
			else if (char === "\\" && quote === '"') i++;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (char === "\\" && i + 1 < text.length) {
			i++;
			prev = text[i];
			continue;
		}
		if (char === "#" && /[ \t\n;&|(]/.test(prev)) return true;
		prev = char;
	}
	return false;
}

// Built-in security paths, on top of the protected `.pi` entries: the audit
// ledger and skill permissions agents must not see rewritten, and the folders
// that hold executable or build wiring, the manifests and the workflows.
const SECURITY_PATH_PREFIXES = [".pi/skill-audit/", "scripts/", ".github/"];
const SECURITY_PATH_EXACT = new Set(["package.json", "package-lock.json"]);
const SKILL_PERMISSIONS_FILE = /^\.pi\/skills\/[^/]+\/pi-permissions\.json$/;

function isSecurityFilePath(changed: string, extra: readonly string[]): boolean {
	if (SECURITY_PATH_EXACT.has(changed) || SKILL_PERMISSIONS_FILE.test(changed)) return true;
	const segments = changed.split("/");
	for (let i = 0; i + 1 < segments.length; i++) {
		// A `.pi` folder anywhere in the tree carries the same code and rules as
		// the project's own; the segment below it decides.
		if (segments[i] === ".pi" && (PROTECTED_CONFIG_ENTRIES as readonly string[]).includes(segments[i + 1] ?? "")) {
			return true;
		}
	}
	return [...SECURITY_PATH_PREFIXES, ...extra].some((prefix) => changed.startsWith(prefix));
}

// One field of one JSON array entry, as gh's own --json shapes carry them
// (labels by name, files by path); anything else reads as missing.
function entryString(entry: unknown, key: string): string | undefined {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
	const value = (entry as Record<string, unknown>)[key];
	return typeof value === "string" ? value : undefined;
}

/**
 * The decision procedure over injected inputs, in order: latch, file, proof,
 * roots and checkout, platform, rate, classes, soft-class allow. Every miss
 * names its reason except the silent no-file one; the caller shows the dialog.
 */
export function mandateDecision(input: {
	command: string;
	cwd: string;
	latch: { paused: boolean; switched: boolean };
	/** Timestamps of the passes this session; the hour window slides, the session count never does. */
	rate: { passesAt: readonly number[] };
	deps: MandateDecisionDeps;
}): MandateDecisionResult {
	// 1. Session latch: a paused or ended mandate is off before anything else.
	if (input.latch.paused) return { kind: "miss", reason: "mandate paused (/mandate off)" };
	if (input.latch.switched) return { kind: "miss", reason: "mandate ended: model switched" };

	// 2. File: a missing file is the normal off state (silent); any other
	// problem is shown so the human can fix it.
	const loaded = input.deps.loadMandate();
	if (!loaded.ok) {
		return loaded.reason === "no file" ? { kind: "miss" } : { kind: "miss", reason: loaded.reason };
	}
	if (!loaded.mandate.enabled) return { kind: "miss", reason: "mandate disabled (enabled false)" };

	// 4-5. Orchestrator proof: flag, human presence, env, model pin.
	const proof = input.deps.proof();
	if (!proof.ok) return { kind: "miss", reason: proof.missing };

	// 6. Roots and checkout: the fence's write reach is the call's checkout.
	// The lookups of one decision are cached by resolved path, so a call with
	// several git segments in one folder costs one lookup.
	const checkoutCache = new Map<string, { top: string; commonDir: string } | undefined>();
	const checkoutAt = (cwd: string): { top: string; commonDir: string } | undefined => {
		if (!checkoutCache.has(cwd)) checkoutCache.set(cwd, input.deps.checkout(cwd));
		return checkoutCache.get(cwd);
	};
	const realCwd = resolvePathWithRealAncestor(input.cwd);
	if (!loaded.mandate.roots.some((root) => isWithinRoot(realCwd, root))) {
		return { kind: "miss", reason: `outside roots (${input.cwd} is not inside any root)` };
	}
	const checkout = checkoutAt(realCwd);
	if (checkout === undefined) return { kind: "miss", reason: `not a git checkout (${input.cwd})` };

	// 6a. Platform: without in-root denies the fence is no fence.
	if (input.deps.platform !== "darwin") {
		return { kind: "miss", reason: `mandate: the write fence has no in-root denies on ${input.deps.platform}` };
	}

	// 7. Rate: counters live in memory only; the hour window slides.
	const now = input.deps.now();
	const inHour = input.rate.passesAt.filter((at) => now - at < HOUR_MS).length;
	if (inHour >= loaded.mandate.limits.perHour || input.rate.passesAt.length >= loaded.mandate.limits.perSession) {
		return { kind: "miss", reason: "rate limit" };
	}

	// 8. Snapshot and guard: a lone script call is read once and judged as
	// text — guard-core first, because its deny refuses the call outright — and
	// the same text then replaces the typed command for every later check.
	// A file that cannot be read exactly once is the class that fail-closes.
	let judged: { text: string; args: readonly string[] } | undefined;
	const invocation = scriptInvocation(input.command, input.cwd);
	if (invocation !== undefined) {
		const read = readScriptText(invocation.file);
		if (!read.ok) return { kind: "miss", reason: "opaque" };
		const verdict = evaluateToolCall(
			{
				tool: "run_outside_sandbox",
				input: { command: read.text },
				cwd: input.cwd,
				home: os.homedir(),
				getCurrentBranch: () => branchOf(input.cwd),
			},
			policy,
		);
		if (verdict.decision === "deny") return { kind: "refuse", reason: verdict.reason };
		judged = { text: read.text, args: invocation.args };
	}

	// 9. Classify: hard classes always ask the human, so the reason lists them.
	const classified = input.deps.classify(judged?.text ?? input.command, input.cwd);
	const classes = [...classified.classes];
	const hard = classes.filter((name) => (HARD_CLASSES as readonly string[]).includes(name));
	if (hard.length > 0) return { kind: "miss", reason: hard.join(", ") };

	// 9a. Every git or gh segment must run in the call's own checkout — the same
	// top and git dir. A folder the agent can write may hold a planted git dir
	// whose config runs programs, and git uses it when the call passes --bare
	// or runs there; gh runs git in its own cwd, so it reaches the same dir.
	// A bare dir has no checkout of the call's own, so it misses.
	const segments = classified.segments ?? [
		{ cwd: input.cwd, classes, paths: [] as readonly string[] },
	];
	for (const segment of segments) {
		const argv = segment.argv ?? [];
		if (argv[0] !== "git" && argv[0] !== "gh") continue;
		if (segment.cwd === undefined) {
			return { kind: "miss", reason: "opaque (git would run outside the call's checkout)" };
		}
		const segCheckout = checkoutAt(resolvePathWithRealAncestor(segment.cwd));
		if (segCheckout === undefined || segCheckout.top !== checkout.top || segCheckout.commonDir !== checkout.commonDir) {
			return { kind: "miss", reason: "opaque (git would run outside the call's checkout)" };
		}
	}

	// 9b. A remote operand must name a remote this checkout configures. git reads a
	// word that is not a configured remote as a path, so it would run inside another
	// repository whose config and hooks then apply. The names are read once per call
	// and compared as strings: a case-folding disk answers a ref of the other
	// remote, so no file-system read may decide this. A command that names no remote
	// defaults to `origin`, so that name has to be configured too. An unreadable
	// list is unknown, not safe, so it asks too.
	const remoteCache = new Map<string, readonly string[] | undefined>();
	for (const segment of segments) {
		const operands = gitRemoteOperands(segment.argv ?? []);
		if (operands === undefined) continue;
		const cwd = resolvePathWithRealAncestor(segment.cwd);
		if (!remoteCache.has(cwd)) remoteCache.set(cwd, input.deps.configuredRemotesOf?.(cwd));
		const configured = remoteCache.get(cwd);
		if (configured === undefined) {
			return { kind: "miss", reason: "opaque (the configured remotes cannot be read)" };
		}
		const wanted = operands[0] ?? DEFAULT_REMOTE;
		if (!configured.includes(wanted)) {
			return { kind: "miss", reason: `opaque (the git remote ${wanted} is not configured)` };
		}
	}

	// The remote's default branch: a fixed branch list cannot know a repo whose
	// default is develop or trunk, so every push whose destination the branch
	// rules left clean is compared with the remote's own HEAD. An unread
	// default is unknown, not safe, so a failed read asks too.
	for (const segment of segments) {
		const argv = segment.argv ?? [];
		if (argv[0] !== "git" || !argv.includes("push")) continue;
		// Find push the way the classifier does, past the options git itself takes.
		let at = 1;
		while (at < argv.length && argv[at].startsWith("-") && argv[at] !== "--") {
			const option = argv[at];
			// A value option git adds later would leave its value to be read as
			// the subcommand and misplace push, so an option not known to take
			// no value fails closed.
			if (!GIT_OPTIONS_WITH_VALUE.has(option) && !option.includes("=") && !GIT_NO_VALUE_OPTIONS.has(option)) {
				return { kind: "miss", reason: "default-push (a git option the push check cannot place)" };
			}
			at += GIT_OPTIONS_WITH_VALUE.has(option) ? 2 : 1;
		}
		if (argv[at] !== "push") {
			return { kind: "miss", reason: "default-push (the push check cannot place the push subcommand)" };
		}
		// These flags change how a push runs, not where it lands; any other flag
		// can hide a destination or a force and stays unreadable.
		const rest = argv.slice(at + 1);
		let first = 0;
		while (first < rest.length && PUSH_PLAIN_FLAGS.has(rest[first])) first++;
		const [remote, ...refspecs] = rest.slice(first);
		// A bare push or a bare remote is already the hard class above.
		if (refspecs.length === 0) continue;
		if (remote === undefined || remote.startsWith("-") || refspecs.some((word) => word.startsWith("-"))) {
			return { kind: "miss", reason: "default-push (a flag the push check cannot read)" };
		}
		const destinations = refspecs.map((refspec) => {
			const colon = refspec.indexOf(":");
			const destination = colon === -1 ? refspec : refspec.slice(colon + 1);
			// git resolves a bare destination against refs/heads/ and accepts the
		// spelled-out forms, so all three spellings compare as the branch name.
			return destination.replace(/^refs\/heads\//, "").replace(/^heads\//, "");
		});
		const read = input.deps.defaultBranchOf;
		const branch = read === undefined ? undefined : read(segment.cwd, remote);
		if (branch === undefined) {
			return { kind: "miss", reason: "default-push (the remote's default branch cannot be read)" };
		}
		if (destinations.some((destination) => destination === branch)) {
			return { kind: "miss", reason: `default-push (${branch} is the remote's default branch)` };
		}
	}

	// 10. PR merge: a merge the soft side would let through is resolved
	// read-only first. The PR's own labels, files and head decide whether it
	// is the hard class, the repo pin keeps the typed flags from aiming the
	// merge elsewhere, and a passing merge runs with its head pinned.
	let mergeRun: string | undefined;
	const prSegment = segments.find((segment) => segment.classes.includes("pr-merge"));
	if (prSegment !== undefined) {
		// A merge inside a script: the head pin cannot be appended to a copy, so
		// a head checked now could move before the merge runs.
		if (judged !== undefined) {
			return { kind: "miss", reason: "security-pr-merge (a merge inside a script cannot pin the head)" };
		}
		const prMiss = (why: string): MandateDecisionResult => ({ kind: "miss", reason: `security-pr-merge (${why})` });
		// The merge must be the whole command. A second segment, a wrapper, a
		// shell keyword or a comment can hide a second merge behind the one that
		// was checked, and only a single gh command's own words can be re-quoted
		// into the pinned line the fence runs.
		if (segments.length !== 1) return prMiss("the merge is not the whole command");
		if ((prSegment.argv ?? [])[0] !== "gh") return prMiss("the merge is not a plain gh command");
		if (hasShellComment(input.command)) return prMiss("the text carries a comment");
		const segCwd = resolvePathWithRealAncestor(prSegment.cwd);
		const prCheckout = input.deps.checkout(segCwd);
		const prMain = prCheckout === undefined ? undefined : path.dirname(prCheckout.commonDir);
		const prEntry = prMain === undefined ? undefined : loaded.mandate.repos.find((repo) => repo.path === prMain);
		const prAllowed =
			!loaded.mandate.deny.includes("pr-merge") ||
			(prEntry !== undefined &&
				prEntry.allow.includes("pr-merge") &&
				prSegment.paths.every((p) => isWithinRoot(p, prEntry.path)));
		// Not allowed here: the soft-class step below names the class and misses.
		if (prAllowed) {
			// The URL check needs a github to pin against; an undenied class
			// must not open a merge to repos nobody vouched for.
			if (prEntry === undefined) return prMiss("no repo entry pins github for this checkout");
			const invocation = mergeInvocation(prSegment.argv ?? []);
			if (invocation === undefined) return prMiss("the merge command cannot be parsed");
			if (invocation.auto) return prMiss("--auto merges when checks turn green with nobody watching");
			if (invocation.admin) return prMiss("--admin skips the required reviews and checks");
			if (invocation.hostname !== undefined && invocation.hostname !== "github.com") {
				return prMiss(`--hostname ${invocation.hostname} is not github.com`);
			}
			const reader = input.deps.prView;
			if (reader === undefined) return prMiss("the PR reader is not wired");
			let view: ReturnType<MandatePrView>;
			try {
				view = reader(["pr", "view", invocation.selector, ...invocation.repoArgs, "--json", PR_JSON_FIELDS]);
			} catch (error) {
				return prMiss(`gh pr view threw: ${errorMessage(error)}`);
			}
			if (!view.ok) return prMiss(`gh pr view failed: ${view.reason}`);
			const fieldString = (value: unknown): string | undefined =>
				typeof value === "string" && value !== "" ? value : undefined;
			const url = fieldString(view.fields.url);
			const head = fieldString(view.fields.headRefOid);
			const labels = Array.isArray(view.fields.labels) ? view.fields.labels : undefined;
			const files = Array.isArray(view.fields.files) ? view.fields.files : undefined;
			const changedFiles = typeof view.fields.changedFiles === "number" ? view.fields.changedFiles : undefined;
			if (
				url === undefined || head === undefined || fieldString(view.fields.baseRefName) === undefined ||
				labels === undefined || files === undefined || changedFiles === undefined
			) {
				return prMiss("the PR fields are incomplete");
			}
			if (!GIT_SHA.test(head)) return prMiss(`the head ${head} is not a commit id`);
			const urlMatch = GITHUB_PR_URL.exec(url);
			if (urlMatch === null) return prMiss(`the URL ${url} is not a GitHub PR URL`);
			const urlRepo = `${urlMatch[1]}/${urlMatch[2]}`;
			if (urlRepo !== prEntry.github) {
				return { kind: "miss", reason: `repo mismatch (${urlRepo} is not ${prEntry.github})` };
			}
			if (invocation.typedRepo !== undefined && invocation.typedRepo !== prEntry.github) {
				return { kind: "miss", reason: `repo mismatch (${invocation.typedRepo} is not ${prEntry.github})` };
			}
			const labelNames = labels.map((label) => entryString(label, "name"));
			if (labelNames.some((name) => name === undefined)) return prMiss("a label has no name");
			const labelSet = new Set(["security", ...loaded.mandate.securityLabels.map((label) => label.toLowerCase())]);
			const labelHit = labelNames.find((name) => name !== undefined && labelSet.has(name.toLowerCase()));
			if (labelHit !== undefined) return prMiss(`the PR carries the label ${labelHit}`);
			const filePaths = files.map((file) => entryString(file, "path"));
			if (filePaths.some((file) => file === undefined)) return prMiss("a changed file has no path");
			const securityHit = filePaths.find((file) => file !== undefined && isSecurityFilePath(file, loaded.mandate.securityPaths));
			if (securityHit !== undefined) return prMiss(`the PR changes the security path ${securityHit}`);
			if (changedFiles > filePaths.length) {
				return prMiss(`the PR lists ${changedFiles} changed files but gh returned ${filePaths.length}`);
			}
			if (invocation.matchHead !== undefined && invocation.matchHead !== head) {
				return prMiss("the typed --match-head-commit names another head");
			}
			if (invocation.kind === "api") {
				if (invocation.apiSha === undefined) return prMiss("the api form has no -f sha=<head>");
				if (invocation.apiSha !== head) return prMiss("the api form pins another head");
			}
			if (invocation.kind === "merge") {
				// Word by word from the parsed argv: the typed text's comments,
				// quoting and trailing words cannot cut the pin off the merge.
				mergeRun = `${(prSegment.argv ?? []).map(quoteWord).join(" ")} --match-head-commit ${head}`;
			}
		}
	}

	// 11. Soft classes: each must be off the deny list, or allowed by the repo
	// entry that owns the segment's checkout and stay inside that repo.
	const softMisses: string[] = [];
	let outsideEntry = false;
	for (const segment of segments) {
		const segSoft = segment.classes.filter((name) => (SOFT_CLASSES as readonly string[]).includes(name));
		if (segSoft.length === 0) continue;
		const segCwd = resolvePathWithRealAncestor(segment.cwd);
		const segCheckout = input.deps.checkout(segCwd);
		// The main checkout is the common dir's parent: a plain repo and its
		// worktrees all resolve to the folder the entry names.
		const segMain = segCheckout === undefined ? undefined : path.dirname(segCheckout.commonDir);
		const entry = segMain === undefined ? undefined : loaded.mandate.repos.find((repo) => repo.path === segMain);
		for (const name of segSoft) {
			if (!loaded.mandate.deny.includes(name)) continue;
			if (entry !== undefined && entry.allow.includes(name) && segment.paths.every((p) => isWithinRoot(p, entry.path))) {
				continue;
			}
			// Denied here. When some entry would allow this class but this
			// segment is not that entry's repo, the problem is the place.
			if (entry === undefined && loaded.mandate.repos.some((repo) => repo.allow.includes(name))) {
				outsideEntry = true;
			} else {
				softMisses.push(name);
			}
		}
	}
	if (outsideEntry) return { kind: "miss", reason: "soft class outside the entry's repo" };
	if (softMisses.length > 0) return { kind: "miss", reason: softMisses.join(", ") };

	// 12. Pass. A snapshotted call runs its checked copy instead of the file the
	// call named; the copy is written here, after every check, so no earlier
	// miss or refusal can ever have created one.
	const entryForCall = loaded.mandate.repos.find((repo) => repo.path === path.dirname(checkout.commonDir));
	const snapshot =
		judged === undefined ? undefined : writeSnapshot(judged.text, judged.args, input.deps.snapshotDir?.() ?? snapshotFolder());
	return {
		kind: "pass",
		classes,
		repo: entryForCall === undefined ? checkout.top : entryForCall.path,
		top: checkout.top,
		variant: classified.networkCreds === true ? "net" : "plain",
		mandateSha256: loaded.sha256,
		snapshot,
		runCommand: mergeRun,
	};
}
