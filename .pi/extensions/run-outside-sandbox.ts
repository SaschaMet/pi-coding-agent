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
import { agentPolicyFile, policyForSession } from "./lib/agent-policy.ts";
import { launchesUnsandboxedAgent, UNSANDBOXED_AGENT_REFUSAL } from "./lib/cmux-escape.ts";
import { ALLOW_ONCE, DECLINE, ownsSurface, SURFACE_REF } from "./lib/cmux-orchestrate.ts";
import { isAgentStartedEnv, isHumanSession, sessionFacts } from "./lib/session-kind.ts";
import { shouldStandDown } from "./lib/unguarded.ts";
import { within } from "./lib/protected-config.ts";
import { matchActiveSkillGrant } from "./lib/skill-permissions.ts";
import { AGENT_SPAWNED_ENV } from "./lib/subagent-tag.ts";
import { approvalsDir, grantApproval, parseWorker, peekApproval, takeApproval, type OutsideApproval } from "./lib/outside-approvals.ts";

// One sanctioned unsandboxed route. The human decides per call (dialog) or up front
// (delegation file the sandbox cannot write), every call is audited before it runs,
// and a second veto keeps the agent's own file tools out of the delegation/audit
// store so the agent can never widen or erase the record of its own escapes.

const DEFAULT_TIMEOUT_SECONDS = 600;
// The pipe cap kills runaway output; the tail cap keeps the model-facing text small.
const STREAM_CAP_BYTES = 16 * 1024 * 1024;
const STREAM_TAIL_BYTES = 64 * 1024;
// The bounded wait for `cmux identify` when a worker asks for its identity.
const IDENTIFY_TIMEOUT_MS = 5_000;

// A `*` matches any run of characters; matching is case-insensitive so the OS's own
// spelling of a variable name cannot smuggle a secret through. The strings equal the
// nono profile's deny_vars: the unsandboxed child must hide at least what sandboxed
// bash hides.
export const SECRET_ENV_PATTERNS = ["*TOKEN*", "*SECRET*", "*PASSWORD*", "*PASSWD*", "*API_KEY*", "*_KEY", "*CREDENTIAL*", "*AUTH*"];

type RunParams = { command: string; reason: string; cwd?: string; timeout?: number; dryRun?: boolean; skipGrants?: boolean };

type Decision =
	| { kind: "dialog" }
	| { kind: "delegation"; id: string }
	| { kind: "skill"; name: string }
	| { kind: "agent-approval"; id: string; approver: string; worker: string }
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
	phase: "attempt" | "result" | "refusal" | "dry-run" | "grant";
	at: string;
	command: string;
	cwd: string;
	reason: string;
	decision: "dialog" | "delegation" | "skill" | "agent-approval" | "refusal" | "grant";
	delegationId?: string;
	skill?: string;
	approvalId?: string;
	approver?: string;
	worker?: string;
	exitCode?: number | null;
	timedOut?: boolean;
};

// The decision-specific fields every record of an allowed call carries: the
// audit line, the tool result and the session entry all spread this one
// helper, so no record can drop a field the others keep.
function decisionFields(decision: Decision): Partial<AuditLine> {
	switch (decision.kind) {
		case "delegation":
			return { delegationId: decision.id };
		case "skill":
			return { skill: decision.name };
		case "agent-approval":
			return { approvalId: decision.id, approver: decision.approver, worker: decision.worker };
		case "dialog":
		case "refusal":
			return {};
	}
}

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
		{ name: "~/.pi/agent/outside-approvals", at: approvalsDir() },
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
		+ "~/.config/nono/pi-local.json, ~/.pi/agent/outside-approvals/, /skill-import); NEEDS_HUMAN"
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
	// Every child runs outside the sandbox, so it carries the marker that fails the human proof.
	next[AGENT_SPAWNED_ENV] = "1";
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

