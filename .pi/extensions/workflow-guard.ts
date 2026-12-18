import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type * as GuardCore from "../security/guard-core.ts";
import type * as PolicyModule from "../security/policy.ts";
import { isShadowedProjectCopy, resolvePathWithRealAncestor } from "./lib/extension-helpers.ts";
import { guardsStandDown, sessionFacts } from "./lib/session-kind.ts";
import {
	auditFile,
	delegationsDir,
	delegationLoadContext,
	isSubagentContext,
	loadDelegations,
	matchDelegationForCommand,
} from "./lib/delegations.ts";
// The gate's env scrub must hide exactly what the unsandboxed runner hides, so
// the secret patterns are imported from it rather than copied.
import { SECRET_ENV_PATTERNS } from "./run-outside-sandbox.ts";

// The gate-policy dispatcher the patched package looks up per gate. Installed
// first-writer-wins and never removed: child sessions re-run extension
// factories in the same process, and a plain assignment would let each child
// overwrite the hook (or a shutdown delete it mid-run).
const GATE_POLICY_KEY = Symbol.for("pi.extensions.workflow-guard.gate-policy");
// Set by the patched package at module load; their presence is what the
// SubagentWorkflow backstop below checks.
const GATE_PATCH_MARKER = Symbol.for("pi.extensions.workflow-gate-guard.patched");
const ROLE_PATCH_MARKER = Symbol.for("pi.extensions.spawn-role-model.patched");
const WORKFLOW_GUARD_REGISTERED = Symbol.for("pi.extensions.workflow-guard.registered");
const ROLE_WARNED = Symbol.for("pi.extensions.workflow-guard.role-warned");

// A spawn naming one of these must never run unfilled: callers are told to spawn
// them by name, so with no readable roles file there is no model they may run.
const NEAR_EXPIRY_DAYS = 7;

type GateVerdict = { allow: true; file: string; args: string[] } | { allow: false; reason: string };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// The same agent-dir override pi's own config honors, so the delegation store
// and the roles file resolve the same way here as everywhere else.
function agentDir(): string {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (dir) return dir;
	return path.join(os.homedir(), ".pi", "agent");
}

// The gate entries live in a subfolder of the delegation store: the file-tool
// veto covers it, nono gives no write to ~/.config, and loadDelegations reads
// only top-level *.json, so a gate entry is never a run_outside_sandbox entry.
function workflowGatesDir(): string {
	return path.join(delegationsDir(), "workflow-gates");
}

