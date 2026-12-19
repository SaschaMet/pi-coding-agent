import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWithinRoot, resolvePathWithRealAncestor } from "./extension-helpers.ts";
import { within } from "./protected-config.ts";
import { trustStorePaths } from "./trust-store.ts";
import {
	agentWritableRoots,
	errorMessage,
	isPlainObject,
	parseDelegationEntry,
	readHumanOwnedFile,
	stringList,
	type DelegationEntry,
} from "./delegations.ts";

// The human-owned agent policy file: one file that says what agents may do on
// their own, per project checkout — run named commands outside the sandbox, and
// edit protected config inside named paths. Nothing here grants anything; this
// module only answers "is there a well-formed, human-owned policy, and what
// does it say". Fail closed: a missing file, a bad file, or any error turns
// commands and editPaths off together.

const TOP_KEYS = new Set(["version", "defaults", "projects", "note"]);
// The one key a defaults block may still hold: it is accepted and ignored, so
// a file written before the mandate was removed keeps loading. Any other
// unknown key fails the file closed.
const DEFAULTS_KEYS = new Set(["mandate"]);
const PROJECT_KEYS = new Set(["github", "allow", "subagents", "reachable", "commands", "editPaths", "overlays", "note"]);
const COMMAND_KEYS = new Set(["exact", "prefixes", "expires"]);
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}T/;

// The placeholder expiry for a standing editPaths entry: the entry is built by
// the delegation parser, which needs an ISO string, and its real expiry is
// overwritten to Infinity right after (policy editPaths never expire).
const STANDING_EXPIRES = "9999-12-31T23:59:59Z";

export interface AgentPolicyCommands {
	exact: readonly string[];
	prefixes: readonly string[];
	/** The file's ISO-8601 string, passed through to the delegation entry parse. */
	expires: string;
}

export interface AgentPolicyProject {
	subagents: boolean;
	/** The human marks this checkout reachable from sessions in other projects: worktrees under its `.worktrees/` and pi panes inside them. */
	reachable?: boolean;
	commands?: AgentPolicyCommands;
	editPaths?: readonly string[];
	/** Real overlay folders the human linked for this project; a dropped entry is absent. */
	overlays?: readonly string[];
	note?: string;
}

export interface AgentPolicy {
	version: 1;
	note?: string;
	/** Keyed by the project's real path; a key whose folder is gone is dropped. */
	projects: Record<string, AgentPolicyProject>;
}

export type AgentPolicyLoadResult =
	| { ok: true; policy: AgentPolicy; sha256: string; problems: string[] }
	| { ok: false; reason: string };

/** Reads env PI_AGENT_POLICY per call, like the delegation dir. */
export function agentPolicyFile(): string {
	return process.env.PI_AGENT_POLICY?.trim() || path.join(os.homedir(), ".config", "pi", "agent-policy.json");
}

function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

// `~` expands against the given home, not the machine's: the caller decides
// which home the file's shorthand resolves to, and a test can pin a temp one.
function expandTilde(rawPath: string, home: string): string {
	if (rawPath === "~") return home;
	if (rawPath.startsWith("~/")) return path.join(home, rawPath.slice(2));
	return rawPath;
}

// A project key must be a real folder strictly inside the home, never a trust
// store and never a folder that holds one: a root touching a store would hand
// the agent its leash. A key whose folder no longer exists is dropped with a
// reported problem, not a whole-file failure: cleanup removes worktrees, and
// bricking the file over a deleted folder would take the reason and the grants
// at once.
function parseProjectKey(
	rawKey: string,
	home: string,
	seen: Map<string, string>,
): { real: string } | { dropped: string; real: string } | { error: string } {
	const expanded = expandTilde(rawKey, home);
	if (!path.isAbsolute(expanded)) {
		return { error: `project key ${rawKey} must be an absolute path (~/... allowed)` };
	}
	const realHome = resolvePathWithRealAncestor(home);
	const real = resolvePathWithRealAncestor(expanded);
	if (real === realHome || !isWithinRoot(real, realHome)) {
		return { error: `project key ${rawKey} is not a folder inside the home` };
	}
	const stores = [...trustStorePaths(realHome), path.join(realHome, "Library")];
	for (const store of stores) {
		if (real === store || isWithinRoot(real, store)) {
			return { error: `project key ${rawKey} is or lies inside the trust store ${store}` };
		}
		if (isWithinRoot(store, real)) {
			return { error: `project key ${rawKey} contains the trust store ${store}` };
		}
	}
	if (!fs.existsSync(real)) {
		return { dropped: `project key ${rawKey} does not exist; dropped`, real };
	}
	const owner = seen.get(real);
	if (owner !== undefined) {
		return { error: `duplicate project key: "${owner}" and "${rawKey}" resolve to the same path` };
	}
	seen.set(real, rawKey);
	return { real };
}

