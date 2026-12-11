import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolCallEvent,
	type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	firstNonEmptyString,
	getToolPath,
	isShadowedProjectCopy,
	isWithinRoot,
	resolveInputPath,
	resolvePathWithRealAncestor,
} from "./lib/extension-helpers.ts";
import {
	auditFile,
	delegationLoadContext,
	delegationsDir,
	isSubagentContext,
	loadDelegations,
	matchDelegationForCommand,
} from "./lib/delegations.ts";
import { agentPolicyFile, policyForSession, policyMandate, type AgentPolicyLoadResult } from "./lib/agent-policy.ts";
import { snapshotFolder } from "./lib/mandate-file.ts";
import { mandateDecision, rateExceeded, wireMandate, type MandateDecisionResult, type MandatePrView } from "./lib/mandate.ts";
import { classify } from "./lib/command-effects.ts";
import { isCmuxWorker, prepareFence } from "./lib/sandbox-bash.ts";
import { PROTECTED_CONFIG_ENTRIES, within } from "./lib/protected-config.ts";
import { matchActiveSkillGrant } from "./lib/skill-permissions.ts";

// One sanctioned unsandboxed route. The human decides per call (dialog) or up front
// (delegation file the sandbox cannot write), every call is audited before it runs,
// and a second veto keeps the agent's own file tools out of the delegation/audit
// store so the agent can never widen or erase the record of its own escapes.

const DEFAULT_TIMEOUT_SECONDS = 600;
// The pipe cap kills runaway output; the tail cap keeps the model-facing text small.
const STREAM_CAP_BYTES = 16 * 1024 * 1024;
const STREAM_TAIL_BYTES = 64 * 1024;

// The kernel's own refusal text, as macOS tools print it: the one signal a
// fenced git run leaves when it exits 0 with a half-applied tree.
const FENCE_DENIED_TEXT = "Operation not permitted";

// The note a fence denial leaves on the result: the write fence denied a
// write, the checkout may be partly applied, and what happens next. The
// outcome names the real one: the offer opened, the human declined it, the
// caller's skip route, or a session with no UI to offer through.
export type FenceDenialOutcome = "offered" | "declined" | "skip-route" | "no-ui";

export function fenceDenialNote(outcome: FenceDenialOutcome): string {
	const base =
		"mandate: the write fence denied a write (Operation not permitted); a git checkout may be partly applied — check git status; ";
	if (outcome === "offered") return base + "the tool offered the same command outside the fence";
	if (outcome === "declined") return base + "the human declined to run the command outside the fence";
	if (outcome === "no-ui") return base + "a human must run the command outside the fence (this session has no UI)";
	return base + "rerun with skipMandate: true (the dialog asks the human)";
}

// The git denial forms a fenced run leaves when the fence refuses a write:
// the path named next to the kernel's refusal text is what the fence denied.
const DENIED_PATH_PATTERNS = [
	/unable to unlink old '([^']+)'/g,
	/unable to create file (.+?): Operation not permitted/g,
	/error: open\("([^"]+)"\)/g,
	/cannot open '([^']+)'/g,
];

// These lists mirror the fence's own rules (auditSeatbeltRules and
// gitWriteDenyRules in lib/sandbox-bash.ts); a parity test builds the real rules
// and fails when the two disagree about a path.
const FENCED_PI_ENTRIES = [
	...PROTECTED_CONFIG_ENTRIES,
	"skills",
	"skill-library",
	"skill-audit",
	"subagent-schedules",
].map((e) => e.toLowerCase());
const FENCED_AGENTS_FOLDER = "agents";
const FENCED_AGENTS_SKILLS_ENTRY = "skills";
const GIT_INTERNALS = ["config", "hooks", "commondir", "config.worktree", "modules", "worktrees"];

const segmentsOf = (base: string, resolved: string): string[] =>
	path.relative(base, resolved).split(path.sep).filter((s) => s !== "").map((s) => s.toLowerCase());

// A path below `.pi` or `.agents` in the checkout that the fence protects.
function isFencedConfigPath(rel: string[]): boolean {
	for (let i = 0; i + 1 < rel.length; i++) {
		if (rel[i] === ".pi" && FENCED_PI_ENTRIES.includes(rel[i + 1])) return true;
		if (rel[i] === `.${FENCED_AGENTS_FOLDER}` && rel[i + 1] === FENCED_AGENTS_SKILLS_ENTRY) return true;
	}
	return false;
}

// A path the fence denies below `.git`: the checkout's own git internals, and
// any nested `.git` at any depth (a planted repo's config could run commands).
function isFencedGitPath(rel: string[]): boolean {
	const at = rel.indexOf(".git");
	if (at < 0) return false;
	if (at > 0) return true;
	return rel.length === 1 || GIT_INTERNALS.includes(rel[1]);
}

// A resolved path the fence would deny: a protected `.pi` or `.agents` entry
// or a git internal of the checkout, or a git internal under the common dir (a
// linked worktree's common dir lies outside its checkout).
function isFenceDeniedTarget(resolved: string, top: string, commonDir?: string): boolean {
	if (commonDir !== undefined && within(resolved, commonDir)) {
		const rel = segmentsOf(commonDir, resolved);
		if (rel.length > 0 && GIT_INTERNALS.includes(rel[0])) return true;
	}
	if (!within(resolved, top)) return false;
	const rel = segmentsOf(top, resolved);
	return isFencedConfigPath(rel) || isFencedGitPath(rel);
}

// One path named in a denial line, resolved against the cwd and the checkout
// top, kept only when the fence would have denied it inside this checkout.
function resolveDeniedPath(raw: string, cwd: string, top: string, commonDir?: string): string | undefined {
	const candidates = path.isAbsolute(raw) ? [raw] : [path.resolve(cwd, raw), path.resolve(top, raw)];
	for (const candidate of candidates) {
		const resolved = path.normalize(candidate);
		if (isFenceDeniedTarget(resolved, top, commonDir)) return resolved;
	}
	return undefined;
}

// The paths a fenced run's stderr shows the fence denied, resolved inside the
// call's checkout. Pure: synthetic stderr in, resolved paths out. The stderr is
// command-controlled, so a forged denial line can at most open a dialog the
// human answers.
export function fenceDeniedPaths(stderr: string, cwd: string, top: string, commonDir?: string): string[] {
	const found = new Set<string>();
	for (const line of stderr.split("\n")) {
		if (!line.includes(FENCE_DENIED_TEXT)) continue;
		for (const pattern of DENIED_PATH_PATTERNS) {
			for (const match of line.matchAll(pattern)) {
				const resolved = resolveDeniedPath(match[1], cwd, top, commonDir);
				if (resolved !== undefined) found.add(resolved);
			}
		}
	}
	return [...found];
}

// A `*` matches any run of characters; matching is case-insensitive so the OS's own
// spelling of a variable name cannot smuggle a secret through. The strings equal the
// nono profile's deny_vars: the unsandboxed child must hide at least what sandboxed
// bash hides.
export const SECRET_ENV_PATTERNS = ["*TOKEN*", "*SECRET*", "*PASSWORD*", "*PASSWD*", "*API_KEY*", "*_KEY", "*CREDENTIAL*", "*AUTH*"];

