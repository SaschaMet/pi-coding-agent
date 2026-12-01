// Model-role configuration: one file decides which model each role runs, so a
// session never hard-codes model names. Everything here is erasable TypeScript
// over node: builtins only: the file must also run from a plain agent directory
// where no installed packages are resolvable.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The roles a session can ask a model for. */
export type RoleName = "orchestrator" | "lead" | "review" | "implementation" | "research" | "copywriter";

/** The roles every file must define; `orchestrator` is known but may be absent. */
export type RequiredRoleName = Exclude<RoleName, "orchestrator">;

/** The thinking levels the runtime accepts. */
export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Canonical order: listings and `allowedModels` follow it so output is stable. */
export const ROLE_NAMES: readonly RoleName[] = [
	"orchestrator",
	"lead",
	"review",
	"implementation",
	"research",
	"copywriter",
];

const REQUIRED_ROLES: readonly RequiredRoleName[] = ["lead", "review", "implementation", "research", "copywriter"];

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export interface ModelRef {
	model: string;
	thinking: ThinkingLevel;
}

/** A role in its one internal shape: the primary plus its ordered fallbacks (empty = none). */
export interface RoleEntry extends ModelRef {
	fallbacks: ModelRef[];
}

export interface ModelRoles {
	roles: Record<RequiredRoleName, RoleEntry> & { orchestrator?: RoleEntry };
}

// provider/id where every part is id-safe: `openrouter/z-ai/glm-5.3` has a provider plus a
// multi-segment id, and the string cannot smuggle a space, a colon or an empty part into a
// downstream --model argument.
const MODEL_ID = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;

// Claude Code runs only bridge ids: the universal retry router already
// catches dying role models per the fallback instruction every subagent
// receives, so it is a retry target, not a Claude Code model. Copywriting
// never runs in Claude Code, so it is the one role exempt from that rule.
const CLAUDE_CODE_PROVIDER = "claude-bridge";
const PROVIDER_EXEMPT_ROLE: RoleName = "copywriter";

