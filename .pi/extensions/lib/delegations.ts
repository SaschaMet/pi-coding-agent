import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHomePath, isWithinRoot, resolvePathWithRealAncestor, systemTempRoots } from "./extension-helpers.ts";
import { SUBAGENT_TAG } from "./subagent-tag.ts";
// Self-import on purpose: the internal calls below must resolve through the
// module namespace so a vi.spyOn on this namespace's agentWritableRoots (or
// delegationLoadContext) reaches them. A plain local call would bypass the spy,
// and the consumer suites spy exactly there to make their fixture folders
// count as human-owned.
import * as delegationsNamespace from "./delegations.ts";

// The human-owned delegation file: strict parse, per-file safety checks, and the
// command/cwd/edit-path matching shared by the outside-sandbox runner and the
// config write guard. Fail closed: anything wrong with a file means "no delegation".

export interface DelegationEntry {
	id: string;
	expires: number;
	note?: string;
	exactCommands: readonly string[];
	commandPrefixes: readonly string[];
	cwdRoots: readonly string[];
	editPaths: readonly string[];
	subagents: boolean;
	sourceFile: string;
}

export interface DelegationLoadContext {
	dir: string;
	agentDir: string;
	realCwd: string;
	agentWritableRoots: readonly string[];
	now: number;
}

const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}T/;
const ALLOWED_KEYS = ["id", "expires", "note", "subagents", "exactCommands", "commandPrefixes", "cwdRoots", "editPaths"] as const;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// Commands are stored trimmed: they are matched against the trimmed command, so a
// stray space in the file cannot silently widen or narrow what the entry covers.
// Exported because the agent policy file's command lists must be judged by the
// same rule as a delegation file's.
export function stringList(raw: unknown, field: string): { values: string[] } | { error: string } {
	if (raw === undefined) return { values: [] };
	if (!Array.isArray(raw)) return { error: `${field} must be a list of strings` };
	const values: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") return { error: `${field} must be a list of strings` };
		const trimmed = item.trim();
		if (!trimmed) return { error: `${field} must not contain empty strings` };
		values.push(trimmed);
	}
	return { values };
}

// Paths are stored resolved through ~ expansion and real ancestors, so every later
// containment check compares real paths and a symlinked path cannot pose as another.
function pathList(raw: unknown, field: string): { values: string[] } | { error: string } {
	if (raw === undefined) return { values: [] };
	if (!Array.isArray(raw)) return { error: `${field} must be a list of paths` };
	const values: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") return { error: `${field} must be a list of paths` };
		const expanded = expandHomePath(item);
		if (!expanded || !path.isAbsolute(expanded)) return { error: `${field} entries must be absolute paths (~/... allowed)` };
		values.push(resolvePathWithRealAncestor(expanded));
	}
	return { values };
}

/** Reads env PI_DELEGATIONS_DIR per call, like defaultPiLocalPath(). */
export function delegationsDir(): string {
	return process.env.PI_DELEGATIONS_DIR?.trim() || path.join(os.homedir(), ".config", "pi", "delegations");
}

/** Reads env PI_RUN_OUTSIDE_AUDIT per call, like defaultPiLocalPath(). */
export function auditFile(): string {
	return process.env.PI_RUN_OUTSIDE_AUDIT?.trim() || path.join(os.homedir(), ".config", "pi", "audit", "run-outside-sandbox.jsonl");
}

/** Everything a session (or anything it spawns) can already write: a delegation file there would let the agent widen its own permissions. */
export function agentWritableRoots(): string[] {
	return [...systemTempRoots(), path.join(os.homedir(), ".pi-sandbox")].map((root) => resolvePathWithRealAncestor(root));
}

/** Fills the roots and the clock the caller cannot know: real agent-writable roots and Date.now(). */
export function delegationLoadContext(
	input: { dir: string; agentDir: string; realCwd: string; now?: number },
): DelegationLoadContext {
	return {
		dir: input.dir,
		agentDir: input.agentDir,
		realCwd: input.realCwd,
		agentWritableRoots: delegationsNamespace.agentWritableRoots(),
		now: input.now ?? Date.now(),
	};
}