type RunParams = { command: string; reason: string; cwd?: string; timeout?: number; dryRun?: boolean; skipMandate?: boolean };

type Decision =
	| { kind: "dialog"; mandateMiss?: string }
	| { kind: "delegation"; id: string }
	| { kind: "policy-command"; id: string; policySha256: string }
	| { kind: "skill"; name: string }
	| {
			kind: "mandate";
			classes: readonly string[];
			repo: string;
			top: string;
			variant: "net" | "plain";
			mandateSha256: string;
			/** The private copy a lone script call runs; absent for a typed command. */
			snapshot?: { file: string; sha256: string; runCommand: string };
			/** The command the fence runs when it differs from the typed one: a merge with its head pinned. */
			runCommand?: string;
		}
	| { kind: "refusal"; reason: string };

type RunResult = {
	exitCode: number | null;
	timedOut: boolean;
	stdout: string;
	stderr: string;
	truncated: boolean;
	error?: string;
};

type AuditLine = {
	v: 1;
	phase: "attempt" | "result" | "refusal" | "dry-run";
	at: string;
	command: string;
	cwd: string;
	reason: string;
	decision: "dialog" | "delegation" | "policy-command" | "skill" | "mandate" | "refusal";
	delegationId?: string;
	skill?: string;
	classes?: string[];
	repo?: string;
	mandateSha256?: string;
	/** The policy file's sha256, on a policy-command pass. */
	policySha256?: string;
	/** The checked text of a script copy, on both the attempt and result lines. */
	snapshotSha256?: string;
	model?: string;
	/** The reason a mandate miss showed the dialog, recorded on the dialog line. */
	mandateMiss?: string;
	exitCode?: number | null;
	timedOut?: boolean;
	/** A mandate run whose fence refused a write; the tree may be half-applied. */
	fenceDenied?: boolean;
	/** The offer run after a fence denial: the same command outside the fence. */
	afterFenceDenied?: boolean;
};

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// The offer's dialog shows command-controlled text: control characters and
// ESC would let it redraw the terminal around the question. Newlines stay.
function stripControl(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/\t/g, " ").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
}

// Everything the offer needs once a mandated run was fence-denied.
type FenceOffer = {
	params: RunParams;
	resolvedCwd: string;
	ctx: ExtensionContext;
	first: RunResult;
	/** The first run's result text without the note: the base of the declined result. */
	firstText: string;
	deniedPaths: string[];
	timeoutSeconds: number;
	signal: AbortSignal | undefined;
	details: Record<string, unknown>;
};

