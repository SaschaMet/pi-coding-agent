// Model-role configuration: the shared file plus the user's own local file decide
// which model each role runs, so a session never hard-codes model names. Everything here is erasable TypeScript
// over node: builtins only: the file must also run from a plain agent directory
// where no installed packages are resolvable.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activeOverlays, loadOverlayConfig } from "./overlay.ts";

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

/** One model a role may run, with the levels it may run at; `thinking` is the default, `levels[0]`. */
export interface RoleOption extends ModelRef {
	levels: ThinkingLevel[];
}

/** A role in its one internal shape: the default option plus its ordered alternatives (empty = none). */
export interface RoleEntry extends RoleOption {
	description?: string;
	/** Absolute or `~/` path of the role's own prompt file; syntax only — the file is checked where it is used. */
	systemPrompt?: string;
	alternatives: RoleOption[];
}

/** Everything a choosing agent needs to pick for a role, in roleNames order. */
export interface RoleDescription {
	role: string;
	description?: string;
	systemPrompt?: string;
	model: string;
	thinking: ThinkingLevel;
	levels: ThinkingLevel[];
	alternatives: RoleOption[];
}

/** Per-model reference details: the underlying model name and its Artificial Analysis Intelligence Index (peak effort). */
export interface ModelDetail {
	intelligenceIndex: number;
	baseModel?: string;
}

export interface ModelRoles {
	roles: Record<RequiredRoleName, RoleEntry> & { [role: string]: RoleEntry };
	/** Optional per-model reference data, keyed by provider/id; not part of role resolution. */
	models?: Record<string, ModelDetail>;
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

/** A blank or blank-only override counts as unset so a stray export cannot point sessions at an empty path. */
function defaultAgentDir(): string {
	const fromEnv = process.env.PI_CODING_AGENT_DIR?.trim();
	return fromEnv || path.join(os.homedir(), ".pi", "agent");
}

/**
 * The agent dir's copy: the one file every session reads. An explicit dir wins,
 * then the environment override; an empty or blank override counts as unset so a
 * stray export cannot point sessions at an empty path.
 */
export function defaultModelRolesPath(agentDir?: string): string {
	return path.join(agentDir ?? defaultAgentDir(), "model-roles.json");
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

/**
 * The role's description reaches the system prompt, so it must be a trimmed,
 * single-line, length-capped string. A local file may omit it; the shared file
 * may not (see checkSharedRoles).
 */
function checkDescription(value: unknown, where: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`${where}: "description" must be a string`);
	if (value.trim() === "") throw new Error(`${where}: "description" must be a non-empty string`);
	// padded ends would drift into every rendered prompt line
	if (value.trim() !== value) throw new Error(`${where}: "description" must not have leading or trailing whitespace`);
	if (value.length > 500) throw new Error(`${where}: "description" must be at most 500 characters`);
	// One line: C0 and C1 controls, the Unicode line and paragraph separators, and the
	// format characters (bidi overrides, zero-width and other invisible marks) would
	// break, reorder or hide prompt text (an ASCII-only code-point check lets the
	// two-byte ones through).
	if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) {
		throw new Error(`${where}: "description" must not contain control characters`);
	}
	return value;
}

/**
 * A role's `thinking`: a string is one fixed level, a non-empty list of distinct
 * known levels makes the first the default and any of them a legal choice.
 */
function checkRoleThinking(value: unknown, where: string): ThinkingLevel[] {
	if (typeof value === "string") return [checkThinking(value, where)];
	if (Array.isArray(value)) {
		if (value.length === 0) throw new Error(`${where}: "thinking" must be a level or a non-empty list of levels`);
		const levels: ThinkingLevel[] = [];
		for (const item of value) {
			const level = checkThinking(item, where);
			if (levels.includes(level)) throw new Error(`${where}: "thinking" lists "${level}" twice`);
			levels.push(level);
		}
		return levels;
	}
	throw new Error(`${where}: "thinking" must be one of ${THINKING_LEVELS.join(", ")} or a list of them`);
}

/**
 * An alternative a role may run instead of its default: `model` plus optionally a
 * pinned level or list of levels. Without its own level it may run at any of the
 * role's levels, the default first.
 */
