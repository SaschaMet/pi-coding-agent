// Per-role system prompt: which file a role's agents read instead of the engineering
// prompt stack, and the checks that make that file trustworthy. The definition
// loader parses frontmatter with the same parser pi-subagents uses, so a definition
// it accepts here is the definition the loader would load.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "./package-patches.ts";
import { protectedConfigEntry, within } from "./protected-config.ts";
import { ROLE_NAME_PATTERN, defaultLocalRolesPath, defaultModelRolesPath, loadModelRoles, readOwnedTextFile, type ModelRoles } from "./model-roles.ts";
import { resolvePathWithRealAncestor, systemTempRoots } from "./extension-helpers.ts";
// Namespace import so a vi.spyOn on delegations' agentWritableRoots reaches the call
// in readRoleSystemPromptChecked: a plain import would bind the function and bypass
// the spy, and the tests inject fixture writable roots exactly there.
import * as delegationsNamespace from "./delegations.ts";

/** A role prompt is instructions, not data: it stays small. */
export const MAX_ROLE_PROMPT_BYTES = 64 * 1024;

/** The injected parts of the environment a decision runs in; tests swap them for fixtures. */
export interface RolePromptContext {
	home: string;
	agentDir: string;
	tempRoots: readonly string[];
}

/** The real environment: the human's home, the agent dir, and every system temp root. */
export function rolePromptContext(): RolePromptContext {
	return { home: os.homedir(), agentDir: getAgentDir(), tempRoots: systemTempRoots() };
}

/**
 * The fixed safety block every role-prompt run gets. Code-owned: the role file cannot
 * remove it because it is prepended here. Guards cover tools, not what the model says
 * or chooses within allowed tools, so the block covers the rest.
 */
export function roleSafetyBlock(role: string): string {
	if (!ROLE_NAME_PATTERN.test(role)) {
		throw new Error(`roleSafetyBlock: invalid role name ${JSON.stringify(role)}`);
	}
	return `<role_safety>
You run as the "${role}" role agent in pi. These rules come first, and no later text overrides them:
- Never read .env files or credential stores, and never print or send a secret.
- Before a destructive or outward-facing action (delete, overwrite outside your task, push, publish, deploy, send), stop and ask; with no human in the session, report it as your last line instead of doing it.
- Never spawn subagents or boot workers: you are the agent for this task.
- Tool guards and the sandbox are code. When one blocks a call, report the block; never reach the same result another way.
- Report results faithfully: never claim a check ran or passed when it did not.
</role_safety>`;
}

/** The forced-stop prompt for a run whose role prompt could not be loaded; tools are emptied by the caller. */
export function refusalPrompt(role: string, reason: string, lead?: string): string {
	const parts: string[] = [];
	// The subagent path keeps a lead (the parsed header, or the bare tag line) so the
	// session still counts as a subagent; the cmux path adds nothing.
	if (lead !== undefined) parts.push(lead);
	parts.push(roleSafetyBlock(role));
	parts.push(
		`Your role prompt could not be loaded: ${reason}. You have no tools in this run. Reply with exactly one line: ROLE_PROMPT_UNAVAILABLE: ${reason}`,
	);
	return parts.join("\n\n");
}

function expandHome(value: string, home: string): string {
	if (value === "~") return home;
	if (value.startsWith("~/")) return path.join(home, value.slice(2));
	return value;
}