/** One JSON file = one entry. Anything wrong ignores the file (fail closed). */
export function parseDelegationEntry(
	raw: unknown,
	file: string,
): { entry: DelegationEntry } | { error: string } {
	if (!isPlainObject(raw)) return { error: "must be a JSON object" };
	for (const key of Object.keys(raw)) {
		if (!(ALLOWED_KEYS as readonly string[]).includes(key)) return { error: `"${key}" is not an allowed field` };
	}
	if (typeof raw.id !== "string" || !ID_PATTERN.test(raw.id)) {
		return { error: "id must be 1-64 characters of letters, digits, dots, underscores or dashes" };
	}
	if (typeof raw.expires !== "string" || !ISO_PREFIX.test(raw.expires) || !Number.isFinite(Date.parse(raw.expires))) {
		return { error: "expires must be an ISO-8601 date string (e.g. 2026-12-31T23:59:59Z)" };
	}
	if (raw.note !== undefined && (typeof raw.note !== "string" || raw.note.length > 200)) {
		return { error: "note must be a string of at most 200 characters" };
	}
	if (raw.subagents !== undefined && typeof raw.subagents !== "boolean") {
		return { error: "subagents must be a boolean" };
	}
	const exactCommands = stringList(raw.exactCommands, "exactCommands");
	if ("error" in exactCommands) return exactCommands;
	const commandPrefixes = stringList(raw.commandPrefixes, "commandPrefixes");
	if ("error" in commandPrefixes) return commandPrefixes;
	const cwdRoots = pathList(raw.cwdRoots, "cwdRoots");
	if ("error" in cwdRoots) return cwdRoots;
	const editPaths = pathList(raw.editPaths, "editPaths");
	if ("error" in editPaths) return editPaths;
	if (
		exactCommands.values.length + commandPrefixes.values.length +
		cwdRoots.values.length + editPaths.values.length === 0
	) {
		return { error: "at least one of exactCommands, commandPrefixes, cwdRoots, editPaths must be non-empty" };
	}
	return {
		entry: {
			id: raw.id,
			expires: Date.parse(raw.expires),
			note: raw.note,
			exactCommands: exactCommands.values,
			commandPrefixes: commandPrefixes.values,
			cwdRoots: cwdRoots.values,
			editPaths: editPaths.values,
			subagents: raw.subagents ?? false,
			sourceFile: file,
		},
	};
}

// Parsed entries per file, valid while the file's mtime and size stay the same: a
// human edit lands on the next call, and a changed path (env override) is a
// different key. Sharing the cache across sessions is safe because it reflects
// only file content — every permission, expiry, cwd and duplicate decision is
// re-checked per load (the grantCache precedent in extension-helpers.ts).
const parseCache = new Map<string, { mtimeMs: number; size: number; parsed: { entry: DelegationEntry } | { error: string } }>();

function parseCached(file: string, stat: fs.Stats): { entry: DelegationEntry } | { error: string } {
	const key = `${file}\0${stat.mtimeMs}\0${stat.size}`;
	const cached = parseCache.get(key);
	if (cached) return cached.parsed;
	let parsed: { entry: DelegationEntry } | { error: string };
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		parsed = { error: `cannot read or parse (${errorMessage(error)})` };
		parseCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
		return parsed;
	}
	parsed = parseDelegationEntry(raw, file);
	parseCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
	return parsed;
}

/**
 * The per-file gauntlet every human-owned file passes, reusable beyond the
 * delegation store: the folder must be a plain, non-group-writable directory;
 * the file a regular non-symlinked file owned by this uid with no group or
 * other write, sitting outside every root the session can write and outside
 * the session cwd. The reason is loadOne's problem text minus the leading
 * "<file>: " prefix; loadOne adds that itself.
 */
