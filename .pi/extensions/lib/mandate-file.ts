import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWithinRoot, resolvePathWithRealAncestor } from "./extension-helpers.ts";
import { agentWritableRoots, readHumanOwnedFile } from "./delegations.ts";

// The orchestrator's mandate file: a strict loader that proves the file is the
// human's (the same gauntlet a delegation file passes) and parses it. Nothing
// here grants anything — later steps decide on the parsed content; this module
// only answers "is there a well-formed, human-owned mandate, and what does it
// say". Fail closed: a missing file, a bad file, or any error means no mandate.

/** A hard class always asks the human; no file content can lift it. */
export const HARD_CLASSES = [
	"opaque",
	"trust-store",
	"agent-launch",
	"privilege",
	"unrecoverable",
	"default-push",
	"sync-delete",
	"upload",
	"security-pr-merge",
] as const;

/** A soft class is denied by default unless a repo entry allows it. */
export const SOFT_CLASSES = ["delete", "merged-cleanup", "pr-merge"] as const;

const KEYS = new Set(["version", "enabled", "roots", "deny", "repos", "limits", "securityLabels", "securityPaths", "note"]);
const REPO_KEYS = new Set(["path", "github", "allow", "note"]);
const GITHUB_PATTERN = /^[^/\s]+\/[^/\s]+$/;

export interface MandateRepo {
	path: string;
	github: string;
	allow: readonly string[];
	note?: string;
}

export interface Mandate {
	version: 1;
	enabled: boolean;
	roots: readonly string[];
	deny: readonly string[];
	repos: readonly MandateRepo[];
	limits: { perHour: number; perSession: number };
	securityLabels: readonly string[];
	securityPaths: readonly string[];
	note?: string;
}

export interface MandateParseOptions {
	/** The home `~` entries and the store checks resolve against. */
	home: string;
}

export interface MandateLoadOptions {
	/** The home `~` entries and the store checks resolve against. */
	home?: string;
	/**
	 * The roots a session (or anything it spawns) can already write: a mandate
	 * file under one of them would let the agent widen its own authority. Read
	 * per call, never cached.
	 */
	agentWritableRoots?: readonly string[];
	/** The session cwd the location rule judges; the folder the call runs in. */
	realCwd?: string;
}

/**
 * The trust-store locations the roots rule and the classifier share: places an
 * agent must never point a root at, because reading or writing them means
 * probing or cutting its own leash. Pure on purpose — no fs, no env — so the
 * classifier can import it without side effects.
 */
export function trustStorePaths(home: string): string[] {
	return [
		path.join(home, ".config"),
		path.join(home, ".pi"),
		path.join(home, ".ssh"),
		path.join(home, ".gnupg"),
		path.join(home, ".aws"),
		path.join(home, ".local", "bin"),
		"/usr/local/bin",
		"/opt/homebrew/bin",
		path.join(home, ".zshenv"),
		path.join(home, ".zshrc"),
		path.join(home, ".zprofile"),
		path.join(home, ".zlogin"),
		path.join(home, ".bashrc"),
		path.join(home, ".bash_profile"),
		path.join(home, ".profile"),
		path.join(home, ".gitconfig"),
		path.join(home, "Library", "LaunchAgents"),
	];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Reads env PI_ORCHESTRATOR_MANDATE per call, like the delegation dir. */
export function mandateFile(): string {
	return process.env.PI_ORCHESTRATOR_MANDATE?.trim() || path.join(os.homedir(), ".config", "pi", "orchestrator-mandate.json");
}

/** Reads env PI_MANDATE_SNAPSHOT_DIR per call, like the mandate file's own override. */
export function snapshotFolder(): string {
	return process.env.PI_MANDATE_SNAPSHOT_DIR?.trim() || path.join(os.homedir(), ".config", "pi", "mandate-snapshots");
}

// `~` expands against the given home, not the machine's: the caller decides
// which home the file's shorthand resolves to, and a test can pin a temp one.
function expandTilde(rawPath: string, home: string): string {
	if (rawPath === "~") return home;
	if (rawPath.startsWith("~/")) return path.join(home, rawPath.slice(2));
	return rawPath;
}

function stringList(raw: unknown, field: string): { values: string[] } | { error: string } {
	if (!Array.isArray(raw)) return { error: `${field} must be a list of strings` };
	for (const item of raw) {
		if (typeof item !== "string") return { error: `${field} must be a list of strings` };
	}
	return { values: raw as string[] };
}

// Soft class names only, wherever they appear: a hard class is always the
// human's call, and a file that tries to deny or allow one has misunderstood
// the format.
function softClassList(raw: unknown, field: string): { values: string[] } | { error: string } {
	const list = stringList(raw, field);
	if ("error" in list) return list;
	for (const name of list.values) {
		if (!(SOFT_CLASSES as readonly string[]).includes(name)) {
			return { error: `"${name}" is not a soft class name (${field} takes soft classes only)` };
		}
	}
	return list;
}

// A root must be a real folder strictly inside the home, never a trust store
// and never a folder that holds one: the fence lets a passed command write
// inside its root, so a root touching a store would hand the agent its leash.
function parseRoots(raw: unknown, home: string): { values: string[] } | { error: string } {
	if (raw === undefined) return { error: "roots is required" };
	if (!Array.isArray(raw) || raw.length === 0) return { error: "roots must be a non-empty list of paths" };
	const realHome = resolvePathWithRealAncestor(home);
	const stores = [...trustStorePaths(realHome), path.join(realHome, "Library")];
	const values: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") return { error: "roots entries must be strings" };
		const expanded = expandTilde(item, home);
		if (!path.isAbsolute(expanded)) return { error: `root ${item} must be an absolute path (~/... allowed)` };
		const root = resolvePathWithRealAncestor(expanded);
		if (root === realHome || !isWithinRoot(root, realHome)) {
			return { error: `root ${item} is not a folder inside the home` };
		}
		for (const store of stores) {
			if (root === store || isWithinRoot(root, store)) {
				return { error: `root ${item} is or lies inside the trust store ${store}` };
			}
			if (isWithinRoot(store, root)) {
				return { error: `root ${item} contains the trust store ${store}` };
			}
		}
		if (!fs.existsSync(root)) return { error: `root ${item} does not exist` };
		values.push(root);
	}
	return { values };
}