function checkAlternative(raw: unknown, where: string, roleLevels: ThinkingLevel[]): RoleOption {
	if (!isPlainObject(raw)) throw new Error(`${where} must be an object`);
	for (const key of Object.keys(raw)) {
		if (key !== "model" && key !== "thinking") {
			throw new Error(`${where}: "${key}" is not allowed; only model, thinking`);
		}
	}
	const model = checkModelId(raw.model, where);
	if (raw.thinking === undefined) return { model, thinking: roleLevels[0], levels: [...roleLevels] };
	// A list lets one model offer several levels in one chain position, so a role can
	// reach for a deeper level without repeating the model — a repeat would be a dead
	// fallback link: the same provider fails together.
	const levels = checkRoleThinking(raw.thinking, where);
	return { model, thinking: levels[0], levels };
}

function checkAlternativeList(raw: unknown, where: string, roleLevels: ThinkingLevel[]): RoleOption[] {
	if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${where} must be a non-empty array`);
	return raw.map((item, i) => checkAlternative(item, `${where}[${i}]`, roleLevels));
}

/** The keys an object role may carry; the array form stays key-less (its entries are model refs). */
const OBJECT_ROLE_KEYS = ["description", "model", "thinking", "alternatives", "fallback", "systemPrompt"] as const;

/**
 * Syntax only: the file itself may be missing at load time; a use site fails closed
 * for that role alone. The reader's realpath plus the `agents` protected-entry check
 * already reject . / .. segments, control characters and over-long paths at use time.
 */
function checkSystemPromptPath(value: unknown, where: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value === "" || value.trim() !== value) {
		throw new Error(`${where}: "systemPrompt" must be a non-empty, unpadded string`);
	}
	if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) {
		throw new Error(`${where}: "systemPrompt" must not contain control characters`);
	}
	if (!value.startsWith("/") && !value.startsWith("~/")) {
		throw new Error(`${where}: "systemPrompt" must be an absolute or ~/ path`);
	}
	if (!value.endsWith(".md")) throw new Error(`${where}: "systemPrompt" must name a .md file`);
	return value;
}

/**
 * The object form of a role: description, a fixed level or a level list, and its
 * alternatives under either spelling ("fallback" is the old one).
 */
function checkObjectRole(
	raw: Record<string, unknown>,
	where: string,
	allowSystemPrompt: boolean,
): { description: string | undefined; systemPrompt: string | undefined; primary: RoleOption; alternatives: RoleOption[]; alternativesWhere: string } {
	for (const key of Object.keys(raw)) {
		if (key === "systemPrompt" && !allowSystemPrompt) {
			throw new Error(`${where}: "systemPrompt" is not allowed here; only the shared and the human local roles file may set it`);
		}
		if (!(OBJECT_ROLE_KEYS as readonly string[]).includes(key)) {
			throw new Error(`${where}: "${key}" is not allowed; only ${OBJECT_ROLE_KEYS.join(", ")}`);
		}
	}
	if (raw.alternatives !== undefined && raw.fallback !== undefined) {
		throw new Error(`${where}: "fallback" and "alternatives" cannot be combined; "fallback" is the old spelling of "alternatives"`);
	}
	const description = checkDescription(raw.description, where);
	const systemPrompt = checkSystemPromptPath(raw.systemPrompt, where);
	const levels = checkRoleThinking(raw.thinking, where);
	const primary: RoleOption = { model: checkModelId(raw.model, where), thinking: levels[0], levels };
	const alternativesWhere = `${where}: "${raw.alternatives === undefined ? "fallback" : "alternatives"}"`;
	// "alternatives" is the current spelling and takes a list only; "fallback" is the
	// old spelling and keeps both its forms (a lone object or an array).
	const altsRaw = raw.alternatives !== undefined ? raw.alternatives : raw.fallback;
	let alternatives: RoleOption[];
	if (altsRaw === undefined) alternatives = [];
	else if (Array.isArray(altsRaw)) alternatives = checkAlternativeList(altsRaw, alternativesWhere, levels);
	else if (raw.alternatives !== undefined) {
		throw new Error(`${alternativesWhere} must be a non-empty array; a lone object is the old "fallback" form`);
	} else alternatives = [checkAlternative(altsRaw, alternativesWhere, levels)];
	return { description, systemPrompt, primary, alternatives, alternativesWhere };
}

function checkEntry(raw: unknown, where: string, needsBridge: boolean, allowSystemPrompt: boolean): RoleEntry {
	let description: string | undefined;
	let systemPrompt: string | undefined;
	let primary: RoleOption;
	let alternatives: RoleOption[];
	let alternativesWhere: string;
	if (Array.isArray(raw)) {
		// Array role: first entry is the primary, the rest are its alternatives, each at a fixed level.
		const refs = checkRefList(raw, where);
		primary = { ...refs[0], levels: [refs[0].thinking] };
		alternatives = refs.slice(1).map((ref) => ({ ...ref, levels: [ref.thinking] }));
		alternativesWhere = where;
	} else if (isPlainObject(raw)) {
		({ description, systemPrompt, primary, alternatives, alternativesWhere } = checkObjectRole(raw, where, allowSystemPrompt));
	} else {
		throw new Error(`${where} must be an object or an array`);
	}

	const seen = new Set<string>([primary.model]);
	const provider = primary.model.split("/")[0];
	alternatives.forEach((alternative, i) => {
		const at = Array.isArray(raw) ? `${where}[${i + 1}]` : `${alternativesWhere}[${i}]`;
		// An alternative on the role's own provider dies with the provider, not after it.
		if (alternative.model.split("/")[0] === provider) {
			throw new Error(`${at}: "model" must use a different provider than ${primary.model}`);
		}
		if (seen.has(alternative.model)) throw new Error(`${at}: "model" ${alternative.model} appears twice in one chain`);
		seen.add(alternative.model);
	});

	if (needsBridge && ![primary, ...alternatives].some((r) => isClaudeCodeId(r.model))) {
		throw new Error(`${where}: needs a ${CLAUDE_CODE_PROVIDER}/ model or alternative so a Claude Code session can run it`);
	}
	return { ...primary, description, ...(systemPrompt !== undefined ? { systemPrompt } : {}), alternatives };
}

/**
 * The role validator an overlay layer runs through: the shared file's rule that
 * every role must run in a Claude Code session, without the shared file's two
 * extra rules — the required role names and the mandatory description stay the
 * shared file's business, so an overlay may define any role name and may leave
 * the description out.
 *
 * An overlay layer may NOT set `systemPrompt`: overlay content ships with a
 * project or a linked package, and the prompt file decides what prompt a role's
 * agents run with — that decision belongs to the human's own files (the shared
 * roles file and the local file), which the ownership checks protect. A project
 * that could set it would hand its own prompt to every session linking the
 * overlay. A layer replacing a shared role still replaces the whole entry, so
 * the role falls back to the engineering prompt — the guarded default.
 */
export function checkRoleEntry(raw: unknown, where: string): RoleEntry {
	return checkEntry(raw, where, true, false);
}

/**
 * Fail-closed validator: anything unknown or malformed throws naming the offending
 * key, so a broken file never silently picks a model. Returns a fresh object with
 * exactly the allowlisted fields.
 */
export function validateModelRoles(raw: unknown, file: string): ModelRoles {
	const { roles, models } = checkRolesShape(raw, file);
	const result = checkSharedRoles(roles, file);
	if (models !== undefined) result.models = models;
	return result;
}

/** Every shared role must run in Claude Code, the required ones must exist, and each must describe itself. */
function checkSharedRoles(rawRoles: Record<string, unknown>, file: string): ModelRoles {
	const roles = {} as ModelRoles["roles"];
	for (const [role, entry] of Object.entries(rawRoles)) {
		roles[role] = checkEntry(entry, `${file}: roles.${role}`, true, true);
	}
	for (const role of REQUIRED_ROLE_NAMES) {
		if (roles[role] === undefined) throw new Error(`${file}: missing role "${role}"`);
	}
	// Every shared role reaches every session's prompt, so it must say what it is for; a
	// local-only role is the user's business.
	for (const role of Object.keys(roles)) {
		if (roles[role].description === undefined) {
			throw new Error(`${file}: roles.${role}: "description" is required in the shared roles file`);
		}
	}
	return { roles };
}

/** The keys a model-detail object may carry. */
const MODEL_DETAIL_KEYS = ["baseModel", "intelligenceIndex"] as const;

function checkModelDetail(raw: unknown, where: string): ModelDetail {
	if (!isPlainObject(raw)) throw new Error(`${where} must be an object`);
	for (const key of Object.keys(raw)) {
		if (!(MODEL_DETAIL_KEYS as readonly string[]).includes(key)) {
			throw new Error(`${where}: "${key}" is not allowed; only ${MODEL_DETAIL_KEYS.join(", ")}`);
		}
	}
	if (raw.intelligenceIndex === undefined) throw new Error(`${where}: "intelligenceIndex" is required`);
	if (typeof raw.intelligenceIndex !== "number" || !Number.isFinite(raw.intelligenceIndex)) {
		throw new Error(`${where}: "intelligenceIndex" must be a finite number`);
	}
	let baseModel: string | undefined;
	if (raw.baseModel !== undefined) {
		if (typeof raw.baseModel !== "string" || raw.baseModel.trim() === "") {
			throw new Error(`${where}: "baseModel" must be a non-empty string`);
		}
		baseModel = raw.baseModel;
	}
	return { intelligenceIndex: raw.intelligenceIndex, ...(baseModel !== undefined ? { baseModel } : {}) };
}

function checkModels(raw: unknown, file: string): Record<string, ModelDetail> {
	if (!isPlainObject(raw)) throw new Error(`${file}: "models" must be an object`);
	const models: Record<string, ModelDetail> = {};
	for (const [id, detail] of Object.entries(raw)) {
		if (!MODEL_ID.test(id)) throw new Error(`${file}: models "${id}" is not a valid "provider/id"`);
		models[id] = checkModelDetail(detail, `${file}: models.${id}`);
	}
	return models;
}

/** The parsed top-level shape both files share: "roles" plus an optional "models" reference block. */
type ParsedRolesFile = { roles: Record<string, unknown>; models: Record<string, ModelDetail> | undefined };

/** The top-level shape both files share: "roles" (required) and an optional "models" reference block. */
function checkRolesShape(raw: unknown, file: string): ParsedRolesFile {
	if (!isPlainObject(raw)) throw new Error(`${file}: must be a JSON object`);
	for (const key of Object.keys(raw)) {
		if (key !== "roles" && key !== "models") throw new Error(`${file}: "${key}" is not allowed; only "roles" and "models"`);
	}
	const rawRoles = raw.roles;
	if (!isPlainObject(rawRoles)) throw new Error(`${file}: "roles" must be an object`);
	for (const key of Object.keys(rawRoles)) {
		if (!ROLE_NAME_PATTERN.test(key)) {
			throw new Error(`${file}: invalid role name "${key}"; a role name matches ${ROLE_NAME_PATTERN.source}`);
		}
	}
	const models = raw.models === undefined ? undefined : checkModels(raw.models, file);
	return { roles: rawRoles, models };
}

/** The file's raw role entries after the top-level shape check; any read or parse problem throws. */
function readRolesFile(file: string): ParsedRolesFile {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		throw new Error(`${file}: not found or unreadable`);
	}
	return parseRolesText(text, file);
}

function parseRolesText(text: string, file: string): ParsedRolesFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return checkRolesShape(parsed, file);
}

/**
 * Reads a file that must be owned by this user: a regular file, not a symlink, owned
 * by this user, no group or other write. Whoever can write or swap it controls what
 * the caller loads, so the checks happen on one descriptor: a path check followed by
 * a path read lets a symlink swapped in between slip through. O_NOFOLLOW refuses a
 * symlink at open; O_NONBLOCK keeps a FIFO from hanging before fstat can refuse it.
 * `opts.nlink` additionally rejects a file with more than one link: a second link
 * lets another name change the same bytes. Every check runs before the read, in the
 * order link count, mode, ownership, so none can be raced by a change made during
 * the read. Returns undefined when the file does not exist; throws on every other
 * problem.
 */
export function readOwnedTextFile(file: string, opts: { maxBytes?: number; nlink?: boolean } = {}): string | undefined {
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
		if (opts.nlink === true && stat.nlink > 1) {
			throw new Error(`${file}: has ${stat.nlink} hard links; a file with more than one link can be changed through its other names`);
		}
		if (stat.mode & 0o022) {
			throw new Error(`${file}: mode ${(stat.mode & 0o777).toString(8)} is group/other writable; run chmod 600 ${file}`);
		}
		const uid = process.getuid?.();
		if (uid !== undefined && stat.uid !== uid) throw new Error(`${file}: owned by uid ${stat.uid}, not ${uid}`);
		if (opts.maxBytes !== undefined && stat.size > opts.maxBytes) {
			throw new Error(`${file}: ${stat.size} bytes exceeds the ${opts.maxBytes}-byte cap`);
		}
		try {
			return fs.readFileSync(fd, "utf8");
		} catch {
			throw new Error(`${file}: not found or unreadable`);
		}
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The local file's raw roles, or undefined when it does not exist. The ownership and
 * mode checks live in readOwnedTextFile.
 */
function readLocalRoles(file: string): ParsedRolesFile | undefined {
	const text = readOwnedTextFile(file);
	return text === undefined ? undefined : parseRolesText(text, file);
}

/**
 * The overlay layers as loaded configs. The given `overlay.json` paths are each
 * read, pin-checked and validated here; when the caller passes none, the layers
 * resolve from the process cwd through the same active-overlay resolution the
 * command uses, so every caller of loadModelRoles sees the same role set without
 * passing layers. A layer that fails contributes its reason and no config.
 */
function layerResults(layers: readonly string[] | undefined) {
	if (layers !== undefined) {
		return layers.map((layer) => loadOverlayConfig(path.dirname(layer), { agentDir: defaultAgentDir() }));
	}
	return activeOverlays(process.cwd()).map((overlay) => ({ config: overlay.config, problems: overlay.problems }));
}

/**
 * The result carries `problems` as a non-enumerable property: the role data
 * keeps its plain shape — callers that compare, spread or serialize the result
 * see exactly what they saw before layers existed — while `result.problems`
 * still reports what was dropped.
 */
function resultWithProblems(
	roles: ModelRoles["roles"],
	models: Record<string, ModelDetail> | undefined,
	problems: string[],
): ModelRoles & { problems: string[] } {
	const result = { roles, ...(models !== undefined ? { models } : {}) } as ModelRoles & { problems: string[] };
	Object.defineProperty(result, "problems", { value: problems, enumerable: false });
	return result;
}

/**
 * Reads the shared file, the overlay layers and the user's local file and merges
 * them per role: shared first, then the layers in order (later wins), then the
 * local file wins last. Any problem in the shared or the local file throws
 * (fail-closed): no role resolves. A layer that fails to read, validate or
 * pin-check is skipped and its reason joins `problems` — a bad layer never
 * throws, because one bad folder must not take away the shared baseline or the
 * human's own file. `localFile: null` skips the local layer.
 */
export function loadModelRoles(
	file: string,
	localFile: string | null = defaultLocalRolesPath(),
	layers?: readonly string[],
): ModelRoles & { problems: string[] } {
	const problems: string[] = [];
	const { roles: rawRoles, models } = readRolesFile(file);
	const shared = checkSharedRoles(rawRoles, file);
	if (models !== undefined) shared.models = models;
	const roles = { ...shared.roles };
	for (const layer of layerResults(layers)) {
		problems.push(...layer.problems);
		if (layer.config?.roles === undefined) continue;
		for (const [role, entry] of Object.entries(layer.config.roles)) {
			// A layer's roles arrive validated by the same rule the shared file
			// applies, so they merge as-is; a later layer replaces an earlier one.
			roles[role] = entry as RoleEntry;
		}
	}
	if (localFile !== null) {
		const local = readLocalRoles(localFile);
		if (local !== undefined) {
			for (const [role, entry] of Object.entries(local.roles)) {
				// A local replacement must still run in Claude Code wherever the shared role did.
				roles[role] = checkEntry(entry, `${localFile}: roles.${role}`, shared.roles[role] !== undefined, true);
			}
		}
	}
	return resultWithProblems(roles, shared.models, problems);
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
	// Inherited Object.prototype names ("constructor", "toString") pass the role-name
	// pattern; only own properties are roles.
	if (!Object.hasOwn(roles.roles, role)) throw new Error(`${role}: role not defined in the roles file`);
	return roles.roles[role];
}

/**
 * The string a caller passes as a --model: `provider/id:level`. `fallback` selects
 * an alternative: `true` is the first, a number is 1-based; `thinking` overrides
 * the level for this call only and must be one the chosen option allows.
 */
export function roleRef(
	roles: ModelRoles,
	role: RoleName,
	opts?: { fallback?: boolean | number; thinking?: ThinkingLevel },
): string {
	const entry = entryOf(roles, role);
	let option: RoleOption = entry;
	const want = opts?.fallback;
	if (want !== undefined && want !== false) {
		const n = want === true ? 1 : want;
		const found = Number.isInteger(n) && n >= 1 ? entry.alternatives[n - 1] : undefined;
		if (found === undefined) throw new Error(`${role}: no fallback${want === true ? "" : ` ${n}`}`);
		option = found;
	}
	const thinking = opts?.thinking;
	if (thinking !== undefined && !option.levels.includes(thinking)) {
		throw new Error(`${role}: thinking ${thinking} is not allowed for ${option.model}; allowed: ${option.levels.join(", ")}`);
	}
	return `${option.model}:${thinking ?? option.thinking}`;
}

/** Every option of the role in order at its default level: the default first, then each alternative. */
export function roleChain(roles: ModelRoles, role: RoleName): string[] {
	const entry = entryOf(roles, role);
	return [entry, ...entry.alternatives].map((option) => `${option.model}:${option.thinking}`);
}

/** True when `name` is a role this file defines: own properties only, so inherited
 *  Object.prototype names ("constructor", "toString") never count as roles. */
export function hasRole(roles: ModelRoles, name: string): boolean {
	return Object.hasOwn(roles.roles, name);
}

/** The role's options in order: the default first, then each alternative. */
export function roleOptions(roles: ModelRoles, role: RoleName): RoleOption[] {
	const entry = entryOf(roles, role);
	return [entry, ...entry.alternatives];
}

/** Every role whose default or any alternative names this exact model id. */
export function rolesForModel(roles: ModelRoles, model: string): string[] {
	return roleNames(roles).filter((role) => roleOptions(roles, role).some((option) => option.model === model));
}

/** Every model a spawn may legally use: each id of every role's options, once each. */
export function allowedModels(roles: ModelRoles): string[] {
	const seen = new Set<string>();
	const models: string[] = [];
	for (const role of roleNames(roles)) {
		const entry = roles.roles[role];
		for (const { model } of [entry, ...entry.alternatives]) {
			if (!seen.has(model)) {
				seen.add(model);
				models.push(model);
			}
		}
	}
	return models;
}

/** Every level any role allows for this exact model id, in THINKING_LEVELS order; empty when the id is unknown. */
export function allowedLevels(roles: ModelRoles, model: string): ThinkingLevel[] {
	const found = new Set<ThinkingLevel>();
	for (const role of roleNames(roles)) {
		const entry = roles.roles[role];
		for (const option of [entry, ...entry.alternatives]) {
			if (option.model === model) {
				for (const level of option.levels) found.add(level);
			}
		}
	}
	return THINKING_LEVELS.filter((level) => found.has(level));
}

/** Everything a choosing agent needs, per role, in roleNames order. */
export function describeRoles(roles: ModelRoles): RoleDescription[] {
	return roleNames(roles).map((role) => {
		const { model, thinking, levels, alternatives, description, systemPrompt } = roles.roles[role];
		return { role, description, model, thinking, levels, alternatives, ...(systemPrompt !== undefined ? { systemPrompt } : {}) };
	});
}