function isClaudeCodeId(id: string): boolean {
	return id.startsWith(`${CLAUDE_CODE_PROVIDER}/`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The agent dir's copy: the one file every session reads. An explicit dir wins,
 * then the environment override; an empty or blank override counts as unset so a
 * stray export cannot point sessions at an empty path.
 */
export function defaultModelRolesPath(agentDir?: string): string {
	const fromEnv = process.env.PI_CODING_AGENT_DIR?.trim();
	const base = agentDir ?? (fromEnv || undefined) ?? path.join(os.homedir(), ".pi", "agent");
	return path.join(base, "model-roles.json");
}

function checkThinking(value: unknown, where: string): ThinkingLevel {
	if (typeof value !== "string" || !THINKING_LEVELS.includes(value as ThinkingLevel)) {
		throw new Error(`${where}: "thinking" must be one of ${THINKING_LEVELS.join(", ")}`);
	}
	return value as ThinkingLevel;
}

function checkModelId(value: unknown, where: string): string {
	if (typeof value !== "string" || !MODEL_ID.test(value)) {
		throw new Error(`${where}: "model" must be a "provider/id" with [A-Za-z0-9._-] parts`);
	}
	return value;
}

function checkRef(raw: unknown, where: string): ModelRef {
	if (!isPlainObject(raw)) throw new Error(`${where} must be an object`);
	for (const key of Object.keys(raw)) {
		if (key !== "model" && key !== "thinking") {
			throw new Error(`${where}: "${key}" is not allowed; only model, thinking`);
		}
	}
	return { model: checkModelId(raw.model, where), thinking: checkThinking(raw.thinking, where) };
}

function checkRefList(raw: unknown, where: string): ModelRef[] {
	if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${where} must be a non-empty array`);
	return raw.map((item, i) => checkRef(item, `${where}[${i}]`));
}

function checkEntry(raw: unknown, where: string, role: RoleName): RoleEntry {
	let primary: ModelRef;
	let fallbacks: ModelRef[];
	let fallbackWhere = `${where}: "fallback"`;
	if (Array.isArray(raw)) {
		// Array role: first entry is the primary, the rest are its fallbacks.
		const refs = checkRefList(raw, where);
		primary = refs[0];
		fallbacks = refs.slice(1);
		fallbackWhere = where;
	} else if (isPlainObject(raw)) {
		for (const key of Object.keys(raw)) {
			if (key !== "model" && key !== "thinking" && key !== "fallback") {
				throw new Error(`${where}: "${key}" is not allowed; only model, thinking, fallback`);
			}
		}
		primary = { model: checkModelId(raw.model, where), thinking: checkThinking(raw.thinking, where) };
		if (raw.fallback === undefined) fallbacks = [];
		else if (Array.isArray(raw.fallback)) fallbacks = checkRefList(raw.fallback, fallbackWhere);
		else fallbacks = [checkRef(raw.fallback, fallbackWhere)];
	} else {
		throw new Error(`${where} must be an object or an array`);
	}

	const seen = new Set<string>([primary.model]);
	const provider = primary.model.split("/")[0];
	fallbacks.forEach((ref, i) => {
		const at = Array.isArray(raw) ? `${where}[${i + 1}]` : `${fallbackWhere}[${i}]`;
		// A fallback on the role's own provider dies with the provider, not after it.
		if (ref.model.split("/")[0] === provider) {
			throw new Error(`${at}: "model" must use a different provider than ${primary.model}`);
		}
		if (seen.has(ref.model)) throw new Error(`${at}: "model" ${ref.model} appears twice in one chain`);
		seen.add(ref.model);
	});

	if (role !== PROVIDER_EXEMPT_ROLE && ![primary, ...fallbacks].some((r) => isClaudeCodeId(r.model))) {
		throw new Error(`${where}: needs a ${CLAUDE_CODE_PROVIDER}/ model or fallback so a Claude Code session can run it`);
	}
	return { ...primary, fallbacks };
}

/**
 * Fail-closed validator: anything unknown or malformed throws naming the offending
 * key, so a broken file never silently picks a model. Returns a fresh object with
 * exactly the allowlisted fields.
 */
export function validateModelRoles(raw: unknown, file: string): ModelRoles {
	if (!isPlainObject(raw)) throw new Error(`${file}: must be a JSON object`);
	for (const key of Object.keys(raw)) {
		if (key !== "roles") throw new Error(`${file}: "${key}" is not allowed; only "roles"`);
	}
	const rawRoles = raw.roles;
	if (!isPlainObject(rawRoles)) throw new Error(`${file}: "roles" must be an object`);
	for (const key of Object.keys(rawRoles)) {
		if (!ROLE_NAMES.includes(key as RoleName)) throw new Error(`${file}: unknown role "${key}"`);
	}

	const roles = {} as ModelRoles["roles"];
	for (const role of ROLE_NAMES) {
		const entry = rawRoles[role];
		if (entry === undefined) {
			if (REQUIRED_ROLES.includes(role as RequiredRoleName)) throw new Error(`${file}: missing role "${role}"`);
			continue;
		}
		roles[role] = checkEntry(entry, `${file}: roles.${role}`, role);
	}
	return { roles };
}

/** Reads and validates the file; a missing, unreadable or invalid one throws (fail-closed). */
export function loadModelRoles(file: string): ModelRoles {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		throw new Error(`${file}: not found or unreadable`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return validateModelRoles(parsed, file);
}

function entryOf(roles: ModelRoles, role: RoleName): RoleEntry {
	const entry = roles.roles[role];
	if (entry === undefined) throw new Error(`${role}: role not defined in the roles file`);
	return entry;
}

/**
 * The string a caller passes as a --model: `provider/id:level`. `fallback` selects
 * a fallback: `true` is the first, a number is 1-based; `thinking` overrides the
 * level for this call only.
 */
export function roleRef(
	roles: ModelRoles,
	role: RoleName,
	opts?: { fallback?: boolean | number; thinking?: ThinkingLevel },
): string {
	const entry = entryOf(roles, role);
	let ref: ModelRef = entry;
	const want = opts?.fallback;
	if (want !== undefined && want !== false) {
		const n = want === true ? 1 : want;
		const found = Number.isInteger(n) && n >= 1 ? entry.fallbacks[n - 1] : undefined;
		if (found === undefined) throw new Error(`${role}: no fallback${want === true ? "" : ` ${n}`}`);
		ref = found;
	}
	return `${ref.model}:${opts?.thinking ?? ref.thinking}`;
}

/** Every ref of the role in order: primary first, then each fallback. */
export function roleChain(roles: ModelRoles, role: RoleName): string[] {
	const entry = entryOf(roles, role);
	return [entry, ...entry.fallbacks].map((ref) => `${ref.model}:${ref.thinking}`);
}

/** Every model a spawn may legally use: each id of every role's chain, once each. */
export function allowedModels(roles: ModelRoles): string[] {
	const seen = new Set<string>();
	const models: string[] = [];
	for (const role of ROLE_NAMES) {
		const entry = roles.roles[role];
		if (entry === undefined) continue;
		for (const { model } of [entry, ...entry.fallbacks]) {
			if (!seen.has(model)) {
				seen.add(model);
				models.push(model);
			}
		}
	}
	return models;
}
