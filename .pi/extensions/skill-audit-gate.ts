import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolCallEvent,
	type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { firstNonEmptyString, isShadowedProjectCopy, resolveInputPath, resolvePathWithRealAncestor } from "./lib/extension-helpers.ts";
	import {
	agentConfigDisablesGate,
	agentDefinitionNonCompliance,
	agentFileResult,
	auditTurnActive,
	auditTurnPromptMatches,
	bashCommandReason,
	createGateCache,
	endAuditTurn,
	endAuditTurnOnSettle,
	isAgentDefinitionFile,
	isProtectedAuditPath,
	loadGateState,
	recordRunPrompt,
	verifyAncestorPath,
	verifyLoadedSkillFile,
	verifyPath,
	type AgentSpawnConfig,
	type GateState,
	type VerifyResult,
} from "./lib/skill-audit-gate.ts";

const SKILL_AUDIT_GATE_REGISTERED = Symbol.for("pi.extensions.skill-audit-gate.registered");
const FILE_TOOLS = new Set(["read", "grep", "find", "ls", "write", "edit"]);
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
// pi-subagents' own tool names (dist/agent-runner.js SUBAGENT_TOOL_NAMES): the Agent tool
// and workflow scripts spawn through these two, so one check covers both. A human-typed
// @mention does not (pi-subagents dispatches it directly, outside any tool call) — that
// stays a documented residual — and a scheduled job fires later from a timer, so schedule
// arguments are refused outright below (review 3 N5).
const SUBAGENT_TOOLS = new Set(["Agent", "SubagentWorkflow"]);
const PI_SUBAGENTS_DIST_SEGMENTS = ["@tintinweb", "pi-subagents", "dist", "custom-agents.js"];

