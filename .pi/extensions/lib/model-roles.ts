// Model-role configuration: the shared file plus the user's own local file decide
// which model each role runs, so a session never hard-codes model names. Everything here is erasable TypeScript
// over node: builtins only: the file must also run from a plain agent directory
// where no installed packages are resolvable.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A role name is data: any name a roles file defines (see ROLE_NAME_PATTERN). */
export type RoleName = string;

/** The roles the merged result must define; `orchestrator` is known but may be absent. */
export type RequiredRoleName = "lead" | "review" | "implementation" | "research";

/** The thinking levels the runtime accepts. */
export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const REQUIRED_ROLE_NAMES: readonly RequiredRoleName[] = ["lead", "review", "implementation", "research"];

/** Canonical order of the core roles: listings follow it, extra roles come after, sorted, so output is stable. */
const CORE_ROLE_ORDER: readonly string[] = ["orchestrator", ...REQUIRED_ROLE_NAMES];

// The name reaches shell lines (`model-role -- <role>`), so it carries no shell
// syntax, no space, no uppercase and cannot pass for a flag.
export const ROLE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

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
	roles: Record<RequiredRoleName, RoleEntry> & { [role: string]: RoleEntry };
}

// provider/id where every part is id-safe: `openrouter/z-ai/glm-5.3` has a provider plus a
// multi-segment id, and the string cannot smuggle a space, a colon or an empty part into a
// downstream --model argument.
const MODEL_ID = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;

// Claude Code runs only bridge ids: the universal retry router already
// catches dying role models per the fallback instruction every subagent
// receives, so it is a retry target, not a Claude Code model. The rule binds
// every role the shared file defines; a role only the user's local file defines
// is the user's business.
const CLAUDE_CODE_PROVIDER = "claude-bridge";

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

/**
 * The user's own roles file, outside every synced or agent-writable folder. A blank
 * override counts as unset, like the agent-dir override.
 */
export function defaultLocalRolesPath(): string {
	const fromEnv = process.env.PI_MODEL_ROLES_LOCAL?.trim();
	return fromEnv || path.join(os.homedir(), ".config", "pi", "model-roles.local.json");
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

function checkEntry(raw: unknown, where: string, needsBridge: boolean): RoleEntry {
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

	if (needsBridge && ![primary, ...fallbacks].some((r) => isClaudeCodeId(r.model))) {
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
	return checkSharedRoles(checkRolesShape(raw, file), file);
}

/** Every shared role must run in Claude Code, and the required ones must exist. */
function checkSharedRoles(rawRoles: Record<string, unknown>, file: string): ModelRoles {
	const roles = {} as ModelRoles["roles"];
	for (const [role, entry] of Object.entries(rawRoles)) {
		roles[role] = checkEntry(entry, `${file}: roles.${role}`, true);
	}
	for (const role of REQUIRED_ROLE_NAMES) {
		if (roles[role] === undefined) throw new Error(`${file}: missing role "${role}"`);
	}
	return { roles };
}

/** The top-level shape both files share: only "roles", an object of well-formed names. */
function checkRolesShape(raw: unknown, file: string): Record<string, unknown> {
	if (!isPlainObject(raw)) throw new Error(`${file}: must be a JSON object`);
	for (const key of Object.keys(raw)) {
		if (key !== "roles") throw new Error(`${file}: "${key}" is not allowed; only "roles"`);
	}
	const rawRoles = raw.roles;
	if (!isPlainObject(rawRoles)) throw new Error(`${file}: "roles" must be an object`);
	for (const key of Object.keys(rawRoles)) {
		if (!ROLE_NAME_PATTERN.test(key)) {
			throw new Error(`${file}: invalid role name "${key}"; a role name matches ${ROLE_NAME_PATTERN.source}`);
		}
	}
	return rawRoles;
}

/** The file's raw role entries after the top-level shape check; any read or parse problem throws. */
function readRolesFile(file: string): Record<string, unknown> {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		throw new Error(`${file}: not found or unreadable`);
	}
	return parseRolesText(text, file);
}

function parseRolesText(text: string, file: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return checkRolesShape(parsed, file);
}

/**
 * The local file's raw roles, or undefined when it does not exist. Whoever can
 * write or swap it picks the models every spawn may use, so it gets the same
 * checks as a delegation file: a regular file, not a symlink, owned by this
 * user, no group or other write.
 */
function readLocalRoles(file: string): Record<string, unknown> | undefined {
	// One descriptor for the checks and the read: a path check followed by a path read
	// lets a symlink swapped in between slip through. O_NOFOLLOW refuses a symlink at
	// open; O_NONBLOCK keeps a FIFO from hanging before fstat can refuse it.
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP" || code === "EMLINK") throw new Error(`${file}: is a symlink or not a regular file`);
		throw new Error(`${file}: cannot open (${error instanceof Error ? error.message : String(error)})`);
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) throw new Error(`${file}: is a symlink or not a regular file`);
		const uid = process.getuid?.();
		if (uid !== undefined && stat.uid !== uid) throw new Error(`${file}: owned by uid ${stat.uid}, not ${uid}`);
		if (stat.mode & 0o022) {
			throw new Error(`${file}: mode ${(stat.mode & 0o777).toString(8)} is group/other writable; run chmod 600 ${file}`);
		}
		let text: string;
		try {
			text = fs.readFileSync(fd, "utf8");
		} catch {
			throw new Error(`${file}: not found or unreadable`);
		}
		return parseRolesText(text, file);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Reads the shared file and the user's local file and merges them per role, local
 * wins; a missing local file leaves the shared result unchanged. Any problem in
 * either file throws (fail-closed): no role resolves. `localFile: null` skips the
 * local layer.
 */
export function loadModelRoles(file: string, localFile: string | null = defaultLocalRolesPath()): ModelRoles {
	const shared = checkSharedRoles(readRolesFile(file), file);
	if (localFile === null) return shared;
	const local = readLocalRoles(localFile);
	if (local === undefined) return shared;
	const roles = { ...shared.roles };
	for (const [role, entry] of Object.entries(local)) {
		// A local replacement must still run in Claude Code wherever the shared role did.
		roles[role] = checkEntry(entry, `${localFile}: roles.${role}`, shared.roles[role] !== undefined);
	}
	return { roles };
}

/** The defined role names: core roles in canonical order, then extra roles sorted. */
export function roleNames(roles: ModelRoles): string[] {
	const core = CORE_ROLE_ORDER.filter((role) => roles.roles[role] !== undefined);
	const extra = Object.keys(roles.roles)
		.filter((role) => !CORE_ROLE_ORDER.includes(role) && roles.roles[role] !== undefined)
		.sort();
	return [...core, ...extra];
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
	for (const role of roleNames(roles)) {
		const entry = roles.roles[role];
		for (const { model } of [entry, ...entry.fallbacks]) {
			if (!seen.has(model)) {
				seen.add(model);
				models.push(model);
			}
		}
	}
	return models;
}