function currentBranch(cwd: string): string | undefined {
	try {
		const out = execFileSync("git", ["-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"], {
			encoding: "utf8",
			timeout: 2000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return out || undefined;
	} catch {
		return undefined;
	}
}

// A `*` matches any run of characters; matching is case-insensitive so the OS's
// own spelling of a variable name cannot smuggle a secret through. Copied step
// for step from the unsandboxed runner's scrubEnv.
function secretEnvRegex(pattern: string): RegExp {
	const source = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*");
	return new RegExp(`^${source}$`, "i");
}

function secretEnvNames(): string[] {
	const patterns = SECRET_ENV_PATTERNS.map(secretEnvRegex);
	const names = Object.keys(process.env)
		.filter((name) => patterns.some((pattern) => pattern.test(name)))
		.concat(["SANDBOX_RUNTIME", "SANDBOX_GRANTS"]);
	return [...new Set(names)].sort();
}

interface GateAuditLine {
	v: 1;
	source: "workflow-gate";
	at: string;
	command: string;
	cwd: string;
	decision: "delegated" | "refused";
	delegationId?: string;
	reason?: string;
}

// The record lives in the existing vetoed audit file: a sibling file would sit
// outside the veto the agent cannot write.
function appendGateAudit(line: GateAuditLine): void {
	fs.mkdirSync(path.dirname(auditFile()), { recursive: true, mode: 0o700 });
	fs.appendFileSync(auditFile(), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

function report(ctx: ExtensionContext, message: string, level: "warning" | "error" = "warning"): void {
	ctx.ui?.notify(message, level);
	// notify is a no-op in print mode, so headless runs also get the message on stderr.
	if (!ctx.hasUI) process.stderr.write(`${message}\n`);
}

type LoadedGuard = { ok: true; core: typeof GuardCore; policy: PolicyModule.Policy } | { ok: false; error: string };
let loadedGuard: Promise<LoadedGuard> | undefined;

// A static import that throws makes PI skip the whole extension, which would
// fail open; a dynamic import inside try keeps the dispatcher registered.
function loadGuard(): Promise<LoadedGuard> {
	loadedGuard ??= (async (): Promise<LoadedGuard> => {
		try {
			const [core, policyModule] = await Promise.all([
				import(new URL("../security/guard-core.ts", import.meta.url).href) as Promise<typeof GuardCore>,
				import(new URL("../security/policy.ts", import.meta.url).href) as Promise<typeof PolicyModule>,
			]);
			return { ok: true, core, policy: policyModule.policy };
		} catch (error) {
			return { ok: false, error: errorMessage(error) };
		}
	})();
	return loadedGuard;
}

/**
 * The gate policy: decides whether and how every workflow gate runs.
 *
 * Order: the command guard first (delegated and undelegated alike), then the
 * human-owned delegation match. A matched gate runs on the host with every
 * secret-named variable removed; every other gate is refused — only a matching
 * delegation entry may run a gate. Every error refuses, and every decision —
 * including a guard-core deny — is audited.
 */
async function gatePolicy(req: { command: string; cwd: string; ctx: ExtensionContext; signal?: AbortSignal }): Promise<GateVerdict> {
	const refuse = (reason: string): GateVerdict => {
		appendGateAudit({
			v: 1,
			source: "workflow-gate",
			at: new Date().toISOString(),
			command: req.command,
			cwd: req.cwd,
			decision: "refused",
			reason,
		});
		return { allow: false, reason };
	};

	const guard = await loadGuard();
	if (!guard.ok) return refuse(`workflow gate: the command guard could not be loaded (${guard.error}); fail closed`);
	try {
		const verdict = guard.core.evaluateToolCall(
			{
				tool: "bash",
				input: { command: req.command },
				cwd: req.cwd,
				 home: os.homedir(),
				getCurrentBranch: (dir) => currentBranch(dir ?? req.cwd),
			},
			guard.policy,
		);
		if (verdict.decision === "deny") return refuse(`workflow gate: ${verdict.reason}`);
	} catch (error) {
		return refuse(`workflow gate: the command guard errored (${errorMessage(error)}); fail closed`);
	}

	// Gate commands are fixed strings. A command carrying `$` or a glob character
	// is never delegated: the store's shell-syntax rule lets a plain $VAR and
	// globs through, and both would run as one shell program.
	const expandable = /[$*?~{}[\]]/.test(req.command);

	const dir = workflowGatesDir();
	const loaded = loadDelegations(
		delegationLoadContext({ dir, agentDir: agentDir(), realCwd: resolvePathWithRealAncestor(req.ctx.cwd) }),
	);
	// An entry with empty cwdRoots would cover any project: it never delegates,
	// and the drop is reported so the human sees why.
	const kept = loaded.entries.filter((entry) => entry.cwdRoots.length > 0);
	const dropped = loaded.entries.filter((entry) => entry.cwdRoots.length === 0);
	// `subagent` reflects the session that runs the gate, not who wrote the script.
	const subagent = isSubagentContext(req.ctx) || process.env.CMUX_PI_HOOKS_DISABLED === "1";
	const realCwd = resolvePathWithRealAncestor(req.cwd);
	const match = expandable
		? undefined
		: matchDelegationForCommand(kept, { command: req.command, realCwd, subagent, now: Date.now() });
	const droppedWouldMatch =
		!expandable && match === undefined && dropped.length > 0
			? matchDelegationForCommand(dropped, { command: req.command, realCwd, subagent, now: Date.now() })
			: undefined;
	const droppedNote =
		droppedWouldMatch !== undefined
			? `${droppedWouldMatch.sourceFile}: empty cwdRoots would cover every project; it delegates nothing`
			: undefined;

	if (match !== undefined) {
		// The delegated route: the host, with every secret-named variable removed.
		// Absolute paths keep PATH out of the choice of env and sh.
		const args: string[] = [];
		for (const name of secretEnvNames()) args.push("-u", name);
		args.push("/bin/sh", "-c", req.command);
		appendGateAudit({
			v: 1,
			source: "workflow-gate",
			at: new Date().toISOString(),
			command: req.command,
			cwd: req.cwd,
			decision: "delegated",
			delegationId: match.id,
			...(droppedNote !== undefined ? { reason: droppedNote } : {}),
		});
		return { allow: true, file: "/usr/bin/env", args };
	}

	// The undelegated route: refused. The base nono profile carries only the
	// base profile's rules, not the session profile's denies (.git/hooks,
	// .git/config, .pi/ audit rules, .claude, factory-owner, the cmux socket),
	// so an undelegated gate must never run. Only a matching human-owned
	// delegation entry may run a gate.
	return refuse(
		`workflow gate: no human-owned entry in ${dir} covers ${req.command}; ` +
			`only a matching delegation entry may run a gate — a human writes one by hand ` +
			`(docs/reference/gates-and-guards.md, "Workflow gates"); NEEDS_HUMAN` +
			(droppedNote !== undefined ? ` (${droppedNote})` : ""),
	);
}

export default function workflowGuard(pi: ExtensionAPI): void {
	if (isShadowedProjectCopy(import.meta.url)) return;
	if (!Object.hasOwn(globalThis, GATE_POLICY_KEY)) {
		Object.defineProperty(globalThis, GATE_POLICY_KEY, {
			value: gatePolicy,
			configurable: false,
			writable: false,
			enumerable: false,
		});
	}
	const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
	if (guardPi[WORKFLOW_GUARD_REGISTERED]) return;
	guardPi[WORKFLOW_GUARD_REGISTERED] = true;

	// An entry that expires mid-run fails the rest of a long factory run, so the
	// warning runs at session start and the expiry check runs per gate.
	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		try {
			const dir = workflowGatesDir();
			const loaded = loadDelegations(
				delegationLoadContext({ dir, agentDir: agentDir(), realCwd: resolvePathWithRealAncestor(ctx.cwd) }),
			);
			for (const problem of loaded.problems) report(ctx, `workflow gate: ${problem}`);
			const now = Date.now();
			for (const entry of loaded.entries) {
				const days = (entry.expires - now) / 86_400_000;
				if (days < NEAR_EXPIRY_DAYS) {
					const left = days < 1 ? "under a day" : `${Math.ceil(days)} days`;
					report(ctx, `workflow gate entry ${entry.id} expires in ${left} (${new Date(entry.expires).toISOString()}); renew ${entry.sourceFile} or its gates stop being delegated`);
				}
			}
		} catch (error) {
			report(ctx, `workflow gate: the expiry check failed (${errorMessage(error)})`);
		}
	});

	// Backstop for an unpatched package: after a reinstall the package runs
	// unpatched until a session re-applies the patches and pi restarts. Unpatched
	// gates run unguarded, which fails open, so the tool is blocked while the
	// gate marker is missing. The role marker only warns: without it spawns run
	// as they do today, which is the pre-change state, not a host-execution hole.
	pi.on(
		"tool_call",
		async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
			if (guardsStandDown(ctx, sessionFacts(pi, ctx))) return undefined;
			if (event.toolName !== "SubagentWorkflow") return undefined;
			const holder = globalThis as Record<symbol, unknown>;
			if (!holder[GATE_PATCH_MARKER]) {
				return {
					block: true,
					reason:
						"SubagentWorkflow: the pi-subagents workflow-gate-guard patch is not loaded; " +
						"run npm run pi:package-patches -- apply and restart pi",
				};
			}
			if (!holder[ROLE_PATCH_MARKER]) {
				const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
				if (!guardPi[ROLE_WARNED]) {
					guardPi[ROLE_WARNED] = true;
					report(
						ctx,
						"SubagentWorkflow: the pi-subagents spawn-role-model patch is not loaded; workflow and " +
							"programmatic spawns run without the role model guard until npm run pi:package-patches -- apply and pi restarts.",
					);
				}
			}
			return undefined;
		},
	);
}
