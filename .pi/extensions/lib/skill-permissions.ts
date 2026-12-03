import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { prefixCovers, SHELL_SYNTAX } from "./delegations.ts";
import { isWithinRoot, resolvePathWithRealAncestor } from "./extension-helpers.ts";
import { protectedPaths } from "./sandbox-bash.ts";

// Skill-declared permissions: a closed-schema file inside the audited skill folder
// that lists outside-sandbox commands. Parsing is all-or-nothing: one bad entry makes
// the whole file grant nothing (fail closed). Matching reuses the delegation prefix rule.

export const PERMISSIONS_FILE = "pi-permissions.json";
const MAX_FILE_BYTES = 16 * 1024;
const MAX_NOTE = 200;
const MAX_ENTRIES = 32;
const MAX_ENTRY = 300;
const MAX_ROOTS = 16;
const PLACEHOLDER = "{skillDir}";

const ALLOWED_KEYS = new Set(["version", "note", "outside"]);
const OUTSIDE_KEYS = new Set(["exact", "prefix", "cwdRoots"]);

// Wrappers and tools that turn any argument into arbitrary code, network egress,
// credential access, or file damage: never a skill's first word.
const DENIED_FIRST = new Set([
	"sudo", "su", "doas", "eval", "exec", "env", "xargs", "command", "builtin", "nohup", "time", "watch",
	"ssh", "scp", "rsync", "curl", "wget", "nc", "open", "osascript", "security", "launchctl", "crontab",
	"git", "rm", "mv", "cp", "chmod", "chown", "dd", "nice", "timeout", "caffeinate", "arch", "stdbuf", "script",
	"find", "make",
]);
// Interpreters run whatever they are given, so they are allowed only for a script in the skill folder.
const INTERPRETERS = new Set([
	"bash", "sh", "zsh", "fish", "dash", "node", "deno", "bun", "python", "python3", "ruby", "perl", "php",
	"npx", "npm", "pnpm", "yarn", "tsx", "ts-node", "ksh", "csh", "tcsh", "pwsh", "bunx", "uv", "uvx",
]);
// Versioned interpreter names (python3.12, node22) count as interpreters too.
const VERSIONED_INTERPRETER = /^(python|node|perl|ruby|php|bun|deno)[\d.]+$/;
const INTERPRETER_FLAGS = new Set(["--use-env-proxy", "--no-warnings", "--experimental-strip-types", "-I", "-u"]);
const MCP_TOOL = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/;
// One pinned model, provider/id with an optional thinking level; nothing the shell could expand.
const MODEL_ID = /^[a-z0-9][a-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*(:(off|minimal|low|medium|high|xhigh|max))?$/;
// After a pi prefix the rest is exactly one double-quoted prompt: no flag can follow.
// The prompt may not start with "-" (pi would read an option) and may hold no "@" at all
// (pi includes an @path argument's file in the prompt, unsandboxed). Fail closed.
const PI_REMAINDER = /^\s+"(?!-)[^"$\\`\n\r@]*"$/;
// After a script prefix: no variable, glob, brace or tilde expansion; quotes stay allowed
// because with $, backtick and backslash banned nothing inside them expands.
const SCRIPT_ARG_EXPANSION = /[$`*?[\]{}~]/;

export type OutsideEntry = { exact?: string; prefix?: string; cwdRoots: string[] };
export type SkillPermissions = { version: 1; note?: string; outside: OutsideEntry[] };
export type ParseResult = { ok: true; permissions: SkillPermissions; sha256: string } | { ok: false; reason: string };

/** One declared entry with `{skillDir}` replaced by each accepted spelling of the folder. */
export type ExpandedEntry = { kind: "exact" | "prefix"; variants: string[]; pi: boolean; cwdRoots: string[] };