function parseRepos(raw: unknown, home: string): { values: MandateRepo[] } | { error: string } {
	if (raw === undefined) return { values: [] };
	if (!Array.isArray(raw)) return { error: "repos must be a list of repo entries" };
	const values: MandateRepo[] = [];
	for (const entry of raw) {
		if (!isPlainObject(entry)) return { error: "each repos entry must be a JSON object" };
		for (const key of Object.keys(entry)) {
			if (!REPO_KEYS.has(key)) return { error: `"${key}" is not an allowed field in a repos entry` };
		}
		if (typeof entry.path !== "string") return { error: "repos[].path must be a string" };
		const expanded = expandTilde(entry.path, home);
		if (!path.isAbsolute(expanded)) {
			return { error: `repos[].path must be an absolute path (~/... allowed), got ${JSON.stringify(entry.path)}` };
		}
		if (typeof entry.github !== "string" || !GITHUB_PATTERN.test(entry.github)) {
			return { error: `repos[].github must be "owner/repo", got ${JSON.stringify(entry.github)}` };
		}
		const allow = softClassList(entry.allow === undefined ? [] : entry.allow, "repos[].allow");
		if ("error" in allow) return { error: allow.error };
		if (entry.note !== undefined && (typeof entry.note !== "string" || entry.note.length > 200)) {
			return { error: "repos[].note must be a string of at most 200 characters" };
		}
		values.push({
			path: resolvePathWithRealAncestor(expanded),
			github: entry.github,
			allow: allow.values,
			note: entry.note,
		});
	}
	return { values };
}

// The rate limit is a safety net for the whole session, so a value that cannot
// bound anything (zero, negative, fractional, missing) makes the file invalid.
function parseLimits(raw: unknown): { values: { perHour: number; perSession: number } } | { error: string } {
	if (raw === undefined) return { values: { perHour: 30, perSession: 200 } };
	if (!isPlainObject(raw)) return { error: "limits must be an object with perHour and perSession" };
	for (const key of Object.keys(raw)) {
		if (key !== "perHour" && key !== "perSession") {
			return { error: `"${key}" is not an allowed field in limits` };
		}
	}
	const perHour = raw.perHour;
	const perSession = raw.perSession;
	if (typeof perHour !== "number" || !Number.isInteger(perHour) || perHour < 1) {
		return { error: `limits.perHour must be a positive integer, got ${JSON.stringify(perHour)}` };
	}
	if (typeof perSession !== "number" || !Number.isInteger(perSession) || perSession < 1) {
		return { error: `limits.perSession must be a positive integer, got ${JSON.stringify(perSession)}` };
	}
	return { values: { perHour, perSession } };
}

/** Parse and validate the file format; the sha256 is of these exact bytes. */
export function parseMandate(
	text: string,
	opts: MandateParseOptions,
): { ok: true; mandate: Mandate; sha256: string } | { ok: false; reason: string } {
	try {
		return parseMandateChecked(text, opts);
	} catch (error) {
		// A parse that throws is a mandate that is off, never a crash that skips
		// the checks.
		return { ok: false, reason: `mandate error (${errorMessage(error)})` };
	}
}