// A session that can show a dialog: a UI, not a subagent, not an agent-started session.
function sessionCanDialog(ctx: ExtensionContext): boolean {
	return ctx.hasUI && !isSubagentContext(ctx) && !isAgentStartedEnv(process.env);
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

	// The cwd check both the real path and a dry run make before deciding.
	const isDirectory = (cwd: string): boolean => fs.existsSync(cwd) && fs.statSync(cwd).isDirectory();
	const cwdRefusal = (cwd: string): string =>
		`run_outside_sandbox: the working folder ${cwd} is not an existing directory; NEEDS_HUMAN`;

	// The worker identity an approval is bound to: an in-process subagent shares
	// its process, a cmux worker is its surface ref, anything else is this process.
	// A failed identify leaves the identity unknown, and no approval matches.
	// The identify result is memoised per process — a worker's surface ref is
	// stable for the process lifetime — but a failure is not cached, so the next
	// call asks again.
	let cachedWorkerId: Promise<string | undefined> | undefined;
	const identifyWorker = async (): Promise<string | undefined> => {
		try {
			const result = await pi.exec("cmux", ["identify", "--json"], { timeout: IDENTIFY_TIMEOUT_MS });
			if (result.code !== 0) return undefined;
			const parsed = JSON.parse(result.stdout) as { caller?: { surface_ref?: unknown } };
			const ref = parsed.caller?.surface_ref;
			if (typeof ref !== "string" || !SURFACE_REF.test(ref)) return undefined;
			return ref;
		} catch {
			return undefined;
		}
	};
	const workerId = (ctx: ExtensionContext): Promise<string | undefined> => {
		if (isSubagentContext(ctx) || !isAgentStartedEnv(process.env)) return Promise.resolve(`pid:${process.pid}`);
		if (cachedWorkerId === undefined) {
			cachedWorkerId = identifyWorker().then((id) => {
				if (id === undefined) cachedWorkerId = undefined;
				return id;
			});
		}
		return cachedWorkerId;
	};

	// The approval route: the worker identity first, then the first live approval
	// that matches command, folder and worker. A dry run peeks without consuming.
	const findApproval = async (
		params: RunParams,
		resolvedCwd: string,
		ctx: ExtensionContext,
		dryRun: boolean,
	): Promise<{ worker: string | undefined; approval: OutsideApproval | undefined }> => {
		const worker = await workerId(ctx);
		if (worker === undefined) return { worker: undefined, approval: undefined };
		const request = {
			command: params.command.trim(),
			realCwd: resolvePathWithRealAncestor(resolvedCwd),
			// The gauntlet judges the session folder — the one the agent can write —
			// not the folder the caller picked for this command.
			sessionCwd: ctx.cwd,
			worker,
			now: Date.now(),
		};
		const approval = dryRun ? peekApproval(request) : takeApproval(request);
		return { worker, approval };
	};

	// The refusal names why the route was taken: a worker's matching entry without
	// "subagents": true would otherwise read as "no delegation". The marker of the
	// session decides the wording: a cmux worker, a session an agent tool started,
	// or an in-process subagent.
	const routeNote = (subagent: boolean): string => {
		if (process.env.CMUX_PI_HOOKS_DISABLED === "1") {
			return ' This session is a cmux worker (CMUX_PI_HOOKS_DISABLED=1): only an entry with "subagents": true covers it.';
		}
		if (process.env[AGENT_SPAWNED_ENV] === "1") {
			return ' This session was started by an agent tool: only an entry with "subagents": true covers it.';
		}
		if (subagent) return ' This session is a subagent: only an entry with "subagents": true covers it.';
		return " This session has no UI, so no dialog can ask.";
	};

	// The no-coverage refusal: the locations checked, the files ignored and why,
	// and the exact approve_outside arguments the worker should report to its
	// lead, so the grant can be requested.
	const noCoverageRefusal = (
		params: RunParams,
		resolvedCwd: string,
		problems: readonly string[],
		subagent: boolean,
		approvalWorker: string | undefined,
	): string => {
		const capped = problems.slice(0, 3).map((problem) => cut(problem, 200));
		const problemText = capped.length > 0 ? ` Ignored files: ${capped.join("; ")}.` : "";
		const approvalArgs =
			approvalWorker === undefined
				? "this session's worker identity is unknown (cmux identify failed), so no approval can match it"
				: `approve_outside {command: ${params.command}, cwd: ${resolvePathWithRealAncestor(resolvedCwd)}, worker: ${approvalWorker}}`;
		return (
			`run_outside_sandbox: no delegation or agent-policy entry covers ${params.command} in ${delegationsDir()} or ${agentPolicyFile()}.${problemText}${routeNote(subagent)} `
			+ `no approval matches either; the first agent can grant one with ${approvalArgs}; `
			+ "approve_outside accepts only a surface the first agent booted or created, so a worker booted by a lead hands the command to its lead instead; "
			+ "A human writes a delegation JSON file by hand in that folder or the agent policy file (documented in docs/reference/gates-and-guards.md) "
			+ "and the call is retried; NEEDS_HUMAN"
		);
	};

	// The session id the grant audit names as the approver; a manager that
	// cannot be read fails to a label, never to a crash.
	const approverSessionId = (ctx: ExtensionContext): string => {
		try {
			return ctx.sessionManager.getSessionId();
		} catch {
			return "unknown";
		}
	};

	// The count of approvals this session granted, shown in the footer status.
	let grantedThisSession = 0;

	const decide = async (params: RunParams, resolvedCwd: string, ctx: ExtensionContext, dryRun: boolean): Promise<Decision> => {
		if (shouldStandDown(ctx)) {
			return {
				kind: "refusal",
				reason: "run_outside_sandbox: this session already runs bash unsandboxed; use bash",
			};
		}
		const store = namedStore(params.command);
		if (store !== undefined) {
			return { kind: "refusal", reason: storeRefusal(store) };
		}
		// An unsandboxed agent launch is refused on every route: no dialog, no delegation,
		// no skill grant carries it.
		if (launchesUnsandboxedAgent(params.command)) {
			return { kind: "refusal", reason: `run_outside_sandbox: ${UNSANDBOXED_AGENT_REFUSAL}` };
		}
		// An agent-started session has a screen nobody watches, and another agent could
		// answer its dialog with cmux send-key: it takes the delegation route like a subagent.
		const worker = isAgentStartedEnv(process.env);
		const subagent = isSubagentContext(ctx);
		// The interactive lead session: a UI, not a subagent, not an agent-started session.
		const interactive = sessionCanDialog(ctx);
		// The caller asked for the human: the skill route steps aside and the
		// dialog asks.
		const skipGrants = interactive && params.skipGrants === true;
		// A loaded skill's approved permissions cover its listed commands, in an
		// interactive lead session only; anything they do not cover asks as before.
		if (interactive && !skipGrants) {
			const skill = matchActiveSkillGrant(ctx.sessionManager, {
				command: params.command,
				realCwd: resolvePathWithRealAncestor(resolvedCwd),
			});
			if (skill !== undefined) return { kind: "skill", name: skill };
		}
		// One load of the policy per call: the delegation command matcher judges
		// the same view of the file, and the load stays per call so freshness is
		// never lost to a cache across calls.
		const policy = policyForSession({ cwd: ctx.cwd });
		if (interactive) {
			// A dry run reports the dialog route without opening it: the question it
			// exists to avoid never reaches the human.
			if (dryRun) return { kind: "dialog" };
			// Dialog always wins in an interactive lead session: the delegation files
			// are never even read on this route.
			const message =
				"Allow running this command OUTSIDE the nono sandbox?\n\n"
				+ `command: ${params.command}\n`
				+ `folder: ${resolvedCwd}\n`
				+ `reason: ${params.reason}\n\n`
				+ "It runs unsandboxed from the pi host process; the call is audited and every guard still sees it.";
			// The approving option first: Enter approves. No agent can press it:
			// agent-started sessions show no dialog, and send-key refuses Enter on one.
			// No timeout: a missed question must not become a stalled session.
			const choice = await ctx.ui.select(message, [ALLOW_ONCE, DECLINE]);
			if (choice === ALLOW_ONCE) return { kind: "dialog" };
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
		// The delegation matcher missed: an approval the first agent granted for this
		// worker is the next route. A dry run peeks without consuming it.
		const { worker: approvalWorker, approval } = await findApproval(params, resolvedCwd, ctx, dryRun);
		if (approval !== undefined) {
			return { kind: "agent-approval", id: approval.id, approver: approval.approver, worker: approval.worker };
		}
		return {
			kind: "refusal",
			reason: noCoverageRefusal(params, resolvedCwd, [...policy.problems, ...loaded.problems], subagent, approvalWorker),
		};
	};

	// A dry run answers "which route would this command take?": it decides exactly
	// as a real call decides, writes one audit line, and runs nothing: no dialog,
	// no command, no notice. A refused route still throws its reason, but the
	// audit keeps the single dry-run line instead of a refusal line.
	const dryRunReport = async (params: RunParams, resolvedCwd: string, ctx: ExtensionContext) => {
		const decision: Decision = !isDirectory(resolvedCwd)
			? { kind: "refusal", reason: cwdRefusal(resolvedCwd) }
			: await decide(params, resolvedCwd, ctx, true);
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
			+ "dryRun: true reports the route the command would take (skill, delegation or dialog) and runs nothing; a refused command fails with its refusal reason (audit decision: refusal).",
		parameters: Type.Object(
			{
				command: Type.String({ minLength: 1 }),
				reason: Type.String({ minLength: 3 }),
				cwd: Type.Optional(Type.String()),
				timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 1800 })),
				// true answers "which route would this command take?" and runs nothing.
				dryRun: Type.Optional(Type.Boolean()),
				// Leave unset: the standing grants run first. Set it when the caller
				// asks for the human: the skill route steps aside and the dialog asks.
				skipGrants: Type.Optional(Type.Boolean({ description: "Ask the human and skip the standing grants (skill permissions)." })),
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
				...decisionFields(decision),
			};
			// The audit line must land before the command runs: a call whose record
			// cannot be written never executes.
			try {
				appendAudit(attemptLine);
			} catch (error) {
				return refuse(params, resolvedCwd, `run_outside_sandbox: the audit line could not be written (${errorMessage(error)}); NEEDS_HUMAN`);
			}
			const run = await runOutside(params.command, resolvedCwd, timeoutSeconds, signal);
			const text = runText(run, timeoutSeconds);
			const details = {
				decision: decision.kind,
				...decisionFields(decision),
				command: params.command,
				cwd: resolvedCwd,
				reason: params.reason,
				exitCode: run.exitCode,
				timedOut: run.timedOut,
				truncated: run.truncated,
			};
			pi.appendEntry("run-outside-sandbox", {
				decision: decision.kind,
				...decisionFields(decision),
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
			return { content: [{ type: "text" as const, text }], details };
		},
	});

	// The approval the first agent gives an agent it started: one run of one exact
	// command in one folder for one worker, before an expiry. Human sessions only:
	// the proof is the same one every guard uses. A `pid:` worker means "a subagent
	// of this session" — all in-process subagents share the process.
	pi.registerTool({
		name: "approve_outside",
		label: "approve outside command (human only)",
		executionMode: "sequential",
		description:
			"Approves one exact outside-sandbox command for an agent this session started: one run of one "
			+ "exact command in one folder for one worker, before an expiry. Human sessions only. Logged. "
			+ "worker is a surface:N ref this session owns, or pid:<n> — a pid: worker means a subagent of "
			+ "this session (all in-process subagents share the pid). The approval never applies in a "
			+ "session that can show a dialog.",
		parameters: Type.Object(
			{
				command: Type.String({ minLength: 1 }),
				cwd: Type.Optional(Type.String()),
				worker: Type.String({ minLength: 1 }),
				reason: Type.String({ minLength: 3 }),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
			// SAFETY: pi validates rawParams against the TypeBox schema above (additionalProperties false)
			// before execute runs, so the cast only names the shape the schema already proved.
			const params = rawParams as unknown as { command: string; cwd?: string; worker: string; reason: string };
			// (1) The human proof: only the first agent may approve, and nothing is stored otherwise.
			if (!isHumanSession(sessionFacts(pi, ctx))) {
				throw new Error("approve_outside: only the first agent (the human's own session) may approve; nothing was stored");
			}
			// (2) The outright refusals run_outside_sandbox applies: an approval never widens them.
			const store = namedStore(params.command);
			if (store !== undefined) throw new Error(storeRefusal(store));
			if (launchesUnsandboxedAgent(params.command)) {
				throw new Error(`approve_outside: ${UNSANDBOXED_AGENT_REFUSAL}`);
			}
			const resolvedCwd = resolvePathWithRealAncestor(path.resolve(ctx.cwd, params.cwd ?? ctx.cwd));
			if (!isDirectory(resolvedCwd)) {
				throw new Error(`approve_outside: the working folder ${resolvedCwd} is not an existing directory`);
			}
			// (3) The worker check: a surface must be one this session owns; a pid must be this process.
			const workerRef = params.worker.trim();
			const worker = parseWorker(workerRef);
			if (worker === undefined) {
				throw new Error(`approve_outside: the worker ${workerRef} is not a surface:N or pid:N ref`);
			}
			if (worker.kind === "surface") {
				const ref = `${worker.kind}:${worker.id}`;
				if (!ownsSurface(ref)) {
					throw new Error(`approve_outside: this session does not own ${ref}; it can only approve a surface it booted or created`);
				}
			} else if (worker.id !== process.pid) {
				throw new Error(`approve_outside: pid ${worker.id} is not this session's process (${process.pid})`);
			}
			// (4) The grant itself.
			const granted = grantApproval({
				command: params.command,
				cwd: resolvedCwd,
				worker: workerRef,
				approver: approverSessionId(ctx),
				reason: params.reason,
				now: Date.now(),
			});
			if ("refused" in granted) throw new Error(`approve_outside: ${granted.refused}`);
			// (5) One audit line for the grant. Every approval is logged: when the
			// line cannot be written, the stored approval is removed and the grant
			// refused, so no approval ever exists without its record.
			try {
				appendAudit({
					v: 1,
					phase: "grant",
					at: new Date().toISOString(),
					command: granted.command,
					cwd: granted.cwd,
					reason: cut(granted.reason, 400),
					decision: "grant",
					approvalId: granted.id,
					approver: granted.approver,
					worker: granted.worker,
				});
			} catch (error) {
				try {
					fs.unlinkSync(path.join(approvalsDir(), `${granted.id}.json`));
				} catch {
					// The file may already be gone; the refusal stands either way.
				}
				throw new Error(
					`approve_outside: the audit line could not be written (${errorMessage(error)}); the approval was not kept; NEEDS_HUMAN`,
				);
			}
			// (6) The footer counts the approvals this session gave.
			grantedThisSession += 1;
			ctx.ui.setStatus(
				"outside-approvals",
				`${grantedThisSession} approval${grantedThisSession === 1 ? "" : "s"} granted this session`,
			);
			return {
				content: [
					{
						type: "text" as const,
						text: `approved: ${granted.command} for ${granted.worker} in ${granted.cwd} until ${new Date(granted.expires).toISOString()}`,
					},
				],
				details: { approvalId: granted.id, worker: granted.worker, cwd: granted.cwd, expires: granted.expires },
			};
		},
	});

	// Separation of duties: the delegation, audit and policy files are
	// human-owned, so the agent's file tools are vetoed on them with no dialog
	// — even an approving human cannot hand the agent its own leash to cut. The
	// policy file grants unsandboxed runs, so it belongs in the same veto. Fail
	// closed on any internal error.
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
				{ at: resolvePathWithRealAncestor(approvalsDir()), kind: "approval store" },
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

}