// The caller's home, not os.homedir(): tests and the approval dialog judge one fixed home.
function expandHome(raw: string, home: string): string {
	if (raw === "~") return home;
	return raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function storePathReason(value: string, home: string): string | undefined {
	const stores = [path.join(home, ".config", "pi"), path.join(home, ".config", "nono"), path.join(home, ".pi", "agent", "skill-audit")];
	if (/(^|\/)\.pi\/skill-audit(\/|$)/.test(value)) return "names a skill-audit trust folder";
	for (const store of stores) {
		if (value.includes(store)) return `names the protected store ${store}`;
	}
	if (/\.config\/(pi|nono)(\/|\s|$)/.test(value)) return "names a protected config store";
	return undefined;
}

function scriptTokenReason(token: string): string | undefined {
	if (!token.startsWith(`${PLACEHOLDER}/`)) return "must be a script inside {skillDir}";
	const rel = token.slice(PLACEHOLDER.length + 1);
	if (rel === "" || rel.split("/").some((part) => part === "" || part === "." || part === "..")) {
		return "must name a file inside {skillDir} without . or .. segments";
	}
	return undefined;
}

// The helper runs outside the sandbox. With project extensions off (they would load
// unsandboxed from the cwd) the guards are off too, so it may hold MCP tools only:
// a read tool would reach every file on disk.
function piReason(tokens: string[], isPrefix: boolean, cwdRoots: string[]): string | undefined {
	if (!isPrefix) return "a pi entry must be a prefix";
	if (cwdRoots.length === 0) return "a pi entry must name cwdRoots";
	let print = false;
	let noSession = false;
	let noExtensions = false;
	let mcpExtension = false;
	let noSkills = false;
	let model: string | undefined;
	let tools: string | undefined;
	for (let i = 1; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "-p" || token === "--print") print = true;
		else if (token === "--no-session") noSession = true;
		else if (token === "--no-extensions" || token === "-ne") noExtensions = true;
		else if (token === "--no-skills" || token === "-ns") noSkills = true;
		else if ((token === "-e" || token === "--extension") && tokens[i + 1] === "builtin:mcp" && !mcpExtension) {
			mcpExtension = true;
			i++;
		} else if (token === "--model" && model === undefined && i + 1 < tokens.length && MODEL_ID.test(tokens[i + 1])) {
			model = tokens[++i];
		} else if (token === "--tools" && tools === undefined && i + 1 < tokens.length) {
			tools = tokens[++i];
		} else {
			return `pi entries allow only -p/--print, --no-session, --no-extensions, -e builtin:mcp, --no-skills, one --model <provider/id[:level]> and one --tools list (found ${token})`;
		}
	}
	if (!print) return "a pi entry needs -p or --print";
	if (!noSession) return "a pi entry needs --no-session";
	if (!noExtensions) return "a pi entry needs --no-extensions (project extensions would load outside the sandbox)";
	if (!mcpExtension) return "a pi entry needs -e builtin:mcp";
	if (!noSkills) return "a pi entry needs --no-skills";
	if (tools === undefined) return "a pi entry needs --tools <list>";
	for (const name of tools.split(",")) {
		if (!MCP_TOOL.test(name)) return `pi --tools allows only exact mcp__<server>__<tool> names (found ${name || "an empty name"})`;
	}
	return undefined;
}

