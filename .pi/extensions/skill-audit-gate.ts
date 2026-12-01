import os from "node:os";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import {
	auditExemption,
	createGateCache,
	loadGateState,
	looksLikeAuditPrompt,
	verifyPath,
	type GateState,
	type VerifyResult,
} from "./lib/skill-audit-gate.ts";

const SKILL_AUDIT_GATE_REGISTERED = Symbol.for("pi.extensions.skill-audit-gate.registered");

export default function skillAuditGate(pi: ExtensionAPI): void {
	if (isShadowedProjectCopy(import.meta.url)) return;
	const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
	if (guardPi[SKILL_AUDIT_GATE_REGISTERED]) return;
	guardPi[SKILL_AUDIT_GATE_REGISTERED] = true;

	const agentDir = getAgentDir();
	// Per-session caches: ledger parses and folder hashes, invalidated by mtime+size.
	const cache = createGateCache();
	let notified = false;

	const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void => {
		// Subagent sessions bind extensions in "print" mode and must stay silent (cmux-status pattern).
		if (ctx.mode !== "tui") return;
		try {
			ctx.ui.notify(message, level);
		} catch {
			// A notify failure must never take the gate down.
		}
	};

	const stateFor = (ctx: ExtensionContext): GateState =>
		loadGateState(ctx.cwd, agentDir, os.homedir(), cache);

	pi.on("session_start", async () => {
		notified = false;
		// The shared audit-turn marker is process-wide; an explicit reset keeps a stale
		// marker from disarming a fresh session.
		auditExemption().active = false;
	});

	pi.on("before_agent_start", async (event, ctx: ExtensionContext) => {
		try {
			if (event.messageType === "user" && looksLikeAuditPrompt(event.prompt)) {
				// /skill-import's audit turn (read-only tools): the audit must be able to read
				// the skill-audit skill and the folders under audit. Ends on agent_settled.
				auditExemption().active = true;
				return;
			}
			const state = stateFor(ctx);
			const keep: typeof event.systemPromptOptions.skills = [];
			const blocked: string[] = [];
			let ledgerFailure: VerifyResult | undefined;
			for (const skill of event.systemPromptOptions.skills) {
				const verdict = verifyPath(state, skill.filePath);
				if (verdict.ok) keep.push(skill);
				else {
					blocked.push(skill.name);
					if (verdict.ledgerError) ledgerFailure ??= verdict;
				}
			}
			// types.d.ts documents systemPromptOptions as mutable prompt sections that later
			// handlers observe; only the skills array is replaced, never the prompt string.
			event.systemPromptOptions.skills = keep;
			if (!notified) {
				if (ledgerFailure !== undefined) {
					// AC2: a failed trust store is the session-level error; it names the ledger path.
					notified = true;
					notify(ctx, `skill-audit-gate: ${ledgerFailure.reason}`, "error");
				} else if (blocked.length > 0) {
					notified = true;
					notify(
						ctx,
						`skill-audit-gate: ${blocked.length} skill(s) blocked (not audited): ${blocked.join(", ")} — run /skill-import to audit them`,
						"warning",
					);
				}
			}
		} catch (error) {
			// Fail closed: an internal error drops every skill from the prompt.
			try {
				event.systemPromptOptions.skills = [];
			} catch {
				// The notify below is the remaining signal.
			}
			notify(
				ctx,
				`skill-audit-gate: internal error, every skill dropped from the prompt: ${(error as Error).message}`,
				"error",
			);
		}
	});

	pi.on("agent_settled", async () => {
		// The audit turn ends with the run, whatever its outcome (AC11).
		auditExemption().active = false;
	});
}
