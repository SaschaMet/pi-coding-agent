// One tested place decides human vs agent. A human session passes the existing
// proof `leadEvidence`; every fact that cannot be read means "agent" (fail-safe).
import { shouldStandDown } from "./unguarded.ts";
import { AGENT_SPAWNED_ENV, SUBAGENT_TAG } from "./subagent-tag.ts";

export interface LeadToolFact {
	name: string;
	sourceInfo?: { path?: string; source?: string; baseDir?: string };
}

export interface LeadFacts {
	env: NodeJS.ProcessEnv;
	hasUI: boolean;
	mode?: string;
	/** Every tool registered in this session (pi.getAllTools()). */
	tools: readonly LeadToolFact[];
	/** This session's system prompt; undefined when it cannot be read. */
	systemPrompt?: string;
}

/**
 * True when this session's own `Agent` tool comes from a loaded pi-subagents extension. A subagent's
 * `Agent` (nested delegation) is injected by the runner as `<sdk:Agent>`, and the extension returns
 * early inside child sessions, so a child never owns one.
 */
export function ownsSubagentsAgentTool(tools: readonly LeadToolFact[]): boolean {
	const info = tools.filter((t) => t.name === "Agent").at(-1)?.sourceInfo;
	if (!info) return false;
	if ((info.path ?? "").startsWith("<")) return false;
	return [info.path, info.source, info.baseDir].some((v) => typeof v === "string" && /pi-subagents/i.test(v));
}

/**
 * True for a cmux worker and for anything an agent tool started. Such a session never
 * shows a dialog: nobody watches its screen, and another agent could answer one.
 */
export function isAgentStartedEnv(env: NodeJS.ProcessEnv): boolean {
	return env.CMUX_PI_HOOKS_DISABLED === "1" || env[AGENT_SPAWNED_ENV] === "1";
}

/**
 * Positive proof that a human drives this session. Every item must be present: an unknown value or a
 * missing marker is a "no". Returns the first missing proof.
 */
export function leadEvidence(f: LeadFacts): { ok: true } | { ok: false; missing: string } {
	const no = (missing: string) => ({ ok: false as const, missing });
	if (!f.hasUI) return no("no interactive UI in this session");
	if (f.env.WB_WORKER === "1") return no("worker session (WB_WORKER=1)");
	if (f.env.CMUX_PI_HOOKS_DISABLED === "1") return no("cmux worker (CMUX_PI_HOOKS_DISABLED=1)");
	if (f.env[AGENT_SPAWNED_ENV] === "1") return no("started by an agent tool");
	if (!ownsSubagentsAgentTool(f.tools)) return no("no Agent tool from the pi-subagents extension in this session");
	if (f.systemPrompt === undefined) return no("the system prompt cannot be read");
	if (f.systemPrompt.includes(SUBAGENT_TAG)) return no("subagent session (its system prompt carries the subagent tag)");
	if (f.mode !== "tui") return no("neither a Pi TUI nor a human-driven lead session");
	return { ok: true };
}

/** The tool registry surface the facts need; guards and tests can pass a fake. */
type ToolSource = { getAllTools(): readonly LeadToolFact[] };

/** The session context surface the facts and the unguarded check need. */
type SessionCtx = { hasUI?: boolean; mode?: string; getSystemPrompt?: () => unknown };

// A fact that cannot be read is a fact that fails the proof, never a crash.
function safelyRead<T>(read: () => T, fallback: T): T {
	try {
		return read();
	} catch {
		return fallback;
	}
}

/** Builds the facts the way `sandbox_grant` does: live env, UI, mode, tools, prompt. */
export function sessionFacts(pi: ToolSource, ctx: SessionCtx): LeadFacts {
	const prompt = safelyRead(() => ctx.getSystemPrompt?.(), undefined);
	return {
		env: process.env,
		hasUI: ctx.hasUI === true,
		mode: ctx.mode,
		tools: safelyRead(() => pi.getAllTools(), []),
		systemPrompt: typeof prompt === "string" ? prompt : undefined,
	};
}

/** The proof as a kind: human, or agent with the first missing proof. */
export function sessionKind(facts: LeadFacts): { kind: "human" } | { kind: "agent"; missing: string } {
	try {
		const evidence = leadEvidence(facts);
		return evidence.ok ? { kind: "human" } : { kind: "agent", missing: evidence.missing };
	} catch {
		return { kind: "agent", missing: "the human proof could not be evaluated" };
	}
}

/** True only when every human proof is present. */
export function isHumanSession(facts: LeadFacts): boolean {
	return sessionKind(facts).kind === "human";
}

/** Top-level session of a confirmed --no-sandbox start. */
export function isUnguardedTopLevel(ctx: SessionCtx): boolean {
	return shouldStandDown(ctx);
}

/** Guards that stand down for people and for the confirmed --no-sandbox top-level session. */
export function guardsStandDown(ctx: SessionCtx, facts: LeadFacts): boolean {
	return isUnguardedTopLevel(ctx) || isHumanSession(facts);
}
