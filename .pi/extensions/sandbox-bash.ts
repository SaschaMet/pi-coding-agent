import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
	type BashOperations,
	type BashSpawnHook,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type * as AllowlistModule from "../security/git-write-allowlist.ts";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { isSubagentContext } from "./lib/delegations.ts";
import { loadAgentPolicy, reachableRoots } from "./lib/agent-policy.ts";
import { setUnguarded, shouldStandDown, UNGUARDED_NO, UNGUARDED_QUESTION, UNGUARDED_YES } from "./lib/unguarded.ts";
import {
	appendGitWorktreeAudit,
	gitWorktreeAuditFile,
	runGitWorktree,
	type GitWorktreeAuditLine,
	type WorktreeResult,
} from "./lib/git-worktree.ts";
import { startRunner, type Runner } from "./lib/sandbox-runner.ts";
import {
	buildSessionProfile,
	canonicalPath,
	checkLeadGrant,
	droppedLeadGrants,
	commandOnPath,
	defaultBaseProfilePath,
	defaultPiLocalPath,
	findBinary,
	findNono,
	gitMaintenanceOff,
	gitPointerLiterals,
	gitWriteDenyRules,
	leadEvidence,
	leadGrantLines,
	type GrantAccess,
	type LeadGrant,
	LINUX_WRITE_TTL_MS,
	linkedWorktreeGitWrites,
	loadPiLocal,
	NONO_MIN_VERSION,
	type PiLocalGrants,
	parseNonoVersion,
	piLocalPaths,
	plainEnvFiles,
	profileWritableRoots,
	type SessionProfileInput,
	sameRealPath,
	cmuxSocketDeny,
	factoryOwnerDeny,
	sshAgentAccess,
	sshPublicKeys,
	ghConfigDirs,
	ghConfigRenameRisks,
	gitGuardSummary,
	tmpDotenvDir,
	auditSeatbeltRules,
	trustStoreRulesProblem,
	mergeRefreshedAuditRules,
	seatbeltRuleLimitProblem,
	sessionLimitSubjects,
	listHumanReach,
	profileReach,
	startFolderAccess,
	versionAtLeast,
	type WorkdirAccess,
	wrapCommand,
} from "./lib/sandbox-bash.ts";
import { sessionFacts, sessionKind } from "./lib/session-kind.ts";

const SANDBOX_BASH_REGISTERED = Symbol.for("pi.extensions.sandbox-bash.registered");
const STATUS_KEY = "sandbox";
// The session kind is a separate footer entry, so the sandbox status text stays byte-identical.
export const SESSION_KIND_STATUS_KEY = "session-kind";
const PROBE_TIMEOUT_MS = 10_000;
// A tool call that arrives before any session_start must not wait forever.
const READY_TIMEOUT_MS = 30_000;
const GUIDELINE =
	"bash runs in the nono sandbox; a permission error (\"Operation not permitted\"), a 'docker refused' line, or a 'bash blocked' message is the sandbox — do not retry or work around it; follow the `sandboxed-bash` skill.";
// The `sandbox OFF` prefix is a contract: the cmux one-shot recipe verifies a pane by it.
const OFF_MESSAGE = "sandbox OFF: bash runs unsandboxed this session (--no-sandbox)";
const RELOCATE_COMMAND = "bash scripts/server-env-relocate.sh --apply";
const RUNNER_FALLBACK_NOTICE = "sandbox runner failed; per-call sandbox";
const RULES_CHANGED_MESSAGE = "sandbox rules changed; command stopped, run it again";

// The runner child's source is read once from this folder, which no sandbox write
// grant can reach, and passed inline to node inside the sandbox.
let runnerChildSource: string | undefined;
function childRunnerSource(): string {
	runnerChildSource ??= fs.readFileSync(
		path.join(path.dirname(fileURLToPath(import.meta.url)), "lib", "sandbox-runner-child.mjs"),
		"utf8",
	);
	return runnerChildSource;
}

// Exactly the names the SDK sets per call. SANDBOX_RUNTIME and GIT_CONFIG_* are not
// here: the runner's start env already carries sandboxEnv's values, and the SDK's
// per-call env (the full process env) would override them.
const RUNNER_ENV_NAMES = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];

function runnerEnvOverlay(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
	const overlay: NodeJS.ProcessEnv = {};
	for (const name of RUNNER_ENV_NAMES) {
		const value = env?.[name];
		if (value !== undefined) overlay[name] = value;
	}
	return overlay;
}

// One exit handler serves every session of this module: a handler per session would
// trip Node's >10-listener warning, and every runner dies with pi anyway.
const liveRunners = new Set<Runner>();
// Stopped runners whose nono has not exited yet (grace period); the exit handler SIGKILLs them.
const dyingRunners = new Set<Runner>();
// Timers never fire inside an exit handler, so the kill there must be synchronous.
process.on("exit", () => {
	for (const runner of [...liveRunners, ...dyingRunners]) {
		try {
			runner.kill({ now: true });
		} catch {
			// A dead runner no longer accepts kill().
		}
	}
});

const localBash = createLocalBashOperations();

type Json = Record<string, unknown>;

type SessionKind = { kind: "human" } | { kind: "agent"; missing: string };

type State =
	| { kind: "pending" }
	| { kind: "off" }
	| { kind: "blocked"; reason: string }
	| {
			kind: "active";
			nonoPath: string;
			version: string;
			profilePath: string;
			base: Json;
			input: SessionProfileInput;
			accessReason?: string;
			cwd: string;
			top?: string;
			common?: string;
			main: boolean;
			literals: string[];
			linkedWorktree: boolean;
			localFile: string;
			local?: PiLocalGrants;
			docker: { ok: boolean; detail: string };
			warnings: string[];
			sessionKind: SessionKind;
	  };
type Active = Extract<State, { kind: "active" }>;

const baseProfilePath = defaultBaseProfilePath;
const piLocalPath = defaultPiLocalPath;

function safely<T>(read: () => T, fallback: T): T {
	try {
		return read();
	} catch {
		return fallback;
	}
}