function parseMandateChecked(
	text: string,
	opts: MandateParseOptions,
): { ok: true; mandate: Mandate; sha256: string } | { ok: false, reason: string } {
	const sha256 = crypto.createHash("sha256").update(text).digest("hex");
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { ok: false, reason: `cannot parse JSON (${errorMessage(error)})` };
	}
	if (!isPlainObject(raw)) return { ok: false, reason: "must be a JSON object" };
	// A closed key set: an unknown field means the human and the code disagree
	// about the format, and a silent ignore would half-apply the file.
	for (const key of Object.keys(raw)) {
		if (!KEYS.has(key)) return { ok: false, reason: `"${key}" is not an allowed field` };
	}
	if (raw.version !== 1) return { ok: false, reason: `version must be 1, got ${JSON.stringify(raw.version)}` };
	const enabled = raw.enabled === undefined ? true : raw.enabled;
	if (typeof enabled !== "boolean") return { ok: false, reason: "enabled must be a boolean" };

	const roots = parseRoots(raw.roots, opts.home);
	if ("error" in roots) return { ok: false, reason: roots.error };
	const deny = softClassList(raw.deny === undefined ? [...SOFT_CLASSES] : raw.deny, "deny");
	if ("error" in deny) return { ok: false, reason: deny.error };
	const repos = parseRepos(raw.repos, opts.home);
	if ("error" in repos) return { ok: false, reason: repos.error };
	const limits = parseLimits(raw.limits);
	if ("error" in limits) return { ok: false, reason: limits.error };
	const securityLabels = stringList(raw.securityLabels === undefined ? ["security"] : raw.securityLabels, "securityLabels");
	if ("error" in securityLabels) return { ok: false, reason: securityLabels.error };
	const securityPaths = stringList(raw.securityPaths === undefined ? [] : raw.securityPaths, "securityPaths");
	if ("error" in securityPaths) return { ok: false, reason: securityPaths.error };
	for (const item of securityPaths.values) {
		if (!item.trim()) return { ok: false, reason: "securityPaths must not contain empty strings" };
	}
	if (raw.note !== undefined && (typeof raw.note !== "string" || raw.note.length > 200)) {
		return { ok: false, reason: "note must be a string of at most 200 characters" };
	}

	return {
		ok: true,
		mandate: {
			version: 1,
			enabled,
			roots: roots.values,
			deny: deny.values,
			repos: repos.values,
			limits: limits.values,
			securityLabels: securityLabels.values,
			securityPaths: securityPaths.values,
			note: raw.note,
		},
		sha256,
	};
}

// The read re-opens with O_NOFOLLOW and compares the open fd with the stat the
// gauntlet approved: a file swapped between the check and the read turns the
// mandate off instead of feeding the parser the swapped bytes.
function readCheckedFile(file: string, stat: fs.Stats): { ok: true; text: string } | { ok: false; reason: string } {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		const opened = fs.fstatSync(fd);
		if (
			opened.dev !== stat.dev ||
			opened.ino !== stat.ino ||
			opened.size !== stat.size ||
			opened.mtimeMs !== stat.mtimeMs
		) {
			return {
				ok: false,
				reason: `the mandate file changed while it was being read (size ${stat.size} -> ${opened.size})`,
			};
		}
		return { ok: true, text: fs.readFileSync(fd, "utf8") };
	} catch (error) {
		return { ok: false, reason: `cannot read the mandate file (${errorMessage(error)})` };
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// A failed close cannot un-read anything; the bytes are already judged.
			}
		}
	}
}

/**
 * The human-owned checks first, then the parse. Roots and cwd are read per
 * call, nothing is cached, and any thrown error means the mandate is off.
 */
export function loadMandate(
	file = mandateFile(),
	opts: MandateLoadOptions = {},
): { ok: true; mandate: Mandate; sha256: string } | { ok: false, reason: string } {
	const roots = opts.agentWritableRoots ?? agentWritableRoots();
	const realCwd = opts.realCwd ?? process.cwd();
	const home = opts.home ?? os.homedir();
	try {
		// A missing file is the normal no-mandate state, not a tamper report.
		if (!fs.existsSync(file)) return { ok: false, reason: "no file" };
		let dirStat: fs.Stats;
		try {
			dirStat = fs.lstatSync(path.dirname(file));
		} catch (error) {
			return { ok: false, reason: `cannot stat the mandate folder (${errorMessage(error)})` };
		}
		const checked = readHumanOwnedFile(file, { dirStat, roots, realCwd });
		if (!checked.ok) return checked;
		const text = readCheckedFile(file, checked.stat);
		if (!text.ok) return text;
		return parseMandate(text.text, { home });
	} catch (error) {
		return { ok: false, reason: `mandate error (${errorMessage(error)})` };
	}
}