export function readHumanOwnedFile(
	file: string,
	opts: { dirStat: fs.Stats; roots: readonly string[]; realCwd: string },
): { ok: true; stat: fs.Stats } | { ok: false; reason: string } {
	// Whoever can write or swap the folder controls what gets read, so the
	// folder itself must be a plain, non-group-writable directory.
	if (!opts.dirStat.isDirectory() || opts.dirStat.isSymbolicLink()) {
		return { ok: false, reason: "delegation dir is a symlink or not a directory" };
	}
	if (opts.dirStat.mode & 0o022) {
		const dir = path.dirname(file);
		return { ok: false, reason: `delegation dir ${dir} is group/other writable; run chmod go-w ${dir}` };
	}

	let fileStat: fs.Stats;
	try {
		fileStat = fs.lstatSync(file);
	} catch (error) {
		return { ok: false, reason: `cannot stat (${errorMessage(error)})` };
	}
	if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
		return { ok: false, reason: "is a symlink or not a regular file" };
	}
	const uid = process.getuid?.();
	if (uid !== undefined && fileStat.uid !== uid) {
		return { ok: false, reason: `owned by uid ${fileStat.uid}, not ${uid}` };
	}
	if (fileStat.mode & 0o022) {
		return { ok: false, reason: `mode ${(fileStat.mode & 0o777).toString(8)}; run chmod 600 ${file}` };
	}

	// The file must sit where only the human can write: outside every root the
	// session can write and outside the session cwd. Real paths, so a symlinked
	// path cannot pose as another.
	const realFile = resolvePathWithRealAncestor(file);
	const writableRoot = opts.roots
		.map((root) => resolvePathWithRealAncestor(root))
		.find((root) => isWithinRoot(realFile, root));
	if (writableRoot !== undefined) {
		return { ok: false, reason: `sits under the agent-writable root ${writableRoot}` };
	}
	if (isWithinRoot(realFile, resolvePathWithRealAncestor(opts.realCwd))) {
		return { ok: false, reason: `sits under the session cwd ${opts.realCwd}` };
	}
	return { ok: true, stat: fileStat };
}

// The per-file gauntlet, then parse, expiry and the agent-dir rule. The
// gauntlet itself is shared (see readHumanOwnedFile); loadOne only adds the
// file prefix to every problem and the entry-specific checks below.
function loadOne(
	file: string,
	ctx: DelegationLoadContext,
	dirStat: fs.Stats,
	resolved: { roots: readonly string[]; agentDir: string },
): { entry: DelegationEntry } | { problem: string } {
	const checked = readHumanOwnedFile(file, { dirStat, roots: resolved.roots, realCwd: ctx.realCwd });
	if (!checked.ok) return { problem: `${file}: ${checked.reason}` };
	const fileStat = checked.stat;

	const parsed = parseCached(file, fileStat);
	if ("error" in parsed) return { problem: `${file}: ${parsed.error}` };
	const entry = parsed.entry;

	// Expiry is a hard stop, inclusive: an entry valid only up to now is gone.
	if (!(entry.expires > ctx.now)) {
		return { problem: `${file}: expired at ${new Date(entry.expires).toISOString()}` };
	}
	if (entry.editPaths.some((editPath) => isWithinRoot(resolved.agentDir, editPath) || isWithinRoot(editPath, resolved.agentDir))) {
		return { problem: `${file}: editPaths reach the agent dir` };
	}
	return { entry };
}

/** All valid, unexpired, safe entries; `problems` names every ignored file and why. */
export function loadDelegations(
	ctx: DelegationLoadContext,
): { entries: DelegationEntry[]; problems: string[] } {
	const entries: DelegationEntry[] = [];
	const problems: string[] = [];

	// A missing dir is simply no delegation, not an error: the common case on a
	// machine where no human ever wrote one.
	let dirStat: fs.Stats;
	try {
		dirStat = fs.lstatSync(ctx.dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries, problems };
		return { entries, problems: [`${ctx.dir}: cannot stat (${errorMessage(error)})`] };
	}
	let names: string[];
	try {
		names = fs.readdirSync(ctx.dir);
	} catch (error) {
		return { entries, problems: [`${ctx.dir}: cannot read (${errorMessage(error)})`] };
	}

	// Compare real paths: an unresolved root would let a symlinked path slip past
	// the very check that exists to catch it.
	const resolved = {
		roots: ctx.agentWritableRoots.map((root) => resolvePathWithRealAncestor(root)),
		agentDir: resolvePathWithRealAncestor(ctx.agentDir),
	};

	const loaded: { file: string; entry: DelegationEntry }[] = [];
	for (const name of names.filter((candidate) => candidate.endsWith(".json")).sort()) {
		const file = path.join(ctx.dir, name);
		const outcome = loadOne(file, ctx, dirStat, resolved);
		if ("problem" in outcome) problems.push(outcome.problem);
		else loaded.push({ file, entry: outcome.entry });
	}

	// Two files claiming one id mean the human lost track of the folder: both go,
	// so a stale twin can never keep a revoked entry alive.
	const byId = new Map<string, { file: string; entry: DelegationEntry }[]>();
	for (const item of loaded) {
		const group = byId.get(item.entry.id) ?? [];
		group.push(item);
		byId.set(item.entry.id, group);
	}
	for (const group of byId.values()) {
		if (group.length > 1) {
			for (const { file, entry } of group) problems.push(`${file}: duplicate id ${entry.id}`);
			continue;
		}
		entries.push(group[0].entry);
	}
	return { entries, problems };
}