function cut(text: string, max: number): string {
	return text.length <= max ? text : text.slice(0, max);
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// `~` and the two $HOME spellings become the home folder, so the store check below
// sees the real path a shell would expand, not the shorthand a human typed.
function expandHomeInText(text: string, home: string): string {
	return text
		.replaceAll("${HOME}", home)
		.replaceAll("$HOME", home)
		.replace(/(^|[^A-Za-z0-9_$])~/g, (_match: string, lead: string) => lead + home);
}

// The stores this tool must never touch even after a human says yes: reading them
// would let the agent probe its own leash, writing them would let it cut it.
function namedStore(command: string): string | undefined {
	const home = os.homedir();
	const expanded = expandHomeInText(command, home);
	const stores = [
		{ name: "~/.config/pi", at: path.join(home, ".config", "pi") },
		{ name: "~/.config/nono", at: path.join(home, ".config", "nono") },
		{ name: "~/.pi/agent/skill-audit", at: path.join(home, ".pi", "agent", "skill-audit") },
	];
	for (const store of stores) {
		// The store path itself may be named (end, space, quote) or entered with a `/`.
		// `~/.config/pi-other` fails the lookahead and stays a different folder.
		const storeAt = new RegExp(`${escapeRegExp(store.at)}(?=[/\\s"']|$)`);
		if (storeAt.test(expanded)) return store.name;
	}
	const skillAuditSegment = /\.pi\/skill-audit(?=[/\\s"']|$)/;
	if (skillAuditSegment.test(expanded)) return ".pi/skill-audit";
	return undefined;
}

function storeRefusal(store: string): string {
	return (
		`run_outside_sandbox: the command names the human-owned store ${store}; `
		+ "this tool never reads or writes that store, not even with a dialog or a delegation; "
		+ "the human edits it by hand in a terminal "
		+ "(~/.config/pi/delegations/, ~/.config/pi/agent-policy.json, ~/.config/pi/audit/run-outside-sandbox.jsonl, "
		+ "~/.config/nono/pi-local.json, /skill-import); NEEDS_HUMAN"
	);
}

// The legacy mandate file the old loader read: the env override when set, else
// the fixed ~/.config path. One definition, so the store veto and the
// /mandate status hint cannot drift about which file the rollback would read.
function legacyMandateFile(): string {
	return (
		process.env.PI_ORCHESTRATOR_MANDATE?.trim() ||
		path.join(os.homedir(), ".config", "pi", "orchestrator-mandate.json")
	);
}

function secretEnvRegex(pattern: string): RegExp {
	const source = escapeRegExp(pattern).replace(/\\\*/g, ".*");
	return new RegExp(`^${source}$`, "i");
}

// The child runs outside every sandbox, so it must not inherit the markers that
// identify the sandbox session or any variable whose name looks like a secret.
function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const secretPatterns = SECRET_ENV_PATTERNS.map(secretEnvRegex);
	const next: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (name === "SANDBOX_RUNTIME" || name === "SANDBOX_GRANTS") continue;
		if (secretPatterns.some((pattern) => pattern.test(name))) continue;
		next[name] = value;
	}
	return next;
}

function appendAudit(line: AuditLine): void {
	fs.mkdirSync(path.dirname(auditFile()), { recursive: true, mode: 0o700 });
	fs.appendFileSync(auditFile(), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

// The read the PR merge check needs: gh runs from this host process, outside
// every sandbox, with the same scrubbed env a run gets and a 30 s cap; a
// non-zero exit or an unparseable answer is a failure the check fails closed
// on. Never reached by the tests — they inject their own reader.
const ghPrView: MandatePrView = (argv) => {
	try {
		const out = spawnSync("gh", [...argv], {
			encoding: "utf8",
			timeout: 30_000,
			env: scrubEnv(process.env),
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (out.error !== undefined) return { ok: false, reason: out.error.message };
		if (out.status !== 0 || typeof out.stdout !== "string") return { ok: false, reason: `gh exited ${out.status}` };
		const fields: unknown = JSON.parse(out.stdout);
		if (typeof fields !== "object" || fields === null || Array.isArray(fields)) {
			return { ok: false, reason: "gh pr view did not return a JSON object" };
		}
		return { ok: true, fields: fields as Record<string, unknown> };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
};

function tailOf(chunks: readonly Buffer[], totalBytes: number, stream: "stdout" | "stderr"): { text: string; cut: boolean } {
	const all = Buffer.concat(chunks);
	if (totalBytes <= STREAM_TAIL_BYTES) return { text: all.toString("utf8"), cut: false };
	const tail = all.subarray(Math.max(0, all.length - STREAM_TAIL_BYTES));
	const earlier = Math.max(0, totalBytes - tail.length);
	return {
		text: `[run_outside_sandbox: ${earlier} earlier bytes of ${stream} truncated]\n${tail.toString("utf8")}`,
		cut: true,
	};
}

// The model-facing text of one run: its first line, then its output.
function runText(run: RunResult, timeoutSeconds: number): string {
	const firstLine =
		run.error !== undefined
			? `error: ${run.error}\n`
			: run.timedOut
				? `timed out after ${timeoutSeconds}s (process group killed)\n`
				: `exit ${run.exitCode}\n`;
	// A stdout without a trailing newline must not merge into the first stderr line.
	const separator = run.stdout !== "" && !run.stdout.endsWith("\n") && run.stderr !== "" ? "\n" : "";
	return firstLine + run.stdout + separator + run.stderr;
}

// The child leads its own process group, so a timeout or abort kills the whole tree
// (bash's own children included), not just the shell that spawned them.
function runOutside(
	command: string,
	cwd: string,
	timeoutSeconds: number,
	signal: AbortSignal | undefined,
	env: NodeJS.ProcessEnv = process.env,
): Promise<RunResult> {
	return new Promise<RunResult>((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn("/bin/bash", ["-c", command], {
				cwd,
				env: scrubEnv(env),
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			resolve({ exitCode: null, timedOut: false, stdout: "", stderr: "", truncated: false, error: errorMessage(error) });
			return;
		}

		let timedOut = false;
		let aborted = false;
		let overCap = false;
		let spawnError: string | undefined;
		let exitCode: number | null | undefined;
		let exited = false;
		let outClosed = true;
		let errClosed = true;
		let settled = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const outChunks: Buffer[] = [];
		const errChunks: Buffer[] = [];
		let outBytes = 0;
		let errBytes = 0;

		const killGroup = (): void => {
			try {
				process.kill(-child.pid!, "SIGTERM");
			} catch {
				child.kill("SIGTERM");
			}
			// The group gets one second to end on its own before the hard kill.
			killTimer = setTimeout(() => {
				try {
					process.kill(-child.pid!, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			}, 1000);
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killGroup();
		}, timeoutSeconds * 1000);

		const onAbort = (): void => {
			aborted = true;
			killGroup();
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		const settle = (): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (killTimer !== undefined) clearTimeout(killTimer);
			signal?.removeEventListener("abort", onAbort);
			const out = tailOf(outChunks, outBytes, "stdout");
			const err = tailOf(errChunks, errBytes, "stderr");
			resolve({
				exitCode: timedOut || aborted || spawnError !== undefined ? null : (exitCode ?? null),
				timedOut,
				stdout: out.text,
				stderr: err.text,
				truncated: out.cut || err.cut,
				error: overCap ? "output exceeded the 16 MiB stream cap (process group killed)" : spawnError,
			});
		};

		const maybeSettle = (): void => {
			if (spawnError !== undefined) {
				settle();
				return;
			}
			if (exited && outClosed && errClosed) settle();
		};

		child.on("error", (error) => {
			spawnError = errorMessage(error);
			maybeSettle();
		});
		child.on("exit", (code) => {
			exited = true;
			exitCode = code;
			maybeSettle();
		});
		if (child.stdout !== null) {
			outClosed = false;
			child.stdout.on("data", (chunk: Buffer) => {
				outBytes += chunk.length;
				if (outBytes <= STREAM_CAP_BYTES) outChunks.push(chunk);
				else if (!overCap) {
					overCap = true;
					killGroup();
				}
			});
			child.stdout.on("close", () => {
				outClosed = true;
				maybeSettle();
			});
		}
		if (child.stderr !== null) {
			errClosed = false;
			child.stderr.on("data", (chunk: Buffer) => {
				errBytes += chunk.length;
				if (errBytes <= STREAM_CAP_BYTES) errChunks.push(chunk);
				else if (!overCap) {
					overCap = true;
					killGroup();
				}
			});
			child.stderr.on("close", () => {
				errClosed = true;
				maybeSettle();
			});
		}
	});
}

// Paths a vetoed tool call could rewrite inside the human-owned store. Reads are
// never listed: the veto exists to stop the agent editing its own leash.
function vetoTargets(toolName: string, input: unknown): string[] {
	const record = input as Record<string, unknown>;
	if (toolName === "write" || toolName === "edit") {
		const target = getToolPath(record);
		return target === undefined ? [] : [target];
	}
	if (toolName === "ast_grep_replace") {
		if (record.apply !== true) return [];
		return Array.isArray(record.paths)
			? record.paths.filter((p): p is string => typeof p === "string" && p.trim() !== "")
			: [];
	}
	if (toolName === "lsp_navigation") {
		if (record.apply !== true) return [];
		if (record.operation !== "rename" && record.operation !== "rename_file") return [];
		// The schema aliases `path` as `file`, and rename_file names both ends of the move.
		return [getToolPath(record) ?? firstNonEmptyString(record.file), firstNonEmptyString(record.newFilePath)]
			.filter((target): target is string => target !== undefined && target.trim() !== "");
	}
	return [];
}

// A session that can show a dialog: a UI, not a subagent, not a cmux worker.
function sessionCanDialog(ctx: ExtensionContext): boolean {
	return ctx.hasUI && !isSubagentContext(ctx) && !isCmuxWorker();
}

export default function runOutsideSandboxExtension(
	pi: ExtensionAPI,
	// The fence is the one injectable seam: tests pass a mock, production runs
	// the sandbox-bash fence runner. The PR reader is the same shape of seam for
	// the mandate's read-only PR resolution. Nothing else about the mandate is
	// mockable.
	options: { prepareFence?: typeof prepareFence; prView?: MandatePrView } = {},
): void {
	if (isShadowedProjectCopy(import.meta.url)) return;
	const marker = Symbol.for("pi.extensions.run-outside-sandbox.registered");
	// SAFETY: the dedup marker lives on the pi object itself, keyed by a Symbol.for like every other
	// extension here; the public ExtensionAPI type has no index signature for it.
	const anyPi = pi as unknown as Record<symbol, boolean>;
	if (anyPi[marker]) return;
	anyPi[marker] = true;

	// Every refusal follows the same path: a best-effort refusal line, a session
	// entry recording the refusal, then the tool error. Nothing ever fakes an exit code.
	const refuse = async (params: RunParams, resolvedCwd: string, reason: string): Promise<never> => {
		const line: AuditLine = {
			v: 1,
			phase: "refusal",
			at: new Date().toISOString(),
			command: cut(params.command, 2000),
			cwd: resolvedCwd,
			reason: cut(reason, 400),
			decision: "refusal",
		};
		try {
			appendAudit(line);
		} catch {
			// A refusal stays a refusal when its line cannot be written.
		}
		pi.appendEntry("run-outside-sandbox", {
			decision: "refusal",
			command: params.command,
			cwd: resolvedCwd,
			reason: cut(reason, 400),
		});
		throw new Error(reason);
	};

	// The mandate's session wiring (flag, pause, grant, proof) plus the decision's
	// session state. The file and the proof are re-read on every call: nothing
	// is cached beyond the pause, the grant and the pass counters, which live in
	// memory only — nothing reads the audit back, and a new session starts at zero.
	const { session: mandateSession, proofFor, flagSource } = wireMandate(pi);
	const fenceRunner = options.prepareFence ?? prepareFence;
	const mandateRate = { passesAt: [] as number[] };
	let mandateRuns = 0;
	let mandateLast = "";
	let mandateLastDenied = false;
	const mandateRecord = (command: string, denied: boolean): void => {
		mandateRate.passesAt.push(Date.now());
		mandateRuns += 1;
		mandateLast = command;
		mandateLastDenied = denied;
	};

	// A crashed run can strand its private script copy, but the folder is shared
	// by every session: a copy younger than an hour is presumed live (a fenced
	// script can run long), so the sweep takes only what has had time to be
	// stranded.
	const SNAPSHOT_SWEEP_AGE_MS = 60 * 60 * 1000;
	pi.on("session_start", async () => {
		try {
			const folder = snapshotFolder();
			if (!fs.existsSync(folder)) return;
			for (const name of fs.readdirSync(folder)) {
				if (!name.endsWith(".sh")) continue;
				try {
					const file = path.join(folder, name);
					if (fs.statSync(file).mtimeMs < Date.now() - SNAPSHOT_SWEEP_AGE_MS) fs.rmSync(file, { force: true });
				} catch {
					// One stuck entry must not stop the sweep of the rest.
				}
			}
		} catch {
			// A folder that cannot be listed stays as it is.
		}
	});

	// The call's git checkout: the fence's write reach and the repo entries'
	// match point. A cwd outside every checkout cannot be fenced, so it cannot
	// pass.
	const checkoutOf = (cwd: string): { top: string; commonDir: string } | undefined => {
		try {
			// A capped lookup: a wedged filesystem makes the spawn time out, which
			// reads as "not a checkout" and fails closed instead of hanging the call.
			const out = spawnSync("git", ["rev-parse", "--show-toplevel", "--git-common-dir"], { cwd, encoding: "utf8", timeout: 5000 });
			if (out.status !== 0 || out.stdout === null) return undefined;
			const [top, common] = out.stdout.trim().split("\n");
			if (!top || !common) return undefined;
			return { top: fs.realpathSync(top), commonDir: path.resolve(cwd, common) };
		} catch {
			return undefined;
		}
	};

	// The remote's own default branch, as git records it: a fixed branch list
	// cannot know a repo whose default is develop or trunk, so the push check
	// reads the remote's HEAD per push, capped, and a repo without the ref
	// fails closed.
	const remoteDefaultBranch = (cwd: string, remote: string): string | undefined => {
		try {
			const out = spawnSync("git", ["-C", cwd, "symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`], {
				encoding: "utf8",
				timeout: 5000,
			});
			if (out.status !== 0 || out.stdout === null) return undefined;
			const ref = out.stdout.trim();
			if (ref === "") return undefined;
			return ref.startsWith(`${remote}/`) ? ref.slice(remote.length + 1) : ref;
		} catch {
			return undefined;
		}
	};

	// The remote names this checkout configures. The decision compares a remote
	// operand with them as strings, because a case-folding disk answers a ref of
	// the other remote; an unreadable list is unknown and fails closed.
	const configuredRemotes = (cwd: string): readonly string[] | undefined => {
		try {
			// A capped read: a wedged filesystem makes the spawn time out, which
			// reads as "cannot be read" and fails closed instead of hanging the call.
			const out = spawnSync("git", ["-C", cwd, "remote"], { encoding: "utf8", timeout: 5000 });
			if (out.status !== 0 || out.stdout === null) return undefined;
			return out.stdout.split("\n").filter((line) => line !== "");
		} catch {
			return undefined;
		}
	};

	const mandateDecide = (
		params: RunParams,
		resolvedCwd: string,
		ctx: ExtensionContext,
		loaded: AgentPolicyLoadResult,
	): MandateDecisionResult => {
		// Fail closed: any error inside the decision is a miss that names it.
		try {
			return mandateDecision({
				command: params.command,
				cwd: resolvedCwd,
				latch: mandateSession.state(),
				rate: { passesAt: mandateRate.passesAt },
				deps: {
					// The mandate reads only the policy file; the load is shared with
					// the orchestrator exact-command route so both judge one view.
					loadMandate: () => policyMandate(loaded),
					proof: () => proofFor(ctx),
					classify: (text: string, cwd: string) => {
						const classified = classify(text, cwd, os.homedir());
						return {
							classes: [...classified.classes],
							networkCreds: classified.networkCreds,
							segments: classified.segments.map((segment) => ({
								cwd: segment.cwd ?? cwd,
								argv: segment.argv,
								classes: [...segment.classes],
								paths: segment.paths,
							})),
						};
					},
					checkout: checkoutOf,
					platform: process.platform,
					now: () => Date.now(),
					snapshotDir: () => snapshotFolder(),
					prView: options.prView ?? ghPrView,
					defaultBranchOf: remoteDefaultBranch,
					configuredRemotesOf: configuredRemotes,
				},
			});
		} catch (error) {
			return { kind: "miss", reason: `mandate error: ${errorMessage(error)}` };
		}
	};

	// The fence decides what runs: the raw command is never spawned, and a
	// fence that cannot start refuses the call instead. A snapshotted pass
	// hands the fence the private copy — read-granted, never writable — and the
	// copy's run command, not the typed line.
	const runMandateFenced = async (
		params: RunParams,
		resolvedCwd: string,
		decision: Extract<Decision, { kind: "mandate" }>,
		timeoutSeconds: number,
		signal: AbortSignal | undefined,
	): Promise<RunResult> => {
		const fenced = fenceRunner({
			command: decision.snapshot?.runCommand ?? decision.runCommand ?? params.command,
			top: decision.top,
			cwd: resolvedCwd,
			variant: decision.variant,
			env: process.env,
			snapshotFile: decision.snapshot?.file,
		});
		if (!fenced.ok) {
			return refuse(params, resolvedCwd, `run_outside_sandbox: the write fence could not start (${fenced.reason}); NEEDS_HUMAN`);
		}
		const run = await runOutside(fenced.shellCommand, resolvedCwd, timeoutSeconds, signal, fenced.env);
		fenced.cleanup();
		return run;
	};

	// The cwd check both the real path and a dry run make before deciding.
	const isDirectory = (cwd: string): boolean => fs.existsSync(cwd) && fs.statSync(cwd).isDirectory();
	const cwdRefusal = (cwd: string): string =>
		`run_outside_sandbox: the working folder ${cwd} is not an existing directory; NEEDS_HUMAN`;

	const decide = async (params: RunParams, resolvedCwd: string, ctx: ExtensionContext, dryRun: boolean): Promise<Decision> => {
		if (pi.getFlag("no-sandbox") === true) {
			return {
				kind: "refusal",
				reason: "run_outside_sandbox: this session already runs bash unsandboxed; use bash",
			};
		}
		const store = namedStore(params.command);
		if (store !== undefined) {
			return { kind: "refusal", reason: storeRefusal(store) };
		}
		// A cmux worker has a screen nobody watches, and another agent could answer its
		// dialog with cmux send-key: it takes the delegation route like a subagent.
		const worker = isCmuxWorker();
		const subagent = isSubagentContext(ctx);
		// The interactive lead session: a UI, not a subagent, not a cmux worker.
		const interactive = sessionCanDialog(ctx);
		// The caller asked for the human: the standing grants — the skill route,
		// the mandate and the policy-command route — all step aside.
		const skipGrants = interactive && params.skipMandate === true;
		// A loaded skill's approved permissions cover its listed commands, in an
		// interactive lead session only; anything they do not cover asks as before.
		if (interactive && !skipGrants) {
			const skill = matchActiveSkillGrant(ctx.sessionManager, {
				command: params.command,
				realCwd: resolvePathWithRealAncestor(resolvedCwd),
			});
			if (skill !== undefined) return { kind: "skill", name: skill };
		}
		// One load of the policy per call: the mandate wiring, the orchestrator
		// exact-command route and the delegation command matcher all judge the same
		// view of the file, and the load stays per call so freshness is never lost
		// to a cache across calls.
		const policy = policyForSession({ cwd: ctx.cwd });
		let mandateNote = "";
		let mandateMiss: string | undefined;
		if (skipGrants) {
			// The caller asked for the human: nothing of the mandate runs.
			mandateNote = "\nmandate: skipped by caller\n";
			mandateMiss = "skipped by caller";
		} else if (interactive) {
			const mandate = mandateDecide(params, resolvedCwd, ctx, policy.loaded);
				if (mandate.kind === "pass") {
				return {
					kind: "mandate",
					classes: mandate.classes,
					repo: mandate.repo,
					top: mandate.top,
					variant: mandate.variant,
					mandateSha256: mandate.mandateSha256,
					snapshot: mandate.snapshot,
					runCommand: mandate.runCommand,
				};
			}
			// A deny on a script's own text refuses the call with guard-core's
			// reason: no dialog, nothing runs, a refusal line only.
			if (mandate.kind === "refuse") {
				return { kind: "refusal", reason: mandate.reason };
			}
			// A miss falls through to the dialog; the silent no-file miss adds no
			// note at all.
			if (mandate.reason !== undefined) {
				mandateNote = `\nmandate: not passed — ${mandate.reason}\n`;
				mandateMiss = mandate.reason;
			}
		}
		// The orchestrator exact-command route: in a proven orchestrator session an
		// exact policy command runs raw, under the mandate's rate limits. Prefixes
		// never qualify here, and the route stays silent when the mandate is off —
		// the limits live there.
		let policyCommandNote = "";
		if (interactive && !skipGrants && policy.loaded.ok) {
			const mandateDefaults = policy.loaded.policy.defaults?.mandate;
			if (mandateDefaults !== undefined && mandateDefaults.enabled) {
				const proof = proofFor(ctx);
				const realCwd = resolvePathWithRealAncestor(resolvedCwd);
				const exactMatches = policy.entries.filter((entry) => entry.exactCommands.includes(params.command.trim()));
				const entry = exactMatches.find((candidate) =>
					candidate.cwdRoots.some((root) => isWithinRoot(realCwd, root)),
				);
				if (!proof.ok) {
					policyCommandNote = `\npolicy-command: not passed — ${proof.missing}\n`;
				} else if (entry === undefined) {
					policyCommandNote = exactMatches.length > 0
						? "\npolicy-command: not passed — cwd outside the project path\n"
						: "\npolicy-command: not passed — no exact command entry covers it\n";
				} else {
					const now = Date.now();
					if (rateExceeded(mandateRate.passesAt, mandateDefaults.limits, now)) {
						policyCommandNote = "\npolicy-command: not passed — rate limit\n";
					} else {
						// The pass counts against the same counters as a mandate pass; a
						// dry run decides the same route but counts nothing.
						if (!dryRun) mandateRate.passesAt.push(now);
						return { kind: "policy-command", id: entry.id, policySha256: policy.loaded.sha256 };
					}
				}
			}
		}
		if (interactive) {
			// A dry run reports the dialog route without opening it: the question it
			// exists to avoid never reaches the human.
			if (dryRun) return { kind: "dialog", mandateMiss };
			// Dialog always wins in an interactive lead session: the delegation files
			// are never even read on this route.
			const message =
				"Allow running this command OUTSIDE the nono sandbox?\n\n"
				+ `command: ${params.command}\n`
				+ `folder: ${resolvedCwd}\n`
				+ `reason: ${params.reason}\n\n`
				+ "It runs unsandboxed from the pi host process; the call is audited and every guard still sees it."
				+ mandateNote
				+ policyCommandNote;
			// "No" first: a stray Enter, from a human or another agent's key press, declines.
			// No timeout: a missed question must not become a stalled session.
			const choice = await ctx.ui.select(message, ["No", "Allow once"]);
			if (choice === "Allow once") return { kind: "dialog", mandateMiss };
			if (choice === undefined) {
				// An undefined answer is a dismissal, or no UI that could show the
				// dialog: either way the call refuses and names the human.
				return {
					kind: "refusal",
					reason: `run_outside_sandbox: the dialog closed without a choice (dismissed, or the UI could not show it) for ${params.command}; NEEDS_HUMAN`,
				};
			}
			return {
				kind: "refusal",
				reason: `run_outside_sandbox: the human declined running ${params.command} outside the sandbox`,
			};
		}
		// The location rule must judge the session folder, not a folder the caller
		// picked: the load context gets the session cwd, and the matcher keeps the
		// parameter for its cwdRoots containment.
		const loaded = loadDelegations(
			delegationLoadContext({
				dir: delegationsDir(),
				agentDir: resolvePathWithRealAncestor(getAgentDir()),
				realCwd: resolvePathWithRealAncestor(ctx.cwd),
			}),
		);
		// The policy's commands join the delegation entries in the same matcher; the
		// policy's problems lead the list so delegation problems cannot push them
		// out of the slice.
		const match = matchDelegationForCommand([...policy.entries, ...loaded.entries], {
			command: params.command,
			realCwd: resolvePathWithRealAncestor(resolvedCwd),
			subagent: subagent || worker,
			now: Date.now(),
		});
		if (match) return { kind: "delegation", id: match.id };
		const problems = [...policy.problems, ...loaded.problems].slice(0, 3).map((problem) => cut(problem, 200));
		const problemText = problems.length > 0 ? ` Ignored files: ${problems.join("; ")}.` : "";
		// The refusal names why the route was taken: a worker's matching entry without
		// "subagents": true would otherwise read as "no delegation".
		const routeNote = worker
			? ' This session is a cmux worker (CMUX_PI_HOOKS_DISABLED=1): only an entry with "subagents": true covers it.'
			: subagent
				? ' This session is a subagent: only an entry with "subagents": true covers it.'
				: " This session has no UI, so no dialog can ask.";
		return {
			kind: "refusal",
			reason: (
				`run_outside_sandbox: no delegation or agent-policy entry covers ${params.command} in ${delegationsDir()} or ${agentPolicyFile()}.${problemText}${routeNote} `
				+ "A human writes a delegation JSON file by hand in that folder or the agent policy file (documented in docs/reference/gates-and-guards.md) "
				+ "and the call is retried; NEEDS_HUMAN"
			),
		};
	};

	// A dry run answers "which route would this command take?": it decides exactly
	// as a real call decides — including the decision's own reads (git, `gh pr
	// view`); a mandate pass's snapshot copy is written by the decision and
	// deleted here before the audit line — writes one audit line, and runs
	// nothing: no dialog, no command, no rate pass, no notice. A refused route
	// still throws its reason, but the audit keeps the single dry-run line
	// instead of a refusal line.
	const dryRunReport = async (params: RunParams, resolvedCwd: string, ctx: ExtensionContext) => {
		const decision: Decision = !isDirectory(resolvedCwd)
			? { kind: "refusal", reason: cwdRefusal(resolvedCwd) }
			: await decide(params, resolvedCwd, ctx, true);
		if (decision.kind === "mandate" && decision.snapshot !== undefined) {
			try {
				fs.rmSync(decision.snapshot.file, { force: true });
			} catch {
				// Best effort: the session-start sweep is the backstop.
			}
		}
		try {
			appendAudit({
				v: 1,
				phase: "dry-run",
				at: new Date().toISOString(),
				command: cut(params.command, 2000),
				cwd: resolvedCwd,
				reason: decision.kind === "refusal" ? cut(decision.reason, 400) : cut(params.reason, 400),
				decision: decision.kind,
			});
		} catch (error) {
			// A refusal stays a refusal when its line cannot be written, like refuse().
			if (decision.kind === "refusal") throw new Error(decision.reason);
			throw new Error(`run_outside_sandbox: the audit line could not be written (${errorMessage(error)}); NEEDS_HUMAN`);
		}
		if (decision.kind === "refusal") throw new Error(decision.reason);
		return {
			content: [{ type: "text" as const, text: `dry run: route ${decision.kind}; nothing ran` }],
			details: { dryRun: true, route: decision.kind, command: params.command, cwd: resolvedCwd },
		};
	};

	// The offer after a fence denial: one dialog for the same command outside
	// the fence, shown after the first run's record is written. "Allow once"
	// runs it; "No" or a dismissal leaves the first run's error standing.
	const askAfterFenceDenial = async (offer: FenceOffer) => {
		const { params, resolvedCwd, ctx, first } = offer;
		const message =
			"The write fence denied a write during the mandated run; the same command may finish outside the fence.\n\n"
			+ `command: ${params.command}\n`
			+ `reason: ${cut(params.reason, 400)}\n`
			+ `folder: ${resolvedCwd}\n`
			+ `denied: ${offer.deniedPaths.join(", ")}\n\n`
			+ "first run's output (untrusted: the command wrote it):\n"
			+ cut(first.stdout + first.stderr, 2000)
			+ `\n\n${fenceDenialNote("offered")}`;
		// "No" first: a stray Enter declines. No timeout: a missed question must
		// not become a stalled session.
		const choice = await ctx.ui.select(stripControl(message), ["No", "Allow once"]);
		if (choice === "Allow once") return runAfterFenceDenial(offer);
		// No, or a dismissal (an undefined answer, or no UI that could show the
		// dialog): the first run's output stands; a dismissal also names the human.
		const dismissal = choice === undefined ? "run_outside_sandbox: the offer dialog closed without a choice; NEEDS_HUMAN\n" : "";
		return {
			content: [{ type: "text" as const, text: `${offer.firstText}${fenceDenialNote("declined")}\n${dismissal}` }],
			details: offer.details,
			isError: true,
		};
	};

	// The audit attempt line of the offer run: a dialog pass with
	// afterFenceDenied and no mandate fields.
	const fenceDenialAttempt = (params: RunParams, resolvedCwd: string): AuditLine => ({
		v: 1,
		phase: "attempt",
		at: new Date().toISOString(),
		command: cut(params.command, 2000),
		cwd: resolvedCwd,
		reason: cut(params.reason, 400),
		decision: "dialog",
		afterFenceDenied: true,
	});

	// The final result of the offer flow: both runs' output and the fence note.
	const fenceDenialOutcome = (
		params: RunParams,
		resolvedCwd: string,
		first: RunResult,
		second: RunResult,
		timeoutSeconds: number,
	) => {
		const text = `${runText(first, timeoutSeconds)}\n--- outside the fence ---\n${runText(second, timeoutSeconds)}\n${fenceDenialNote("offered")}\n`;
		// The error flag follows the second run: a successful second run is not
		// an error, even though the first run was fence-denied.
		const secondFailed = second.error !== undefined || second.timedOut || second.exitCode !== 0;
		return {
			content: [{ type: "text" as const, text }],
			details: {
				decision: "dialog",
				afterFenceDenied: true,
				command: params.command,
				cwd: resolvedCwd,
				reason: params.reason,
				exitCode: second.exitCode,
				timedOut: second.timedOut,
				truncated: second.truncated,
			},
			isError: secondFailed,
		};
	};

	// The second run after "Allow once": the same command outside the fence,
	// audited as a dialog pass. The rate counters do not move: the fenced pass
	// already counted.
	const runAfterFenceDenial = async (offer: FenceOffer) => {
		const { params, resolvedCwd, first, timeoutSeconds, signal } = offer;
		const attempt = fenceDenialAttempt(params, resolvedCwd);
		// The audit line must land before the command runs: a call whose record
		// cannot be written never executes.
		try {
			appendAudit(attempt);
		} catch (error) {
			throw new Error(`run_outside_sandbox: the audit line could not be written (${errorMessage(error)}); NEEDS_HUMAN`);
		}
		const second = await runOutside(params.command, resolvedCwd, timeoutSeconds, signal);
		try {
			appendAudit({ ...attempt, phase: "result", at: new Date().toISOString(), exitCode: second.exitCode, timedOut: second.timedOut });
		} catch {
			// Best effort: the run already happened and is already recorded below.
		}
		pi.appendEntry("run-outside-sandbox", {
			decision: "dialog",
			afterFenceDenied: true,
			command: params.command,
			cwd: resolvedCwd,
			reason: params.reason,
			exitCode: second.exitCode,
			timedOut: second.timedOut,
		});
		return fenceDenialOutcome(params, resolvedCwd, first, second, timeoutSeconds);
	};

	// What a fence-denied mandated run leads to. The offer needs a session that
	// can show a dialog, a call still live, and a denied path the fence owns. A
	// snapshotted script or a pinned merge gets no offer: the outside run would
	// execute the typed command, not the checked copy or the pinned head, so it
	// could not reproduce the bytes the mandate checked.
	const fenceDenialPlan = (
		decision: Extract<Decision, { kind: "mandate" }>,
		run: RunResult,
		resolvedCwd: string,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
	): { outcome: FenceDenialOutcome; denied: string[] } => {
		// Defensive: a session without a UI never takes the mandate route, so
		// this branch is not reached today.
		if (!sessionCanDialog(ctx)) return { outcome: "no-ui", denied: [] };
		const unreproducible = decision.snapshot !== undefined || decision.runCommand !== undefined;
		if (unreproducible || signal?.aborted === true) return { outcome: "skip-route", denied: [] };
		const denied = fenceDeniedPaths(run.stderr, resolvedCwd, decision.top, checkoutOf(resolvedCwd)?.commonDir);
		return { outcome: denied.length > 0 ? "offered" : "skip-route", denied };
	};

	pi.registerTool({
		name: "run_outside_sandbox",
		label: "run outside sandbox (audited)",
		executionMode: "sequential",
		description:
			"Runs one shell command outside the nono sandbox from the pi host process. "
			+ "timeout is in seconds (default 600, range 1..1800). Every guard still sees the call "
			+ "and every call is audited. A refusal ends with NEEDS_HUMAN. Prefer sandboxed bash; "
			+ "pushes and gh stay in bash. A command covered by the approved pi-permissions.json of a skill "
			+ "loaded in this session runs without the dialog; write it exactly as the skill says. "
			+ "dryRun: true reports the route the command would take (mandate, policy-command, skill, delegation or dialog) and runs nothing; a refused command fails with its refusal reason (audit decision: refusal).",
		parameters: Type.Object(
			{
				command: Type.String({ minLength: 1 }),
				reason: Type.String({ minLength: 3 }),
				cwd: Type.Optional(Type.String()),
				timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 1800 })),
				// true answers "which route would this command take?" and runs nothing.
				dryRun: Type.Optional(Type.Boolean()),
				// Leave unset: the standing grants run first. Set it for a command that is known
				// to write protected .pi entries, where the fence would stop it half-way.
				skipMandate: Type.Optional(Type.Boolean({ description: "Ask the human and skip the standing grants (skill permissions, mandate, exact commands)." })),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
			// SAFETY: pi validates rawParams against the TypeBox schema above (additionalProperties false)
			// before execute runs, so the cast only names the shape the schema already proved.
			const params = rawParams as unknown as RunParams;
			const resolvedCwd = path.resolve(ctx.cwd, params.cwd ?? ctx.cwd);
			if (params.dryRun === true) return dryRunReport(params, resolvedCwd, ctx);
			if (!isDirectory(resolvedCwd)) {
				return refuse(params, resolvedCwd, cwdRefusal(resolvedCwd));
			}
			const timeoutSeconds = params.timeout ?? DEFAULT_TIMEOUT_SECONDS;
			const decision = await decide(params, resolvedCwd, ctx, false);
			if (decision.kind === "refusal") {
				return refuse(params, resolvedCwd, decision.reason);
			}
			const attemptLine: AuditLine = {
				v: 1,
				phase: "attempt",
				at: new Date().toISOString(),
				command: cut(params.command, 2000),
				cwd: resolvedCwd,
				reason: cut(params.reason, 400),
				decision: decision.kind,
				...(decision.kind === "delegation" || decision.kind === "policy-command" ? { delegationId: decision.id } : {}),
				...(decision.kind === "policy-command" ? { policySha256: decision.policySha256 } : {}),
				...(decision.kind === "skill" ? { skill: decision.name } : {}),
				...(decision.kind === "dialog" && decision.mandateMiss !== undefined ? { mandateMiss: decision.mandateMiss } : {}),
				...(decision.kind === "mandate"
					? {
							classes: [...decision.classes],
							repo: decision.repo,
							mandateSha256: decision.mandateSha256,
							...(decision.snapshot !== undefined ? { snapshotSha256: decision.snapshot.sha256 } : {}),
							model: ctx.model === undefined ? undefined : `${ctx.model.provider}/${ctx.model.id}`,
						}
					: {}),
			};
		// A passed script copy exists for exactly this one run: every way out —
		// completion, failure, a fence that cannot start or throws, a spawn
		// error, an audit line that cannot be written — deletes it here.
		const snapshotCopy = decision.kind === "mandate" ? decision.snapshot?.file : undefined;
		let run: RunResult;
		try {
			// The audit line must land before the command runs: a call whose record
			// cannot be written never executes.
			try {
				appendAudit(attemptLine);
			} catch (error) {
				return refuse(params, resolvedCwd, `run_outside_sandbox: the audit line could not be written (${errorMessage(error)}); NEEDS_HUMAN`);
			}
			run = decision.kind === "mandate"
				? await runMandateFenced(params, resolvedCwd, decision, timeoutSeconds, signal)
				: await runOutside(params.command, resolvedCwd, timeoutSeconds, signal);
		} finally {
			if (snapshotCopy !== undefined) {
				try {
					fs.rmSync(snapshotCopy, { force: true });
				} catch {
					// Best effort: the session-start sweep is the backstop.
				}
			}
		}
			// git can exit 0 after the fence refused its write, with HEAD moved and
			// files missing: the refusal itself marks the failure, so the note lands
			// on its own line and the result is an error even at exit 0.
			const fenceDenied = decision.kind === "mandate" && run.stderr.includes(FENCE_DENIED_TEXT);
			const denialLine =
				fenceDenied && run.stderr !== "" && !run.stderr.endsWith("\n") ? "\n" : "";
			// The note names the real outcome: the offer opened, or the route
			// the caller must take. The offer applies only when the fence
			// denied a protected path in a session that can show a dialog.
			const plan = fenceDenied
				? fenceDenialPlan(decision, run, resolvedCwd, ctx, signal)
				: { outcome: "skip-route" as const, denied: [] as string[] };
			const note = fenceDenied ? fenceDenialNote(plan.outcome) : "";
			const firstText = runText(run, timeoutSeconds) + (fenceDenied ? denialLine : "");
			const text = firstText + (fenceDenied ? `${note}\n` : "");
			const details = {
				decision: decision.kind,
				...(decision.kind === "delegation" || decision.kind === "policy-command" ? { delegationId: decision.id } : {}),
				...(decision.kind === "skill" ? { skill: decision.name } : {}),
				command: params.command,
				cwd: resolvedCwd,
				reason: params.reason,
				exitCode: run.exitCode,
				timedOut: run.timedOut,
				truncated: run.truncated,
			};
			pi.appendEntry("run-outside-sandbox", {
				decision: decision.kind,
				...(decision.kind === "delegation" || decision.kind === "policy-command" ? { delegationId: decision.id } : {}),
				...(decision.kind === "skill" ? { skill: decision.name } : {}),
				command: params.command,
				cwd: resolvedCwd,
				reason: params.reason,
				exitCode: run.exitCode,
				timedOut: run.timedOut,
			});
			try {
				appendAudit({
					...attemptLine,
					phase: "result",
					at: new Date().toISOString(),
					exitCode: run.exitCode,
					timedOut: run.timedOut,
					...(fenceDenied ? { fenceDenied: true } : {}),
				});
			} catch {
				// Best effort: the run already happened and is already recorded in the session.
			}
			if (decision.kind === "mandate") {
				// Every pass is shown and counted, in memory only.
				ctx.ui.notify(`mandate ran: ${cut(params.command, 120)} (${resolvedCwd})`, "warning");
				mandateRecord(params.command, fenceDenied);
				// The footer (pi-zentui) truncates and colors the status itself, so the line stays short.
				ctx.ui.setStatus(
					"mandate",
					`Mandate · ${mandateRuns} ${mandateRuns === 1 ? "run" : "runs"}${mandateLastDenied ? " (denied)" : ""} · ${cut(mandateLast, 40)}`,
				);
			}
			if (decision.kind === "policy-command") {
				// A policy-command pass is shown like a mandate pass: the human sees it ran.
				ctx.ui.notify(`policy-command ran: ${cut(params.command, 120)} (${resolvedCwd})`, "warning");
			}
			const result = { content: [{ type: "text" as const, text }], details, ...(fenceDenied ? { isError: true } : {}) };
			// After the record: the offer, when it applies, shows one dialog
			// for the same command outside the fence.
			if (plan.outcome === "offered") {
				return askAfterFenceDenial({
					params,
					resolvedCwd,
					ctx,
					first: run,
					firstText,
					deniedPaths: plan.denied,
					timeoutSeconds,
					signal,
					details,
				});
			}
			return result;
		},
	});

	// Separation of duties: the delegation, audit and policy files are
	// human-owned, so the agent's file tools are vetoed on them with no dialog
	// — even an approving human cannot hand the agent its own leash to cut. The
	// policy file grants unsandboxed runs and the snapshot copies record what
	// ran, so they belong in the same veto. The legacy mandate path keeps its
	// veto entry even though the loader no longer reads it: the rollback and any
	// unsynced checkout still run the old loader, and the file tools run as the
	// human's uid. Fail closed on any internal error.
	pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
		try {
			const targets = vetoTargets(event.toolName, event.input);
			if (targets.length === 0) return undefined;
			// Every guard resolves per call: the env overrides move the stores, and
			// the veto must follow them the same call that wrote them.
			const guarded = [
				{ at: resolvePathWithRealAncestor(auditFile()), kind: "delegation/audit store" },
				{ at: resolvePathWithRealAncestor(delegationsDir()), kind: "delegation/audit store" },
				{ at: resolvePathWithRealAncestor(agentPolicyFile()), kind: "agent policy file" },
				{ at: resolvePathWithRealAncestor(legacyMandateFile()), kind: "legacy mandate file" },
				{ at: resolvePathWithRealAncestor(snapshotFolder()), kind: "snapshot folder" },
			];
			for (const target of targets) {
				const resolved = resolveInputPath(target, ctx.cwd);
				// Case-insensitive on purpose: a store folder that does not exist yet
				// keeps the caller's spelling, and the disk treats a different case
				// as the same folder.
				const hit = guarded.find((guard) => within(resolved, guard.at));
				if (hit !== undefined) {
					return {
						block: true,
						reason: (
							`run_outside_sandbox: ${resolved} is inside the human-owned ${hit.kind} (${hit.at}); `
							+ "only the human writes it by hand in a terminal; NEEDS_HUMAN"
						),
					};
				}
			}
			return undefined;
		} catch (error) {
			return {
				block: true,
				reason: `run_outside_sandbox: internal error (${errorMessage(error)}); blocked to stay safe; NEEDS_HUMAN`,
			};
		}
	});

	// The status text both /mandate status and /orchestrator status print: the
	// flag source, the file line and the proof line, with the ok flag the level
	// rule reads. Everything is re-read per call, so a file or proof the human
	// changes takes effect on the next look.
	const mandateStatus = (ctx: ExtensionContext): { text: string; ok: boolean } => {
		const policy = policyForSession({ cwd: ctx.cwd });
		const loaded = policy.loaded;
		let fileLine: string;
		let mandateOk = false;
		if (loaded.ok) {
			const mandateView = policyMandate(loaded);
			if (mandateView.ok) {
				fileLine = `mandate: file ok (${loaded.sha256.slice(0, 12)})`;
				mandateOk = true;
			} else {
				// The file loaded but the mandate is off: the status must not call it
				// fine. An absent defaults.mandate is the silent off state.
				fileLine =
					mandateView.reason === "no mandate"
						? "mandate: off (no defaults.mandate in the policy)"
						: `mandate: off (${mandateView.reason})`;
			}
		} else if (loaded.reason === "no file") {
			// The legacy file is never read, but this is the one place the human
			// looks: when the old loader's location still holds a file, an
			// existsSync tells them it is no longer read.
			fileLine = fs.existsSync(legacyMandateFile())
				? "mandate: off (no file; ~/.config/pi/orchestrator-mandate.json is no longer read — install ~/.config/pi/agent-policy.json)"
				: "mandate: off (no file)";
		} else {
			fileLine = `mandate: off (${loaded.reason})`;
		}
		const proof = proofFor(ctx);
		const proofLine = proof.ok ? "proof ok" : `proof: ${proof.missing}`;
		return { text: `flag: ${flagSource()}\n${fileLine}\n${proofLine}`, ok: mandateOk && proof.ok };
	};

	// The mandate command reports and answers on/off; the pass decision runs
	// inside decide(). Everything is re-read per call, so a file or proof the
	// human changes takes effect on the next look.
	pi.registerCommand("mandate", {
		description: "Orchestrator mandate state (status | on | off)",
		handler: async (args: string, ctx: ExtensionContext) => {
			const requested = args.trim().toLowerCase();
			if (requested === "off") {
				mandateSession.off();
				ctx.ui.notify("mandate: paused until /mandate on", "warning");
				return;
			}
			if (requested === "on") {
				mandateSession.on();
				ctx.ui.notify("mandate: on", "info");
				return;
			}
			if (requested !== "" && requested !== "status") {
				ctx.ui.notify(`mandate: unknown subcommand "${args.trim()}" (status, on, off)`, "warning");
				return;
			}
			const status = mandateStatus(ctx);
			ctx.ui.notify(status.text, status.ok ? "info" : "warning");
		},
	});

	// The flag, granted inside the session: the human types it, so it is as
	// deliberate as starting with `pi -o`. The four checks that need no flag run
	// first, so a session the proof rejects is never granted.
	pi.registerCommand("orchestrator", {
		description: "Grant this session what pi -o grants (status | on | off)",
		handler: async (args: string, ctx: ExtensionContext) => {
			const requested = args.trim().toLowerCase();
			if (requested === "off") {
				mandateSession.revoke();
				// The launch flag is not the grant's to clear: a session started
				// with --orchestrator keeps passing the proof after off, so the
				// notice must not claim a revoke — /mandate off is the pause.
				if (pi.getFlag("orchestrator") === true) {
					ctx.ui.notify(
						`orchestrator: the launch flag --orchestrator stays for this session; /mandate off pauses the mandate\nflag: ${flagSource()}`,
						"warning",
					);
				} else {
					ctx.ui.notify(`orchestrator: revoked for this session\nflag: ${flagSource()}`, "warning");
				}
				return;
			}
			if (requested === "status") {
				// Status never grants: it only reports.
				const status = mandateStatus(ctx);
				ctx.ui.notify(status.text, status.ok ? "info" : "warning");
				return;
			}
			if (requested !== "" && requested !== "on") {
				ctx.ui.notify(`orchestrator: unknown subcommand "${args.trim()}" (status, on, off)`, "warning");
				return;
			}
			const proof = proofFor(ctx, { granted: true });
			if (!proof.ok) {
				ctx.ui.notify(`orchestrator: not granted — ${proof.missing}`, "warning");
				return;
			}
			mandateSession.grant();
			ctx.ui.notify(`orchestrator: granted for this session\n${mandateStatus(ctx).text}`, "info");
		},
	});
}
