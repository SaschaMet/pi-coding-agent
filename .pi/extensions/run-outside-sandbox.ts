import { spawn, type ChildProcess } from "node:child_process";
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
import { within } from "./lib/protected-config.ts";
import { matchActiveSkillGrant } from "./lib/skill-permissions.ts";

// One sanctioned unsandboxed route. The human decides per call (dialog) or up front
// (delegation file the sandbox cannot write), every call is audited before it runs,
// and a second veto keeps the agent's own file tools out of the delegation/audit
// store so the agent can never widen or erase the record of its own escapes.

const DEFAULT_TIMEOUT_SECONDS = 600;
// The pipe cap kills runaway output; the tail cap keeps the model-facing text small.
const STREAM_CAP_BYTES = 16 * 1024 * 1024;
const STREAM_TAIL_BYTES = 64 * 1024;

// A `*` matches any run of characters; matching is case-insensitive so the OS's own
// spelling of a variable name cannot smuggle a secret through. The strings equal the
// nono profile's deny_vars: the unsandboxed child must hide at least what sandboxed
// bash hides.
export const SECRET_ENV_PATTERNS = ["*TOKEN*", "*SECRET*", "*PASSWORD*", "*PASSWD*", "*API_KEY*", "*_KEY", "*CREDENTIAL*", "*AUTH*"];

type RunParams = { command: string; reason: string; cwd?: string; timeout?: number };

type Decision =
	| { kind: "dialog" }
	| { kind: "delegation"; id: string }
	| { kind: "skill"; name: string }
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
	phase: "attempt" | "result" | "refusal";
	at: string;
	command: string;
	cwd: string;
	reason: string;
	decision: "dialog" | "delegation" | "skill" | "refusal";
	delegationId?: string;
	skill?: string;
	exitCode?: number | null;
	timedOut?: boolean;
};

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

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
		+ "(~/.config/pi/delegations/, ~/.config/pi/audit/run-outside-sandbox.jsonl, "
		+ "~/.config/nono/pi-local.json, /skill-import); NEEDS_HUMAN"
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

