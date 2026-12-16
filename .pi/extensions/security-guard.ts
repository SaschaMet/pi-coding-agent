import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	InputEventResult,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type * as GuardCore from "../security/guard-core.ts";
import type * as PolicyModule from "../security/policy.ts";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { shouldStandDown } from "./lib/danger.ts";
import { isHumanSession, sessionFacts } from "./lib/session-kind.ts";

const SECURITY_GUARD_REGISTERED = Symbol.for(
	"pi.extensions.security-guard.registered",
);
const SCANNED_SOURCES = new Set(["interactive", "rpc"]);
// Only calls served through the bridge also pass the Claude Code PreToolUse
// hook; every other provider's calls never reach it, so no record is written.
const BRIDGE_PROVIDER = "claude-bridge";
// A record's whole life is one tool call, so anything minutes old is a leftover
// from a crashed or restarted session; the sweep below removes those.
const STALE_RECORD_MS = 10 * 60 * 1000;
// Tool call ids become file names in the record dir. This shape allows only safe
// filename characters at a bounded length, and excludes pi's nested codemode ids
// (<parent>/<n>): the Claude Code hook never sees those ids, so they must never
// be recorded and later match a hook poll.
const SAFE_TOOL_CALL_ID = /^[A-Za-z0-9_-]{1,200}$/;

type LoadedGuard =
	| { ok: true; core: typeof GuardCore; policy: PolicyModule.Policy }
	| { ok: false; error: string };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// A static import that throws makes PI skip the whole extension, which would
// fail open; a dynamic import inside try keeps the handlers registered.
async function loadGuard(): Promise<LoadedGuard> {
	try {
		const [core, policyModule] = await Promise.all([
			import(new URL("../security/guard-core.ts", import.meta.url).href) as Promise<typeof GuardCore>,
			import(new URL("../security/policy.ts", import.meta.url).href) as Promise<typeof PolicyModule>,
		]);
		return { ok: true, core, policy: policyModule.policy };
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}

// The same agent-dir override pi's own config honors; the Claude Code hook
// (the record reader) resolves it the same way, so both sides always agree on
// where records live, in production and in the test dirs.
function agentDir(): string {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!dir) return path.join(os.homedir(), ".pi", "agent");
	// pi expands a leading ~ itself; a raw "~/x" would resolve inside the cwd.
	return path.resolve(dir === "~" || dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(1)) : dir);
}

// Tells the Claude Code PreToolUse hook that pi's guard already judged this
// exact call, so the hook can skip its duplicate check. Both verdicts are
// recorded: pi's decision — allow or deny — is the one the model should see
// (pi's deny is a tool error it can react to, while the hook's deny ends the
// bridge's whole turn), and the hook cannot know which one applies without the
// record. Single use: the hook unlinks the record when it skips. Every error is
// swallowed — a missing record only makes the hook run its own check, which is
// the safe fallback.
function recordJudged(id: string, tool: string): void {
	if (!SAFE_TOOL_CALL_ID.test(id)) return;
	try {
		const dir = path.join(agentDir(), "state", "guard-judged");
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(dir, id), JSON.stringify({ tool }), { mode: 0o600 });
	} catch {
		// Fall back: the hook checks the call itself.
	}
}

// Records are per-call and single-use; only a crash can strand them, so one
// sweep at load (no timer to keep alive) bounds the dir. Errors are swallowed
// here so they can never throw out of the extension factory and unregister the
// handlers below.
function pruneStaleRecords(): void {
	try {
		const dir = path.join(agentDir(), "state", "guard-judged");
		const cutoff = Date.now() - STALE_RECORD_MS;
		for (const name of fs.readdirSync(dir)) {
			try {
				const stats = fs.statSync(path.join(dir, name));
				if (stats.isFile() && stats.mtimeMs < cutoff) fs.unlinkSync(path.join(dir, name));
			} catch {
				// An entry the hook consumed mid-sweep; keep sweeping the rest.
			}
		}
	} catch {
		// A missing dir (fresh install).
	}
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

function loadFailureReason(error: string): string {
	return `Security guard failed to load (${error}). Fix it from a plain shell: npm run pi:sync-global.`;
}

// notify is a no-op in print mode, so headless runs also get the message on stderr.
function report(ctx: ExtensionContext, message: string, level: "warning" | "error"): void {
	ctx.ui?.notify(message, level);
	if (!ctx.hasUI) process.stderr.write(`${message}\n`);
}

export default function securityGuardExtension(pi: ExtensionAPI): void {
	if (isShadowedProjectCopy(import.meta.url)) return;
	const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
	if (guardPi[SECURITY_GUARD_REGISTERED]) return;
	guardPi[SECURITY_GUARD_REGISTERED] = true;
	pruneStaleRecords();
	const loaded = loadGuard();

	pi.on(
		"tool_call",
		async (event: ToolCallEvent, ctx): Promise<ToolCallEventResult | undefined> => {
			if (shouldStandDown(ctx)) return undefined;
			const guard = await loaded;
			if (!guard.ok) return { block: true, reason: loadFailureReason(guard.error) };
			try {
				// A human session stands the kinds HUMAN_STAND_DOWN_KINDS names down for bash only: nono
				// bounds bash, not run_outside_sandbox or powershell, which keep every check. Every other
				// check (credential, env dump, dotenv, command rule) still runs for bash too.
				const human = guard.core.canonicalToolName(event.toolName) === "bash" && isHumanSession(sessionFacts(pi, ctx));
				const result = guard.core.evaluateToolCall(
					{
						tool: event.toolName,
						input: (event.input ?? {}) as Record<string, unknown>,
						cwd: ctx.cwd,
						home: os.homedir(),
						getCurrentBranch: () => currentBranch(ctx.cwd),
					},
					guard.policy,
					human ? { skipKinds: guard.core.HUMAN_STAND_DOWN_KINDS } : undefined,
				);
				// Bridged calls reach the Claude Code hook as well; the record lets the
				// hook skip its duplicate check of this exact call. It must not change the
				// decision above, and it is skipped when the id is unsafe or anything
				// fails — the hook then checks the call itself.
				if (ctx.model?.provider === BRIDGE_PROVIDER) recordJudged(event.toolCallId, event.toolName);
				return result.decision === "deny" ? { block: true, reason: result.reason } : undefined;
			} catch (error) {
				return { block: true, reason: `Security guard error: ${errorMessage(error)}` };
			}
		},
	);

	// PI swallows a throwing input handler and sends the prompt on, so every
	// failure here returns "handled" itself.
	pi.on("input", async (event: InputEvent, ctx): Promise<InputEventResult> => {
		if (shouldStandDown(ctx)) return { action: "continue" };
		try {
			const guard = await loaded;
			if (!guard.ok) {
				report(ctx, `Prompt dropped. ${loadFailureReason(guard.error)}`, "error");
				return { action: "handled" };
			}
			if (!SCANNED_SOURCES.has(event.source)) return { action: "continue" };
			const scan = guard.core.scanText(event.text, guard.policy);
			if (guard.core.isScanBlocked(scan)) {
				report(ctx, `Prompt dropped. ${guard.core.scanBlockMessage(scan, guard.policy)}`, "error");
				return { action: "handled" };
			}
			if (scan.warned.length) report(ctx, guard.core.scanWarnMessage(scan), "warning");
			return { action: "continue" };
		} catch (error) {
			try {
				report(ctx, `Prompt dropped: security scan failed (${errorMessage(error)}).`, "error");
			} catch {
				// Reporting must not turn a drop into a send.
			}
			return { action: "handled" };
		}
	});
}
