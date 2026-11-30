import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WriteAllowlist } from "../../security/git-write-allowlist.ts";
import { policy } from "../../security/policy.ts";
import { expandProfilePath, type PiLocalGrants } from "./extension-helpers.ts";

// The pi-local.json and read-reach helpers live in extension-helpers.ts, which the global read
// guard shares; this project-only file re-exports them so callers keep one import.
export {
	bashReadRoots,
	defaultBaseProfilePath,
	defaultPiLocalPath,
	loadPiLocal,
	type PiLocalGrants,
	piLocalPaths,
	type ProfilePathEntry,
	validatePiLocal,
} from "./extension-helpers.ts";

export const SRT_VERSION = "0.0.79";
export const CONFIG_FILE_NAME = "sandbox.json";

export interface SandboxConfig {
	network: {
		allowedDomains: string[];
		deniedDomains: string[];
	};
	filesystem: {
		denyRead: string[];
		allowWrite: string[];
		denyWrite: string[];
	};
	grants: Record<string, Record<string, unknown>>;
}

// Extra permissions a human names in sandbox.json; a session gets one only when started with the flag.
export interface GrantPreset {
	allowedDomains: string[];
	allowUnixSockets: string[];
}
const GRANT_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const GRANT_KEYS = new Set(["allowedDomains", "allowUnixSockets"]);

// Paths use ".", "~" and "$TMPDIR"; resolvePaths makes them absolute per session.
export const DEFAULT_CONFIG: SandboxConfig = {
	network: {
		allowedDomains: ["registry.npmjs.org"],
		deniedDomains: [],
	},
	filesystem: {
		denyRead: [
			"~/.ssh",
			"~/.aws",
			"~/.gnupg",
			"~/.pi/agent/auth.json",
			"~/.pi/agent/models.json",
			"~/.config/gh",
			"~/.netrc",
			"~/.git-credentials",
			"~/.docker/config.json",
			".env",
			".env.*",
		],
		// /tmp is listed because tests in this repo create files there on purpose.
		allowWrite: [".", "$TMPDIR", "/tmp", "~/.npm"],
		// npx runs the unpacked trees in _npx later, outside the sandbox, without an integrity check.
		denyWrite: [".env", ".env.*", ".pi/", ".git/hooks", "~/.npm/_npx"],
	},
	grants: {},
};

// Files here are run or loaded later by tools outside the sandbox.
const UNSAFE_HOME_DIRS = [".pi", "Library", ".config"];

const NPM_TOKEN_FILE = "~/.npmrc";
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|_KEY|CREDENTIAL|AUTH)/i;
const POSIX_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GLOB_CHARS = /[*?[\]{}]/;

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

// The outer shell only ever sees fixed text plus single-quoted literals, so the
// command cannot be expanded or split before nono receives it. `-s` keeps nono's banner and
// summary out of the tool output; `--allow-cwd` grants the cwd at the profile's level without a prompt.
export function wrapCommand(command: string, profilePath: string, nonoPath: string): string {
	return `exec ${shellQuote(nonoPath)} -s run --profile ${shellQuote(profilePath)} --allow-cwd -- /bin/bash -c ${shellQuote(command)}`;
}

// git's auto maintenance needs the main repo's packed-refs, which a linked worktree may not write.
// Env config writes no file; existing GIT_CONFIG_* pairs are kept, a malformed count is left to git.
const MAINTENANCE_OFF = [
	["maintenance.auto", "false"],
	["gc.auto", "0"],
] as const;

export function gitMaintenanceOff(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const raw = env.GIT_CONFIG_COUNT;
	const start = raw === undefined || raw === "" ? 0 : /^\d+$/.test(raw) ? Number(raw) : undefined;
	if (start === undefined) return env;
	const next: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_COUNT: String(start + MAINTENANCE_OFF.length) };
	MAINTENANCE_OFF.forEach(([key, value], i) => {
		next[`GIT_CONFIG_KEY_${start + i}`] = key;
		next[`GIT_CONFIG_VALUE_${start + i}`] = value;
	});
	return next;
}

// Names only: values never leave process.env. cmux and SSH_AUTH_SOCK hold paths, not secrets.
export function secretEnvNames(env: NodeJS.ProcessEnv): string[] {
	return Object.keys(env)
		.filter((name) => POSIX_NAME.test(name))
		.filter((name) => !name.startsWith("CMUX_") && name !== "SSH_AUTH_SOCK")
		.filter((name) => SECRET_NAME.test(name))
		.sort();
}

// "." is writable, so the cwd decides how much of the disk the sandbox may change.
export function checkCwd(cwd: string, home: string): string | undefined {
	const real = realOrSelf(cwd);
	const realHome = realOrSelf(home);
	if (real === "/") return `cwd is the filesystem root (${cwd}); start pi inside a project`;
	if (real === realHome) return `cwd is the home directory (${cwd}); start pi inside a project`;
	if (isWithin(realHome, real)) return `cwd ${cwd} contains the home directory; start pi inside a project`;
	for (const dir of UNSAFE_HOME_DIRS) {
		if (isWithin(real, path.join(realHome, dir))) {
			return `cwd ${cwd} is inside ~/${dir}, whose code runs outside the sandbox; start pi inside a project`;
		}
	}
	return undefined;
}

function isWithin(child: string, parent: string): boolean {
	return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

export function sameRealPath(a: string, b: string): boolean {
	return realOrSelf(a) === realOrSelf(b);
}

// A copy the sandbox can write could fake the version and the probe, then run commands unsandboxed.
export function findSrt(pathVar: string, writableRoots: readonly string[]): string | undefined {
	return findBinary("srt", pathVar, writableRoots);
}

export function findBinary(name: string, pathVar: string, writableRoots: readonly string[]): string | undefined {
	const roots = writableRoots.map(realOrSelf);
	for (const dir of pathVar.split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, name);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
		} catch {
			continue;
		}
		const locations = [path.resolve(candidate), realOrSelf(candidate)];
		if (locations.some((location) => roots.some((root) => isWithin(location, root)))) continue;
		return candidate;
	}
	return undefined;
}

export interface PathVars {
	cwd: string;
	home: string;
	tmpdir: string;
}

// Branch prefixes a linked-worktree session may write: the handsoff and hill-climb runs.
export const LINKED_WORKTREE_BRANCH_PREFIXES = ["handsoff", "hill-climb"] as const;

/**
 * Extra write and deny paths for a session whose cwd is a linked worktree: its index and
 * branch tips live in the main repo's git dir, outside `.`. The session can rewrite its own
 * `.git` file and anything a sandboxed main checkout can reach, so every check fails closed:
 * the common dir must sit outside writable and unsafe folders, its worktree record must name
 * this checkout back, and no symlink may sit below it on the way to a returned path.
 * The paths come back canonical and must not be resolved again, so a later symlink swap
 * cannot redirect them. `revParse` is the output of
 * `git rev-parse --path-format=absolute --git-dir --git-common-dir --show-toplevel`.
 */
export function linkedWorktreeGitWrites(revParse: string, vars: PathVars): { allowWrite: string[]; denyWrite: string[] } {
	const none = { allowWrite: [], denyWrite: [] };
	const [gitDirLine, commonLine, toplevel] = revParse.trim().split("\n");
	if (!gitDirLine || !commonLine || !toplevel) return none;
	const gitDir = canonicalPath(gitDirLine);
	const common = canonicalPath(commonLine);
	if (gitDir === common) return none;
	const unsafeRoots = [
		...resolvePaths(DEFAULT_CONFIG.filesystem.allowWrite, vars),
		...UNSAFE_HOME_DIRS.map((dir) => path.join(vars.home, dir)),
	].map(canonicalPath);
	if (unsafeRoots.some((root) => isWithin(common, root))) return none;
	if (!isWithin(gitDir, path.join(common, "worktrees"))) return none;
	const backLink = readFirstLine(path.join(gitDir, "gitdir"));
	// git may write the back-link relative to the record folder (`--relative-paths`).
	if (!backLink || canonicalPath(path.resolve(gitDir, backLink)) !== canonicalPath(path.join(toplevel, ".git"))) return none;
	const allowWrite = [
		gitDir,
		path.join(common, "objects"),
		...LINKED_WORKTREE_BRANCH_PREFIXES.flatMap((prefix) => [
			path.join(common, "refs", "heads", prefix),
			path.join(common, "logs", "refs", "heads", prefix),
		]),
	];
	const denyWrite = [path.join(common, "objects", "pack"), path.join(common, "objects", "info")];
	if ([...allowWrite, ...denyWrite].some((entry) => hasSymlinkBelow(common, entry))) return none;
	return { allowWrite, denyWrite };
}

// macOS file systems ignore case, and the JS realpath keeps the caller's spelling; native does not.
export function canonicalPath(target: string): string {
	try {
		return fs.realpathSync.native(target);
	} catch {
		return path.resolve(target);
	}
}

/**
 * Deny patterns for the checkout a session runs in. srt checks them on every access, so
 * files made mid-session are covered; the main checkout's own .git/ stays writable.
 * Returns [] for short input and null when a path holds a glob character, which would
 * turn a literal path into a pattern. `revParse` is as for `linkedWorktreeGitWrites`.
 */
export function gitTreeDenies(revParse: string): string[] | null {
	const lines = revParse.trim().split("\n");
	if (lines.length < 3 || !lines[1] || !lines[2]) return [];
	const common = canonicalPath(lines[1]);
	const top = canonicalPath(lines[2]);
	if (GLOB_CHARS.test(common) || GLOB_CHARS.test(top)) return null;
	const main = isRealDirectory(path.join(top, ".git")) && canonicalPath(path.join(top, ".git")) === common;
	return [
		path.join(top, ...(main ? ["*", "**", ".git"] : ["**", ".git"])),
		path.join(common, "commondir"),
		path.join(common, "config.worktree"),
		path.join(common, "modules"),
		path.join(common, "worktrees", "*", "commondir"),
		path.join(common, "worktrees", "*", "gitdir"),
		path.join(common, "worktrees", "*", "config.worktree"),
		path.join(common, "config"),
		path.join(common, "hooks"),
	].map(anyCase);
}