// Shell control or expansion syntax: a prefix entry must never cover a command that
// carries any of it after the prefix, because the whole command runs as one shell program.
export const SHELL_SYNTAX = /[;&|`<>()\n\r\\]|\$\(|\$\{/;

/** The one prefix rule, shared with skill-declared permissions. */
export function prefixCovers(command: string, prefix: string): boolean {
	if (!command.startsWith(prefix)) return false;
	// A prefix ends at a token boundary: "git" covers "git status", never "github x".
	const next = command.charAt(prefix.length);
	if (next !== "" && !/\s/.test(next)) return false;
	// Chaining or expansion after the prefix would delegate arbitrary code.
	return !SHELL_SYNTAX.test(command.slice(prefix.length));
}

function commandMatches(command: string, entry: DelegationEntry): boolean {
	if (entry.exactCommands.includes(command)) return true;
	return entry.commandPrefixes.some((prefix) => prefixCovers(command, prefix));
}

/** First entry whose command, cwd, subagent and expiry rules all hold wins. */
export function matchDelegationForCommand(
	entries: readonly DelegationEntry[],
	request: { command: string; realCwd: string; subagent: boolean; now: number },
): DelegationEntry | undefined {
	const command = request.command.trim();
	return entries.find(
		(entry) =>
			commandMatches(command, entry) &&
			(entry.cwdRoots.length === 0 || entry.cwdRoots.some((root) => isWithinRoot(request.realCwd, root))) &&
			(!request.subagent || entry.subagents) &&
			entry.expires > request.now,
	);
}

/**
 * A caller counts as a subagent unless its session positively proves a human: a
 * prompt that cannot be read (or is not a string) fails closed, and the tag
 * pi-subagents writes into every child prompt decides the rest.
 */
export function isSubagentContext(ctx: { getSystemPrompt?: () => unknown }): boolean {
	let prompt: unknown;
	try {
		prompt = ctx.getSystemPrompt?.();
	} catch {
		return true;
	}
	if (typeof prompt !== "string") return true;
	return prompt.includes(SUBAGENT_TAG);
}

/**
 * Only exact file hits under one entry's edit paths are covered; the agent dir is
 * never coverable, a subagent caller is covered only by entries that say so, and
 * any load failure means "no delegation" (fail closed).
 */
export function coveredByDelegationEditPaths(
	hits: readonly { path: string; exact: boolean }[],
	ctx: { dir: string; agentDir: string; realCwd: string; subagent?: boolean; extraEntries?: () => readonly DelegationEntry[] },
): boolean {
	// No hits is no evidence of coverage; the guard asks only when hits exist.
	if (hits.length === 0) return false;
	if (hits.some((hit) => !hit.exact)) return false;
	const agentDir = resolvePathWithRealAncestor(ctx.agentDir);
	if (hits.some((hit) => isWithinRoot(hit.path, agentDir))) return false;
	const loaded = loadDelegations(
		delegationLoadContext({ dir: ctx.dir, agentDir: ctx.agentDir, realCwd: ctx.realCwd }),
	);
	// The extra entries (e.g. from the agent policy) are asked for only now: a
	// provider whose entries can never cover the hits is never consulted, and
	// its entries obey the same rules as the loaded ones.
	const extra = ctx.extraEntries?.() ?? [];
	return [...loaded.entries, ...extra].some(
		(entry) =>
			(!ctx.subagent || entry.subagents) &&
			hits.every((hit) => entry.editPaths.some((editPath) => isWithinRoot(hit.path, editPath))),
	);
}