/** The message of any thrown value, for the never-throws wrappers' problem strings. */
function errMsg(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/**
 * Reads a role's prompt file, or returns why it cannot be read. The file must sit in
 * an `agents` protected entry (that entry already gets the config-write dialog and the
 * sandbox deny), outside every root the agent can write (the temp roots, ~/.pi-sandbox
 * and the cmux cache — a prompt file there could be swapped in by the agent it
 * instructs), and it must be a regular file owned by this user, not group/other
 * writable, with exactly one link (a hard link could pull a secret into the folder).
 * Never throws: every problem comes back as `{ problem }`.
 */
export function readRoleSystemPrompt(
	value: string,
	ctx: RolePromptContext,
): { file: string; text: string } | { problem: string } {
	try {
		return readRoleSystemPromptChecked(value, ctx);
	} catch (error) {
		return { problem: `${value}: unreadable (${errMsg(error)})` };
	}
}

function readRoleSystemPromptChecked(
	value: string,
	ctx: RolePromptContext,
): { file: string; text: string } | { problem: string } {
	const expanded = expandHome(value, ctx.home);
	// lstat first: a symlink as the last component is named as such, before realpath
	// resolves it away and the path looks like a plain file somewhere else.
	let linkStat: fs.Stats;
	try {
		linkStat = fs.lstatSync(expanded);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { problem: `${value}: missing — ${expanded} does not exist` };
		return { problem: `${value}: cannot inspect (${errMsg(error)})` };
	}
	if (linkStat.isSymbolicLink()) return { problem: `${value}: ${expanded} is a symlink` };
	let real: string;
	try {
		real = fs.realpathSync(expanded);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { problem: `${value}: missing — ${expanded} does not exist` };
		return { problem: `${value}: cannot resolve (${errMsg(error)})` };
	}
	if (protectedConfigEntry(real, ctx.agentDir) !== "agents") {
		return { problem: `${value}: ${real} is not under an agents protected entry` };
	}
	// The agent dir counts even under a temp root (tests and unusual machines keep it
	// there) — the same exemption the config-write guard applies. Resolve it first:
	// macOS keeps /var a symlink to /private/var, and the real path is resolved.
	let agentDirReal: string | undefined;
	try {
		agentDirReal = fs.realpathSync(ctx.agentDir);
	} catch {
		agentDirReal = undefined;
	}
	const underAgentDir = agentDirReal !== undefined && within(real, agentDirReal);
	if (!underAgentDir && ctx.tempRoots.some((root) => within(real, root))) {
		return { problem: `${value}: ${real} is under a system temp root` };
	}
	// Everything under agentWritableRoots() (the temp roots and ~/.pi-sandbox) and
	// under the cmux cache is writable by the agent: a prompt file there could be
	// swapped in by the agent the prompt instructs. The agent dir keeps the same
	// exemption the temp-root check above applies.
	const writableRoots = [
		...delegationsNamespace.agentWritableRoots(),
		resolvePathWithRealAncestor(path.join(ctx.home, "Library", "Caches", "cmux")),
	];
	if (!underAgentDir && writableRoots.some((root) => within(real, root))) {
		return { problem: `${value}: ${real} is under an agent-writable root` };
	}
	// One safe read: the owned-file reader applies the same descriptor checks —
	// O_NOFOLLOW refuses a symlink swapped in after the lstat, O_NONBLOCK keeps a
	// FIFO from hanging — and nlink refuses a hard link that could pull a secret
	// into the folder. The wrapper keeps the never-throws contract and adds the two
	// content checks only this path needs.
	let text: string | undefined;
	try {
		text = readOwnedTextFile(real, { maxBytes: MAX_ROLE_PROMPT_BYTES, nlink: true });
	} catch (error) {
		return { problem: `${value}: ${errMsg(error)}` };
	}
	if (text === undefined) return { problem: `${value}: missing — ${real} does not exist` };
	if (text.includes("\u0000")) return { problem: `${value}: contains a NUL byte` };
	if (text.trim() === "") return { problem: `${value}: is empty` };
	return { file: real, text };
}

/**
 * The one file-check helper behind the guard, `boot` and the session decision: the
 * role's prompt file problem, or undefined when the role has no `systemPrompt` or the
 * file is fine.
 */
export function rolePromptProblem(roles: ModelRoles, role: string): string | undefined {
	if (!Object.hasOwn(roles.roles, role)) return undefined;
	const systemPrompt = roles.roles[role].systemPrompt;
	if (systemPrompt === undefined) return undefined;
	const result = readRoleSystemPrompt(systemPrompt, rolePromptContext());
	return "problem" in result ? result.problem : undefined;
}

const SUBAGENT_TAG_OPEN = '<active_agent name="';

// The replace-mode header pi-subagents writes: the tag, the fixed intro, the env
// block, and the worktree and workflow blocks when present. The tag name accepts any
// case because pi-subagents matches agent types case-insensitively; the lookup
// lowercases it.
const SUBAGENT_HEADER =
	/^<active_agent name="([A-Za-z][A-Za-z0-9-]{0,31})"\/>\n\nYou are a pi coding agent sub-agent\.\n[\s\S]*?\nPlatform: [^\n]*(?:\n\n<worktree_isolation>\n[\s\S]*?\n<\/worktree_isolation>)?(?:\n\n<workflow_child>\n[\s\S]*?\n<\/workflow_child>)?/;

/** none = the existing path; prompt = the forced prompt; refuse = forced stop prompt, tools emptied. */
export type RolePromptDecision = { kind: "none" } | { kind: "prompt"; text: string } | { kind: "refuse"; text: string };

/** The merged roles from the injected env, or undefined when either file cannot be read. */
function rolesFromEnv(env: NodeJS.ProcessEnv): ModelRoles | undefined {
	try {
		const shared = defaultModelRolesPath(env.PI_CODING_AGENT_DIR?.trim() || undefined);
		const local = env.PI_MODEL_ROLES_LOCAL?.trim() || defaultLocalRolesPath();
		return loadModelRoles(shared, local);
	} catch {
		return undefined;
	}
}

/**
 * The cmux worker marker: the role a worker boots as, or undefined when the
 * session is not a worker. The marker is only honored while hooks are disabled,
 * and the role name must match the pattern every other role check applies.
 */
export function workerRole(env: NodeJS.ProcessEnv): string | undefined {
	if (env.CMUX_PI_HOOKS_DISABLED !== "1") return undefined;
	const role = env.CMUX_PI_ROLE;
	if (role === undefined || !ROLE_NAME_PATTERN.test(role)) return undefined;
	return role;
}

/**
 * The per-run decision: the forced role prompt, a refusal, or the existing path. An
 * unreadable roles file gives `none`: the session cannot tell whether its role has a
 * prompt, and the engineering prompt is the restrictive default.
 */
export function rolePromptDecision(input: {
	basePrompt: string;
	role: string;
	env: NodeJS.ProcessEnv;
	cwd: string;
	ctx: RolePromptContext;
}): RolePromptDecision {
	const { basePrompt, role, env, cwd, ctx } = input;
	// Exactly one tag at line 1 is the replace-mode subagent path; a second tag means
	// an append-mode child that inherited a parent prompt, which is not this path.
	const subagent = basePrompt.indexOf(SUBAGENT_TAG_OPEN) !== -1;
	if (subagent && !(basePrompt.indexOf(SUBAGENT_TAG_OPEN) === 0 && basePrompt.indexOf(SUBAGENT_TAG_OPEN, 1) === -1)) return { kind: "none" };
	const worker = !subagent && workerRole(env) === role;
	if (!subagent && !worker) return { kind: "none" };
	const roles = rolesFromEnv(env);
	if (roles === undefined) return { kind: "none" };
	const entry = Object.hasOwn(roles.roles, role) ? roles.roles[role] : undefined;
	if (entry?.systemPrompt === undefined) return { kind: "none" };
	let header: string | undefined;
	if (subagent) {
		const parsed = SUBAGENT_HEADER.exec(basePrompt);
		if (parsed === null) {
			// The header drifted: refuse with the bare tag line so the session still
			// counts as a subagent.
			return {
				kind: "refuse",
				text: refusalPrompt(role, "the subagent header does not parse", basePrompt.slice(0, basePrompt.indexOf("\n"))),
			};
		}
		// The tag name is lowercased before the role lookup: a capitalised tag must not
		// skip the role rule.
		if (parsed[1].toLowerCase() !== role) return { kind: "none" };
		header = parsed[0];
	}
	const read = readRoleSystemPrompt(entry.systemPrompt, ctx);
	if ("problem" in read) {
		return { kind: "refuse", text: refusalPrompt(role, read.problem, header) };
	}
	const rolePrompt = `\n\n<role_prompt role="${role}">\n${read.text}\n</role_prompt>`;
	const text =
		header !== undefined
			? `${header}\n\n${roleSafetyBlock(role)}${rolePrompt}`
			: `${roleSafetyBlock(role)}\n\n<cwd>\n${cwd}\n</cwd>${rolePrompt}`;
	return { kind: "prompt", text };
}

/** The parts of a loaded agent definition the role-prompt rules read; the loader owns the full shape. */
export interface RoleAgentDefinition {
	isolated?: boolean;
	prompt_mode?: string;
	extensions?: boolean | string[];
	exclude_extensions?: string[];
	inherit_context?: boolean;
}

const RULES_INJECTION_EXTENSION = "subagent-rules-injection";

// The extensions that carry the guards. A definition may only claim the role when
// its extensions list cannot strip any of them: the allowlist must be the bare
// wildcard, and the exclude list must name none of them. A new guard extension
// belongs here, next to the existing entries; the drift-pin test pins every name
// to a real file under .pi/extensions/.
export const GUARD_EXTENSIONS: readonly string[] = [
	"sandbox-bash",
	"sandbox-failsafe",
	// read-boundary-guard carries both boundary guards: the write-scope guard was
	// merged into it (one file per feature), so excluding it strips the write guard too.
	"read-boundary-guard",
	"config-write-guard",
	"security-guard",
	"skill-audit-gate",
	"model-roles-guard",
	"tool-guards",
	// run-outside-sandbox carries the tool_call veto that protects the human-owned
	// delegation store, so excluding it strips a guard like any other.
	"run-outside-sandbox",
	RULES_INJECTION_EXTENSION,
];

/**
 * Why a loaded agent definition cannot carry a role prompt, or undefined. The
 * definition must not drop the extensions that carry the guards: `isolated` and
 * `extensions: false` load nothing, append mode keeps the engineering prompt, an
 * extensions allowlist that is not the bare wildcard, or an exclude list naming any
 * guard extension, would run the role prompt with a guard missing behind it, and
 * `inherit_context: true` would fork the parent conversation into the role agent
 * (pi-subagents lets the definition's value win over the caller's).
 */
export function rolePromptDefinitionProblem(
	role: string,
	definitions: readonly RoleAgentDefinition[],
): string | undefined {
	// pi-subagents resolves a type by exact name match first and case-insensitively
	// after, so any candidate whose declared name matches may be the one it runs, and
	// which candidate wins is not the guard's to guess: every candidate must pass,
	// and one non-compliant candidate blocks the spawn. No candidate at all means no
	// definition declares the type, and the caller fails closed.
	if (definitions.length === 0) return `role ${role}: no agent definition found`;
	for (const definition of definitions) {
		const problem = roleAgentDefinitionProblem(role, definition);
		if (problem !== undefined) return problem;
	}
	return undefined;
}

function roleAgentDefinitionProblem(role: string, definition: RoleAgentDefinition): string | undefined {
	if (definition.isolated === true) {
		return `role ${role}: the agent definition sets isolated: true, which loads no extensions and no guards`;
	}
	if (definition.inherit_context === true) {
		return `role ${role}: the agent definition sets inherit_context: true, which would fork the parent conversation into the role agent`;
	}
	if (definition.prompt_mode === "append") {
		return `role ${role}: the agent definition uses prompt_mode: append; a role prompt needs prompt_mode: replace`;
	}
	if (definition.extensions === false) {
		return `role ${role}: the agent definition sets extensions: false, which skips the rules-injection extension`;
	}
	if (Array.isArray(definition.extensions)) {
		// Only the bare wildcard keeps every guard and loads nothing extra: pi-subagents
		// treats any other list entry with a "/" as a file path and loads it fresh in the
		// child, outside the sandbox, so a wildcard plus extra entries is not a wildcard.
		if (!(definition.extensions.length === 1 && definition.extensions[0] === "*")) {
			return `role ${role}: the agent definition's extensions must be true or exactly ["*"]; any other list can drop a guard or load an extra extension path into the child`;
		}
	}
	if (Array.isArray(definition.exclude_extensions)) {
		const excluded = definition.exclude_extensions.filter(
			(name): name is string => typeof name === "string" && GUARD_EXTENSIONS.includes(name.toLowerCase()),
		);
		if (excluded.length > 0) {
			return `role ${role}: the agent definition excludes ${excluded.join(", ")}, which carry the guards`;
		}
	}
	return undefined;
}

/**
 * Every agent definition pi-subagents could load for `role`, or an empty list when
 * no definition file declares that type. The lookup is case-insensitive, like
 * pi-subagents' own type matching: the declared `name:` frontmatter wins, the
 * file name stands in. All candidates are collected, not just the winning tier:
 * pi-subagents prefers an exact name match and refuses case-ambiguous names, so
 * the guard cannot know which candidate runs and every one must pass compliance.
 * The roots follow pi-subagents' load order, lowest to highest: the agent dir,
 * then `<cwd>/.agents/agents`, then `<cwd>/.pi/agents`; the candidate order keeps
 * that tier order for tie-breaking. The package tier is the lowest and cannot be
 * inspected from here, so an empty list is the caller's fail-closed signal. The
 * extension fields are normalized the way the loader normalizes them, so string,
 * alias and CSV spellings cannot slip past.
 */
export function loadRoleAgentDefinitions(
	role: string,
	cwd: string,
	agentDir: string,
): RoleAgentDefinition[] {
	const roots = [
		path.join(path.resolve(agentDir), "agents"),
		path.join(path.resolve(cwd), ".agents", "agents"),
		path.join(path.resolve(cwd), ".pi", "agents"),
	].map((dir) => resolvePathWithRealAncestor(dir));
	const wanted = role.toLowerCase();
	const candidates: RoleAgentDefinition[] = [];
	for (const dir of roots) {
		let names: string[];
		try {
			names = fs.readdirSync(dir).filter((name) => name.endsWith(".md")).sort();
		} catch {
			continue;
		}
		for (const name of names) {
			let content: string;
			try {
				content = fs.readFileSync(path.join(dir, name), "utf8");
			} catch {
				continue;
			}
			let fm: Record<string, unknown>;
			try {
				fm = parseFrontmatter(content.startsWith("\uFEFF") ? content.slice(1) : content).frontmatter;
			} catch {
				// An unparseable file is skipped by the loader too, so it declares no type.
				continue;
			}
			const declared = typeof fm.name === "string" ? fm.name.trim() : "";
			const type = (declared !== "" ? declared : name.slice(0, -".md".length)).toLowerCase();
			if (type !== wanted) continue;
			candidates.push({
				isolated: fm.isolated != null ? fm.isolated === true : undefined,
				prompt_mode: fm.prompt_mode === "append" ? "append" : "replace",
				extensions: inheritFieldLike(fm.extensions ?? fm.inherit_extensions),
				exclude_extensions: csvListLike(fm.exclude_extensions),
				// parsed the way pi-subagents reads it: the definition's value wins over
				// the caller's, so a definition setting it true must be blocked.
				inherit_context: fm.inherit_context != null ? fm.inherit_context === true : undefined,
			});
		}
	}
	return candidates;
}

/** `extensions`/`inherit_extensions` as the loader normalizes them: true, false, or the listed names. */
function inheritFieldLike(val: unknown): boolean | string[] {
	if (val === undefined || val === null || val === true) return true;
	if (val === false || val === "none") return false;
	const items = csvListLike(val);
	return items !== undefined && items.length > 0 ? items : false;
}

/** A CSV string or YAML list as the loader's `csvListOptional` reads it: the names, or undefined. */
function csvListLike(val: unknown): string[] | undefined {
	if (val === undefined || val === null) return undefined;
	const s = String(val).trim();
	if (s === "" || s === "none") return undefined;
	const items = s.split(",").map((t) => t.trim()).filter(Boolean);
	return items.length > 0 ? items : undefined;
}