// macOS disks ignore letter case, so a pointer spelled COMMONDIR is the same file to git.
export function anyCase(pattern: string): string {
	return pattern.replace(/[A-Za-z]/g, (char) => `[${char.toLowerCase()}${char.toUpperCase()}]`);
}

// Outside a repo no pointer file may be planted below the cwd; temp folders stay free for tests.
export function nonRepoDenies(cwd: string, _writableRoots: readonly string[], tmpRoots: readonly string[]): string[] {
	if (tmpRoots.some((root) => isWithin(cwd, root))) return [];
	return [anyCase(path.join(cwd, "**", ".git"))];
}

function isRealDirectory(target: string): boolean {
	try {
		return fs.lstatSync(target).isDirectory();
	} catch {
		return false;
	}
}

// srt also refuses to rename the folders above a literal path, which glob rules do not give.
// Null means the list is unknown: an unreadable record could hide a pointer.
export function gitPointerLiterals(commonDir: string): string[] | null {
	const root = path.join(commonDir, "worktrees");
	let ids: string[];
	try {
		ids = fs.readdirSync(root);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
	}
	const literals = new Set<string>();
	for (const id of ids) {
		const record = path.join(root, id);
		if (!isRealDirectory(record)) continue;
		literals.add(path.join(record, "commondir"));
		literals.add(path.join(record, "gitdir"));
		let pointer: string | undefined;
		try {
			pointer = fs.readFileSync(path.join(record, "gitdir"), "utf8").split("\n")[0].trim() || undefined;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			return null;
		}
		if (!pointer) continue;
		const file = path.resolve(record, pointer);
		literals.add(path.join(canonicalPath(path.dirname(file)), path.basename(file)));
	}
	return [...literals].sort();
}

interface GitConfigEntry {
	section: string;
	subsection: string | undefined;
	key: string;
	value: string;
	raw: string;
}

// Names compare case-insensitively; `raw` keeps the spelling for messages.
function parseGitConfig(text: string): GitConfigEntry[] {
	const entries: GitConfigEntry[] = [];
	let section = "";
	let subsection: string | undefined;
	let rawSection = "";
	for (let line of logicalLines(text)) {
		line = line.trim();
		if (line.startsWith("[")) {
			const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\](.*)$/.exec(line);
			if (!header) {
				section = "";
				continue;
			}
			rawSection = header[1];
			section = header[1].toLowerCase();
			subsection = header[2]?.replace(/\\(.)/g, "$1");
			const dot = header[1].indexOf(".");
			if (subsection === undefined && dot > 0) {
				rawSection = header[1].slice(0, dot);
				section = rawSection.toLowerCase();
				subsection = header[1].slice(dot + 1);
			}
			line = header[3].trim();
		}
		const keyed = /^([A-Za-z][A-Za-z0-9-]*)\s*(=\s*(.*))?$/.exec(line);
		if (!section || !keyed) continue;
		const value = keyed[2] === undefined ? "true" : parseConfigValue(keyed[3] ?? "");
		entries.push({ section, subsection, key: keyed[1].toLowerCase(), value, raw: `${rawSection}.${keyed[1]}` });
	}
	return entries;
}

// A comment ends its line even when it ends in a backslash; only code lines continue.
function logicalLines(text: string): string[] {
	const out: string[] = [];
	let pending = "";
	for (const physical of text.split(/\r?\n/)) {
		const { code, commented } = stripComment(physical);
		if (!commented && /(?:^|[^\\])(?:\\\\)*\\$/.test(code)) {
			pending += code.slice(0, -1);
			continue;
		}
		out.push(pending + code);
		pending = "";
	}
	if (pending) out.push(pending);
	return out;
}

function stripComment(line: string): { code: string; commented: boolean } {
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		if (char === "\\") i++;
		else if (char === '"') quoted = !quoted;
		else if (!quoted && (char === "#" || char === ";")) return { code: line.slice(0, i), commented: true };
	}
	return { code: line, commented: false };
}

function parseConfigValue(text: string): string {
	let out = "";
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (char === "\\" && i + 1 < text.length) {
			const next = text[++i];
			out += next === "n" ? "\n" : next === "t" ? "\t" : next;
		} else if (char === '"') quoted = !quoted;
		else if (!quoted && (char === "#" || char === ";")) break;
		else out += char;
	}
	return out.trim();
}

// Git status then never enters a nested repo a session staged as a gitlink, whose config could run a command outside the sandbox.
export function submoduleConfigNeeded(configText: string): Array<[string, string]> {
	const wanted: Array<{ name: string; key: string; value: string }> = [
		{ name: "diff.ignoreSubmodules", key: "ignoresubmodules", value: "all" },
		{ name: "status.submoduleSummary", key: "submodulesummary", value: "false" },
	];
	const entries = parseGitConfig(configText);
	return wanted
		.filter(({ name, key, value }) => {
			const section = name.split(".")[0];
			const last = entries.filter((e) => e.section === section && e.subsection === undefined && e.key === key).at(-1);
			return last?.value !== value;
		})
		.map(({ name, value }): [string, string] => [name, value]);
}

// Last matching entry wins, as git reads it.
export function currentConfigValue(configText: string, name: string): string | undefined {
	const [section, key] = name.toLowerCase().split(".");
	return parseGitConfig(configText)
		.filter((e) => e.section === section && e.subsection === undefined && e.key === key)
		.at(-1)?.value;
}

const MAX_INCLUDE_DEPTH = 10;

/**
 * Global git config files and every file they pull in or point at (includes, hooks,
 * attributes, excludes) become unwritable when they sit in a writable folder; a session
 * that could edit them could run commands outside the sandbox. Targets srt cannot name
 * safely, or an include that cannot be read, return `blocked` instead.
 */
export function globalGitConfigDenies(input: {
	home: string;
	xdgConfigHome?: string;
	writableRoots: readonly string[];
	repoTop?: string;
	gitConfigGlobal?: string;
	extraFiles?: readonly string[];
}): { denyWrite: string[] } | { blocked: string } {
	const { home, xdgConfigHome, repoTop } = input;
	if (input.gitConfigGlobal) {
		return { blocked: `GIT_CONFIG_GLOBAL is set (${input.gitConfigGlobal}); unset it, srt cannot protect the file it names` };
	}
	const roots = input.writableRoots.map(realOrSelf);
	const denyWrite = new Set<string>([
		realPath(path.join(home, ".gitconfig")),
		realPath(path.join(home, ".config", "git")),
		...(xdgConfigHome ? [realPath(path.join(xdgConfigHome, "git"))] : []),
	]);
	const seen = new Set<string>();
	let blocked: string | undefined;

	const visit = (file: string, depth: number): void => {
		if (blocked || seen.has(file)) return;
		seen.add(file);
		if (depth > MAX_INCLUDE_DEPTH) {
			blocked = `git config includes nest deeper than ${MAX_INCLUDE_DEPTH} at ${file}`;
			return;
		}
		let text: string;
		try {
			text = fs.readFileSync(file, "utf8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") blocked = `cannot read git config ${file}: ${errorText(error)}`;
			return;
		}
		for (const entry of parseGitConfig(text)) {
			const include = entry.section === "include" || entry.section === "includeif";
			const isPath = include
				? entry.key === "path"
				: entry.section === "core" && ["hookspath", "attributesfile", "excludesfile"].includes(entry.key);
			if (!isPath || !entry.value) continue;
			const relative = !include && !path.isAbsolute(entry.value) && !entry.value.startsWith("~");
			if (relative && !repoTop) {
				blocked = `${entry.raw} in ${file} is relative and no repository top is known: ${entry.value}`;
				return;
			}
			const target = resolveConfigPath(entry.value, home, relative ? (repoTop as string) : path.dirname(file));
			if (!target || GLOB_CHARS.test(target)) {
				blocked = `${entry.raw} in ${file} cannot be protected (glob characters or ~user path): ${entry.value}`;
				return;
			}
			const real = realPath(target);
			if (roots.some((root) => isWithin(real, root))) denyWrite.add(real);
			if (include) visit(target, depth + 1);
		}
	};

	visit(path.join(home, ".gitconfig"), 0);
	visit(path.join(xdgConfigHome ?? path.join(home, ".config"), "git", "config"), 0);
	for (const file of input.extraFiles ?? []) visit(file, 0);
	return blocked ? { blocked } : { denyWrite: [...denyWrite] };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function resolveConfigPath(value: string, home: string, base: string): string | undefined {
	if (value === "~") return home;
	if (value.startsWith("~/")) return path.join(home, value.slice(2));
	if (value.startsWith("~")) return undefined;
	return path.resolve(base, value);
}

function readFirstLine(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8").split("\n")[0].trim() || undefined;
	} catch {
		return undefined;
	}
}

// A missing component ends the walk: git creates it later as a real folder. Any other
// lstat failure counts as a symlink, so doubt adds no path.
function hasSymlinkBelow(root: string, target: string): boolean {
	let current = root;
	for (const part of path.relative(root, target).split(path.sep)) {
		current = path.join(current, part);
		try {
			if (fs.lstatSync(current).isSymbolicLink()) return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ENOENT";
		}
	}
	return false;
}

export function resolvePaths(entries: readonly string[], vars: PathVars): string[] {
	return entries.map((entry) => realPath(expand(entry, vars)));
}

function expand(entry: string, { cwd, home, tmpdir }: PathVars): string {
	const trimmed = entry.length > 1 ? entry.replace(/\/+$/, "") : entry;
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/")) return path.join(home, trimmed.slice(2));
	if (trimmed === "$TMPDIR") return path.resolve(tmpdir);
	if (trimmed.startsWith("$TMPDIR/")) return path.join(tmpdir, trimmed.slice("$TMPDIR/".length));
	return path.resolve(cwd, trimmed);
}