// An overlay folder grants nothing on its own — no command, no edit path — so
// a folder the session could forge is dropped with a reported problem instead
// of failing the file: the human's other grants stay usable.
// Containment is the case-insensitive `within`, because a macOS disk treats two
// spellings of a folder as the same folder.
//
// Exported for the overlay view: the policy loader's rules decide which entries
// are active, so the overlay view and the audit gate cannot disagree.
export function parseOverlays(
	raw: unknown,
	key: string,
	home: string,
	agentDir: string,
	realCwd: string,
	writableRoots: readonly string[],
): { values: string[]; problems: string[] } | { error: string } {
	if (!Array.isArray(raw)) return { error: "overlays must be a list of paths" };
	const realAgentDir = resolvePathWithRealAncestor(agentDir);
	const realSessionCwd = resolvePathWithRealAncestor(realCwd);
	const writable = writableRoots.map((root) => resolvePathWithRealAncestor(root));
	// The trust stores live under the HOME, the same list parseProjectKey
	// checks: the agent dir's folders are not stores, and checking them would
	// never fire.
	const realHome = resolvePathWithRealAncestor(home);
	const stores = [...trustStorePaths(realHome), path.join(realHome, "Library")];
	const values: string[] = [];
	const problems: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") return { error: "overlays entries must be strings" };
		const expanded = expandTilde(item, home);
		if (!path.isAbsolute(expanded)) {
			return { error: `overlays entries must be absolute paths (~/... allowed), got ${JSON.stringify(item)}` };
		}
		const real = resolvePathWithRealAncestor(expanded);
		if (!fs.existsSync(real) || !fs.statSync(real).isDirectory()) {
			problems.push(`project ${key}: overlay ${item} does not exist; dropped`);
			continue;
		}
		const drop = (reason: string): void => {
			problems.push(`project ${key}: overlay ${item} ${reason}; dropped`);
		};
		if (within(real, realSessionCwd)) drop("lies inside the session cwd");
		else if (writable.some((root) => within(real, root))) drop("lies inside a folder the session can write");
		else if (within(real, realAgentDir)) drop("lies inside the agent dir");
		else if (stores.some((store) => within(real, store))) drop("lies inside a trust store");
		else values.push(real);
	}
	return { values, problems };
}