function grantResult(text: string, grantPath: string) {
	return { content: [{ type: "text" as const, text }], details: { path: grantPath } };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function blockedMessage(reason: string): string {
	return `bash blocked: nono unavailable (${reason})`;
}

function blocked(reason: string): State {
	return { kind: "blocked", reason };
}

function readBaseProfile(file: string): Json {
	const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("not a JSON object");
	return raw as Json;
}

function isRealDirectory(target: string): boolean {
	try {
		return fs.lstatSync(target).isDirectory();
	} catch {
		return false;
	}
}

type Report = { status: string; notice?: string; level: "warning" | "error"; extraNotices?: string[] };

function describeState(state: State, runnerFallback = false): Report | undefined {
	if (state.kind === "off") return { status: "sandbox OFF", notice: OFF_MESSAGE, level: "warning" };
	if (state.kind === "blocked") return { status: "bash blocked: nono unavailable", notice: blockedMessage(state.reason), level: "error" };
	if (state.kind !== "active") return undefined;
	const noAccess = state.input.access === "none" ? ", no project access" : "";
	const leadGrants = state.input.leadGrants ?? [];
	const writes = leadGrants.filter((g) => g.access === "write").length;
	const grants = leadGrants.length ? ` +${leadGrants.length} grants${writes ? ` (${writes} write)` : ""}` : "";
	const fallback = runnerFallback ? ` (${RUNNER_FALLBACK_NOTICE})` : "";
	return { status: `sandbox: nono${noAccess}${grants}${fallback}`, level: "warning", extraNotices: state.warnings };
}

// The session kind is its own footer entry (SESSION_KIND_STATUS_KEY), so the sandbox status above
// stays byte-identical. Human names the kind; agent also names the missing proof.
function kindStatusText(kind: SessionKind): string {
	return kind.kind === "human" ? "human session" : `agent session: ${kind.missing}`;
}

// SANDBOX_RUNTIME=1 lets an agent's skill check see the sandbox; nono enforces the real rules.
// An inherited SANDBOX_GRANTS (srt) is dropped so a child never claims grants it does not have.
function sandboxEnv(env: NodeJS.ProcessEnv | undefined, linkedWorktree: boolean): NodeJS.ProcessEnv {
	const base: NodeJS.ProcessEnv = { ...(env ?? process.env), SANDBOX_RUNTIME: "1" };
	delete base.SANDBOX_GRANTS;
	return linkedWorktree ? gitMaintenanceOff(base) : base;
}

// Runs outside the sandbox at session start; the CLI prints the output folder only, never the config.
// Async so the event loop keeps running while a whole Node process starts; it never rejects.
function renderDockerConfig(): Promise<{ ok: boolean; detail: string }> {
	const cli = path.join(getAgentDir(), "security", "docker-guard-cli.ts");
	if (!fs.existsSync(cli)) return Promise.resolve({ ok: false, detail: `${cli} missing` });
	return new Promise((resolve) => {
		const child = execFile(
			process.execPath,
			[cli, "--render-docker-config"],
			{ encoding: "utf8", timeout: PROBE_TIMEOUT_MS },
			(error, stdout, stderr) => {
				if (error) {
					const code = (error as NodeJS.ErrnoException & { code?: unknown }).code;
					const killed = (error as { killed?: boolean }).killed;
					if (typeof code === "number") resolve({ ok: false, detail: `exit ${code}: ${String(stderr ?? "").trim().slice(0, 200)}` });
					else if (killed) resolve({ ok: false, detail: `exit signal: ${String(stderr ?? "").trim().slice(0, 200)}` });
					else resolve({ ok: false, detail: error.message });
					return;
				}
				resolve({ ok: true, detail: String(stdout ?? "").trim() });
			},
		);
		child.stdin?.end();
	});
}

// Dynamic import: a broken module must not stop bash; it reads as "no allowlist" (no writes, no extra accounts).
// The real home from the user database: the human's file, wherever $HOME points.
function loadAllowlist(): Promise<AllowlistModule.WriteAllowlist> {
	return import(new URL("../security/git-write-allowlist.ts", import.meta.url).href)
		.then((m: typeof AllowlistModule) => m.readAllowlist(os.userInfo().homedir))
		.catch(() => ({ ok: false as const, reason: "git-write-allowlist.ts could not be loaded" }));
}

// One audit line per git_worktree call that names a repo: the decision, the identity fields,
// and the reason on refusals. A refusal whose line cannot be written stays a refusal; after
// git ran, a missing line must not read as a clean success.
function auditGitWorktreeCall(
	ctx: { cwd: string },
	params: { action: "add" | "remove"; path: string; branch?: string },
	repo: string,
	result: WorktreeResult,
): void {
	const decision = result.refused ? "refused" : result.ok ? (params.action === "add" ? "created" : "removed") : "failed";
	const line: GitWorktreeAuditLine = {
		v: 1,
		at: new Date().toISOString(),
		// A subagent is refused before any audit work, so only a session or a cmux worker reaches here.
		kind: process.env.CMUX_PI_HOOKS_DISABLED === "1" ? "cmux-worker" : "session",
		cwd: ctx.cwd,
		repo,
		action: params.action,
		path: params.path,
		decision,
	};
	const worker = process.env.CMUX_SURFACE_ID?.trim();
	if (worker) line.worker = worker;
	if (params.branch !== undefined) line.branch = params.branch;
	if (decision === "refused") {
		line.code = result.code ?? "other";
		line.reason = (result.refused?.[0] ?? "").slice(0, 400);
	} else if (decision === "failed") {
		line.exitCode = result.exitCode;
		line.reason = (result.stderr ?? "").split("\n")[0].slice(0, 400);
	}
	if (!appendGitWorktreeAudit(line) && decision !== "refused") {
		throw new Error(`git_worktree: git ran (${params.action} ${params.path}, exit ${result.exitCode ?? 0}) but the audit line could not be written (NEEDS_HUMAN)`);
	}
}

export default function sandboxBashExtension(pi: ExtensionAPI): void {
	if (isShadowedProjectCopy(import.meta.url)) return;
	const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
	if (guardPi[SANDBOX_BASH_REGISTERED]) return;
	guardPi[SANDBOX_BASH_REGISTERED] = true;

	pi.registerFlag("no-sandbox", {
		description: "Run bash without the nono sandbox for this session",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("sandbox-grant", {
		description: "Ignored: grant presets were srt-only; put per-machine paths in ~/.config/nono/pi-local.json",
		// No default: "not passed" must stay distinguishable from "passed empty".
		type: "string",
	});
	pi.registerFlag("no-sandbox-runner", {
		description: "Start one nono per bash command instead of keeping a session-long sandboxed runner",
		type: "boolean",
		default: false,
	});

	let state: State = { kind: "pending" };
	let markReady: () => void = () => undefined;
	let ready = new Promise<void>((resolve) => {
		markReady = resolve;
	});

	async function currentState(): Promise<State> {
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, READY_TIMEOUT_MS);
		});
		await Promise.race([ready, timeout]);
		clearTimeout(timer);
		return state.kind === "pending" ? blocked("sandbox did not start") : state;
	}

	// Session-long sandboxed runner: one nono for every command of this session,
	// keyed by profile generation and the command's real folder, because a running
	// nono keeps the rules and cwd it started with. One restart per death; a failed
	// start plus its one retry switches the session to per-call nono.
	let runner: Runner | undefined;
	let runnerKey: string | undefined;
	let profileGeneration = 0;
	let runnerFallback = false;
	let warnedRunnerFallback = false;
	let sessionKindState: SessionKind | undefined;
	const retiredRunners = new WeakSet<Runner>();

	function runnerMode(current: State): boolean {
		// No project access: nono cannot even read its cwd, so a runner could not start; the per-call path stays as it was.
		return (
			current.kind === "active" &&
			current.input.access !== "none" &&
			process.platform === "darwin" &&
			pi.getFlag("no-sandbox-runner") !== true &&
			!runnerFallback
		);
	}

	// A deliberate stop retires the runner, so its running commands end with the
	// rule-change message instead of the lost-runner message.
	// Returns once nono has exited (graceful stop, or SIGKILL after the grace period).
	function stopRunner(instance: Runner | undefined): Promise<void> {
		if (!instance) return Promise.resolve();
		retiredRunners.add(instance);
		liveRunners.delete(instance);
		dyingRunners.add(instance);
		void instance.stopped.then(() => dyingRunners.delete(instance));
		try {
			instance.kill();
		} catch {
			// A dead runner no longer accepts kill().
		}
		return instance.stopped;
	}

	function notifyRunnerFallback(ctx: ExtensionContext | undefined): void {
		if (!runnerFallback || warnedRunnerFallback) return;
		warnedRunnerFallback = true;
		const line = describeState(state, true);
		if (line) ctx?.ui?.setStatus(STATUS_KEY, line.status);
		ctx?.ui?.notify(RUNNER_FALLBACK_NOTICE, "warning");
		if (!ctx?.hasUI) process.stderr.write(`${RUNNER_FALLBACK_NOTICE}\n`);
	}

	function readyOrTimeout(instance: Runner): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("sandbox runner did not become ready")), READY_TIMEOUT_MS);
			instance.ready.then(
				() => {
					clearTimeout(timer);
					resolve();
				},
				(error) => {
					clearTimeout(timer);
					reject(error);
				},
			);
		});
	}

	// The one start in flight: commands arriving while it runs share it, and any
	// retire (rule change, other folder, session start or end) abandons it.
	interface RunnerStart {
		key: string;
		candidate?: Runner;
		promise: Promise<Runner | undefined>;
	}
	let starting: RunnerStart | undefined;

	function abandonStart(): Promise<void> {
		const abandoned = starting;
		starting = undefined;
		return stopRunner(abandoned?.candidate);
	}

	function retireRunner(): Promise<void> {
		const abandoned = abandonStart();
		const stopped = stopRunner(runner);
		runner = undefined;
		runnerKey = undefined;
		return Promise.all([abandoned, stopped]).then(() => undefined);
	}

	async function startRunnerFor(entry: RunnerStart, active: Active, cwd: string): Promise<Runner | undefined> {
		for (let attempt = 0; attempt < 2; attempt++) {
			let candidate: Runner | undefined;
			try {
				candidate = startRunner(
					{ nonoPath: active.nonoPath, profilePath: active.profilePath, cwd, env: sandboxEnv(process.env, active.linkedWorktree) },
					childRunnerSource(),
				);
				entry.candidate = candidate;
				liveRunners.add(candidate);
				await readyOrTimeout(candidate);
			} catch {
				// A synchronous throw (unreadable child source, spawn failure) counts as a failed start.
				stopRunner(candidate);
				if (starting !== entry) throw new Error(RULES_CHANGED_MESSAGE);
				continue;
			}
			if (starting !== entry) {
				stopRunner(candidate);
				throw new Error(RULES_CHANGED_MESSAGE);
			}
			runner = candidate;
			runnerKey = entry.key;
			return candidate;
		}
		runnerFallback = true;
		return undefined;
	}

	function runnerFor(active: Active, cwd: string): Promise<Runner | undefined> {
		const key = `${profileGeneration}:${safely(() => realPath(cwd), cwd)}`;
		if (runner?.alive && runnerKey === key) return Promise.resolve(runner);
		if (starting?.key === key) return starting.promise;
		retireRunner();
		const entry = { key } as RunnerStart;
		starting = entry;
		entry.promise = startRunnerFor(entry, active, cwd).finally(() => {
			if (starting === entry) starting = undefined;
		});
		return entry.promise;
	}

	// An abort during a runner start must not wait for ready or the 30 s timeout.
	function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
		if (!signal) return promise;
		if (signal.aborted) {
			promise.catch(() => undefined);
			return Promise.reject(new Error("aborted"));
		}
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => reject(new Error("aborted"));
			signal.addEventListener("abort", onAbort, { once: true });
			promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		});
	}

	// Commands run through the session's runner; a fallen-back session runs
	// per-call through nono exactly as before.
	async function runnerExec(
		command: string,
		cwd: string,
		options: Parameters<BashOperations["exec"]>[2],
	): Promise<{ exitCode: number | null }> {
		const current = await refreshed(undefined);
		if (current.kind !== "active") {
			throw new Error(blockedMessage(current.kind === "blocked" ? current.reason : "sandbox not ready"));
		}
		if (runnerMode(current)) {
			const instance = await abortable(runnerFor(current, cwd), options.signal);
			if (instance) {
				try {
					return await instance.exec(command, cwd, { ...options, env: runnerEnvOverlay(options.env) });
				} catch (error) {
					if (retiredRunners.has(instance) && error instanceof Error && error.message.includes("sandbox runner")) {
						throw new Error(RULES_CHANGED_MESSAGE);
					}
					throw error;
				}
			}
		}
		return localBash.exec(wrapCommand(command, current.profilePath, current.nonoPath), cwd, {
			...options,
			env: sandboxEnv(options.env, current.linkedWorktree),
		});
	}

	const spawnHook: BashSpawnHook = (context) => {
		if (state.kind === "off") return context;
		if (state.kind !== "active") throw new Error(blockedMessage(state.kind === "blocked" ? state.reason : "sandbox not ready"));
		// Runner mode never spawns through the hook; reaching it means the wiring is wrong.
		if (runnerMode(state)) throw new Error(blockedMessage("sandbox runner is not wired"));
		return {
			...context,
			command: wrapCommand(context.command, state.profilePath, state.nonoPath),
			env: sandboxEnv(context.env, state.linkedWorktree),
		};
	};

	// The git_worktree tool runs outside the sandbox, so it must not overlap a sandboxed command that could be swapping paths under it.
	let bashRunning = 0;
	const counted = async <T>(run: () => Promise<T>): Promise<T> => {
		bashRunning++;
		try {
			return await run();
		} finally {
			bashRunning--;
		}
	};

	const perCall = createBashToolDefinition(process.cwd(), { spawnHook });
	const viaRunner = createBashToolDefinition(process.cwd(), { operations: { exec: runnerExec } });
	// A confirmed unguarded session runs the top-level bash through this plain local tool (no nono).
	const dangerBash = createBashToolDefinition(process.cwd(), {});
	pi.registerTool({
		...perCall,
		label: "bash (sandboxed)",
		promptGuidelines: [...(perCall.promptGuidelines ?? []), GUIDELINE],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (shouldStandDown(ctx)) return dangerBash.execute(toolCallId, params, signal, onUpdate, ctx);
			const current = await refreshed(ctx);
			if (current.kind === "blocked") throw new Error(blockedMessage(current.reason));
			const tool = runnerMode(current) ? viaRunner : perCall;
			const result = await counted(() => tool.execute(toolCallId, params, signal, onUpdate, ctx));
			notifyRunnerFallback(ctx);
			return result;
		},
	});

	// Folders the session's bash may write; a git binary inside one could be swapped by the agent.
	function writableRoots(cwd: string): string[] {
		const vars = { cwd, home: os.homedir(), tmpdir: os.tmpdir() };
		try {
			return profileWritableRoots(readBaseProfile(baseProfilePath()), vars, "readwrite");
		} catch {
			return [cwd, os.tmpdir(), "/tmp", "/var/tmp"];
		}
	}

	pi.registerTool({
		name: "git_worktree",
		label: "git worktree (trusted)",
		executionMode: "sequential",
		description:
			"Create or remove a git worktree under a checkout's .worktrees/ folder on a handsoff/, hill-climb/ or factory/ branch. Use it because bash cannot write git pointer files in the sandbox. add links node_modules and .pi/npm from the main checkout so typecheck and tests run there, and copies graphify-out/graph.json so graphify query works; remove unlinks those links first and links them again when git refuses the remove. repo names the main checkout of another project the human marked \"reachable\": true in the agent policy file; every lookup then runs in that checkout, paths resolve inside its .worktrees/ folder, and every call with repo writes one line to the audit file git-worktree.jsonl.",
		parameters: Type.Object(
			{
				action: Type.Union([Type.Literal("add"), Type.Literal("remove")]),
				path: Type.String(),
				branch: Type.Optional(Type.String()),
				base: Type.Optional(Type.String()),
				repo: Type.Optional(Type.String()),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (bashRunning > 0) throw new Error("git_worktree refused: a sandboxed bash command is running");
			// A subagent may hold this tool through a broad tool list; worktrees are the lead's or orchestrator's call.
			if (isSubagentContext(ctx)) {
				throw new Error("git_worktree refused: this session is a subagent; the lead or orchestrator creates and removes worktrees");
			}
			const realGit = findBinary("git", process.env.PATH ?? "", writableRoots(ctx.cwd));
			if (!realGit) throw new Error("git_worktree: git not found on PATH outside writable folders");
			// Audit before git: a call that names repo must leave one line, so an unwritable audit refuses it first.
			if (params.repo !== undefined && !appendGitWorktreeAudit()) {
				throw new Error(`git_worktree refused: the audit file ${gitWorktreeAuditFile()} cannot be written; nothing ran (NEEDS_HUMAN)`);
			}
			// Without repo the policy is not loaded at all; a failed load lists nothing, so the call is refused.
			const loaded = params.repo !== undefined ? loadAgentPolicy() : undefined;
			const result = runGitWorktree(params, {
				cwd: ctx.cwd,
				realGit,
				reachableRoots: loaded?.ok ? reachableRoots(loaded.policy) : [],
			});
			if (params.repo !== undefined) auditGitWorktreeCall(ctx, params, params.repo, result);
			if (result.refused) throw new Error(`git_worktree refused:\n${result.refused.join("\n")}`);
			if (!result.ok) {
				// A refused remove puts the links back; without these lines the agent reads the worktree as broken.
				const relinked = (result.relinked ?? []).join("\n");
				throw new Error(`git exited ${result.exitCode}\n${result.stderr}${relinked ? `\nThe shared folder links after git's refusal:\n${relinked}\n` : ""}`);
			}
			const notes = [
				...(result.linked ?? []).map((p) => `linked ${p}`),
				...(result.copied ?? []).map((p) => `copied ${p}`),
				...(result.skippedLinks ?? []).map((p) => `skipped link ${p}`),
				...(result.unlinked ?? []).map((p) => `unlinked ${p}`),
			];
			return {
				content: [{ type: "text", text: `exit 0\n${result.stdout}${result.stderr}${notes.length ? `\n${notes.join("\n")}\n` : ""}` }],
				details: { exitCode: result.exitCode, gitArgs: result.gitArgs, linked: result.linked, copied: result.copied, unlinked: result.unlinked, relinked: result.relinked, skippedLinks: result.skippedLinks },
			};
		},
	});

	function sandboxedOperations(active: Active): BashOperations {
		const local = createLocalBashOperations();
		return {
			exec: (command, cwd, options) =>
				counted(() =>
					local.exec(wrapCommand(command, active.profilePath, active.nonoPath), cwd, {
						...options,
						env: sandboxEnv(options.env, active.linkedWorktree),
					}),
				),
		};
	}

	pi.on("user_bash", async (_event, ctx) => {
		if (shouldStandDown(ctx)) return undefined;
		const current = await refreshed(ctx);
		if (current.kind === "off") return undefined;
		if (current.kind === "active") {
			notifyRunnerFallback(ctx);
			return { operations: runnerMode(current) ? runnerOperations() : sandboxedOperations(current) };
		}
		const reason = current.kind === "blocked" ? current.reason : "sandbox not ready";
		return { result: { output: blockedMessage(reason), exitCode: 1, cancelled: false, truncated: false } };
	});

	// user_bash goes through the same runner as the bash tool.
	function runnerOperations(): BashOperations {
		return {
			exec: (command, cwd, options) => counted(() => runnerExec(command, cwd, options)),
		};
	}

	function writeProfile(file: string, base: Json, input: SessionProfileInput): void {
		// A running nono keeps the rules it started with: every rewrite of the live
		// profile retires the runner at once; probe siblings must not.
		if (state.kind === "active" && file === state.profilePath) {
			profileGeneration++;
			retireRunner();
		}
		const temp = `${file}.tmp`;
		fs.writeFileSync(temp, JSON.stringify(buildSessionProfile(base, input), null, 2), { mode: 0o600 });
		fs.renameSync(temp, file);
	}

	// One text for both places the audit rules can fail to build — start and the per-command
	// refresh — so the human always sees the same shape of cause.
	function trustStoreBlockedReason(realCwd: string, realAgentDir: string): string {
		return `NEEDS_HUMAN: the trust-store rules cannot be built (${trustStoreRulesProblem(realCwd, realAgentDir)}); bash stays off`;
	}

	async function start(ctx: ExtensionContext, kind: SessionKind): Promise<State> {
		// Only srt read this; a value inherited from a parent pi must not reach bash.
		delete process.env.SANDBOX_GRANTS;
		const flagged = pi.getFlag("no-sandbox") === true;
		const warnings: string[] = [];
		if (flagged && kind.kind === "human" && !isSubagentContext(ctx)) {
			// Any answer but the first option keeps sandbox and guards on; the question stops
			// a script from silently opening an unguarded session. A restart re-fires this
			// branch, so the fact follows the latest answer: a later No clears an earlier yes.
			// Clear before asking: a question that never answers (a synchronous throw) must
			// not leave an earlier yes in place.
			setUnguarded(false);
			const answer = await Promise.resolve()
				.then(() => ctx.ui.select(UNGUARDED_QUESTION, [UNGUARDED_YES, UNGUARDED_NO]))
				.catch(() => undefined);
			setUnguarded(answer === UNGUARDED_YES);
			if (answer === UNGUARDED_YES) {
				return { kind: "off" };
			}
			warnings.push("--no-sandbox declined at startup: sandbox and guards stay on");
		}
		if (flagged && kind.kind === "agent") {
			warnings.push(`--no-sandbox is ignored: ${kind.missing}; bash stays sandboxed`);
		}
		if (pi.getFlag("sandbox-grant") !== undefined) {
			warnings.push("--sandbox-grant is ignored: grant presets were srt-only; add per-machine paths to ~/.config/nono/pi-local.json");
		}
		const home = os.homedir();

		// pi resolves a tool name to its last registration; another bash would bypass the sandbox.
		const owner = pi.getAllTools().find((tool) => tool.name === "bash")?.sourceInfo.path;
		if (!owner || !sameRealPath(owner, fileURLToPath(import.meta.url))) {
			return blocked(`the active bash tool comes from ${owner ?? "nowhere"}, not the sandbox`);
		}

		const { access, reason: accessReason } = startFolderAccess(ctx.cwd, home);
		// Linux cannot hide a file inside the granted project folder, so a plain .env blocks bash.
		if (process.platform === "linux" && access === "readwrite") {
			const plain = plainEnvFiles(ctx.cwd);
			if (plain.length > 0) {
				return blocked(`NEEDS_HUMAN: plain .env files in the start folder (${plain.join(", ")}) — run ${RELOCATE_COMMAND}`);
			}
		}

		const baseFile = baseProfilePath();
		let base: Json;
		try {
			base = readBaseProfile(baseFile);
		} catch (error) {
			return blocked(`base profile ${baseFile} missing or invalid (${errorMessage(error)})`);
		}
		const localFile = piLocalPath();
		let local: PiLocalGrants | undefined;
		try {
			local = loadPiLocal(localFile);
		} catch (error) {
			return blocked(errorMessage(error));
		}

		let top: string | undefined;
		let common: string | undefined;
		let main = false;
		let literals: string[] = [];
		let extraAllow: string[] = [];
		if (access === "readwrite") {
			const revParse = await pi.exec(
				"git",
				["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"],
				{ cwd: ctx.cwd, timeout: PROBE_TIMEOUT_MS },
			);
			// A killed rev-parse reports exit 0 with partial output.
			const lines = revParse.code === 0 && !revParse.killed ? revParse.stdout.trim().split("\n") : [];
			if (lines.length >= 3 && lines[1] && lines[2]) {
				common = canonicalPath(lines[1]);
				top = canonicalPath(lines[2]);
				main = isRealDirectory(path.join(top, ".git")) && canonicalPath(path.join(top, ".git")) === common;
				const found = gitPointerLiterals(common);
				if (!found) return blocked(`cannot list the git pointer files under ${common}`);
				literals = found;
				// Already canonical: resolving them again would follow a symlink swapped in since the check.
				extraAllow = linkedWorktreeGitWrites(revParse.stdout, { cwd: ctx.cwd, home, tmpdir: os.tmpdir() }).allowWrite;
			}
		}
		let gitRules: string[] = [];
		if (process.platform === "darwin" && top && common) {
			const rules = gitWriteDenyRules({ top, common, main, literals });
			if (!rules) return blocked(`a git path under ${top} holds a quote or line break, which a Seatbelt rule cannot carry`);
			gitRules = rules;
		}

		// N2: the skill-audit trust store's denies come from this session's real cwd, not a static
		// profile regex that would also hit every `.pi` in temp and every clone.
		let auditRules: string[] = [];
		if (process.platform === "darwin") {
			const realCwd = canonicalPath(ctx.cwd);
			const realAgentDir = canonicalPath(getAgentDir());
			const rules = auditSeatbeltRules(realCwd, realAgentDir);
			if (!rules) return blocked(trustStoreBlockedReason(realCwd, realAgentDir));
			auditRules = rules;
		}

		// A rule over Seatbelt's string limit would fail inside nono with "Error reading string"; say why, here.
		if (process.platform === "darwin") {
			const limit = seatbeltRuleLimitProblem([...gitRules, ...auditRules], sessionLimitSubjects(canonicalPath(ctx.cwd), getAgentDir(), top));
			if (limit) return blocked(limit);
		}

		// Per-owner gh accounts from the human's write-allowlist file: gh may read them, session bash may not.
		const ghConfig = process.platform === "darwin" ? ghConfigDirs(await loadAllowlist()) : { dirs: [], missing: [] };
		for (const folder of ghConfig.missing) warnings.push(`gh account folder ${folder} (ghConfig) is missing: that owner's gh calls run logged out`);
		const input: SessionProfileInput = {
			access,
			platform: process.platform,
			// The cmux socket is denied: bash never drives cmux; the cmux_orchestrate tool does.
			cmuxDeny: cmuxSocketDeny(process.env),
			// The software-factory owner folder is denied: its socket and token would let a step agent approve its own work.
			factoryOwnerDeny: factoryOwnerDeny(home),
			local,
			extraAllow,
			gitRules,
			auditRules,
			realTmpdir: tmpDotenvDir(process.platform, canonicalPath(os.tmpdir()), canonicalPath(ctx.cwd)),
			secretsEnvDir: process.platform === "linux" ? path.join(home, ".secrets", "env", path.basename(ctx.cwd)) : undefined,
			commandPresent: (name) => commandOnPath(name, process.env.PATH ?? ""),
			// Read here, outside the sandbox: a Pi started from the Dock has no SSH_AUTH_SOCK, launchctl still knows it.
			sshAgent: process.platform === "darwin" ? sshAgentAccess(process.env) : undefined,
			sshPublicKeys: process.platform === "darwin" ? sshPublicKeys(home) : undefined,
			ghConfigDirs: ghConfig.dirs,
		};
		// A human session on macOS gets the home folder's children read; the agent render is unchanged.
		if (profileReach(kind.kind === "human", process.platform) === "human") {
			input.humanReach = listHumanReach(canonicalPath(home));
		}

		const roots = profileWritableRoots(buildSessionProfile(base, input), { cwd: ctx.cwd, home, tmpdir: os.tmpdir() }, access);
		for (const folder of ghConfigRenameRisks(ghConfig.dirs, roots)) {
			warnings.push(`gh account folder ${folder} sits below a folder this session may rename, which would move it out of the deny; keep a .gh folder at the project root`);
		}
		const nonoPath = findNono(process.env.PATH ?? "", roots);
		if (!nonoPath) return blocked(`nono not found on PATH outside writable folders; install nono >= ${NONO_MIN_VERSION} (brew install nono)`);
		const versionRun = await pi.exec(nonoPath, ["--version"], { timeout: PROBE_TIMEOUT_MS });
		const version = parseNonoVersion(versionRun.stdout);
		if (versionRun.code !== 0 || !version) return blocked(`cannot read the nono version from ${nonoPath}`);
		if (!versionAtLeast(version, NONO_MIN_VERSION)) return blocked(`nono ${version} is older than ${NONO_MIN_VERSION}; upgrade it (brew upgrade nono)`);

		// Outside every grant, so the session cannot rewrite its own profile (or plant a default.json beside it).
		const profileDir = path.join(getAgentDir(), "sandbox-run");
		fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
		const profilePath = path.join(profileDir, `${process.pid}-${randomBytes(6).toString("hex")}.json`);
		writeProfile(profilePath, base, input);

		const runProbe = () => pi.exec("/bin/bash", ["-c", wrapCommand("true", profilePath, nonoPath)], { cwd: ctx.cwd, timeout: PROBE_TIMEOUT_MS });
		// Started before the probe so the Node start-up overlaps it; bash stays inactive until both settle.
		const dockerRender = renderDockerConfig();
		const probe = await runProbe();
		if (probe.code !== 0 && input.humanReach) {
			// Human reach must never cost a session its sandbox: drop it, rewrite the agent profile and probe again.
			const firstFailure = `nono probe failed (exit ${probe.code}): ${probe.stderr.trim().slice(0, 200)}`;
			input.humanReach = undefined;
			writeProfile(profilePath, base, input);
			const retry = await runProbe();
			if (retry.code !== 0) {
				fs.rmSync(profilePath, { force: true });
				return blocked(`nono probe failed (exit ${retry.code}): ${retry.stderr.trim().slice(0, 200)}`);
			}
			warnings.push(`human reach dropped: ${firstFailure}`);
		} else if (probe.code !== 0) {
			fs.rmSync(profilePath, { force: true });
			return blocked(`nono probe failed (exit ${probe.code}): ${probe.stderr.trim().slice(0, 200)}`);
		}

		const docker = await dockerRender;
		if (!docker.ok) warnings.push(`docker config not rendered (${docker.detail}); docker calls report NEEDS_HUMAN until it is`);

		return {
			kind: "active",
			nonoPath,
			version,
			profilePath,
			base,
			input,
			accessReason,
			cwd: ctx.cwd,
			top,
			common,
			main,
			literals,
			linkedWorktree: extraAllow.length > 0,
			localFile,
			local,
			docker,
			warnings,
			sessionKind: kind,
		};
	}

	// A worktree created mid-session (by git_worktree or another session) gets the same write
	// protection before the next command runs: the session repo's pointer literals when the
	// cwd is a repo, and the audit rules — which cover the library repo and its worktrees —
	// rebuilt for every active session, so a library worktree added from outside is covered
	// too. Rules are never dropped; a rebuild that fails or exceeds the limit blocks bash.
	function refreshPointerLiterals(snapshot: State, ctx: ExtensionContext | undefined): State {
		if (snapshot.kind !== "active") return snapshot;
		let current = snapshot;
		if (state !== snapshot) {
			// A parallel command may already have refreshed the rules; only a different profile
			// file or a non-active state means a real restart.
			if (state.kind !== "active" || state.profilePath !== snapshot.profilePath) return blocked("sandbox is restarting");
			current = state;
		}
		const fail = (reason: string): State => {
			state = blocked(reason);
			if (ctx) report(ctx);
			return state;
		};
		try {
			// A removed worktree's folder may still hold its pointer file, so literals are never dropped.
			let literals = current.literals;
			if (current.common && current.top) {
				const found = gitPointerLiterals(current.common);
				if (!found) return fail(`cannot list the git pointer files under ${current.common}`);
				literals = [...new Set([...current.literals, ...found])].sort();
			}
			// The library under (or beside) the session may have gained a worktree record since
			// start, or lost readability on one: the audit rules are rebuilt, never dropped.
			let auditRules = current.input.auditRules ?? [];
			if (process.platform === "darwin") {
				const realCwd = canonicalPath(current.cwd);
				const realAgentDir = canonicalPath(getAgentDir());
				const rebuilt = auditSeatbeltRules(realCwd, realAgentDir);
				if (!rebuilt) return fail(trustStoreBlockedReason(realCwd, realAgentDir));
				auditRules = mergeRefreshedAuditRules(auditRules, rebuilt);
			}
			const gitGrew = literals.length > current.literals.length;
			if (!gitGrew && auditRules.length === (current.input.auditRules ?? []).length) return current;
			let gitRules = current.input.gitRules;
			if (gitGrew && process.platform === "darwin" && current.top && current.common) {
				const rules = gitWriteDenyRules({ top: current.top, common: current.common, main: current.main, literals });
				if (!rules) return fail("a new git pointer path holds a quote or line break, which a Seatbelt rule cannot carry");
				gitRules = rules;
			}
			// A rule over Seatbelt's string limit would fail inside nono with "Error reading string":
			// refuse here, naming the folder whose path is too long, before the live profile is rewritten.
			const limit = seatbeltRuleLimitProblem(
				[...gitRules, ...auditRules],
				sessionLimitSubjects(canonicalPath(current.cwd), getAgentDir(), current.top, literals),
			);
			if (limit) return fail(limit);
			const input = { ...current.input, gitRules, auditRules };
			writeProfile(current.profilePath, current.base, input);
			state = { ...current, input, literals };
			return state;
		} catch (error) {
			return fail(`cannot refresh git pointer protection: ${errorMessage(error)}`);
		}
	}

	function removeProfileFile(): void {
		if (state.kind === "active") fs.rmSync(state.profilePath, { force: true });
	}

	// The file can vanish under a live session (a manual delete or cleanup); nono would then
	// fail with a cryptic error while the footer still says the sandbox is active.
	function checkProfileFile(current: State, ctx: ExtensionContext | undefined): State {
		if (current.kind !== "active" || fs.existsSync(current.profilePath)) return current;
		// A restart may have replaced the state since the snapshot was taken; it owns the file then.
		if (state !== current) return blocked("sandbox is restarting");
		state = blocked(`profile file missing: ${current.profilePath}; restart pi`);
		if (ctx) report(ctx);
		return state;
	}

	// A sibling file, so commands keep running on the live profile until the new one has passed.
	async function probeProfileCode(active: Active, input: SessionProfileInput): Promise<number> {
		// Own name per probe: a parallel probe must never test (or delete) this one's file.
		const probePath = `${active.profilePath}.${randomBytes(6).toString("hex")}.probe`;
		try {
			writeProfile(probePath, active.base, input);
			const probe = await pi.exec("/bin/bash", ["-c", wrapCommand("true", probePath, active.nonoPath)], { cwd: active.cwd, timeout: PROBE_TIMEOUT_MS });
			return probe.code;
		} finally {
			fs.rmSync(probePath, { force: true });
		}
	}

	const realPath = (p: string) => fs.realpathSync.native(p);

	// A grant's real path is checked again before every command: nono follows symlinks on each run, so a
	// swapped link would otherwise carry the grant to a new target. Runs before any probe or command.
	function refreshLeadGrants(snapshot: State, ctx: ExtensionContext | undefined): State {
		if (snapshot.kind !== "active" || !snapshot.input.leadGrants?.length) return snapshot;
		let current: Active = snapshot;
		if (state !== snapshot) {
			if (state.kind !== "active" || state.profilePath !== snapshot.profilePath) return blocked("sandbox is restarting");
			current = state;
		}
		const grants = current.input.leadGrants ?? [];
		const dropped = droppedLeadGrants(grants, { realpath: realPath, platform: process.platform, now: Date.now() });
		if (dropped.length === 0) return current;
		const input = { ...current.input, leadGrants: grants.filter((g) => !dropped.some((d) => d.grant === g)) };
		try {
			writeProfile(current.profilePath, current.base, input);
		} catch (error) {
			state = blocked(`cannot drop a lead grant: ${errorMessage(error)}`);
			if (ctx) report(ctx);
			return state;
		}
		state = { ...current, input };
		for (const { why } of dropped) {
			const notice = `sandbox grant dropped: ${why}`;
			ctx?.ui?.notify(notice, "warning");
			if (!ctx?.hasUI) process.stderr.write(`${notice}\n`);
		}
		updateStatus(ctx);
		return state;
	}

	async function refreshed(ctx: ExtensionContext | undefined): Promise<State> {
		// Lead grants last, so a link swapped during the earlier steps must not reach nono.
		return refreshLeadGrants(refreshPointerLiterals(checkProfileFile(await currentState(), ctx), ctx), ctx);
	}

	// Only the footer: report() would repeat the start warnings.
	function updateStatus(ctx: ExtensionContext | undefined): void {
		const line = describeState(state, runnerFallback);
		if (line) ctx?.ui?.setStatus(STATUS_KEY, line.status);
	}

	const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200);

	// The live profile is only ever one that passed a probe: if another command rewrote it during the
	// probe, the new one is probed again before it is written.
	async function commitProbedGrant(start: Active, next: LeadGrant): Promise<Active> {
		let current = start;
		for (let attempt = 0; attempt < 3; attempt++) {
			// A write grant replaces a read grant on the same path.
			const input = { ...current.input, leadGrants: [...(current.input.leadGrants ?? []).filter((g) => g.path !== next.path), next] };
			const code = await probeProfileCode(current, input).catch((error: unknown) => {
				throw new Error(`refused: nono probe could not run (${errorMessage(error)})`);
			});
			if (code !== 0) throw new Error(`refused: nono rejected the profile (exit ${code})`);
			if (state === current) {
				writeProfile(current.profilePath, current.base, input);
				return { ...current, input };
			}
			if (state.kind !== "active" || state.profilePath !== current.profilePath) throw new Error("NEEDS_HUMAN: the sandbox restarted during the grant; call sandbox_grant again");
			current = state;
		}
		throw new Error("refused: the profile kept changing during the probe; call sandbox_grant again");
	}

	async function grantAccess(params: { path: string; access?: GrantAccess; reason: string }, ctx: ExtensionContext) {
		const home = os.homedir();
		const lead = leadEvidence(sessionFacts(pi, ctx));
		if (!lead.ok) throw new Error(`NEEDS_LEAD: ${lead.missing}`);
		const current = await refreshed(ctx);
		if (current.kind !== "active") {
			throw new Error(`NEEDS_HUMAN: the sandbox is not active (${current.kind === "blocked" ? current.reason : current.kind})`);
		}
		const access: GrantAccess = params.access ?? "read";
		const check = checkLeadGrant(
			{ path: params.path, access },
			{
				home,
				env: process.env,
				realpath: realPath,
				exists: fs.existsSync,
				platform: process.platform,
				ownGitCommon: current.common,
				nonoDir: path.dirname(safely(() => realPath(current.nonoPath), current.nonoPath)),
			},
		);
		if (!check.ok) throw new Error(`refused: ${check.reason}`);
		const existing = (current.input.leadGrants ?? []).find((g) => g.path === check.path);
		if (existing?.access === "write") return grantResult(`already granted write ${check.path}`, check.path);
		if (existing && access === "read") return grantResult(`already granted ${check.path}`, check.path);
		// Linux cannot protect anything inside a granted folder, so its write grants end on their own.
		const timed = access === "write" && process.platform === "linux";
		const next: LeadGrant = { path: check.path, reason: oneLine(params.reason), access, ...(timed ? { expiresAt: Date.now() + LINUX_WRITE_TTL_MS } : {}) };
		state = await commitProbedGrant(current, next);
		const ends = timed ? "; ends after 60 minutes" : "";
		ctx.ui.notify(`sandbox grant: bash may now ${access} ${next.path} (${next.reason})${ends}`, "warning");
		updateStatus(ctx);
		pi.appendEntry("sandbox-grant", { path: next.path, access, reason: next.reason, expiresAt: next.expiresAt, at: new Date().toISOString() });
		return grantResult(`granted ${access} ${next.path}${timed ? " (ends after 60 minutes)" : ""}`, next.path);
	}

	pi.registerTool({
		name: "sandbox_grant",
		label: "sandbox grant (lead only)",
		description:
			"Lead only. Call only for a path named in an `Operation not permitted` you just read and the task needs. Access is read by default; ask for write only when that error came from a write. Bash-only, until the session ends. macOS: a write grant names one git checkout (or a folder inside it) under ~/Projects; .git, .pi and .claude inside it stay read-only. Linux: read and write only inside ~/server; refused if the folder holds a plain dotenv file, or (write) a .git, .pi or .claude; re-checked before every command; a write grant ends after 60 minutes. Linux: a read grant cannot run files there; a write grant can.",
		promptGuidelines: ["Call sandbox_grant only for a path named in an `Operation not permitted` you just read and that the task needs; use access write only for a write that failed. A grant is reachable from bash only."],
		executionMode: "sequential",
		parameters: Type.Object(
			{
				path: Type.String(),
				access: Type.Optional(Type.Union([Type.Literal("read"), Type.Literal("write")])),
				reason: Type.String({ minLength: 3 }),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return grantAccess(params, ctx);
		},
	});

	function report(ctx: ExtensionContext): void {
		// The session kind is set first so the sandbox status stays the last setStatus call.
		if (sessionKindState) {
			ctx.ui?.setStatus(SESSION_KIND_STATUS_KEY, kindStatusText(sessionKindState));
		}
		const line = describeState(state, runnerFallback);
		if (!line) return;
		ctx.ui?.setStatus(STATUS_KEY, line.status);
		const notices = [...(line.notice ? [line.notice] : []), ...(line.extraNotices ?? [])];
		for (const notice of notices) {
			ctx.ui?.notify(notice, line.level);
			if (!ctx.hasUI) process.stderr.write(`${notice}\n`);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		// A restart kills the old runner first: nothing may run under rules that are about to be replaced.
		retireRunner();
		profileGeneration = 0;
		runnerFallback = false;
		warnedRunnerFallback = false;
		removeProfileFile();
		// Calls already waiting hold the pending promise, so only a settled one is replaced.
		if (state.kind !== "pending") {
			state = { kind: "pending" };
			ready = new Promise<void>((resolve) => {
				markReady = resolve;
			});
		}
		const kind = sessionKind(sessionFacts(pi, ctx));
		sessionKindState = kind;
		try {
			state = await start(ctx, kind);
		} catch (error) {
			state = blocked(errorMessage(error));
		}
		markReady();
		report(ctx);
	});

	pi.on("session_shutdown", async () => {
		// A graceful stop lets nono remove its runtime folder; the runner's own grace bounds the wait.
		await retireRunner();
		removeProfileFile();
		if (state.kind === "active") state = blocked("session ended");
	});

	pi.registerCommand("sandbox", {
		description: "Show the bash sandbox state and the session's nono profile",
		handler: async (_args, ctx) => {
			if (state.kind !== "active") {
				const line = state.kind === "off" ? "sandbox OFF (--no-sandbox)" : blockedMessage(state.kind === "blocked" ? state.reason : "starting");
				ctx.ui.notify(line, "info");
				return;
			}
			const s = state;
			const access: WorkdirAccess = s.input.access;
			// Dynamic import: a missing module must only spoil this line, never stop the sandbox from loading.
			const allowlist = await loadAllowlist();
			const localPaths = piLocalPaths(s.local);
			const lines = [
				`Sandbox active (nono ${s.version}: ${s.nonoPath})`,
				`Session kind: ${s.sessionKind.kind === "human" ? "human" : `agent (${s.sessionKind.missing})`}`,
				`Profile: ${s.profilePath}`,
				access === "none" ? `Project access: no project access (${s.accessReason ?? s.cwd})` : `Project access: read-write (${s.cwd})`,
				`Unix sockets: none (cmux socket denied: ${s.input.cmuxDeny.join(", ")}; orchestration runs through the cmux_orchestrate tool)`,
				s.local ? `pi-local.json: loaded ${s.localFile}` : `pi-local.json: not present (${s.localFile})`,
				...localPaths.map((p) => `  ${p}`),
				s.docker.ok ? `Docker config: rendered (${s.docker.detail})` : `Docker config: not rendered: ${s.docker.detail}`,
				...leadGrantLines(s.input.leadGrants ?? []),
				`Git write-protect: ${s.input.gitRules.length > 0 ? `${s.input.gitRules.length} rules (macOS)` : "none"}`,
				gitGuardSummary(process.platform, s.input.sshAgent, allowlist),
				"Denied path? nono why --self --path <path> --op read",
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// Last statement of the factory: the bash tool and user_bash are replaced by now, and Pi drops this
	// subscription if the factory throws before here, so the fail-safe extension sees "not loaded".
	pi.events.on("sandbox-bash:loaded", (reply) => {
		(reply as { loaded?: boolean }).loaded = true;
	});
}