// Seatbelt matches real paths, so /tmp must become /private/tmp. Missing tails
// and glob names are kept as written under the nearest real ancestor.
function realPath(absolute: string): string {
	const base = path.basename(absolute);
	if (GLOB_CHARS.test(base)) return path.join(realPath(path.dirname(absolute)), base);
	let existing = absolute;
	const tail: string[] = [];
	while (!fs.existsSync(existing)) {
		const parent = path.dirname(existing);
		if (parent === existing) return absolute;
		tail.unshift(path.basename(existing));
		existing = parent;
	}
	try {
		return path.join(fs.realpathSync(existing), ...tail);
	} catch {
		// A nested sandbox may deny lstat on a file it lists; its parent still resolves.
		const parent = path.dirname(existing);
		if (parent === existing) return absolute;
		return path.join(realPath(parent), path.basename(existing), ...tail);
	}
}

function realOrSelf(target: string): string {
	try {
		return fs.realpathSync(target);
	} catch {
		return path.resolve(target);
	}
}

// Fail-closed: a broken global file throws instead of falling back to defaults.
export function loadSandboxConfig(agentDir: string): SandboxConfig {
	const file = path.join(agentDir, CONFIG_FILE_NAME);
	if (!fs.existsSync(file)) return DEFAULT_CONFIG;
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`${file} does not parse: ${error instanceof Error ? error.message : String(error)}`);
	}
	return mergeConfig(DEFAULT_CONFIG, raw, file);
}

function mergeConfig(base: SandboxConfig, raw: unknown, source: string): SandboxConfig {
	const extra = asRecord(raw, source);
	const network = asRecord(extra.network ?? {}, `${source} network`);
	const filesystem = asRecord(extra.filesystem ?? {}, `${source} filesystem`);
	const union = (current: string[], value: unknown, key: string) => [
		...new Set([...current, ...asStrings(value, `${source} ${key}`)]),
	];
	return {
		network: {
			allowedDomains: union(base.network.allowedDomains, network.allowedDomains, "allowedDomains"),
			deniedDomains: union(base.network.deniedDomains, network.deniedDomains, "deniedDomains"),
		},
		filesystem: {
			denyRead: union(base.filesystem.denyRead, filesystem.denyRead, "denyRead"),
			allowWrite: union(base.filesystem.allowWrite, filesystem.allowWrite, "allowWrite"),
			denyWrite: union(base.filesystem.denyWrite, filesystem.denyWrite, "denyWrite"),
		},
		grants: parseGrantsShape(extra.grants, source),
	};
}

// Only the shape blocks every session; a preset nobody requested can never widen a sandbox.
export function parseGrantsShape(raw: unknown, source: string): Record<string, Record<string, unknown>> {
	if (raw === undefined) return {};
	const grants = asRecord(raw, `${source} grants`);
	const out: Record<string, Record<string, unknown>> = {};
	for (const [name, preset] of Object.entries(grants)) {
		out[name] = asRecord(preset, `${source} grants.${name}`);
	}
	return out;
}

// Fail-closed for a requested preset: unknown key, bad name, empty, or unsafe socket spelling throws.
export function checkGrantPreset(name: string, raw: unknown, source: string): GrantPreset {
	const label = `${source} grants.${name}`;
	if (!GRANT_NAME.test(name)) throw new Error(`${label}: name must match ${GRANT_NAME}`);
	const preset = asRecord(raw, label);
	for (const key of Object.keys(preset)) {
		if (!GRANT_KEYS.has(key)) throw new Error(`${label}: unknown key ${key}`);
	}
	const allowedDomains = asStrings(preset.allowedDomains, `${label}.allowedDomains`);
	const allowUnixSockets = asStrings(preset.allowUnixSockets, `${label}.allowUnixSockets`);
	if (allowedDomains.length === 0 && allowUnixSockets.length === 0) {
		throw new Error(`${label}: needs at least one entry in allowedDomains or allowUnixSockets`);
	}
	for (const socket of allowUnixSockets) {
		// "~user/" and relative paths would resolve differently per session; globs could match more than one socket.
		if (!(socket.startsWith("/") || socket.startsWith("~/")) || /[*?[\]{}]/.test(socket)) {
			throw new Error(`${label}.allowUnixSockets: ${socket} must be an absolute or ~/ path without glob characters`);
		}
	}
	return { allowedDomains, allowUnixSockets };
}

export interface ActiveGrant extends GrantPreset {
	name: string;
	missingSockets: string[];
}

// pi keeps only the last value of a repeated flag, so several grants share one comma list.
// A passed flag that names nothing is a request gone wrong, not "no grants".
export function parseGrantNames(value: boolean | string | undefined): string[] | { blocked: string } {
	if (value === undefined || value === false) return [];
	const names = typeof value === "string" ? [...new Set(value.split(",").map((name) => name.trim()).filter(Boolean))] : [];
	if (names.length === 0) return { blocked: "--sandbox-grant needs preset names, e.g. --sandbox-grant docker" };
	return names;
}

// macOS disks ignore letter case, so a prefix test there must too, or ~/projects slips past ~/Projects.
function inside(target: string, root: string): boolean {
	const fold = (p: string) => (process.platform === "darwin" ? p.toLowerCase() : p);
	const t = fold(target);
	const r = fold(root);
	return t === r || t.startsWith(r.endsWith("/") ? r : `${r}/`);
}

// A writable root may hold a glob; everything below its fixed part counts as writable then.
function writableBase(root: string): string {
	const parts = root.split(path.sep);
	const glob = parts.findIndex((part) => GLOB_CHARS.test(part));
	const fixed = glob === -1 ? root : parts.slice(0, glob).join(path.sep) || path.sep;
	return canonicalPath(fixed);
}

// srt allows everything below a socket entry, so the entry must be the socket file itself.
// A missing socket is allowed when its canonical parent exists outside every writable root:
// the session then cannot create or swap it, and Docker Desktop may simply not be up yet.
export function checkGrantSocket(
	entry: string,
	writableRoots: readonly string[],
	home: string,
): { path: string; missing: boolean } | { blocked: string } {
	const absolute = entry.startsWith("~/") ? path.join(home, entry.slice(2)) : entry;
	let canonical: string;
	let missing = false;
	try {
		canonical = fs.realpathSync.native(absolute);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			return { blocked: `${entry}: cannot resolve (${(error as Error).message})` };
		}
		// A dangling symlink is not "missing": its target could be created inside the sandbox.
		if (fs.lstatSync(absolute, { throwIfNoEntry: false })) return { blocked: `${entry}: is a dangling symlink` };
		let parent: string;
		try {
			parent = fs.realpathSync.native(path.dirname(absolute));
		} catch {
			return { blocked: `${entry}: parent folder does not exist` };
		}
		canonical = path.join(parent, path.basename(absolute));
		missing = true;
	}
	if (!missing && !fs.lstatSync(canonical).isSocket()) return { blocked: `${entry}: ${canonical} is not a socket` };
	if (writableRoots.some((root) => inside(canonical, writableBase(root)))) {
		return { blocked: `${entry}: ${canonical} lies inside a writable folder, so the session could replace it` };
	}
	return { path: canonical, missing };
}

export function resolveGrants(
	names: readonly string[],
	presets: Record<string, Record<string, unknown>>,
	writableRoots: readonly string[],
	home: string,
	source: string,
): ActiveGrant[] | { blocked: string } {
	const active: ActiveGrant[] = [];
	for (const name of names) {
		if (!Object.hasOwn(presets, name)) return { blocked: `grant ${name} is not defined in ~/.pi/agent/sandbox.json` };
		let preset: GrantPreset;
		try {
			preset = checkGrantPreset(name, presets[name], source);
		} catch (error) {
			return { blocked: error instanceof Error ? error.message : String(error) };
		}
		const allowUnixSockets: string[] = [];
		const missingSockets: string[] = [];
		for (const entry of preset.allowUnixSockets) {
			const result = checkGrantSocket(entry, writableRoots, home);
			if ("blocked" in result) return { blocked: `grant ${name}: ${result.blocked}` };
			allowUnixSockets.push(result.path);
			if (result.missing) missingSockets.push(result.path);
		}
		active.push({ name, allowedDomains: preset.allowedDomains, allowUnixSockets, missingSockets });
	}
	return active;
}