function parseProject(
	raw: unknown,
	key: string,
	home: string,
	agentDir: string,
	realCwd: string,
	writableRoots: readonly string[],
): { project: AgentPolicyProject; problems: string[] } | { error: string } {
	if (!isPlainObject(raw)) return { error: `project ${key} must be a JSON object` };
	for (const field of Object.keys(raw)) {
		if (!PROJECT_KEYS.has(field)) return { error: `"${field}" is not an allowed field` };
	}
	// The mandate's keys are accepted and ignored: a file written before the
	// mandate was removed still loads, so commands and editPaths stay on.
	const problems: string[] = [];
	if (raw.github !== undefined) problems.push(`project ${key}: "github" is ignored: the mandate mode was removed`);
	if (raw.allow !== undefined) problems.push(`project ${key}: "allow" is ignored: the mandate mode was removed`);
	if (raw.subagents !== undefined && typeof raw.subagents !== "boolean") {
		return { error: "subagents must be a boolean" };
	}
	if (raw.reachable !== undefined && typeof raw.reachable !== "boolean") {
		return { error: "reachable must be a boolean" };
	}

	let commands: AgentPolicyCommands | undefined;
	if (raw.commands !== undefined) {
		if (!isPlainObject(raw.commands)) return { error: "commands must be an object with exact, prefixes and expires" };
		for (const field of Object.keys(raw.commands)) {
			if (!COMMAND_KEYS.has(field)) return { error: `"${field}" is not an allowed field` };
		}
		const expires = raw.commands.expires;
		if (typeof expires !== "string" || !ISO_PREFIX.test(expires) || !Number.isFinite(Date.parse(expires))) {
			return { error: "commands.expires must be an ISO-8601 date string (e.g. 2026-12-31T23:59:59Z)" };
		}
		const exact = stringList(raw.commands.exact, "commands.exact");
		if ("error" in exact) return exact;
		const prefixes = stringList(raw.commands.prefixes, "commands.prefixes");
		if ("error" in prefixes) return prefixes;
		// The delegation parser's "at least one list" rule counts cwdRoots,
		// which is never empty here, so this check stays on the policy side.
		if (exact.values.length === 0 && prefixes.values.length === 0) {
			return { error: "commands must have at least one non-empty list (exact or prefixes)" };
		}
		commands = { exact: exact.values, prefixes: prefixes.values, expires };
	}

	let editPaths: string[] | undefined;
	if (raw.editPaths !== undefined) {
		if (!Array.isArray(raw.editPaths)) return { error: "editPaths must be a list of paths" };
		const realAgentDir = resolvePathWithRealAncestor(agentDir);
		editPaths = [];
		for (const item of raw.editPaths) {
			if (typeof item !== "string") return { error: "editPaths entries must be strings" };
			const expanded = expandTilde(item, home);
			if (!path.isAbsolute(expanded)) {
				return { error: `editPaths entries must be absolute paths (~/... allowed), got ${JSON.stringify(item)}` };
			}
			const real = resolvePathWithRealAncestor(expanded);
			// The agent dir is never coverable, so a path reaching it invalidates
			// the file before the containment rule gets a say.
			if (isWithinRoot(realAgentDir, real) || isWithinRoot(real, realAgentDir)) {
				return { error: `project ${key}: editPaths reach the agent dir` };
			}
			if (!isWithinRoot(real, key)) {
				return { error: `editPath ${item} must lie inside its project key` };
			}
			editPaths.push(real);
		}
	}

	let overlays: string[] = [];
	const overlayProblems: string[] = [];
	if (raw.overlays !== undefined) {
		const parsed = parseOverlays(raw.overlays, key, home, agentDir, realCwd, writableRoots);
		if ("error" in parsed) return parsed;
		overlays = parsed.values;
		overlayProblems.push(...parsed.problems);
	}

	if (raw.note !== undefined && (typeof raw.note !== "string" || raw.note.length > 200)) {
		return { error: "note must be a string of at most 200 characters" };
	}
	return {
		problems: [...problems, ...overlayProblems],
		project: {
			subagents: raw.subagents ?? false,
			reachable: raw.reachable,
			commands,
			editPaths,
			overlays,
			note: raw.note,
		},
	};
}

// A dropped key still gets its project validated: the drop only narrows, and a
// stale key must not carry a hidden error that explodes the moment the folder
// returns.
function droppedProjectProblems(
	rawProject: unknown,
	rawKey: string,
	real: string,
	home: string,
	agentDir: string,
	realCwd: string,
	writableRoots: readonly string[],
): { problems: string[] } {
	const project = parseProject(rawProject, real, home, agentDir, realCwd, writableRoots);
	if ("error" in project) return { problems: [`project ${rawKey}: ${project.error}`] };
	return { problems: project.problems };
}

/**
 * The session context the overlay drop rules need. Both default to the process
 * cwd and the machine's real writable roots, so a caller that only cares about
 * the file's shape keeps working; the write path must pass the session's own
 * values, or a re-validation would bless a write the loader then drops.
 */
export interface AgentPolicySession {
	realCwd: string;
	writableRoots: readonly string[];
}

/** Parse and validate the file format; the sha256 is of these exact bytes. */
export function parseAgentPolicy(
	text: string,
	opts: { home: string; agentDir: string; realCwd?: string; writableRoots?: readonly string[] },
): AgentPolicyLoadResult {
	try {
		return parseAgentPolicyChecked(text, opts);
	} catch (error) {
		// A parse that throws is a policy that is off, never a crash that skips
		// the checks.
		return { ok: false, reason: `policy error (${errorMessage(error)})` };
	}
}

