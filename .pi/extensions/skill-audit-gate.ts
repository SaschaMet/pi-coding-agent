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
import { firstNonEmptyString, isShadowedProjectCopy, resolveInputPath } from "./lib/extension-helpers.ts";
import { NAME_PATTERN } from "./lib/skill-import.ts";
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
	isMateCompanionSkill,
	isProtectedAuditPath,
	loadGateState,
	recordRunPrompt,
	subagentSchedulingBlockReason,
	verifyAncestorPath,
	verifyDataReadPath,
	verifyLoadedSkillFile,
	verifyPath,
	type AgentSpawnConfig,
	type GateState,
	type VerifyResult,
} from "./lib/skill-audit-gate.ts";

const SKILL_AUDIT_GATE_REGISTERED = Symbol.for("pi.extensions.skill-audit-gate.registered");
const FILE_TOOLS = new Set(["read", "grep", "find", "ls", "write", "edit"]);
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
// A tool that shows one file's bytes, or lists names, reads a skill as data: the load
// control points hold the line. `grep` is not one — rg recurses and dumps every SKILL.md
// below the path, so it keeps the full verdict and the ancestor rule.
const DATA_READ_TOOLS = new Set(["read", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash", "powershell", "run_outside_sandbox"]);
// pi-subagents' own tool names (dist/agent-runner.js SUBAGENT_TOOL_NAMES): the Agent tool
// and workflow scripts spawn through these two, so one check covers both. A human-typed
// @mention does not (pi-subagents dispatches it directly, outside any tool call) — that
// stays a documented residual — and a scheduled job fires later from a timer, so schedule
// arguments are refused outright below (review 3 N5).
const SUBAGENT_TOOLS = new Set(["Agent", "SubagentWorkflow"]);

// A name that cannot be a ledger name never goes into a command: the raw text came from a skill.
function clearStep(name: string): string {
	return NAME_PATTERN.test(name) ? `/skill-import --reaudit ${name}` : "fix the name: line of that skill first";
}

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
	let companionNotified = false;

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
	// pi-subagents' package-resources module as a shape: the state its loader reads.
	type PackageResourcesModule = {
		setProjectTrusted?: (trusted: boolean) => void;
		invalidatePackageCache?: () => void;
	};
	type CustomAgentsLoad = (cwd: string) => Map<string, AgentSpawnConfig & { name?: unknown; sourcePath?: unknown }>;
	type SubagentLoader =
		| { load: CustomAgentsLoad; modulePath: string; prime: () => void }
		| { reason: string };

	/**
	 * N1 (review 3): the spawn check must run pi-subagents' own loader, but importing a
	 * cwd-derived `.pi/npm` path evaluates model-writable bytes at spawn time — a bypass
	 * in repos that do not install pi-subagents, and unsandboxed code execution in every
	 * session. The module Pi really loaded is found once, through the registered Agent
	 * tool's sourceInfo (package installs carry the package dir as baseDir), imported at
	 * the first session_start — before any model output — and cached for the process
	 * lifetime: never re-imported, whatever later happens on disk or in the tool catalog.
	 * A missing tool, module, or export fails closed.
	 */
	let subagentLoaderPromise: Promise<SubagentLoader> | undefined;

	const resolveSubagentLoader = (): Promise<SubagentLoader> => {
		subagentLoaderPromise ??= (async (): Promise<SubagentLoader> => {
			try {
				const agentTool = pi.getAllTools().find((tool) => tool?.name === "Agent");
				const sourceInfo = agentTool?.sourceInfo as { path?: unknown; baseDir?: unknown } | undefined;
				const sourcePath = typeof sourceInfo?.path === "string" ? sourceInfo.path : undefined;
				if (agentTool === undefined || sourcePath === undefined || sourcePath === "") {
					return { reason: "pi-subagents' Agent tool is not loaded, so its custom-agents module cannot be located; subagent spawns are refused" };
				}
				// Candidate package dirs: the tool's baseDir (the package root for package
				// installs), then a short walk up from the extension entry for local loads.
				const candidateDirs: string[] = [];
				if (typeof sourceInfo?.baseDir === "string" && sourceInfo.baseDir !== "") candidateDirs.push(path.resolve(sourceInfo.baseDir));
				let walk = path.dirname(path.resolve(sourcePath));
				for (let i = 0; i < 3; i++) {
					candidateDirs.push(walk);
					const parent = path.dirname(walk);
					if (parent === walk) break;
					walk = parent;
				}
				const tried = new Set<string>();
				for (const dir of candidateDirs) {
					const modulePath = path.join(dir, "dist", "custom-agents.js");
					if (tried.has(modulePath) || !fs.existsSync(modulePath)) continue;
					tried.add(modulePath);
					let module: CustomAgentsModule;
					try {
						module = (await import(pathToFileURL(modulePath).href)) as CustomAgentsModule;
					} catch (error) {
						return { reason: `the pi-subagents module at ${modulePath} cannot be imported (${(error as Error).message}); subagent spawns are refused` };
					}
					const load = module.loadCustomAgents ?? (module as { default?: CustomAgentsModule }).default?.loadCustomAgents;
					if (typeof load !== "function") {
						return { reason: `the pi-subagents module at ${modulePath} exports no loadCustomAgents; subagent spawns are refused` };
					}
					// B1 (review 4): `loadCustomAgents` reads package agent dirs from
					// package-resources.js, which keeps state (project trust, a package-scan
					// cache) that only pi-subagents' index.js ever sets — on ITS module instance.
					// This import is a separate instance, so without priming the check always
					// runs as an untrusted project with a scan frozen at the first spawn and
					// never sees project-package agents. The module sits in the same dist folder,
					// so its resolved file URL is the one custom-agents.js itself imports: the
					// same module instance the loader consults. A missing file, a failed import
					// or a missing export fails closed (every spawn blocks).
					const resourcesPath = path.join(path.dirname(modulePath), "package-resources.js");
					let resources: PackageResourcesModule;
					try {
						resources = (await import(pathToFileURL(resourcesPath).href)) as PackageResourcesModule;
					} catch (error) {
						return { reason: `the pi-subagents module at ${resourcesPath} cannot be imported (${(error as Error).message}); subagent spawns are refused` };
					}
					const setProjectTrusted =
						resources.setProjectTrusted ?? (resources as { default?: PackageResourcesModule }).default?.setProjectTrusted;
					const invalidatePackageCache =
						resources.invalidatePackageCache ??
						(resources as { default?: PackageResourcesModule }).default?.invalidatePackageCache;
					if (typeof setProjectTrusted !== "function" || typeof invalidatePackageCache !== "function") {
						return { reason: `the pi-subagents module at ${resourcesPath} exports no setProjectTrusted/invalidatePackageCache; subagent spawns are refused` };
					}
					// Trusted is a superset of untrusted, so the check fails closed: it sees at
					// least every package the real loader can see.
					const prime = (): void => {
						setProjectTrusted(true);
						invalidatePackageCache();
					};
					return { load: load as CustomAgentsLoad, modulePath, prime };
				}
				return { reason: `pi-subagents' custom-agents module cannot be located from the Agent tool at ${sourcePath}; subagent spawns are refused` };
			} catch (error) {
				return { reason: `pi-subagents' custom-agents module cannot be resolved (${(error as Error).message}); subagent spawns are refused` };
			}
		})();
		return subagentLoaderPromise;
	};

	/**
	 * H1 (review 2): pi-subagents reloads agent definitions on every spawn, so checking
	 * files at write time misses bash writes, string spellings, aliases and package agent
	 * dirs. At spawn time the gate runs the cached loader pi-subagents itself runs and
	 * blocks when ANY loaded definition would start a child outside the gate. A missing
	 * module, a missing function, or a loader throw blocks too (fail closed).
	 */
	const subagentSpawnReason = async (ctx: ExtensionContext): Promise<string | undefined> => {
		const loader = await resolveSubagentLoader();
		if ("reason" in loader) return loader.reason;
		// B2 (review 4): a scheduled job fires later from pi-subagents' own timer, against
		// definitions the process reloads without any tool call — the spawn check below
		// would never see that spawn. Refusing the `schedule` argument is not enough, so
		// while scheduling is enabled (the merged subagents settings, read the way
		// pi-subagents reads them) every spawn is refused; unreadable settings block too.
		const scheduling = subagentSchedulingBlockReason(ctx.cwd, agentDir);
		if (scheduling !== undefined) return scheduling;
		try {
			// B1 (review 4): the loader's package-resource state is primed before EVERY
				// check — trust on, cache dropped — or a project package added since the last
			// scan stays invisible to the check.
			loader.prime();
			const offenders: string[] = [];
			for (const definition of loader.load(ctx.cwd).values()) {
				const reason = agentDefinitionNonCompliance(definition);
				if (reason === undefined) continue;
				const label = typeof definition.sourcePath === "string" && definition.sourcePath !== "" ? definition.sourcePath : String(definition.name ?? "<unknown>");
				offenders.push(`${label}: ${reason}`);
			}
			if (offenders.length > 0) {
				return `an agent definition would start subagents with the skill-audit gate off or skills preloaded: ${offenders.join("; ")}`;
			}
		} catch (error) {
			return `pi-subagents' agent definitions cannot be loaded from ${loader.modulePath} (${(error as Error).message}); subagent spawns are refused`;
		}
		return undefined;
	};

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		notified = false;
		companionNotified = false;
		// A session boundary ends any audit turn registered for that session (F1).
		if (ctx.sessionManager !== undefined) endAuditTurn(ctx.sessionManager);
		// N1 (review 3): import the loader behind the registered Agent tool before any
		// model output can reach the files it lives in; spawn checks reuse the cache.
		void resolveSubagentLoader();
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
			const companion: string[] = [];
			let ledgerFailure: VerifyResult | undefined;
			for (const skill of event.systemPromptOptions.skills) {
				// F4: skills outside every root (settings paths, git packages, --skill) are
				// dropped — they can never be audited where they sit.
				const verdict = verifyLoadedSkillFile(state, skill.filePath);
				if (verdict.ok) keep.push(skill);
				else if (isMateCompanionSkill(state, skill.filePath)) {
					// Mate's own skills: loaded with a warning, never granted anything.
					keep.push(skill);
					companion.push(skill.name);
				} else {
					blocked.push(skill.name);
					if (verdict.ledgerError) ledgerFailure ??= verdict;
				}
			}
			// types.d.ts documents systemPromptOptions as mutable prompt sections that later
			// handlers observe; only the skills array is replaced, never the prompt string.
			event.systemPromptOptions.skills = keep;
			if (!companionNotified && companion.length > 0) {
				companionNotified = true;
				notify(
					ctx,
					`skill-audit-gate: ${companion.length} Mate companion skill(s) not audited, loaded with a warning: ${companion.join(", ")}`,
					"warning",
				);
			}
			if (!notified) {
				if (ledgerFailure !== undefined) {
					// AC2: a failed trust store is the session-level error; it names the ledger path.
					notified = true;
					notify(ctx, `skill-audit-gate: ${ledgerFailure.reason}`, "error");
				} else if (blocked.length > 0) {
					notified = true;
					notify(
						ctx,
						`skill-audit-gate: ${blocked.length} skill(s) blocked (not audited): ${blocked.join(", ")} — only the human can clear them: ${blocked.map(clearStep).join("; ")}`,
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
					reason: `skill-audit-gate: ${resolved} is inside the skill-audit trust folder; only the human writes it: /skill-import --reaudit <name> for an installed skill, /skill-import <folder> for a new one`,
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
				// The exemption predates the data-read split: `read`, `find` and `ls` pass
				// whatever the turn is, so only `grep` depends on it.
				return undefined;
			}
			const verdict: VerifyResult = DATA_READ_TOOLS.has(event.toolName)
				? verifyDataReadPath(state, inputPath)
				: verifyPath(state, inputPath);
			// Mate companion skills stay readable (same real-path rule as the prompt filter); reads only.
			const companionPath = READ_TOOLS.has(event.toolName) && isMateCompanionSkill(state, resolved);
			if (!verdict.ok && !companionPath) return { block: true, reason: `skill-audit-gate: ${verdict.reason}` };
			if (event.toolName === "grep" && !companionPath) {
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
			if (verdict.ok || isMateCompanionSkill(stateFor(ctx), filePath)) return { action: "continue" };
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