function commandReason(command: string, isPrefix: boolean, cwdRoots: string[], home: string): string | undefined {
	if (command.length > MAX_ENTRY) return `longer than ${MAX_ENTRY} characters`;
	if (SHELL_SYNTAX.test(command)) return "contains shell control or expansion syntax";
	const withoutPlaceholder = command.split(PLACEHOLDER).join("");
	if (/["'~${}]/.test(withoutPlaceholder)) return "contains a quote, ~, $ or a brace other than {skillDir}";
	const store = storePathReason(command, home);
	if (store) return store;
	const tokens = command.split(/\s+/);
	for (const token of tokens) {
		if (token.includes(PLACEHOLDER)) {
			const reason = scriptTokenReason(token);
			if (reason) return `${token} ${reason}`;
		}
	}
	const first = path.basename(tokens[0]);
	if (DENIED_FIRST.has(first)) return `the first word ${first} is never allowed`;
	if (first === "pi") return piReason(tokens, isPrefix, cwdRoots);
	const interpreter = INTERPRETERS.has(first) || VERSIONED_INTERPRETER.test(first);
	// A prefix covers any arguments after it, so it may only start a script the skill
	// ships (the tree hash pins its bytes); every other command must be exact.
	if (isPrefix && !interpreter && !tokens[0].startsWith(`${PLACEHOLDER}/`)) {
		return "a prefix must run a script inside {skillDir} (directly or through an interpreter) or be a pi helper; use exact for anything else";
	}
	if (interpreter) {
		let i = 1;
		while (i < tokens.length && tokens[i].startsWith("-")) {
			if (!INTERPRETER_FLAGS.has(tokens[i])) return `the interpreter flag ${tokens[i]} is not allowed`;
			i++;
		}
		if (i >= tokens.length) return `the interpreter ${first} must run a script inside {skillDir}`;
		const reason = scriptTokenReason(tokens[i]);
		if (reason) return `the interpreter ${first} ${reason}`;
	}
	return undefined;
}

function cwdRootReason(raw: string, home: string): string | undefined {
	const expanded = expandHome(raw, home);
	if (!path.isAbsolute(expanded)) return `${raw} must be an absolute or ~/ path`;
	const root = path.resolve(expanded);
	if (isWithinRoot(home, root)) return `${raw} is $HOME or a parent of it`;
	for (const guarded of protectedPaths(home)) {
		if (isWithinRoot(root, guarded) || isWithinRoot(guarded, root)) return `${raw} is or holds the protected path ${guarded}`;
	}
	const store = storePathReason(`${root}/`, home);
	if (store) return `${raw} ${store}`;
	return undefined;
}

function stringList(raw: unknown, field: string): { values: string[] } | { error: string } {
	if (raw === undefined) return { values: [] };
	if (!Array.isArray(raw)) return { error: `${field} must be a list of strings` };
	if (raw.length > MAX_ROOTS) return { error: `${field} holds more than ${MAX_ROOTS} entries` };
	const values: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string" || item.trim() === "") return { error: `${field} must be a list of non-empty strings` };
		values.push(item.trim());
	}
	return { values };
}

/** Parses the file text; any problem returns ok:false and grants nothing. */
export function parsePermissionsText(text: string, home: string): ParseResult {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { ok: false, reason: `invalid JSON (${(error as Error).message})` };
	}
	if (!isPlainObject(raw)) return { ok: false, reason: "the file must hold one JSON object" };
	for (const key of Object.keys(raw)) {
		if (!ALLOWED_KEYS.has(key)) return { ok: false, reason: `unknown key ${key}` };
	}
	if (raw.version !== 1) return { ok: false, reason: "version must be 1" };
	let note: string | undefined;
	if (raw.note !== undefined) {
		if (typeof raw.note !== "string" || raw.note.length > MAX_NOTE) return { ok: false, reason: `note must be a string of at most ${MAX_NOTE} characters` };
		note = raw.note;
	}
	if (!Array.isArray(raw.outside) || raw.outside.length === 0) return { ok: false, reason: "outside must be a non-empty list" };
	if (raw.outside.length > MAX_ENTRIES) return { ok: false, reason: `outside holds more than ${MAX_ENTRIES} entries` };
	const outside: OutsideEntry[] = [];
	for (const [index, item] of raw.outside.entries()) {
		const where = `outside[${index}]`;
		if (!isPlainObject(item)) return { ok: false, reason: `${where} must be an object` };
		for (const key of Object.keys(item)) {
			if (!OUTSIDE_KEYS.has(key)) return { ok: false, reason: `${where}: unknown key ${key}` };
		}
		const hasExact = item.exact !== undefined;
		const hasPrefix = item.prefix !== undefined;
		if (hasExact === hasPrefix) return { ok: false, reason: `${where} needs exactly one of exact or prefix` };
		const value = hasExact ? item.exact : item.prefix;
		if (typeof value !== "string" || value.trim() === "") return { ok: false, reason: `${where}: the command must be a non-empty string` };
		const command = value.trim();
		const roots = stringList(item.cwdRoots, `${where}.cwdRoots`);
		if ("error" in roots) return { ok: false, reason: roots.error };
		for (const root of roots.values) {
			const reason = cwdRootReason(root, home);
			if (reason) return { ok: false, reason: `${where}.cwdRoots: ${reason}` };
		}
		const reason = commandReason(command, hasPrefix, roots.values, home);
		if (reason) return { ok: false, reason: `${where}: ${command}: ${reason}` };
		outside.push(hasExact ? { exact: command, cwdRoots: roots.values } : { prefix: command, cwdRoots: roots.values });
	}
	const permissions: SkillPermissions = { version: 1, ...(note !== undefined ? { note } : {}), outside };
	return { ok: true, permissions, sha256: fingerprint(permissions) };
}

/** Canonical JSON (fixed key order) so formatting never changes the approved fingerprint. */
export function fingerprint(permissions: SkillPermissions): string {
	const canonical = {
		version: permissions.version,
		note: permissions.note ?? null,
		outside: permissions.outside.map((entry) => ({
			kind: entry.exact !== undefined ? "exact" : "prefix",
			command: entry.exact ?? entry.prefix,
			cwdRoots: entry.cwdRoots,
		})),
	};
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Reads `<skillDir>/pi-permissions.json`; undefined when the skill has none. */
export function parsePermissionsFile(skillDir: string, home: string): ParseResult | undefined {
	const file = path.join(skillDir, PERMISSIONS_FILE);
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return { ok: false, reason: `${PERMISSIONS_FILE} cannot be read (${(error as Error).message})` };
	}
	if (stat.isSymbolicLink()) return { ok: false, reason: `${PERMISSIONS_FILE} is a symlink` };
	if (!stat.isFile()) return { ok: false, reason: `${PERMISSIONS_FILE} is not a regular file` };
	if (stat.size > MAX_FILE_BYTES) return { ok: false, reason: `${PERMISSIONS_FILE} is larger than ${MAX_FILE_BYTES} bytes` };
	try {
		return parsePermissionsText(fs.readFileSync(file, "utf8"), home);
	} catch (error) {
		return { ok: false, reason: `${PERMISSIONS_FILE} cannot be read (${(error as Error).message})` };
	}
}