function parseAgentPolicyChecked(
	text: string,
	opts: { home: string; agentDir: string; realCwd?: string; writableRoots?: readonly string[] },
): AgentPolicyLoadResult {
	const realCwd = opts.realCwd ?? process.cwd();
	const writableRoots = opts.writableRoots ?? agentWritableRoots();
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
		if (!TOP_KEYS.has(key)) return { ok: false, reason: `"${key}" is not an allowed field` };
	}
	if (raw.version !== 1) return { ok: false, reason: `version must be 1, got ${JSON.stringify(raw.version)}` };
	if (raw.projects === undefined) return { ok: false, reason: "projects is required" };
	if (!isPlainObject(raw.projects)) return { ok: false, reason: "projects must be a JSON object" };
	if (raw.note !== undefined && (typeof raw.note !== "string" || raw.note.length > 200)) {
		return { ok: false, reason: "note must be a string of at most 200 characters" };
	}

	// A file written before the mandate was removed still loads: the block is
	// accepted and has no effect, so commands and editPaths stay on. Any other
	// unknown key in the block still fails the file closed.
	const problems: string[] = [];
	if (raw.defaults !== undefined) {
		if (!isPlainObject(raw.defaults)) return { ok: false, reason: "defaults must be a JSON object" };
		for (const key of Object.keys(raw.defaults)) {
			if (!DEFAULTS_KEYS.has(key)) return { ok: false, reason: `"${key}" is not an allowed field` };
		}
		if (raw.defaults.mandate !== undefined) {
			problems.push('"defaults.mandate" is ignored: the mandate mode was removed');
		}
	}

	const projects: Record<string, AgentPolicyProject> = {};
	const seen = new Map<string, string>();
	for (const [rawKey, rawProject] of Object.entries(raw.projects)) {
		const key = parseProjectKey(rawKey, opts.home, seen);
		if ("error" in key) return { ok: false, reason: key.error };
		if ("dropped" in key) {
			// A missing folder cannot be a cwd, so the key grants nothing and the
			// rest of the file stays usable.
			problems.push(key.dropped);
			problems.push(...droppedProjectProblems(rawProject, rawKey, key.real, opts.home, opts.agentDir, realCwd, writableRoots).problems);
			continue;
		}
		const project = parseProject(rawProject, key.real, opts.home, opts.agentDir, realCwd, writableRoots);
		if ("error" in project) return { ok: false, reason: project.error };
		problems.push(...project.problems);
		projects[key.real] = project.project;
	}

	return { ok: true, policy: { version: 1, note: raw.note, projects }, sha256, problems };
}

/** The real paths of the projects that carry `reachable: true`. Pure: it takes a parsed
 *  policy; a registration maps a failed load to an empty list, so no file means nothing. */
export function reachableRoots(policy: AgentPolicy): string[] {
	return Object.entries(policy.projects)
		.filter(([, project]) => project.reachable === true)
		.map(([key]) => key);
}

// The read re-opens with O_NOFOLLOW and compares the open fd with the stat the
// gauntlet approved: a file swapped between the check and the read turns the
// policy off instead of feeding the parser the swapped bytes.
/**
 * Exported for the gated command's write path: it re-reads the file through the
 * same checked read the loader uses, so a swap between the gauntlet and the
 * rename cannot be written over.
 */