function toolPathInput(toolName: string, input: Record<string, unknown>): string | undefined {
	if (toolName === "read" || toolName === "write" || toolName === "edit") {
		return firstNonEmptyString(input.path, input.file_path, input.filePath);
	}
	if (toolName === "grep" || toolName === "find" || toolName === "ls") {
		return firstNonEmptyString(input.path, input.file_path, input.filePath) ?? ".";
	}
	return undefined;
}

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

	// pi-subagents' custom-agents module as a shape: the loader the spawn check runs.
	type CustomAgentsModule = {
		loadCustomAgents?: (cwd: string) => Map<string, AgentSpawnConfig & { name?: unknown; sourcePath?: unknown }>;
	};

	/**
	 * H1 (review 2): pi-subagents reloads agent definitions on every spawn, so checking
	 * files at write time misses bash writes, string spellings, aliases and package agent
	 * dirs. At spawn time the gate runs the loader pi-subagents itself runs — resolving
	 * its module by path from the project `.pi/npm` or the agent dir — and blocks when ANY
	 * loaded definition would start a child outside the gate. A missing module, a missing
	 * function, or a loader throw blocks too (fail closed).
	 */
	const subagentSpawnReason = async (ctx: ExtensionContext): Promise<string | undefined> => {
		const candidates = [
			path.join(resolvePathWithRealAncestor(ctx.cwd), ".pi", "npm", "node_modules", ...PI_SUBAGENTS_DIST_SEGMENTS),
			path.join(agentDir, "npm", "node_modules", ...PI_SUBAGENTS_DIST_SEGMENTS),
		];
		for (const candidate of candidates) {
			if (!fs.existsSync(candidate)) continue;
			let module: CustomAgentsModule;
			try {
				module = (await import(pathToFileURL(candidate).href)) as CustomAgentsModule;
			} catch (error) {
				return `the pi-subagents module at ${candidate} cannot be imported (${(error as Error).message}); subagent spawns are refused`;
			}
			const load = module.loadCustomAgents ?? (module as { default?: CustomAgentsModule }).default?.loadCustomAgents;
			if (typeof load !== "function") {
				return `the pi-subagents module at ${candidate} exports no loadCustomAgents; subagent spawns are refused`;
			}
			try {
				const offenders: string[] = [];
				for (const definition of load(ctx.cwd).values()) {
					const reason = agentDefinitionNonCompliance(definition);
					if (reason === undefined) continue;
					const label = typeof definition.sourcePath === "string" && definition.sourcePath !== "" ? definition.sourcePath : String(definition.name ?? "<unknown>");
					offenders.push(`${label}: ${reason}`);
				}
				if (offenders.length > 0) {
					return `an agent definition would start subagents with the skill-audit gate off or skills preloaded: ${offenders.join("; ")}`;
				}
			} catch (error) {
				return `pi-subagents' agent definitions cannot be loaded from ${candidate} (${(error as Error).message}); subagent spawns are refused`;
			}
			return undefined;
		}
		return "pi-subagents' custom-agents module cannot be located (neither the project .pi/npm nor the agent dir has it); subagent spawns are refused";
	};

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		notified = false;
		// A session boundary ends any audit turn registered for that session (F1).
		if (ctx.sessionManager !== undefined) endAuditTurn(ctx.sessionManager);
	});

	pi.on("before_agent_start", async (event, ctx: ExtensionContext) => {
		// L3: remember this session's in-flight run prompt — the settle check compares
		// it against the registered audit turn (audit turns are user-prompt runs).
		if (event.messageType === "user" && typeof event.prompt === "string") {
			recordRunPrompt(ctx.sessionManager, event.prompt);
		}
		try {
			if (event.messageType === "user" && auditTurnPromptMatches(ctx.sessionManager, event.prompt)) {
				// /skill-import registered this exact prompt for this session (read-only tools):
				// the audit must see every skill, including an unaudited skill-audit itself (AC11, F1).
				return;
			}
			const state = stateFor(ctx);
			const keep: typeof event.systemPromptOptions.skills = [];
			const blocked: string[] = [];
			let ledgerFailure: VerifyResult | undefined;
			for (const skill of event.systemPromptOptions.skills) {
				// F4: skills outside every root (settings paths, git packages, --skill) are
				// dropped — they can never be audited where they sit.
				const verdict = verifyLoadedSkillFile(state, skill.filePath);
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

	pi.on("agent_settled", async (_event, ctx: ExtensionContext) => {
		// The audit turn ends with the run that carries its prompt (AC11, L3); only this
		// session's turn is touched, so a child session never disarms a parent's or its own
		// (F1), and skill-import's next registered turn survives whatever load order runs.
		endAuditTurnOnSettle(ctx.sessionManager);
	});

	pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
		try {
			if (SUBAGENT_TOOLS.has(event.toolName)) {
				// N5 (review 3): a scheduled job fires later from pi-subagents' own timer, against
				// agent definitions the process reloads without any tool call — the spawn check
				// below would never see that spawn. pi-subagents schedules whenever `schedule` is
				// truthy (dist/index.js), so any meaningful value is refused here.
				const schedule = (event.input as { schedule?: unknown }).schedule;
				if (schedule !== undefined && schedule !== null && schedule !== "" && schedule !== false) {
					return {
						block: true,
						reason:
							"skill-audit-gate: Agent calls with a schedule argument are refused: the job would fire later, outside this gate's spawn-time check (review 3 N5); run the spawn now instead",
					};
				}
				// H1: definitions are checked as pi-subagents loads them, at spawn time.
				const reason = await subagentSpawnReason(ctx);
				if (reason !== undefined) return { block: true, reason: `skill-audit-gate: ${reason}` };
				return undefined;
			}
			if (SHELL_TOOLS.has(event.toolName)) {
				const command = (event.input as { command?: unknown }).command;
				if (typeof command !== "string" || command === "") return undefined;
				const reason = bashCommandReason(stateFor(ctx), command);
				return reason === undefined ? undefined : { block: true, reason: `skill-audit-gate: ${reason}` };
			}
			if (!FILE_TOOLS.has(event.toolName)) return undefined;
			const inputPath = toolPathInput(event.toolName, event.input as Record<string, unknown>);
			if (inputPath === undefined) return undefined;
			const state = stateFor(ctx);
			const resolved = resolveInputPath(inputPath, ctx.cwd);
			if (WRITE_TOOLS.has(event.toolName) && isProtectedAuditPath(state, resolved)) {
				// AC10, review F2: the whole audit folder is the trust store — only /skill-import
				// writes it, behind the human dialog. Reads stay open (F9: reading does no harm).
				return {
					block: true,
					reason: `skill-audit-gate: ${resolved} is inside the skill-audit trust folder; only /skill-import writes it`,
				};
			}
			if (WRITE_TOOLS.has(event.toolName) && isAgentDefinitionFile(state, resolved)) {
				// F7: a child session with the gate off and skills on runs unaudited skill bytes.
				// The veto sees the file the call would leave behind; a result that cannot be
				// computed blocks (fail closed). Normal agent edits pass.
				const resulting = agentFileResult(resolved, event.toolName as "write" | "edit", event.input as Record<string, unknown>);
				if (resulting === undefined) {
					return {
						block: true,
						reason: `skill-audit-gate: ${resolved} is an agent definition file and the resulting content cannot be computed; the edit is refused (fail closed)`,
					};
				}
				const config = agentConfigDisablesGate(resulting);
				if (config.disables) {
					return {
						block: true,
						reason: `skill-audit-gate: ${resolved} would start subagents with the skill-audit gate off (${config.reason}); skills would load unaudited`,
					};
				}
			}
			if (READ_TOOLS.has(event.toolName) && auditTurnActive(ctx.sessionManager)) {
				// AC11: this session's audit turn reads skill folders with read-only tools.
				return undefined;
			}
			const verdict: VerifyResult = verifyPath(state, inputPath);
			if (!verdict.ok) return { block: true, reason: `skill-audit-gate: ${verdict.reason}` };
			if (event.toolName === "grep") {
				// F3: rg runs --hidden and recurses, so a path above skill roots dumps every
				// SKILL.md below it; only a fully verified tree below may pass.
				const ancestor = verifyAncestorPath(state, resolved);
				if (!ancestor.ok) return { block: true, reason: `skill-audit-gate: ${ancestor.reason}` };
			}
			return undefined;
		} catch (error) {
			// Fail closed: an internal error blocks the call instead of crashing the session.
			return {
				block: true,
				reason: `skill-audit-gate: internal error, failing closed: ${(error as Error).message}`,
			};
		}
	});

	pi.on("input", async (event, ctx: ExtensionContext) => {
		// Runs before Pi expands /skill: commands (agent-session.js runs input handlers
		// before _expandSkillCommand), so an unverified skill's bytes never enter the context.
		try {
			const text = event.text;
			if (typeof text !== "string" || !text.startsWith("/skill:")) return { action: "continue" };
			// M3 (review 2): Pi cuts the name at the first ASCII space (agent-session.js
			// _expandSkillCommand: indexOf(" "), slice(7, spaceIndex)); tabs, non-breaking
			// spaces and the rest stay part of the name, so this parse must match it
			// exactly — a wider split looks up a name nothing holds and lets Pi expand the
			// unaudited skill behind it.
			const space = text.indexOf(" ");
			const name = space === -1 ? text.slice("/skill:".length) : text.slice("/skill:".length, space);
			if (name === "") return { action: "continue" };
			// F6: resolve through pi.getCommands() — the lookup Pi itself expands by
			// (types.d.ts getCommands(): SlashCommandInfo[]; agent-session.js maps every loaded
			// skill to {name: "skill:<n>", source: "skill", sourceInfo}). The loaded file
			// decides, whatever its folder, name case, or nesting.
			const commands = pi.getCommands();
			const match = commands.find((command) => command.name === `skill:${name}` && command.source === "skill");
			if (match === undefined) {
				// No loaded skill carries this name: Pi passes the text through as text.
				return { action: "continue" };
			}
			const filePath = match.sourceInfo?.path;
			if (typeof filePath !== "string" || filePath === "") {
				notify(ctx, `skill-audit-gate: /skill:${name} refused: the skill command carries no file path`, "error");
				return { action: "handled" };
			}
			const verdict = verifyLoadedSkillFile(stateFor(ctx), filePath);
			if (verdict.ok) return { action: "continue" };
			notify(ctx, `skill-audit-gate: /skill:${name} refused: ${verdict.reason}`, "error");
			return { action: "handled" };
		} catch (error) {
			if (typeof event.text === "string" && event.text.startsWith("/skill:")) {
				notify(ctx, `skill-audit-gate: internal error, /skill: refused: ${(error as Error).message}`, "error");
				return { action: "handled" };
			}
			return { action: "continue" };
		}
	});
}