// Returns a new object; the base settings stay untouched.
export function applyGrants(settings: SrtSettings, grants: readonly ActiveGrant[]): SrtSettings {
	const union = (base: string[], extra: string[]) => [...new Set([...base, ...extra])];
	return {
		...settings,
		network: {
			...settings.network,
			allowedDomains: union(settings.network.allowedDomains, grants.flatMap((g) => g.allowedDomains)),
			allowUnixSockets: union(settings.network.allowUnixSockets, grants.flatMap((g) => g.allowUnixSockets)),
		},
	};
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${label} must be an object`);
	}
	return value as Record<string, unknown>;
}

function asStrings(value: unknown, label: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0)) {
		throw new Error(`${label} must be a list of non-empty strings`);
	}
	return value;
}

export interface SettingsInput extends PathVars {
	settingsDir: string;
	uid: number;
	cmuxSocket: string | undefined;
	envNames: readonly string[];
}

export interface SrtSettings {
	network: SandboxConfig["network"] & { strictAllowlist: true; allowUnixSockets: string[] };
	filesystem: SandboxConfig["filesystem"];
	credentials: {
		files: Array<{ path: string; mode: "deny" }>;
		envVars: Array<{ name: string; mode: "deny" }>;
	};
}

export function buildSrtSettings(config: SandboxConfig, input: SettingsInput): SrtSettings {
	const resolve = (entries: readonly string[]) => resolvePaths(entries, input);
	// tsx opens an IPC socket in <tmpdir>/tsx-<uid>; only that folder may bind sockets.
	const sockets = [
		...(input.cmuxSocket ? [input.cmuxSocket] : []),
		path.join(realOrSelf(input.tmpdir), `tsx-${input.uid}`),
	];
	return {
		network: {
			allowedDomains: [...config.network.allowedDomains],
			deniedDomains: [...config.network.deniedDomains],
			strictAllowlist: true,
			allowUnixSockets: sockets,
		},
		filesystem: {
			denyRead: resolve(config.filesystem.denyRead),
			allowWrite: resolve(config.filesystem.allowWrite),
			denyWrite: [...resolve(config.filesystem.denyWrite), input.settingsDir],
		},
		credentials: {
			// srt rejects "mask" without network credential injection, and on macOS mask is a deny anyway.
			files: [{ path: resolve([NPM_TOKEN_FILE])[0], mode: "deny" }],
			envVars: input.envNames.map((name) => ({ name, mode: "deny" as const })),
		},
	};
}

// ---- nono (the srt code above stays unused until it is removed) ----

export const NONO_MIN_VERSION = "0.82.0";

// A copy the sandbox can write could fake the version and the probe, then run commands unsandboxed.
export function findNono(pathVar: string, writableRoots: readonly string[]): string | undefined {
	return findBinary("nono", pathVar, writableRoots);
}

export function parseNonoVersion(stdout: string): string | undefined {
	return stdout.match(/(\d+)\.(\d+)\.(\d+)/)?.[0];
}

export function versionAtLeast(found: string, min: string): boolean {
	const a = found.split(".").map(Number);
	const b = min.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	}
	return true;
}

export type WorkdirAccess = "readwrite" | "none";

// An unsafe start folder still gets bash, but no access to that folder (`workdir: none`):
// files there are run or loaded later outside the sandbox, or it holds the whole home folder.
export function startFolderAccess(cwd: string, home: string): { access: WorkdirAccess; reason?: string } {
	const reason = checkCwd(cwd, home);
	return reason ? { access: "none", reason } : { access: "readwrite" };
}

export type SessionRole = "lead" | "worker";

/**
 * Sockets the session's bash may connect to. One switch for a lead and a worker (WB_WORKER=1);
 * the Orca spec extends it. This spec grants only cmux's socket, which both roles need to signal.
 * Never the SSH agent: only the ssh command sandbox reaches it (sshAgentAccess).
 */
export function sessionSockets(
	_role: SessionRole,
	env: NodeJS.ProcessEnv,
	exists: (p: string) => boolean = fs.existsSync,
): string[] {
	const cmux = env.CMUX_SOCKET_PATH;
	return cmux && path.isAbsolute(cmux) && exists(cmux) ? [cmux] : [];
}

export interface SshAgentAccess {
	/** The agent socket the ssh command sandbox binds, by its real path; absent when none was found. */
	socket?: string;
	/** Denied to the session: macOS nono leaves pathname sockets open while the network is open. */
	deny: string[];
}

export interface SshAgentIo {
	launchctlGetenv(): string | undefined;
	/** Owned `Listeners` sockets under the launchd folders, real paths. */
	listLaunchdSockets(): string[];
	isOwnedSocket(p: string): boolean;
	realpath(p: string): string;
	/** Other agents the ssh config or a known agent app offers (IdentityAgent); denied to the session only. */
	configAgents?(): string[];
}

// Agent apps whose socket sits at a fixed path, so an IdentityAgent line for another host still finds them.
const KNOWN_AGENT_SOCKETS = [
	"Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock",
	"Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh",
];

/** The absolute IdentityAgent sockets in `ssh -G` output; `none`, `SSH_AUTH_SOCK` and relative values name no file. */
export function identityAgentsFromSshG(output: string, home: string): string[] {
	const found: string[] = [];
	for (const line of output.split("\n")) {
		const match = /^identityagent\s+(.+)$/i.exec(line.trim());
		if (!match) continue;
		const value = match[1].trim().replace(/^"(.*)"$/, "$1");
		const expanded = value.startsWith("~/") ? path.join(home, value.slice(2)) : value;
		if (path.isAbsolute(expanded)) found.push(expanded);
	}
	return found;
}

const LAUNCHD_SOCKET = /^\/private\/(var\/run|tmp)\/com\.apple\.launchd\.[A-Za-z0-9]+\/Listeners$/;

export const defaultSshAgentIo: SshAgentIo = {
	launchctlGetenv() {
		const run = spawnSync("/bin/launchctl", ["getenv", "SSH_AUTH_SOCK"], { encoding: "utf8", timeout: 2000 });
		return run.status === 0 ? run.stdout.trim() || undefined : undefined;
	},
	listLaunchdSockets() {
		const found: string[] = [];
		for (const dir of ["/private/var/run", "/private/tmp"]) {
			let names: string[] = [];
			try {
				names = fs.readdirSync(dir);
			} catch {
				continue;
			}
			for (const name of names) {
				const sock = path.join(dir, name, "Listeners");
				if (LAUNCHD_SOCKET.test(sock) && this.isOwnedSocket(sock)) found.push(sock);
			}
		}
		return found;
	},
	isOwnedSocket(p) {
		try {
			const st = fs.lstatSync(p);
			return st.isSocket() && st.uid === process.getuid?.();
		} catch {
			return false;
		}
	},
	realpath(p) {
		try {
			return fs.realpathSync(p);
		} catch {
			return p;
		}
	},
	configAgents() {
		const home = os.homedir();
		const run = spawnSync("/usr/bin/ssh", ["-G", "github.com"], { encoding: "utf8", timeout: 2000 });
		const named = run.status === 0 ? identityAgentsFromSshG(run.stdout, home) : [];
		return [...named, ...KNOWN_AGENT_SOCKETS.map((p) => path.join(home, p))];
	},
};

/**
 * macOS: which SSH agent socket the ssh command sandbox gets, and which sockets the session must not reach.
 * The socket comes from SSH_AUTH_SOCK, then `launchctl getenv` (Orca-started Pi has no SSH_AUTH_SOCK), then
 * the single owned launchd socket. Every owned launchd agent folder is denied, chosen or not.
 */
export function sshAgentAccess(env: NodeJS.ProcessEnv, io: SshAgentIo = defaultSshAgentIo): SshAgentAccess {
	const usable = (p: string | undefined) => (p && path.isAbsolute(p) && io.isOwnedSocket(p) ? io.realpath(p) : undefined);
	const launchd = io.listLaunchdSockets().map((p) => io.realpath(p));
	const socket = usable(env.SSH_AUTH_SOCK) ?? usable(io.launchctlGetenv()) ?? (launchd.length === 1 ? launchd[0] : undefined);
	// A launchd folder holds only the agent socket, so the folder goes; any other socket goes by its exact path.
	const denyOf = (sock: string) => (LAUNCHD_SOCKET.test(sock) ? path.dirname(sock) : sock);
	// Resolve first: an IdentityAgent is often a symlink (~/.1password/agent.sock), and lstat sees the link.
	const others = (io.configAgents?.() ?? []).map((p) => io.realpath(p)).filter((p) => io.isOwnedSocket(p));
	const deny = [...new Set([...(socket ? [denyOf(socket)] : []), ...launchd.map(denyOf), ...others.map(denyOf)])];
	return socket ? { socket, deny } : { deny };
}

export interface SshKeyIo {
	realpath(p: string): string;
	/** Entries of one folder; `file` is true only for a regular file (not a symlink or folder). */
	list(dir: string): Array<{ name: string; file: boolean }>;
	/** Link count and first bytes (as text) of one file. */
	inspect(p: string): { nlink: number; head: string };
}

export const defaultSshKeyIo: SshKeyIo = {
	realpath: (p) => fs.realpathSync(p),
	list: (dir) => fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, file: e.isFile() })),
	inspect(p) {
		const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		try {
			const buf = Buffer.alloc(32);
			const n = fs.readSync(fd, buf, 0, buf.length, 0);
			return { nlink: fs.fstatSync(fd).nlink, head: buf.subarray(0, n).toString("latin1") };
		} finally {
			fs.closeSync(fd);
		}
	},
};

// OpenSSH public key lines start with the key type: ssh-ed25519, ssh-rsa, ecdsa-sha2-*, sk-ssh-*/sk-ecdsa-*.
const PUBLIC_KEY_HEAD = /^(ssh-|ecdsa-|sk-)/;

/**
 * macOS: the public keys the ssh command sandbox may read. ssh matches an IdentityFile to its agent key
 * through the .pub; without it a per-host key (`Host github-business`) is never offered. Only regular
 * `*.pub` files that read like a public key and have one link: a symlink, a hard link or a misnamed file
 * could be a private key, and nothing else in the folder is public.
 */
export function sshPublicKeys(home: string, io: SshKeyIo = defaultSshKeyIo): string[] {
	try {
		const dir = io.realpath(path.join(home, ".ssh"));
		return io
			.list(dir)
			.filter((e) => e.file && e.name.endsWith(".pub"))
			.map((e) => path.join(dir, e.name))
			.filter((p) => {
				try {
					const { nlink, head } = io.inspect(p);
					return nlink === 1 && PUBLIC_KEY_HEAD.test(head);
				} catch {
					return false;
				}
			});
	} catch {
		return [];
	}
}

/** The /sandbox line for the gh and ssh guards. Missing and broken allowlists differ: one is a choice, one a mistake. */
export function gitGuardSummary(platform: NodeJS.Platform, agent: SshAgentAccess | undefined, list: WriteAllowlist): string {
	if (platform !== "darwin") return "Git guards: none (gh and git push stay human steps on Linux)";
	const socket = agent?.socket ? `agent socket ${agent.socket}` : "no agent socket";
	let state = /is missing$/.test(list.ok ? "" : list.reason) ? "missing" : "invalid";
	if (list.ok) state = `${list.repos.size} ${list.repos.size === 1 ? "repo" : "repos"}`;
	return `Git guards: ssh (${socket}), gh; write allowlist: ${state}`;
}

// The base profile's deny_vars strips these (*TOKEN*, *_KEY); set_vars is applied after filtering,
// so listing the exact names is the only way back in. Launch and hook tokens stay out on purpose.
export const ORCA_REINJECT_ENV_NAMES = ["ORCA_PANE_KEY", "ORCA_TAB_ID", "ORCA_WORKTREE_ID", "ORCA_BOT_TOOLS_TOKEN", "ORCA_MCP_TOKEN"] as const;

export interface OrcaRuntimeAccess {
	/** orca-runtime.json: the CLI reads its auth token from here, so the profile only names the file. */
	metadataFile: string;
	/** Unix socket (or named pipe) the CLI connects to; "" when Orca is not listening on one. */
	socket: string;
	setVars: Record<string, string>;
	/** Linux: the launcher folder and each orcad-artifacts/<platform> holding runtimes/; read and run, never write. */
	linuxCli?: OrcaLinuxCli;
}

export interface OrcaLinuxCli {
	cliDir: string;
	platformDirs: string[];
}

export function orcaUserDataDir(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform = process.platform): string {
	if (env.ORCA_USER_DATA_PATH && path.isAbsolute(env.ORCA_USER_DATA_PATH)) return env.ORCA_USER_DATA_PATH;
	if (platform === "darwin") return path.join(home, "Library", "Application Support", "orca");
	if (platform === "win32") return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "orca");
	const xdg = env.XDG_CONFIG_HOME;
	return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(home, ".config"), "orca");
}

function realOrNull(p: string): string | null {
	try {
		return fs.realpathSync(p);
	} catch {
		return null;
	}
}

// Orca starts bot agents in a folder under a bots root; a subfolder counts, the root itself does not.
function isBotHome(cwd: string, home: string, env: NodeJS.ProcessEnv): boolean {
	const realCwd = realOrNull(cwd);
	if (!realCwd) return false;
	for (const root of [path.join(home, ".orca", "bots"), path.join(orcaUserDataDir(env, home), "bots")]) {
		const realRoot = realOrNull(root);
		if (realRoot && realCwd !== realRoot && isWithin(realCwd, realRoot)) return true;
	}
	return false;
}

/**
 * True only for a session the human drives through Orca. Dispatch workers must stay sealed, so any
 * unrecognized terminal handle fails closed.
 */
export function orcaLeadSession(env: NodeJS.ProcessEnv, cwd: string, home: string): boolean {
	if (env.WB_WORKER === "1") return false;
	const handle = env.ORCA_TERMINAL_HANDLE;
	if (handle && !handle.startsWith("term_")) return false;
	return env.TERM_PROGRAM === "Orca" || !!env.ORCA_PANE_KEY || !!env.ORCA_CHAT_SCRATCH_DIR || isBotHome(cwd, home, env);
}

function unixSocketEndpoint(meta: unknown): string {
	if (!isPlainObject(meta)) return "";
	const pick = (entry: unknown): string => {
		if (!isPlainObject(entry) || (entry.kind !== "unix" && entry.kind !== "named-pipe")) return "";
		const endpoint = entry.endpoint;
		return typeof endpoint === "string" && endpoint !== "" && path.isAbsolute(endpoint) ? endpoint : "";
	};
	if (Array.isArray(meta.transports)) {
		for (const entry of meta.transports) {
			const found = pick(entry);
			if (found) return found;
		}
	}
	return pick(meta.transport);
}

interface OrcaIo {
	readText: (p: string) => string;
	exists: (p: string) => boolean;
	listDir?: (p: string) => string[];
}

const defaultOrcaIo: OrcaIo = {
	readText: (p) => fs.readFileSync(p, "utf8"),
	exists: (p) => fs.existsSync(p),
	listDir: (p) => fs.readdirSync(p),
};

// On Linux the orca launcher lives in Orca's data folder and starts a bundled node; Landlock read
// cannot run either, so they need a command policy. Orca names the platform folder, so it is found.
function findLinuxCli(dataDir: string, io: OrcaIo): OrcaLinuxCli | undefined {
	const cliDir = path.join(dataDir, "cli");
	const artifacts = path.join(dataDir, "orcad-artifacts");
	if (!io.exists(path.join(cliDir, "bin", "orca")) || !io.exists(artifacts) || !io.listDir) return undefined;
	const platformDirs = io
		.listDir(artifacts)
		.map((name) => path.join(artifacts, name))
		.filter((dir) => io.exists(path.join(dir, "runtimes")))
		.sort();
	return platformDirs.length > 0 ? { cliDir, platformDirs } : undefined;
}

/**
 * What a lead session's bash needs to run the orca CLI. Undefined for any other session, when Orca
 * has not written its metadata, or on any error: a missing grant only costs the CLI, never bash.
 */
export function orcaRuntimeAccess(
	env: NodeJS.ProcessEnv,
	cwd: string,
	home: string,
	io: OrcaIo = defaultOrcaIo,
	platform: NodeJS.Platform = process.platform,
): OrcaRuntimeAccess | undefined {
	try {
		if (!orcaLeadSession(env, cwd, home)) return undefined;
		const dataDir = orcaUserDataDir(env, home, platform);
		const metadataFile = path.join(dataDir, "orca-runtime.json");
		if (!io.exists(metadataFile)) return undefined;
		const meta: unknown = JSON.parse(io.readText(metadataFile));
		if (!isPlainObject(meta)) return undefined;
		let socket = unixSocketEndpoint(meta);
		// nono refuses a profile naming a socket that does not exist.
		if (socket && !io.exists(socket)) socket = "";
		const setVars: Record<string, string> = {};
		for (const name of ORCA_REINJECT_ENV_NAMES) {
			const value = env[name];
			// nono expands $VAR and ~ in set_vars values; skipping is the fail-closed answer.
			if (value && !value.includes("$") && !value.startsWith("~")) setVars[name] = value;
		}
		const linuxCli = platform === "linux" ? findLinuxCli(dataDir, io) : undefined;
		// Orca sets ORCA_CLI_COMMAND to the launcher's full path, and the policy matches by name only.
		if (linuxCli) setVars.ORCA_CLI_COMMAND = "orca";
		return linuxCli ? { metadataFile, socket, setVars, linuxCli } : { metadataFile, socket, setVars };
	} catch {
		return undefined;
	}
}

const ENV_TEMPLATE_SUFFIXES = new Set(["example", "sample", "template", "dist", "defaults", "vault"]);

/** A dotenv file name that is not a template (a name with a template suffix is skipped). */
export function isPlainEnvName(name: string): boolean {
	return /^\.env(\..+)?$/.test(name) && !ENV_TEMPLATE_SUFFIXES.has(name.slice(5));
}

// Linux cannot hide a file inside an allowed folder, so a plain .env in the start folder blocks bash.
// Names only, never contents; a link is the relocated state and passes.
export function plainEnvFiles(cwd: string): string[] {
	let names: string[];
	try {
		names = fs.readdirSync(cwd);
	} catch {
		return [];
	}
	return names
		.filter(isPlainEnvName)
		.filter((name) => {
			try {
				return fs.lstatSync(path.join(cwd, name)).isFile();
			} catch {
				return false;
			}
		})
		.sort();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---- macOS git write protection ----

// Seatbelt regex text for one literal path, matching any letter case (macOS disks ignore case).
function seatbeltRegexEscape(p: string): string {
	return p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pathRegex(p: string): string {
	return anyCase(seatbeltRegexEscape(p));
}

/**
 * The real temp folder for the dotenv-fixture rule, or undefined. A session started inside temp (a temp
 * worktree, a test project) gets no rule: its own project .env must stay denied.
 */
export function tmpDotenvDir(platform: NodeJS.Platform, realTmpdir: string, realCwd: string): string | undefined {
	if (platform !== "darwin") return undefined;
	return isWithin(realCwd, realTmpdir) ? undefined : realTmpdir;
}

/** Allows tests to write and read dotenv fixtures under the real temp folder; a later Seatbelt rule beats the base deny. */
export function tmpDotenvRule(realTmpdir: string): string {
	return `(allow file-read-data file-write* (regex #"^${seatbeltRegexEscape(realTmpdir)}/(.+/)?\\.env(\\.[^/]+)?$"))`;
}

function writeDeny(regex: string): string {
	return `(deny file-write* (regex #"^${regex}$"))`;
}

/**
 * Write-deny rules for the checkout a session runs in: its git config, hooks, modules, worktree
 * pointers and any nested .git, which tools outside the sandbox run or follow later. Reads stay
 * allowed, so git keeps working. Null when a path holds a character a Seatbelt string cannot carry.
 */
export function gitWriteDenyRules(input: { top: string; common: string; main: boolean; literals: readonly string[] }): string[] | null {
	const paths = [input.top, input.common, ...input.literals];
	if (paths.some((p) => /["\n\r\0]/.test(p))) return null;
	const c = pathRegex(input.common);
	const t = pathRegex(input.top);
	const subtree = "(/.*)?";
	const rules = [
		writeDeny(c),
		writeDeny(`${c}/${anyCase("config")}`),
		writeDeny(`${c}/${anyCase("hooks")}${subtree}`),
		writeDeny(`${c}/${anyCase("commondir")}`),
		writeDeny(`${c}/${pathRegex("config.worktree")}`),
		writeDeny(`${c}/${anyCase("modules")}${subtree}`),
		writeDeny(`${c}/${anyCase("worktrees")}/[^/]+/(${anyCase("commondir")}|${anyCase("gitdir")}|${pathRegex("config.worktree")})`),
		// A nested .git could be a planted repo whose config runs commands; a linked worktree's own .git is a pointer file.
		writeDeny(`${t}${input.main ? "/.+" : "(/.+)?"}/${pathRegex(".git")}${subtree}`),
		...input.literals.map((lit) => writeDeny(pathRegex(lit))),
	];
	return [...new Set(rules)];
}

// ---- the per-session profile ----

export interface SessionProfileInput {
	access: WorkdirAccess;
	platform: NodeJS.Platform;
	sockets: readonly string[];
	local?: PiLocalGrants;
	/** Canonical git paths a linked worktree needs (its index and branch tips live in the main repo). */
	extraAllow: readonly string[];
	/** macOS Seatbelt write-deny rules from gitWriteDenyRules. */
	gitRules: readonly string[];
	/** Linux: the project's own ~/.secrets/env/<project>, readable by the docker command sandbox only. */
	secretsEnvDir?: string;
	/** When given, deny-only command policies for commands it reports absent are left out. */
	commandPresent?: (name: string) => boolean;
	/** Lead sessions only: lets the orca CLI read its runtime metadata and reach Orca's socket. */
	orca?: OrcaRuntimeAccess;
	/** macOS: the real path of the temp folder, where dotenv fixtures are allowed. */
	realTmpdir?: string;
	/** Paths a lead gave itself with sandbox_grant; real paths, checked by checkLeadGrant. */
	leadGrants?: readonly LeadGrant[];
	/** macOS: the SSH agent socket for the ssh command sandbox, and the sockets denied to the session. */
	sshAgent?: SshAgentAccess;
	/** macOS: real paths of the public keys (sshPublicKeys), readable by the ssh command sandbox only. */
	sshPublicKeys?: readonly string[];
	/** macOS: real paths of the per-owner gh config folders (ghConfigDirs), readable by the gh command sandbox only. */
	ghConfigDirs?: readonly string[];
}

export interface GhConfigIo {
	realpath(p: string): string;
	isDirectory(p: string): boolean;
}

const defaultGhConfigIo: GhConfigIo = {
	realpath: (p) => fs.realpathSync(p),
	isDirectory: (p) => {
		try {
			return fs.statSync(p).isDirectory();
		} catch {
			return false;
		}
	},
};

/**
 * The gh config folders the write allowlist maps owners to, as real paths of existing folders. Seatbelt
 * matches the stored path, so a typed name (a composed ü where the disk has a decomposed one) is resolved first.
 */
export function ghConfigDirs(list: WriteAllowlist, io: GhConfigIo = defaultGhConfigIo): { dirs: string[]; missing: string[] } {
	const dirs = new Set<string>();
	const missing: string[] = [];
	if (!list.ok) return { dirs: [], missing };
	for (const folder of list.ghConfig.values()) {
		let real: string | undefined;
		try {
			real = io.realpath(folder);
		} catch {
			real = undefined;
		}
		// A missing folder grants nothing and is not denied either: the human gets a warning instead.
		if (real && io.isDirectory(real)) dirs.add(real);
		else missing.push(folder);
	}
	return { dirs: [...dirs], missing };
}

/**
 * Mapped folders a session could move out of the deny: the deny blocks reads and renames of the folder
 * itself, but a writable folder between a writable root and it can be renamed, and the rule matches by path.
 */
export function ghConfigRenameRisks(dirs: readonly string[], writableRoots: readonly string[]): string[] {
	return dirs.filter((dir) => {
		const parent = path.dirname(dir);
		return writableRoots.some((root) => parent !== root && (parent + "/").startsWith(root.replace(/\/$/, "") + "/"));
	});
}

// A mapped gh config often sits in a project folder session bash may read: deny it there, grant it to gh.
function addGhConfigDirs(profile: Json, filesystem: Json, dirs: readonly string[]): void {
	appendList(filesystem, "deny", dirs);
	const overrides = profile.platform_overrides;
	const commands = isPlainObject(overrides) && isPlainObject(overrides.macos) && isPlainObject(overrides.macos.command_policies) ? overrides.macos.command_policies.commands : undefined;
	const gh = isPlainObject(commands) ? commands.gh : undefined;
	const session = isPlainObject(gh) && isPlainObject(gh.from) ? gh.from.session : undefined;
	if (!isPlainObject(session) || !isPlainObject(session.sandbox)) return;
	appendList(session.sandbox, "fs_read", dirs);
}

type Json = Record<string, unknown>;

function child(obj: Json, key: string): Json {
	if (!isPlainObject(obj[key])) obj[key] = {};
	return obj[key] as Json;
}

function appendList(obj: Json, key: string, items: readonly unknown[]): void {
	if (items.length === 0) return;
	obj[key] = [...(Array.isArray(obj[key]) ? (obj[key] as unknown[]) : []), ...items];
}

// Without project access $WORKDIR is still the start folder (for example $HOME), so every list
// entry naming it goes; this mainly keeps the docker command sandbox off that folder.
function dropWorkdirEntries(value: unknown): void {
	if (Array.isArray(value)) {
		for (let i = value.length - 1; i >= 0; i--) {
			const entry = value[i];
			const raw = typeof entry === "string" ? entry : isPlainObject(entry) && typeof entry.path === "string" ? entry.path : undefined;
			if (raw !== undefined && /^\$WORKDIR(\/|$)/.test(raw)) value.splice(i, 1);
			else dropWorkdirEntries(entry);
		}
	} else if (isPlainObject(value)) {
		for (const v of Object.values(value)) dropWorkdirEntries(v);
	}
}

function isDenyOnly(policy: unknown): boolean {
	if (!isPlainObject(policy) || Object.keys(policy).join() !== "from") return false;
	const from = policy.from;
	return isPlainObject(from) && Object.keys(from).join() === "session" && from.session === "deny";
}

/**
 * True when PATH holds a copy of `name` that nono can resolve: a regular file this user may read
 * and run. macOS ships /usr/bin/sudo without read permission, so nono reports it as not found.
 */
export function commandOnPath(name: string, pathVar: string): boolean {
	return pathVar.split(path.delimiter).some((dir) => {
		if (!dir) return false;
		const candidate = path.join(dir, name);
		try {
			fs.accessSync(candidate, fs.constants.R_OK | fs.constants.X_OK);
			return fs.statSync(candidate).isFile();
		} catch {
			return false;
		}
	});
}

// The command sandbox inherits none of the session's system grants, so the loader and DNS files are listed here.
function orcaCommandSandbox(orca: OrcaRuntimeAccess, cli: OrcaLinuxCli): Json {
	return {
		fs_read: [cli.cliDir, ...cli.platformDirs, "/lib", "/lib64", "/usr/lib", "/etc/ssl"],
		fs_read_file: [orca.metadataFile, "/etc/ld.so.cache", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"],
		exec_paths: [path.join(cli.cliDir, "bin", "orca"), ...cli.platformDirs.map((dir) => path.join(dir, "runtimes"))],
		...(orca.socket ? { unix_socket_bind: [orca.socket] } : {}),
		environment: { allow_vars: ["PATH", "HOME", "USER", "LANG", "TERM", "TMPDIR", "ORCA_*"] },
	};
}

function addOrcaAccess(profile: Json, filesystem: Json, orca: OrcaRuntimeAccess, platform: NodeJS.Platform): void {
	appendList(filesystem, "read_file", [orca.metadataFile]);
	if (orca.socket) appendList(filesystem, "unix_socket", [orca.socket]);
	if (platform === "linux" && orca.linuxCli) {
		const commands = child(child(child(child(profile, "platform_overrides"), "linux"), "command_policies"), "commands");
		commands.orca = { from: { session: { sandbox: orcaCommandSandbox(orca, orca.linuxCli) } } };
	}
	const environment = child(profile, "environment");
	environment.set_vars = { ...(isPlainObject(environment.set_vars) ? environment.set_vars : {}), ...orca.setVars };
}

function addSeatbeltRules(profile: Json, input: SessionProfileInput): void {
	appendList(profile, "unsafe_macos_seatbelt_rules", input.gitRules);
	// A quote or line break would end the Seatbelt string early; no rule beats a broken one.
	if (input.realTmpdir && !/["\r\n]/.test(input.realTmpdir)) appendList(profile, "unsafe_macos_seatbelt_rules", [tmpDotenvRule(input.realTmpdir)]);
}

function isDirectory(target: string): boolean {
	try {
		return fs.statSync(target).isDirectory();
	} catch {
		return false;
	}
}

function addLeadGrants(profile: Json, filesystem: Json, grants: readonly LeadGrant[], platform: NodeJS.Platform): void {
	for (const g of grants) {
		// A path that vanished is skipped here; staleLeadGrants drops it before the next command.
		if (g.access === "write") {
			// Write grants name a folder; a file was refused when the grant was checked.
			if (!isDirectory(g.path)) continue;
			appendList(filesystem, "allow", [g.path]);
			// Linux cannot deny inside a granted folder; the walker and the re-check stand in for a rule.
			if (platform === "darwin") appendList(profile, "unsafe_macos_seatbelt_rules", [grantWriteDenyRule(g.path)]);
			continue;
		}
		const field = isDirectory(g.path) ? "read" : fs.existsSync(g.path) ? "read_file" : undefined;
		if (field) appendList(filesystem, field, [g.path]);
	}
}

// The deny is what keeps session bash off the agent; the socket goes only into an existing ssh policy.
// The guard launchers find node under $HOME/.nvm and the CLIs read the allowlist from the user's home. A
// caller's HOME must not reach them, and nono does not expand "$HOME" in set_vars, so the real path goes in.
function addGuardHome(profile: Json): void {
	const overrides = profile.platform_overrides;
	const commands = isPlainObject(overrides) && isPlainObject(overrides.macos) && isPlainObject(overrides.macos.command_policies) ? overrides.macos.command_policies.commands : undefined;
	for (const name of ["gh", "ssh"]) {
		const policy = isPlainObject(commands) ? commands[name] : undefined;
		const session = isPlainObject(policy) && isPlainObject(policy.from) ? policy.from.session : undefined;
		if (!isPlainObject(session) || !isPlainObject(session.sandbox)) continue;
		const environment = child(session.sandbox, "environment");
		environment.set_vars = { ...(isPlainObject(environment.set_vars) ? environment.set_vars : {}), HOME: os.userInfo().homedir };
	}
}

function addSshAgent(profile: Json, filesystem: Json, agent: SshAgentAccess): void {
	appendList(filesystem, "deny", agent.deny);
	const overrides = profile.platform_overrides;
	const commands = isPlainObject(overrides) && isPlainObject(overrides.macos) && isPlainObject(overrides.macos.command_policies) ? overrides.macos.command_policies.commands : undefined;
	const ssh = isPlainObject(commands) ? commands.ssh : undefined;
	const session = isPlainObject(ssh) && isPlainObject(ssh.from) ? ssh.from.session : undefined;
	if (!agent.socket || !isPlainObject(session) || !isPlainObject(session.sandbox)) return;
	const sandbox = session.sandbox;
	appendList(sandbox, "unix_socket_bind", [agent.socket]);
	const environment = child(sandbox, "environment");
	environment.set_vars = { ...(isPlainObject(environment.set_vars) ? environment.set_vars : {}), SSH_AUTH_SOCK: agent.socket };
}

// Only the ssh command sandbox: session bash never sees a key file, public or not.
function addSshPublicKeys(profile: Json, keys: readonly string[]): void {
	const overrides = profile.platform_overrides;
	const commands = isPlainObject(overrides) && isPlainObject(overrides.macos) && isPlainObject(overrides.macos.command_policies) ? overrides.macos.command_policies.commands : undefined;
	const ssh = isPlainObject(commands) ? commands.ssh : undefined;
	const session = isPlainObject(ssh) && isPlainObject(ssh.from) ? ssh.from.session : undefined;
	if (!isPlainObject(session) || !isPlainObject(session.sandbox)) return;
	appendList(session.sandbox, "fs_read_file", keys);
}

/** The profile one session runs with: pi-bash.json plus this session's grants. Returns a new object. */
export function buildSessionProfile(base: Json, input: SessionProfileInput): Json {
	const profile = structuredClone(base);
	if (input.access === "none") dropWorkdirEntries(profile);
	// nono skips a deny-only policy it cannot resolve and warns on every run; leaving it out is the
	// same policy without that line in every tool result.
	const commands = isPlainObject(profile.command_policies) && isPlainObject(profile.command_policies.commands) ? profile.command_policies.commands : {};
	if (input.commandPresent) {
		for (const [name, policy] of Object.entries(commands)) if (isDenyOnly(policy) && !input.commandPresent(name)) delete commands[name];
	}
	profile.meta = { ...(isPlainObject(profile.meta) ? profile.meta : {}), name: "pi-bash-session" };
	profile.workdir = { access: input.access };
	const filesystem = child(profile, "filesystem");
	for (const [field, entries] of Object.entries(input.local?.filesystem ?? {})) appendList(filesystem, field, entries ?? []);
	appendList(filesystem, "allow", input.extraAllow);
	appendList(filesystem, "unix_socket", input.sockets);
	if (input.orca) addOrcaAccess(profile, filesystem, input.orca, input.platform);
	if (input.platform === "darwin") addGuardHome(profile);
	if (input.platform === "darwin" && input.sshAgent) addSshAgent(profile, filesystem, input.sshAgent);
	if (input.platform === "darwin" && input.sshPublicKeys?.length) addSshPublicKeys(profile, input.sshPublicKeys);
	if (input.platform === "darwin" && input.ghConfigDirs?.length) addGhConfigDirs(profile, filesystem, input.ghConfigDirs);
	if (input.platform === "darwin") addSeatbeltRules(profile, input);
	addLeadGrants(profile, filesystem, input.leadGrants ?? [], input.platform);
	if (input.platform === "linux" && input.access === "readwrite" && input.secretsEnvDir) {
		const sandbox = child(child(child(child(child(child(child(child(profile, "platform_overrides"), "linux"), "command_policies"), "commands"), "docker"), "from"), "session"), "sandbox");
		appendList(sandbox, "fs_read", [input.secretsEnvDir]);
	}
	return profile;
}

/** Every folder the session's bash may write, for refusing a nono binary that sits inside one. */
export function profileWritableRoots(profile: Json, vars: PathVars, access: WorkdirAccess): string[] {
	const filesystem = isPlainObject(profile.filesystem) ? profile.filesystem : {};
	const roots: string[] = [];
	for (const field of ["allow", "write", "allow_file", "write_file"]) {
		for (const entry of Array.isArray(filesystem[field]) ? (filesystem[field] as unknown[]) : []) {
			const raw = typeof entry === "string" ? entry : isPlainObject(entry) && typeof entry.path === "string" ? entry.path : undefined;
			if (raw) roots.push(expandProfilePath(raw, vars));
		}
	}
	if (access === "readwrite") roots.push(vars.cwd);
	return roots;
}



// ---- lead grants (sandbox_grant) ----

/** pi-subagents puts this tag in every subagent system prompt (buildAgentPrompt); it is the hook for detecting child sessions. */
export const SUBAGENT_TAG = '<active_agent name="';

export type GrantAccess = "read" | "write";

export interface LeadGrant {
	path: string;
	reason: string;
	access: GrantAccess;
	/** Linux write grants: epoch ms after which the grant is dropped. */
	expiresAt?: number;
}

export interface LeadGrantContext {
	home: string;
	env: NodeJS.ProcessEnv;
	realpath: (p: string) => string;
	exists: (p: string) => boolean;
	/** Defaults to the running platform. */
	platform?: NodeJS.Platform;
	/** The session's own git common folder; a write grant never contains it. */
	ownGitCommon?: string;
	/** The folder that holds nono's binary; a write grant never contains it. */
	nonoDir?: string;
	/** Linux: the folder walker; defaults to scanGrantFolder on the real disk. */
	walk?: (root: string) => ScanResult;
}

// ---- the grant-folder walker (Linux) ----

export interface ScanEntry {
	name: string;
	dir: boolean;
	file: boolean;
}

export interface ScanIo {
	list(dir: string): ScanEntry[];
}

export interface ScanResult {
	/** Relative path of the first plain dotenv file. */
	plainEnv?: string;
	/** Relative path of the first .git entry (file or folder). */
	gitEntry?: string;
	/** Relative path of the first .git, .pi or .claude entry: what loads or runs code outside the sandbox. */
	readOnlyEntry?: string;
	/** More than SCAN_MAX_ENTRIES entries within SCAN_MAX_LEVELS levels. */
	capped: boolean;
	/** A folder the walker could not list; unknown content counts as a refusal. */
	unreadable?: string;
}

export const SCAN_MAX_LEVELS = 4;
export const SCAN_MAX_ENTRIES = 20_000;

const fsScanIo: ScanIo = {
	list: (dir) => fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory(), file: e.isFile() })),
};

/**
 * Looks for what Linux cannot hide or protect inside a granted folder: a plain dotenv file and a
 * .git entry. Links are not followed (a link is the relocated dotenv state). Skips the insides of
 * .git and node_modules. Stops at the cap with `capped`, so a huge folder is refused, not skipped.
 */
export function scanGrantFolder(root: string, io: ScanIo = fsScanIo): ScanResult {
	const result: ScanResult = { capped: false };
	let seen = 0;
	const queue: { dir: string; rel: string; level: number }[] = [{ dir: root, rel: "", level: 0 }];
	for (let next = queue.shift(); next; next = queue.shift()) {
		let entries: ScanEntry[];
		try {
			entries = io.list(next.dir);
		} catch {
			return { ...result, unreadable: next.dir };
		}
		for (const entry of entries) {
			if (++seen > SCAN_MAX_ENTRIES) return { ...result, capped: true };
			const rel = next.rel ? `${next.rel}/${entry.name}` : entry.name;
			if (READ_ONLY_NAMES.includes(entry.name)) result.readOnlyEntry ??= rel;
			if (entry.name === ".git") result.gitEntry ??= rel;
			else if (entry.file && isPlainEnvName(entry.name)) return { ...result, plainEnv: rel };
			else if (entry.dir && entry.name !== "node_modules" && next.level + 1 < SCAN_MAX_LEVELS) queue.push({ dir: path.join(next.dir, entry.name), rel, level: next.level + 1 });
		}
	}
	return result;
}

/** Why a scan result refuses a grant, or undefined. */
function scanProblem(scan: ScanResult, access: GrantAccess): string | undefined {
	if (scan.capped) return `the folder has more than ${SCAN_MAX_ENTRIES} entries within ${SCAN_MAX_LEVELS} levels (the scan cap); name a smaller folder`;
	if (scan.unreadable) return `the folder scan could not read ${scan.unreadable}`;
	if (scan.plainEnv) return `the folder holds a plain dotenv file (${scan.plainEnv}); Linux cannot hide it inside a granted folder`;
	if (access === "write" && scan.gitEntry) return `the folder holds a .git entry (${scan.gitEntry}); a write grant there could change what git runs`;
	if (access === "write" && scan.readOnlyEntry) return `the folder holds ${scan.readOnlyEntry}; Pi and Claude load code from it outside the sandbox`;
	return undefined;
}

export const LINUX_WRITE_TTL_MS = 60 * 60 * 1000;

// Linux has no deny list inside a granted folder, so the grant itself must be harmless: ~/server
// only, no plain dotenv, and for write no .git.
function checkLinuxGrant(real: string, access: GrantAccess, ctx: LeadGrantContext): string | undefined {
	const root = realOrRaw(ctx.realpath, writeRoots(ctx.home, "linux")[0]);
	if (!isWithin(real, root)) return `outside ${root}; Linux grants live inside it only`;
	if (real === root) return `${root} itself cannot be granted; name a folder inside it`;
	if (!isDirectory(real)) {
		if (access === "write") return "a write grant names a folder; name the folder instead of the file";
		return isPlainEnvName(path.basename(real)) ? "the file is a plain dotenv file; Linux cannot hide it" : undefined;
	}
	if (access === "write") {
		const part = real.split(path.sep).find((seg) => READ_ONLY_NAMES.includes(seg));
		if (part) return `the path has a ${part} part; ${READ_ONLY_NAMES.join(", ")} stay read-only`;
		const onPath = pathEntryInside(real, ctx, (p) => p);
		if (onPath) return onPath;
	}
	return scanProblem((ctx.walk ?? ((r: string) => scanGrantFolder(r)))(real), access);
}

export interface DroppedGrant {
	grant: LeadGrant;
	why: string;
}

/**
 * Grants that must go before the next command: the real path changed, a Linux write grant is
 * past its 60 minutes, or the folder now holds something the walker refuses.
 */
export function droppedLeadGrants(
	grants: readonly LeadGrant[],
	env: { realpath: (p: string) => string; platform: NodeJS.Platform; now: number; walk?: (root: string) => ScanResult; isDir?: (p: string) => boolean },
): DroppedGrant[] {
	const stale = new Set(staleLeadGrants(grants, env.realpath));
	const isDir = env.isDir ?? isDirectory;
	const out: DroppedGrant[] = [];
	for (const grant of grants) {
		if (stale.has(grant)) {
			out.push({ grant, why: `the real path of ${grant.path} changed` });
		} else if (env.platform === "linux") {
			if (grant.expiresAt !== undefined && grant.expiresAt <= env.now) {
				out.push({ grant, why: `the 60 minutes of the write grant on ${grant.path} ended` });
			} else {
				const problem = isDir(grant.path) ? scanProblem((env.walk ?? ((r: string) => scanGrantFolder(r)))(grant.path), grant.access) : undefined;
				if (problem) out.push({ grant, why: `${grant.path}: ${problem}` });
			}
		}
	}
	return out;
}

/** The only places a write grant may point, per platform. */
export function writeRoots(home: string, platform: NodeJS.Platform): string[] {
	return platform === "darwin" ? [path.join(home, "Projects"), path.join(home, "orca", "workspaces")] : [path.join(home, "server")];
}

const READ_ONLY_NAMES = [".git", ".pi", ".claude"];

/**
 * One Seatbelt rule: nothing named .git, .pi or .claude below a write grant is writable, in any
 * letter case. They run code later (git hooks and config, Pi extensions, Claude hooks). A linked
 * worktree's .git is a file, so the name is matched with or without a following folder.
 */
export function grantWriteDenyRule(realPath: string): string {
	const names = READ_ONLY_NAMES.map((n) => pathRegex(n)).join("|");
	return writeDeny(`${pathRegex(realPath)}(/.+)?/(${names})(/.*)?`);
}

/** Never granted, nor any folder that holds one: credentials, Pi/Orca/nono data, personal folders. */
export function protectedPaths(home: string, env: NodeJS.ProcessEnv): string[] {
	const underHome = (...rels: string[]) => rels.map((rel) => path.join(home, rel));
	return [
		...new Set([
			...underHome(...policy.credentialHomeDirs, ...policy.credentialHomeFiles),
			...underHome(".gnupg", ".secrets", ".netrc", ".docker", ".git-credentials", ".config/gh", ".config/nono"),
			...underHome(".pi/agent/auth.json", ".pi/agent/models.json", ".pi/agent/sandbox-run", ".pi/agent/sessions"),
			...underHome(".claude/.credentials.json", ".local/state/nono", "Library/Keychains"),
			orcaUserDataDir(env, home),
			// The vault stays readable through the base profile, so nothing under Documents needs a grant.
			...underHome("Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music", "Library"),
			"/Volumes",
		]),
	];
}

const UNSAFE_GRANT_CHARS = /[$~"'`\r\n\0]/;

function realOrRaw(realpath: (p: string) => string, p: string): string {
	try {
		return realpath(p);
	} catch {
		return p;
	}
}

// macOS volumes ignore letter case, so a different case must not slip past the list.
function overlaps(a: string, b: string): boolean {
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	return isWithin(x, y) || isWithin(y, x);
}

type GrantCheck = { ok: true; path: string } | { ok: false; reason: string };

/** The rules for one lead grant, on the real path. A refusal names its rule. */
export function checkLeadGrant(request: { path: string; access?: GrantAccess }, ctx: LeadGrantContext): GrantCheck {
	const raw = request.path;
	if (!path.isAbsolute(raw)) return { ok: false, reason: "the path must be absolute" };
	if (UNSAFE_GRANT_CHARS.test(raw)) return { ok: false, reason: "the path holds a character that is not allowed ($ ~ quote, backtick or line break)" };
	if (!ctx.exists(raw)) return { ok: false, reason: "the path does not exist" };
	let real: string;
	try {
		real = ctx.realpath(raw);
	} catch {
		return { ok: false, reason: "the path does not exist" };
	}
	if (UNSAFE_GRANT_CHARS.test(real)) return { ok: false, reason: "the real path holds a character that is not allowed ($ ~ quote, backtick or line break)" };
	// macOS firmlinks: /System/Volumes/Data/Users/<me> is the home folder under another name, and
	// realpath leaves it as it is, so no later check would see it.
	if (isWithin(real.toLowerCase(), "/system/volumes")) return { ok: false, reason: "/System/Volumes is another view of the disk and cannot be granted" };
	const realHome = realOrRaw(ctx.realpath, ctx.home);
	// Equal to the home folder or any folder above it (the root included).
	if (isWithin(realHome.toLowerCase(), real.toLowerCase())) {
		return { ok: false, reason: "the home folder or a parent of it cannot be granted" };
	}
	const realCaches = realOrRaw(ctx.realpath, path.join(ctx.home, "Library", "Caches"));
	const library = path.join(ctx.home, "Library");
	for (const entry of protectedPaths(ctx.home, ctx.env)) {
		for (const candidate of new Set([entry, realOrRaw(ctx.realpath, entry)])) {
			if (!overlaps(real, candidate)) continue;
			// ~/Library is protected except its caches; a grant inside Caches does not overlap anything else.
			if (entry === library && isWithin(real.toLowerCase(), realCaches.toLowerCase())) continue;
			return { ok: false, reason: `protected path: ${candidate}` };
		}
	}
	const access = request.access ?? "read";
	const refusal = (ctx.platform ?? process.platform) === "linux" ? checkLinuxGrant(real, access, ctx) : access === "write" ? checkWriteGrant(real, ctx) : undefined;
	if (refusal) return { ok: false, reason: refusal };
	return { ok: true, path: real };
}

// Write rules, on the real path. macOS ignores letter case, so every comparison lower-cases both sides.
function checkWriteGrant(real: string, ctx: LeadGrantContext): string | undefined {
	const platform = ctx.platform ?? process.platform;
	const lower = (p: string) => (platform === "darwin" ? p.toLowerCase() : p);
	const roots = writeRoots(ctx.home, platform).map((r) => realOrRaw(ctx.realpath, r));
	const root = roots.find((r) => isWithin(lower(real), lower(r)));
	if (!root) return `outside the write roots (${roots.join(", ")})`;
	if (lower(real) === lower(root)) return `${root} is a write root itself; name a folder inside it`;
	if (!isDirectory(real)) return "a write grant names a folder; name the folder instead of the file";
	const part = real.split(path.sep).find((seg) => READ_ONLY_NAMES.includes(seg.toLowerCase()));
	if (part) return `the path has a ${part} part; ${READ_ONLY_NAMES.join(", ")} stay read-only`;
	// A folder that only holds checkouts would let one grant reach all of them.
	let dir = real;
	let inCheckout = false;
	while (lower(dir) !== lower(root) && isWithin(lower(dir), lower(root))) {
		if (ctx.exists(path.join(dir, ".git"))) {
			inCheckout = true;
			break;
		}
		dir = path.dirname(dir);
	}
	if (!inCheckout) return "the folder is not a git checkout and not inside one; grant one checkout";
	if (ctx.ownGitCommon && isWithin(lower(ctx.ownGitCommon), lower(real))) return "the folder contains this session's own git folder (its commits would break)";
	if (ctx.nonoDir && isWithin(lower(ctx.nonoDir), lower(real))) return "the folder holds nono's binary";
	return pathEntryInside(real, ctx, lower);
}

// A writable PATH folder lets bash plant a binary that a later unsandboxed shell runs by name.
function pathEntryInside(real: string, ctx: LeadGrantContext, lower: (p: string) => string): string | undefined {
	for (const dir of (ctx.env.PATH ?? "").split(path.delimiter)) {
		if (!dir || !path.isAbsolute(dir)) continue;
		for (const candidate of new Set([dir, realOrRaw(ctx.realpath, dir)])) {
			if (isWithin(lower(candidate), lower(real))) return `the folder holds ${candidate}, which is on PATH`;
		}
	}
	return undefined;
}

/** Grants whose real path is no longer the one that was checked (a symlink swapped, a folder removed). */
export function staleLeadGrants(grants: readonly LeadGrant[], realpath: (p: string) => string): LeadGrant[] {
	return grants.filter((g) => {
		try {
			return realpath(g.path) !== g.path;
		} catch {
			return true;
		}
	});
}

export interface LeadToolFact {
	name: string;
	sourceInfo?: { path?: string; source?: string; baseDir?: string };
}

export interface LeadFacts {
	env: NodeJS.ProcessEnv;
	cwd: string;
	home: string;
	hasUI: boolean;
	mode?: string;
	/** Every tool registered in this session (pi.getAllTools()). */
	tools: readonly LeadToolFact[];
	/** This session's system prompt; undefined when it cannot be read. */
	systemPrompt?: string;
}

/**
 * True when this session's own `Agent` tool comes from a loaded pi-subagents extension. A subagent's
 * `Agent` (nested delegation) is injected by the runner as `<sdk:Agent>`, and the extension returns
 * early inside child sessions, so a child never owns one.
 */
export function ownsSubagentsAgentTool(tools: readonly LeadToolFact[]): boolean {
	const info = tools.filter((t) => t.name === "Agent").at(-1)?.sourceInfo;
	if (!info) return false;
	if ((info.path ?? "").startsWith("<")) return false;
	return [info.path, info.source, info.baseDir].some((v) => typeof v === "string" && /pi-subagents/i.test(v));
}

/**
 * Positive proof that a human drives this session. Every item must be present: an unknown value or a
 * missing marker is a "no". Returns the first missing proof.
 */
export function leadEvidence(f: LeadFacts): { ok: true } | { ok: false; missing: string } {
	const no = (missing: string) => ({ ok: false as const, missing });
	if (!f.hasUI) return no("no interactive UI in this session");
	if (f.env.WB_WORKER === "1") return no("worker session (WB_WORKER=1)");
	const handle = f.env.ORCA_TERMINAL_HANDLE;
	if (handle && !handle.startsWith("term_")) return no("Orca worker terminal handle");
	if (f.env.CMUX_PI_HOOKS_DISABLED === "1") return no("cmux worker (CMUX_PI_HOOKS_DISABLED=1)");
	if (!ownsSubagentsAgentTool(f.tools)) return no("no Agent tool from the pi-subagents extension in this session");
	if (f.systemPrompt === undefined) return no("the system prompt cannot be read");
	if (f.systemPrompt.includes(SUBAGENT_TAG)) return no("subagent session (its system prompt carries the subagent tag)");
	if (f.mode !== "tui" && !orcaLeadSession(f.env, f.cwd, f.home)) return no("neither a Pi TUI nor an Orca lead session");
	return { ok: true };
}

/** The `/sandbox` lines for a session's lead grants. */
export function leadGrantLines(grants: readonly LeadGrant[]): string[] {
	if (grants.length === 0) return ["Lead grants: none"];
	return ["Lead grants:", ...grants.map((g) => `  ${g.access} ${g.path} — ${g.reason}${g.expiresAt === undefined ? "" : ` (ends ${new Date(g.expiresAt).toISOString()})`}`)];
}