// The child leads its own process group, so a timeout or abort kills the whole tree
// (bash's own children included), not just the shell that spawned them.
function runOutside(
	command: string,
	cwd: string,
	timeoutSeconds: number,
	signal: AbortSignal | undefined,
): Promise<RunResult> {
	return new Promise<RunResult>((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn("/bin/bash", ["-c", command], {
				cwd,
				env: scrubEnv(process.env),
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

export default function runOutsideSandboxExtension(pi: ExtensionAPI): void {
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

	const decide = async (params: RunParams, resolvedCwd: string, ctx: ExtensionContext): Promise<Decision> => {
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
		const worker = process.env.CMUX_PI_HOOKS_DISABLED === "1";
		const subagent = isSubagentContext(ctx);
		// A loaded skill's approved permissions cover its listed commands, in an
		// interactive lead session only; anything they do not cover asks as before.
		if (ctx.hasUI && !subagent && !worker) {
			const skill = matchActiveSkillGrant(ctx.sessionManager, {
				command: params.command,
				realCwd: resolvePathWithRealAncestor(resolvedCwd),
			});
			if (skill !== undefined) return { kind: "skill", name: skill };
		}
		if (ctx.hasUI && !subagent && !worker) {
			// Dialog always wins in an interactive lead session: the delegation files
			// are never even read on this route.
			const message =
				"Allow running this command OUTSIDE the nono sandbox?\n\n"
				+ `command: ${params.command}\n`
				+ `folder: ${resolvedCwd}\n`
				+ `reason: ${params.reason}\n\n`
				+ "It runs unsandboxed from the pi host process; the call is audited and every guard still sees it.";
			// "No" first: a stray Enter, from a human or another agent's key press, declines.
			const choice = await ctx.ui.select(message, ["No", "Allow once"], { timeout: 120_000 });
			if (choice === "Allow once") return { kind: "dialog" };
			if (choice === undefined) {
				return {
					kind: "refusal",
					reason: `run_outside_sandbox: no answer to the outside-sandbox dialog for ${params.command} (timeout or no human to ask); NEEDS_HUMAN`,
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
		const match = matchDelegationForCommand(loaded.entries, {
			command: params.command,
			realCwd: resolvePathWithRealAncestor(resolvedCwd),
			subagent: subagent || worker,
			now: Date.now(),
		});
		if (match) return { kind: "delegation", id: match.id };
		const problems = loaded.problems.slice(0, 3).map((problem) => cut(problem, 200));
		const problemText = problems.length > 0 ? ` Ignored files: ${problems.join("; ")}.` : "";
		// A worker's matching entry without "subagents": true would otherwise read as "no delegation".
		const workerNote = worker
			? ' This session is a cmux worker (CMUX_PI_HOOKS_DISABLED=1): only an entry with "subagents": true covers it.'
			: "";
		return {
			kind: "refusal",
			reason: (
				`run_outside_sandbox: no delegation covers ${params.command} in ${delegationsDir()}.${problemText}${workerNote} `
				+ "A human writes a delegation JSON file by hand in that folder (documented in docs/reference/gates-and-guards.md) "
				+ "and the call is retried; NEEDS_HUMAN"
			),
		};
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
			+ "loaded in this session runs without the dialog; write it exactly as the skill says.",
		parameters: Type.Object(
			{
				command: Type.String({ minLength: 1 }),
				reason: Type.String({ minLength: 3 }),
				cwd: Type.Optional(Type.String()),
				timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 1800 })),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
			// SAFETY: pi validates rawParams against the TypeBox schema above (additionalProperties false)
			// before execute runs, so the cast only names the shape the schema already proved.
			const params = rawParams as unknown as RunParams;
			const resolvedCwd = path.resolve(ctx.cwd, params.cwd ?? ctx.cwd);
			if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
				return refuse(params, resolvedCwd, `run_outside_sandbox: the working folder ${resolvedCwd} is not an existing directory; NEEDS_HUMAN`);
			}
			const timeoutSeconds = params.timeout ?? DEFAULT_TIMEOUT_SECONDS;
			const decision = await decide(params, resolvedCwd, ctx);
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
				...(decision.kind === "delegation" ? { delegationId: decision.id } : {}),
				...(decision.kind === "skill" ? { skill: decision.name } : {}),
			};
			// The audit line must land before the command runs: a call whose record
			// cannot be written never executes.
			try {
				appendAudit(attemptLine);
			} catch (error) {
				return refuse(params, resolvedCwd, `run_outside_sandbox: the audit line could not be written (${errorMessage(error)}); NEEDS_HUMAN`);
			}
			const run = await runOutside(params.command, resolvedCwd, timeoutSeconds, signal);
			const firstLine =
				run.error !== undefined
					? `error: ${run.error}\n`
					: run.timedOut
						? `timed out after ${timeoutSeconds}s (process group killed)\n`
						: `exit ${run.exitCode}\n`;
			// A stdout without a trailing newline must not merge into the first stderr line.
			const separator = run.stdout !== "" && !run.stdout.endsWith("\n") && run.stderr !== "" ? "\n" : "";
			const text = firstLine + run.stdout + separator + run.stderr;
			const details = {
				decision: decision.kind,
				...(decision.kind === "delegation" ? { delegationId: decision.id } : {}),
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
				...(decision.kind === "delegation" ? { delegationId: decision.id } : {}),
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
				});
			} catch {
				// Best effort: the run already happened and is already recorded in the session.
			}
			return { content: [{ type: "text", text }], details };
		},
	});

	// Separation of duties: the delegation and audit files are human-owned, so the
	// agent's file tools are vetoed on them with no dialog — even an approving human
	// cannot hand the agent its own leash to cut. Fail closed on any internal error.
	pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
		try {
			const targets = vetoTargets(event.toolName, event.input);
			if (targets.length === 0) return undefined;
			const storeDir = resolvePathWithRealAncestor(delegationsDir());
			const storeAudit = resolvePathWithRealAncestor(auditFile());
			for (const target of targets) {
				const resolved = resolveInputPath(target, ctx.cwd);
				// Case-insensitive on purpose: a store folder that does not exist yet
				// keeps the caller's spelling, and the disk treats a different case
				// as the same folder.
				const hit = within(resolved, storeAudit) ? storeAudit : within(resolved, storeDir) ? storeDir : undefined;
				if (hit !== undefined) {
					return {
						block: true,
						reason: (
							`run_outside_sandbox: ${resolved} is inside the human-owned delegation/audit store (${hit}); `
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
}