export function readCheckedFile(file: string, stat: fs.Stats): { ok: true; text: string } | { ok: false; reason: string } {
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
				reason: `the policy file changed while it was being read (size ${stat.size} -> ${opened.size})`,
			};
		}
		return { ok: true, text: fs.readFileSync(fd, "utf8") };
	} catch (error) {
		return { ok: false, reason: `cannot read the policy file (${errorMessage(error)})` };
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
 * call, nothing is cached, and any thrown error means the policy is off.
 */
export function loadAgentPolicy(
	file = agentPolicyFile(),
	opts: { home?: string; agentDir?: string; realCwd?: string; agentWritableRoots?: readonly string[] } = {},
): AgentPolicyLoadResult {
	try {
		// A missing file is the normal off state, not a tamper report.
		if (!fs.existsSync(file)) return { ok: false, reason: "no file" };
		// The lookups stay inside the try: a root list or a cwd that cannot be
		// read is an error like any other, and an error turns the policy off.
		const roots = opts.agentWritableRoots ?? agentWritableRoots();
		const realCwd = opts.realCwd ?? process.cwd();
		const home = opts.home ?? os.homedir();
		const agentDir = opts.agentDir ?? defaultAgentDir();
		let dirStat: fs.Stats;
		try {
			dirStat = fs.lstatSync(path.dirname(file));
		} catch (error) {
			return { ok: false, reason: `cannot stat the policy folder (${errorMessage(error)})` };
		}
		const checked = readHumanOwnedFile(file, { dirStat, roots, realCwd });
		if (!checked.ok) return checked;
		const text = readCheckedFile(file, checked.stat);
		if (!text.ok) return text;
		return parseAgentPolicy(text.text, { home, agentDir, realCwd, writableRoots: roots });
	} catch (error) {
		return { ok: false, reason: `policy error (${errorMessage(error)})` };
	}
}

/**
 * The one load the command route and the config write guard use: same file,
 * home, agent dir and session cwd everywhere. A missing file is the silent off
 * state; any other problem joins `problems` so the refusal can name it.
 */
export function policyForSession(ctx: { cwd: string; agentDir?: string }): {
	loaded: AgentPolicyLoadResult;
	entries: DelegationEntry[];
	problems: string[];
} {
	const file = agentPolicyFile();
	// The caller may pin the agent dir it judges "reaches the agent dir" with, so
	// the policy and the caller cannot disagree about which folder that is; left
	// out, the loader resolves it the same way it always has.
	const loaded = loadAgentPolicy(file, { realCwd: ctx.cwd, agentDir: ctx.agentDir });
	if (!loaded.ok) {
		return { loaded, entries: [], problems: loaded.reason === "no file" ? [] : [loaded.reason] };
	}
	const problems = [...loaded.problems];
	const built = policyEntries(loaded.policy, { now: Date.now(), sourceFile: file });
	problems.push(...built.problems);
	return { loaded, entries: built.entries, problems };
}

/**
 * Delegation entries built from the policy's commands and editPaths, so the
 * existing matchers decide unchanged. The id carries the project's real path,
 * which the delegation id rule forbids in a file id — the collision is
 * impossible by construction, so the parsed entry's id is replaced after the
 * delegation parse has judged the lists, paths and expiry.
 */
export function policyEntries(
	policy: AgentPolicy,
	opts: { now: number; sourceFile: string },
): { entries: DelegationEntry[]; problems: string[] } {
	const entries: DelegationEntry[] = [];
	const problems: string[] = [];
	for (const [key, project] of Object.entries(policy.projects)) {
		const id = `agent-policy:${key}`;
		// Both entries go through the delegation parser, so the trimmed lists, the
		// ISO expiry and the path resolution stay the delegation code's, not a
		// second copy of the rules.
		const build = (raw: {
			expires: string;
			exactCommands: readonly string[];
			commandPrefixes: readonly string[];
			editPaths: readonly string[];
		}) =>
			parseDelegationEntry(
				{ id: "agent-policy", cwdRoots: [key], subagents: project.subagents, ...raw },
				opts.sourceFile,
			);
		if (project.commands !== undefined) {
			const parsed = build({
				expires: project.commands.expires,
				exactCommands: project.commands.exact,
				commandPrefixes: project.commands.prefixes,
				editPaths: [],
			});
			if (!("entry" in parsed)) {
				// The parser cannot reject data the file parse already validated, so
				// this is defence in depth. The failure names the commands entry
				// only: no rule in it says anything about the project's editPaths,
				// which the next block judges on their own, so a bad commands entry
				// never drops a standing grant the human wrote.
				problems.push(`${id}: ${parsed.error}`);
			} else if (parsed.entry.expires > opts.now) {
				entries.push({ ...parsed.entry, id });
			} else {
				// Expiry is a hard stop, inclusive: commands valid only up to now
				// are gone, and the rest of the file stays valid.
				problems.push(`${id}: commands expired at ${new Date(parsed.entry.expires).toISOString()}`);
			}
		}
		if (project.editPaths !== undefined && project.editPaths.length > 0) {
			const parsed = build({
				// Standing: the placeholder expiry only satisfies the parser's ISO
				// rule; the entry's real expiry is overwritten below.
				expires: STANDING_EXPIRES,
				exactCommands: [],
				commandPrefixes: [],
				editPaths: project.editPaths,
			});
			if (!("entry" in parsed)) {
				problems.push(`${id}: ${parsed.error}`);
				continue;
			}
			entries.push({ ...parsed.entry, id, expires: Number.POSITIVE_INFINITY });
		}
	}
	return { entries, problems };
}