// A folder spelling the shell would split or expand can never be matched safely.
const UNSAFE_DIR = /[\s"'$`\\*?[\]{}();&|<>~#!]/;

/**
 * `{skillDir}` is the skill folder's realpath only: a loaded spelling through a
 * symlink could be swapped for another folder after activation, while the tree hash
 * pins only the real folder. An unsafe realpath leaves those entries unmatched.
 */
export function expandForSkill(permissions: SkillPermissions, realSkillDirRaw: string, home: string): ExpandedEntry[] {
	// One Unicode form on both sides: macOS paths may arrive decomposed (Grüne Erde).
	const realSkillDir = realSkillDirRaw.normalize("NFC");
	const usable = path.isAbsolute(realSkillDir) && !UNSAFE_DIR.test(realSkillDir);
	return permissions.outside.map((entry) => {
		const command = (entry.exact ?? entry.prefix ?? "").normalize("NFC");
		const variants = command.includes(PLACEHOLDER)
			? usable ? [command.split(PLACEHOLDER).join(realSkillDir)] : []
			: [command];
		return {
			kind: entry.exact !== undefined ? "exact" : "prefix",
			variants,
			pi: path.basename(command.split(/\s+/)[0]) === "pi",
			cwdRoots: entry.cwdRoots.map((root) => resolvePathWithRealAncestor(expandHome(root, home)).normalize("NFC")),
		};
	});
}

function entryCovers(entry: ExpandedEntry, command: string): boolean {
	return entry.variants.some((variant) => {
		if (entry.kind === "exact") return command === variant;
		if (entry.pi) return command.startsWith(variant) && PI_REMAINDER.test(command.slice(variant.length)) && !SHELL_SYNTAX.test(command.slice(variant.length));
		return prefixCovers(command, variant) && !SCRIPT_ARG_EXPANSION.test(command.slice(variant.length));
	});
}

/** True when one entry covers the trimmed command and its cwd rule holds; never throws. */
export function matchSkillCommand(entries: readonly ExpandedEntry[], request: { command: string; realCwd: string }): boolean {
	try {
		const command = request.command.trim().normalize("NFC");
		const realCwd = request.realCwd.normalize("NFC");
		return entries.some(
			(entry) =>
				entryCovers(entry, command) &&
				(entry.cwdRoots.length === 0 || entry.cwdRoots.some((root) => isWithinRoot(realCwd, root))),
		);
	} catch {
		return false;
	}
}

// Active grants per session. Keyed by the session's SessionManager object: an
// in-process subagent has its own manager, so it never sees the lead's grants. The
// map sits on globalThis under Symbol.for so run-outside-sandbox (another extension
// module) reads the same one, like the audit-turn exemption.
export type ActiveGrant = {
	name: string;
	sha256: string;
	entries: ExpandedEntry[];
	/** Re-verifies tree hash and fingerprint before every use; false drops the grant. */
	recheck: () => boolean;
};
const REGISTRY = Symbol.for("pi.skill-permissions.registry");

function registry(): WeakMap<object, Map<string, ActiveGrant>> {
	const holder = globalThis as unknown as Record<symbol, WeakMap<object, Map<string, ActiveGrant>> | undefined>;
	holder[REGISTRY] ??= new WeakMap();
	return holder[REGISTRY]!;
}

export function activateGrant(session: object, grant: ActiveGrant): void {
	const map = registry().get(session) ?? new Map<string, ActiveGrant>();
	map.set(grant.name, grant);
	registry().set(session, map);
}

export function activeGrant(session: object, name: string): ActiveGrant | undefined {
	return registry().get(session)?.get(name);
}

export function clearGrants(session: object): void {
	registry().delete(session);
}

/** The name of the active skill whose grant covers the command, or undefined. Never throws. */
export function matchActiveSkillGrant(session: unknown, request: { command: string; realCwd: string }): string | undefined {
	try {
		if (typeof session !== "object" || session === null) return undefined;
		const map = registry().get(session);
		if (map === undefined) return undefined;
		for (const grant of [...map.values()]) {
			if (!matchSkillCommand(grant.entries, request)) continue;
			if (!grant.recheck()) {
				map.delete(grant.name);
				continue;
			}
			return grant.name;
		}
		return undefined;
	} catch {
		return undefined;
	}
}
