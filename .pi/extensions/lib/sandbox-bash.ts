import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { WriteAllowlist } from "../../security/git-write-allowlist.ts";
import { policy } from "../../security/policy.ts";
import { defaultBaseProfilePath, expandProfilePath, isWithinRoot, type PiLocalGrants } from "./extension-helpers.ts";
import { PROTECTED_CONFIG_ENTRIES } from "./protected-config.ts";
import { ancestorsOf, linkedLocalPackages } from "./skill-audit-gate.ts";
import { SUBAGENT_TAG } from "./subagent-tag.ts";
import { isError, readConfig } from "./skill-import.ts";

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

// factoryOwnerDeny lives in the leaf module lib/factory-owner.ts (node builtins only) so the
// read-boundary guard does not depend on this file's heavy load graph; re-exported here so the
// profile callers and tests keep importing it from lib/sandbox-bash.ts.
export { factoryOwnerDeny } from "./factory-owner.ts";

// Folders any sandboxed command may write: a git dir below one could be forged, so it gets no extra write.
// /tmp is listed because tests in this repo create files there on purpose.
const SHARED_WRITE_ROOTS = [".", "$TMPDIR", "/tmp", "~/.npm"];

// Files here are run or loaded later by tools outside the sandbox.
const UNSAFE_HOME_DIRS = [".pi", "Library", ".config"];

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

// Variables that point git at another dir, program or config: an earlier segment
// of the same call can set them after the decision, and each one steers git away
// from the call's checkout.
const GIT_STEERING_VARS = [
	"CDPATH", "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CONFIG_PARAMETERS",
	"GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_SSH",
	"GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
	"GIT_CONFIG_NOSYSTEM",
];

// The fence's git env: an earlier segment of the call can turn a folder into a
// git dir after the decision, and only git itself can refuse it at run time.
// safe.bareRepository=explicit makes git refuse a bare repo it finds by walking
// the cwd; git reads env config last, so the repo's own config cannot undo it.
// The dropped variables point git at other dirs, programs or config. The old
// config pairs are replaced: the fence sets exactly one, so a planted pair
// cannot survive. Applied before any later GIT_CONFIG_* append, which then
// lands after this pair.
export function fenceGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const next: NodeJS.ProcessEnv = { ...env };
	for (const name of GIT_STEERING_VARS) delete next[name];
	for (const name of Object.keys(next)) {
		if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(name)) delete next[name];
	}
	next.GIT_CONFIG_COUNT = "1";
	next.GIT_CONFIG_KEY_0 = "safe.bareRepository";
	next.GIT_CONFIG_VALUE_0 = "explicit";
	return next;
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
		...resolvePaths(SHARED_WRITE_ROOTS, vars),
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

// macOS disks ignore letter case, so a pointer spelled COMMONDIR is the same file to git.
export function anyCase(pattern: string): string {
	return pattern.replace(/[A-Za-z]/g, (char) => `[${char.toLowerCase()}${char.toUpperCase()}]`);
}

/** Seatbelt refuses any string or regex text longer than this ("Error reading string"; measured 2026-12-02). */
export const SEATBELT_STRING_MAX = 1023;
/** A path this long always fits, whatever its letters (4 chars each): the longest rule is the subagent-schedules deny. */
export const SEATBELT_SAFE_PATH_CHARS = 230;

/** A folder a rule can be long because of: the label names it in the message, the path is measured. */
export type LimitSubject = { label: string; path: string };

/** Why the rules cannot be loaded, or undefined. `subject` names the path that made them long:
 * one folder, or a list whose longest path is named — the longest rule comes from the longest
 * path, so a list lets the caller offer every folder it knows and the message names the right one. */
export function seatbeltRuleLimitProblem(rules: readonly string[], subject?: LimitSubject | readonly LimitSubject[]): string | undefined {
	let longest = 0;
	for (const rule of rules) {
		for (const m of rule.matchAll(/#"([^"]*)"|\(\s*(?:literal|subpath|prefix)\s+"([^"]*)"/g)) longest = Math.max(longest, (m[1] ?? m[2] ?? "").length);
	}
	if (longest <= SEATBELT_STRING_MAX) return undefined;
	const subjects = subject ? (Array.isArray(subject) ? [...subject] : [subject]) : [];
	let where = "";
	if (subjects.length) {
		const longestSubject = subjects.reduce((a, b) => (b.path.length > a.path.length ? b : a));
		where = `The ${longestSubject.label} ${longestSubject.path} is ${longestSubject.path.length} chars. `;
	}
	return `a Seatbelt rule is ${longest} chars; macOS accepts at most ${SEATBELT_STRING_MAX}. ${where}Rules match every letter case, so each letter costs 4 chars. Paths up to ${SEATBELT_SAFE_PATH_CHARS} chars always fit. Start pi from a shorter path, or move the folder named above to a shorter path, for example a worktree at .worktrees/<short-name>.`;
}

/** The folders whose paths can make a session rule long: the session folder, the extras the
 * caller knows (the git top folder, the session repo's worktree folders), and the library repo
 * named in skill-import.json. The longest of them names the long rule. */
export function limitSubjects(cwd: string, agentDir: string, extras: readonly LimitSubject[] = []): LimitSubject[] {
	const subjects: LimitSubject[] = [{ label: "start folder", path: cwd }, ...extras];
	const config = readConfig(agentDir);
	if (!isError(config)) subjects.push({ label: "library repo", path: path.resolve(config.libraryRepo) });
	return subjects;
}

/** The limit subjects of a session: the session folder, the git top folder when the session is
 * in a repo, the repo's worktree folders (the pointer literals named `.git`), and the library
 * repo named in skill-import.json. */
export function sessionLimitSubjects(cwd: string, agentDir: string, top: string | undefined, literals: readonly string[] = []): LimitSubject[] {
	const extras: LimitSubject[] = [];
	if (top) extras.push({ label: "git top folder", path: top });
	for (const lit of literals) {
		if (path.basename(lit) === ".git") extras.push({ label: "git worktree folder", path: path.dirname(lit) });
	}
	return limitSubjects(cwd, agentDir, extras);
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

/** The realpath default every socket deny uses: the real path, or the literal when realpath fails. */
const literalFallbackRealpath: (p: string) => string = (p) => {
	try {
		return fs.realpathSync(p);
	} catch {
		return p;
	}
};

/**
 * The cmux control socket, denied to the session's bash: cmux runs whatever a socket client asks
 * (new-split --command, typed shell lines), so bash must never reach it. Orchestration goes through
 * the cmux_orchestrate tool, which runs in the pi process, outside nono.
 * macOS: one deny blocks connect at both the filesystem and network layers (nono profile guide,
 * "Blocking container access"); Linux: pathname sockets are default-deny under af_unix_mediation,
 * so dropping the old grant is what closes it there. A realpath failure falls back to the literal
 * path — never to no deny at all.
 */
export function cmuxSocketDeny(
	env: NodeJS.ProcessEnv,
	realpath: (p: string) => string = literalFallbackRealpath,
): string[] {
	const canonical = path.join(os.userInfo().homedir, ".local", "state", "cmux");
	// The literal path and its real path: a symlinked ~/.local must not let the socket through.
	const deny = new Set([canonical, realpath(canonical)]);
	const fromEnv = env.CMUX_SOCKET_PATH;
	// Both the written and the real path, as for the canonical folder.
	if (fromEnv && path.isAbsolute(fromEnv)) {
		deny.add(fromEnv);
		deny.add(realpath(fromEnv));
	}
	return [...deny];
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
 * The socket comes from SSH_AUTH_SOCK, then `launchctl getenv` (a Pi started from the Dock has no SSH_AUTH_SOCK), then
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
	const count = (n: number) => `${n} ${n === 1 ? "repo" : "repos"}`;
	let state = /is missing$/.test(list.ok ? "" : list.reason) ? "missing" : "invalid";
	if (list.ok) {
		const hosts = [...list.sshHosts].map(([host, repos]) => `${host} (${count(repos.size)})`);
		state = count(list.repos.size) + (hosts.length ? `; ssh hosts: ${hosts.join(", ")}` : "");
	}
	return `Git guards: ssh (${socket}), gh; write allowlist: ${state}`;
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
export function seatbeltRegexEscape(p: string): string {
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

/**
 * Per-session write and link denies for the skill-audit trust store (N2, review 3), from the
 * session's real cwd and the agent dir. A static profile rule would match every `.pi` on the
 * machine and break temp fixtures, `git clone` and `git worktree add`. Rules: every `.pi`
 * entry at any depth under cwd (rename, remove, create — F1, review 4: a parent-checkout
 * session must not swap a nested worktree's `.pi`), any `.pi/skill-audit` folder or content
 * at any depth under cwd (nested worktrees), any `.pi/subagent-schedules` folder or content
 * at any depth under cwd (B2, review 4 — pi-subagents re-arms those files on every session
 * start and fires them from its own timer), any protected-config entry
 * (PROTECTED_CONFIG_ENTRIES — code and rules that later sessions load, execute or route;
 * a sandboxed rewrite of them would reach live config at the next sync) or its content at
 * any depth under cwd, and `<agentDir>/skill-audit` plus `<agentDir>/skill-import.json`.
 * Skill roots (`.pi/skills`, `.pi/skill-library`, `.agents/skills` at any depth under cwd,
 * `<agentDir>/skills`, `<agentDir>/skill-library`) are write-denied too: a skill's approved
 * permissions run its scripts outside the sandbox after a hash check, and bash must not
 * swap a script between that check and the spawn. Skills change through the file tools
 * and a re-audit, never through bash.
 * A package linked in the global settings is a trust root outside those `.pi` denies — a
 * session whose write reach covers it can swap the whole folder — so each of its folders
 * from the package up to the cwd also gets an exact-path write deny: renaming or removing
 * the folder is denied, creating files inside it stays allowed (F3, review round 2).
 * Bracket classes, no inline flags, after the cwd. Null when
 * a path holds a character a Seatbelt string cannot carry: no rule beats a broken profile.
 */
export function auditSeatbeltRules(realCwd: string, agentDir: string): string[] | null {
if ([realCwd, agentDir].some((p) => p === "" || /["\r\n\0]/.test(p))) return null;
// F2 (review 4): the anchors are case-insensitive like the rest of each rule —
// macOS disks ignore case, so another spelling of the same path must not slip past.
const cwd = pathRegex(realCwd);
const agent = pathRegex(agentDir);
	const dotPi = `\\.${anyCase("pi")}`;
	const auditDir = anyCase("skill-audit");
	const scheduleDir = anyCase("subagent-schedules");
	const cwdEntry = `^${cwd}/(.*/)?${dotPi}$`;
	const cwdAudit = `^${cwd}/(.*/)?${dotPi}/${auditDir}(/.*)?$`;
	const cwdSchedule = `^${cwd}/(.*/)?${dotPi}/${scheduleDir}(/.*)?$`;
	// Dots are regex metacharacters, so each entry's `.` is escaped like every other rule
	// escapes it: a single backslash, which the Seatbelt `#"..."` literal passes through raw.
	// One rule per entry: a single alternation of all entries adds ~585 chars to the cwd regex and
	// hits Seatbelt's 1023-char string limit at ~110-140 chars of cwd.
	const cwdConfigs = PROTECTED_CONFIG_ENTRIES.map((e) => `^${cwd}/(.*/)?${dotPi}/${anyCase(e).replace(/\./g, "\\.")}(/.*)?$`);
	const cwdSkills = ["skills", "skill-library"].map((e) => `^${cwd}/(.*/)?${dotPi}/${anyCase(e)}(/.*)?$`);
	const cwdAgentsSkills = `^${cwd}/(.*/)?\\.${anyCase("agents")}/${anyCase("skills")}(/.*)?$`;
	const agentSkills = ["skills", "skill-library"].map((e) => `^${agent}/${anyCase(e)}(/.*)?$`);
	const agentAudit = `^${agent}/${auditDir}(/.*)?$`;
	const agentConfig = `^${agent}/${anyCase("skill-import.json")}$`;
	const cwdAgentsEntry = `^${cwd}/(.*/)?\\.${anyCase("agents")}$`;
	const rules = [`(deny file-write* (regex #"${cwdEntry}"))`, `(deny file-write* (regex #"${cwdAgentsEntry}"))`];
	for (const regex of [cwdAudit, cwdSchedule, ...cwdConfigs, ...cwdSkills, cwdAgentsSkills, agentAudit, agentConfig, ...agentSkills]) {
		for (const op of ["file-write*", "file-link"]) rules.push(`(deny ${op} (regex #"${regex}"))`);
	}
	// F3 (review round 2): a linked package is the first skill root another session can
	// replace wholesale — its write reach covers the package and the folders between its
	// cwd and the package — so every folder from the package up to this session's cwd gets
	// an exact-path write deny: `mv P x; mv forged P` stops at the first rename.
	const linked: string[] = [];
	for (const pkg of linkedLocalPackages(agentDir)) {
		for (const target of ancestorsOf(pkg)) {
			// Only folders at or below the cwd are in this session's write reach; denying the
			// rest would only spend Seatbelt rules.
			if (!isWithinRoot(target, realCwd)) continue;
			if (/["\r\n\0]/.test(target)) return null;
			linked.push(`(deny file-write* (regex #"^${pathRegex(target)}$"))`);
		}
	}
	// Two linked packages can share ancestors; one rule per folder is enough.
	for (const rule of new Set(linked)) rules.push(rule);
	// The session folder and the library repo with its worktrees are trusted by path (the
	// project approval list); none of them may be moved away and replaced. The library's
	// worktree records get the record denies from every session, not only one started in the
	// library itself: a session in a parent folder would otherwise be able to move a forged
	// record in that the next session started there trusts.
	const library = libraryTrust(agentDir);
	if (!library) return null;
	if (!appendUnique(rules, folderSwapRules([realCwd, ...library.folders]))) return null;
	if (library.common !== undefined && !appendUnique(rules, gitRecordDenyRules(library.common))) return null;
	return rules;
}

// A path a Seatbelt string cannot carry, as a short phrase, or undefined when it can.
const uncarryablePath = (p: string): string | undefined => (/["\r\n\0]/.test(p) ? `a quote or line break in ${p}` : undefined);

// The first uncarryable path among the anchors and the in-reach linked-package folders, in the
// order auditSeatbeltRules checks them, or undefined.
function uncarryableAnchorOrPackage(cwd: string, agentDir: string): string | undefined {
	for (const target of [cwd, agentDir]) {
		const problem = uncarryablePath(target);
		if (problem) return problem;
	}
	for (const pkg of linkedLocalPackages(agentDir)) {
		for (const target of ancestorsOf(pkg)) {
			if (!isWithinRoot(target, cwd)) continue;
			const problem = uncarryablePath(target);
			if (problem) return problem;
		}
	}
	return undefined;
}

// The cause of a null from auditSeatbeltRules, as a short phrase that names the failing path.
// Called only after a null return, so it re-derives the cause cheaply instead of building and
// matching the whole rule list again; the checks run in the order audit returns null in.
export function trustStoreRulesProblem(cwd: string, agentDir: string): string {
	const noCause = `cause not found; check the libraryRepo path in ${path.join(agentDir, "skill-import.json")} and the session folder path`;
	const anchors = uncarryableAnchorOrPackage(cwd, agentDir);
	if (anchors) return anchors;
	const config = readConfig(agentDir);
	if (isError(config)) return noCause;
	const configured = path.resolve(config.libraryRepo);
	const configuredProblem = uncarryablePath(configured);
	if (configuredProblem) return configuredProblem;
	const library = fs.existsSync(configured) ? canonicalPath(configured) : undefined;
	if (library === undefined) return noCause;
	const libraryProblem = uncarryablePath(library);
	if (libraryProblem) return libraryProblem;
	const gitEntry = path.join(library, ".git");
	// A git entry that is a file (the library itself a worktree) has no records to read.
	if (!isRealDirectory(gitEntry)) return noCause;
	const records = gitPointerLiterals(gitEntry);
	if (!records) return `cannot read the library worktree list ${path.join(gitEntry, "worktrees")}`;
	for (const record of records) {
		if (path.basename(record) !== ".git") continue;
		const worktree = uncarryablePath(path.dirname(record));
		if (worktree) return worktree;
	}
	return noCause;
}

// The real spelling of a path whose tail may not exist: the deepest existing ancestor,
// realpath'd, plus the remaining parts. Seatbelt matches real paths, so a deny must cover
// where the disk will actually put a folder the spelling names through a symlink.
function realSpelling(target: string): string {
	let existing = target;
	const tail: string[] = [];
	while (!fs.existsSync(existing)) {
		const parent = path.dirname(existing);
		if (parent === existing) return target;
		tail.unshift(path.basename(existing));
		existing = parent;
	}
	return path.join(canonicalPath(existing), ...tail);
}

/**
 * The spelling a path resolves to when one of its components is a symlink: the symlink is
 * replaced by its readlink target (resolved against its own folder) and the walk continues
 * there, so a missing library behind a dangling link is denied where the link points, not only
 * at the link spelling — a forged repo created at the target would otherwise inherit the trust.
 * Nested links follow recursively (bounded); undefined when no component is a symlink.
 */
function danglingSpelling(target: string, depth = 0): string | undefined {
	if (depth > 20) return undefined;
	let parts = target.split(path.sep).filter(Boolean);
	let prefix = path.parse(target).root;
	for (let steps = 0; steps < 200 && parts.length > 0; steps++) {
		const candidate = path.join(prefix, parts[0]);
		let stats: fs.Stats;
		try {
			stats = fs.lstatSync(candidate);
		} catch {
			parts = parts.slice(1); // a missing tail stays as written
			continue;
		}
		if (!stats.isSymbolicLink()) {
			prefix = candidate;
			parts = parts.slice(1);
			continue;
		}
		let link: string;
		try {
			link = fs.readlinkSync(candidate);
		} catch {
			return undefined;
		}
		const resolved = path.resolve(path.dirname(candidate), link);
		const inner = danglingSpelling(resolved, depth + 1);
		const rest = parts.slice(1);
		return `${inner ?? resolved}${rest.length ? path.sep + rest.join(path.sep) : ""}`;
	}
	return undefined;
}

// The library repo the human named in skill-import.json, read once: the folders the project
// approval list trusts by their path, and the common dir whose worktree records the record
// denies must cover. The configured spelling always counts, a missing repo included:
// Seatbelt matches real paths, but a folder swapped into the spelled path — or sitting at the
// link itself, when the spelling runs through a symlink — must not be able to inherit trust;
// a missing library is also covered at its real spelling, records included, so a forged repo
// cannot be created where the link points. A git entry that is not a folder (the library
// itself is a worktree, or a plain folder) lists no worktree records, but its path still
// gets the record denies; an unreadable worktree record list is unknown, so null.
function libraryTrust(agentDir: string): { folders: string[]; common?: string } | null {
	const config = readConfig(agentDir);
	if (isError(config)) return { folders: [] };
	// path.resolve keeps the human's spelling without following symlinks; the real spellings
	// below add where the disk actually puts (or would put) the folder.
	const folders = new Set<string>([path.resolve(config.libraryRepo)]);
	if (fs.existsSync(config.libraryRepo)) {
		const library = canonicalPath(config.libraryRepo);
		folders.add(library);
		const gitEntry = path.join(library, ".git");
		if (isRealDirectory(gitEntry)) {
			// Reading records under a .git file fails with ENOTDIR, which would block bash in
			// every session on the machine: a library that is itself a worktree still counts,
			// with no records read — the .git entry still gets the record denies.
			const records = gitPointerLiterals(gitEntry);
			if (!records) return null;
			for (const record of records.filter((record) => path.basename(record) === ".git")) folders.add(path.dirname(record));
		}
		return { folders: [...folders], common: gitEntry };
	}
	// Missing: also deny where the folder would really land, records included.
	const real = realSpelling(path.resolve(config.libraryRepo));
	folders.add(real);
	// A dangling symlink component points somewhere else: a forged repo created at the link's
	// target would inherit the trust, so the target is denied too.
	const dangling = danglingSpelling(path.resolve(config.libraryRepo));
	if (dangling) folders.add(dangling);
	return { folders: [...folders], common: path.join(real, ".git") };
}

// Appends rules the list does not already hold; false when the extra list is null — a rule
// that cannot be built beats a partial list.
function appendUnique(rules: string[], extra: string[] | null): boolean {
	if (!extra) return false;
	for (const rule of extra) if (!rules.includes(rule)) rules.push(rule);
	return true;
}

/** Refreshed audit rules: the old list first — a rule is never dropped — then the rebuilt
 * list's rules the old one lacked, in rebuilt order. */
export function mergeRefreshedAuditRules(oldRules: readonly string[], rebuilt: readonly string[]): string[] {
	return [...oldRules, ...rebuilt.filter((rule) => !oldRules.includes(rule))];
}

export function writeDeny(regex: string): string {
	return `(deny file-write* (regex #"^${regex}$"))`;
}

export function readWriteDeny(regex: string): string {
	return `(deny file-read-data file-write* (regex #"^${regex}$"))`;
}

/**
 * Write denies for a git folder's worktree records: the records folder, each one-segment
 * record folder and the record files. `isWorktreeOf` grants the library trust only through a
 * record directly under `.git/worktrees/` whose `gitdir` points back at the checkout, and
 * Seatbelt checks only a rename's source and target paths, never the parent — so without the
 * folder denies a complete forged record can be moved in whole and a later session trusts
 * the forged checkout. The same exact denies stop `chmod 000` on the records folder, which
 * would otherwise block bash machine-wide (an unreadable record list fails every session's
 * rules). Children of a record stay writable: git writes a linked worktree's HEAD, index and
 * logs there. Null when the path cannot be carried in a Seatbelt string.
 */
export function gitRecordDenyRules(common: string): string[] | null {
	if (/["\r\n\0]/.test(common)) return null;
	const c = pathRegex(common);
	return [
		writeDeny(c),
		writeDeny(`${c}/${anyCase("worktrees")}`),
		writeDeny(`${c}/${anyCase("worktrees")}/[^/]+`),
		writeDeny(`${c}/${anyCase("worktrees")}/[^/]+/(${anyCase("commondir")}|${anyCase("gitdir")}|${pathRegex("config.worktree")})`),
	];
}

/**
 * Exact-path write denies on each folder and every folder above it (not `/`): Seatbelt checks a
 * rename's source and target paths, never the parent, so a granted folder can otherwise be moved
 * away and a forged one moved in. Files inside stay writable. Null when a path cannot be a rule.
 */
export function folderSwapRules(folders: readonly string[]): string[] | null {
	const out = new Set<string>();
	for (const folder of folders) {
		for (const target of ancestorsOf(folder)) {
			if (target === path.parse(target).root) continue;
			if (/["\r\n\0]/.test(target)) return null;
			out.add(writeDeny(pathRegex(target)));
		}
	}
	return [...out];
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
	// The record denies spread first, so the common dir stays the first rule as before.
	const records = gitRecordDenyRules(input.common);
	if (!records) return null;
	const rules = [
		...records,
		writeDeny(`${c}/${anyCase("config")}`),
		writeDeny(`${c}/${anyCase("hooks")}${subtree}`),
		writeDeny(`${c}/${anyCase("commondir")}`),
		writeDeny(`${c}/${pathRegex("config.worktree")}`),
		writeDeny(`${c}/${anyCase("modules")}${subtree}`),
		// A nested .git could be a planted repo whose config runs commands; a linked worktree's own .git is a pointer file.
		writeDeny(`${t}${input.main ? "/.+" : "(/.+)?"}/${pathRegex(".git")}${subtree}`),
		...input.literals.map((lit) => writeDeny(pathRegex(lit))),
	];
	// The checkout and each worktree folder: a pointer-file deny alone lets bash move the folder.
	const folders = [input.top, ...input.literals.filter((lit) => path.basename(lit) === ".git").map((lit) => path.dirname(lit))];
	const swap = folderSwapRules(folders);
	if (!swap) return null;
	return [...new Set([...rules, ...swap])];
}

// ---- the per-session profile ----

/** The home folder's children a human session may read, listed once at session start. */
export interface HumanReach {
	/** The REAL path of the home folder. */
	home: string;
	/** Folders to grant read. */
	read: string[];
	/** Regular files to grant read. */
	readFile: string[];
}

export interface SessionProfileInput {
	access: WorkdirAccess;
	platform: NodeJS.Platform;
	/** Human read reach; absent means the agent render. Ignored off macOS. */
	humanReach?: HumanReach;
	/** Paths denied to session bash: the cmux control socket (cmuxSocketDeny). */
	cmuxDeny: readonly string[];
	/** Paths denied to session bash: the software-factory owner folder (factoryOwnerDeny). */
	factoryOwnerDeny: readonly string[];
	local?: PiLocalGrants;
	/** Canonical git paths a linked worktree needs (its index and branch tips live in the main repo). */
	extraAllow: readonly string[];
	/** macOS Seatbelt write-deny rules from gitWriteDenyRules. */
	gitRules: readonly string[];
	/** Linux: the project's own ~/.secrets/env/<project>, readable by the docker command sandbox only. */
	secretsEnvDir?: string;
	/** When given, deny-only command policies for commands it reports absent are left out. */
	commandPresent?: (name: string) => boolean;
	/** macOS Seatbelt deny rules from auditSeatbeltRules (the skill-audit trust store). */
	auditRules?: readonly string[];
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

function addSeatbeltRules(profile: Json, input: SessionProfileInput): void {
	appendList(profile, "unsafe_macos_seatbelt_rules", input.gitRules);
	// A quote or line break would end the Seatbelt string early; no rule beats a broken one.
	if (input.realTmpdir && !/["\r\n]/.test(input.realTmpdir)) appendList(profile, "unsafe_macos_seatbelt_rules", [tmpDotenvRule(input.realTmpdir)]);
	appendList(profile, "unsafe_macos_seatbelt_rules", input.auditRules ?? []);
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
	for (const name of ["gh", "ssh", "glab"]) {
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

/** Every Seatbelt rule of the profile: the top-level list and the macOS override. */
function allSeatbeltRules(profile: Json): string[] {
	const overrides = isPlainObject(profile.platform_overrides) && isPlainObject(profile.platform_overrides.macos) ? profile.platform_overrides.macos : {};
	const top = Array.isArray(profile.unsafe_macos_seatbelt_rules) ? profile.unsafe_macos_seatbelt_rules : [];
	const mac = Array.isArray(overrides.unsafe_macos_seatbelt_rules) ? overrides.unsafe_macos_seatbelt_rules : [];
	return [...top, ...mac].filter((r): r is string => typeof r === "string");
}

// Every policy credential path under a home, rendered whether or not it exists: a folder created
// later must still be denied, and nono accepts a deny for a missing path.
// The fence's extra entries join them, except the ones in nono's own state folder: human reach
// never grants it, and a deny overlapping it must not risk the profile.
function credentialDenyPaths(home: string): string[] {
	const extras = FENCE_EXTRA_CREDENTIAL_DIRS.filter((entry) => entry !== ".local/state" && !entry.startsWith(".local/state/"));
	const entries = [...policy.credentialHomeDirs, ...policy.credentialHomeFiles, ...extras];
	return [...new Set(entries)].map((entry) => path.join(home, entry));
}

// One Seatbelt read-deny rule per credential dir name (that folder at any depth, and everything
// in it). The credential extensions get no rule: the same extension also ends CA bundles and
// presentation files under the home, and a tool call naming such a file is refused before bash
// runs, so the rule would only block programs that open one without naming it.
function humanReachSeatbeltRules(home: string): string[] {
	const prefix = pathRegex(home);
	const rules: string[] = [];
	for (const name of policy.credentialDirNames) {
		rules.push(`(deny file-read-data (regex #"^${prefix}/(.+/)?${anyCase(seatbeltRegexEscape(name))}(/.*)?$"))`);
	}
	return rules;
}

function addHumanReach(profile: Json, filesystem: Json, input: SessionProfileInput): void {
	const reach = input.humanReach;
	if (!reach || input.platform !== "darwin") return;
	// A quote, line break or $ would end the Seatbelt string early or expand; no human reach beats a broken rule.
	if (/["\r\n$]/.test(reach.home)) return;
	appendList(filesystem, "read", reach.read);
	appendList(filesystem, "read_file", reach.readFile);
	appendList(filesystem, "deny", credentialDenyPaths(reach.home));
	appendList(profile, "unsafe_macos_seatbelt_rules", humanReachSeatbeltRules(reach.home));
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
	appendList(filesystem, "deny", input.cmuxDeny);
	appendList(filesystem, "deny", input.factoryOwnerDeny);
	if (input.platform === "darwin") addGuardHome(profile);
	if (input.platform === "darwin" && input.sshAgent) addSshAgent(profile, filesystem, input.sshAgent);
	if (input.platform === "darwin" && input.sshPublicKeys?.length) addSshPublicKeys(profile, input.sshPublicKeys);
	if (input.platform === "darwin" && input.ghConfigDirs?.length) addGhConfigDirs(profile, filesystem, input.ghConfigDirs);
	if (input.platform === "darwin") addSeatbeltRules(profile, input);
	addLeadGrants(profile, filesystem, input.leadGrants ?? [], input.platform);
	addHumanReach(profile, filesystem, input);
	// Backstop for every re-render (new worktree pointer, lead grant): a rule nono cannot load must not be written.
	if (input.platform === "darwin") {
		const tooLong = seatbeltRuleLimitProblem(allSeatbeltRules(profile));
		if (tooLong) throw new Error(tooLong);
	}
	if (input.platform === "linux" && input.access === "readwrite" && input.secretsEnvDir) {
		const sandbox = child(child(child(child(child(child(child(child(profile, "platform_overrides"), "linux"), "command_policies"), "commands"), "docker"), "from"), "session"), "sandbox");
		appendList(sandbox, "fs_read", [input.secretsEnvDir]);
	}
	return profile;
}

// ---- human read reach ----

/** The filesystem surface listHumanReach needs; the default is node:fs sync, tests inject a fake tree. */
export interface ReachIo {
	readdir(p: string): string[];
	lstat(p: string): { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean };
	realpath(p: string): string;
	stat(p: string): { isDirectory(): boolean; isFile(): boolean };
}

const defaultReachIo: ReachIo = {
	readdir: (p) => fs.readdirSync(p),
	lstat: (p) => fs.lstatSync(p),
	realpath: (p) => fs.realpathSync(p),
	stat: (p) => fs.statSync(p),
};

// A name holding $, a quote, a backtick or a line break is skipped: nono expands $ and a quote
// would break a rule.
const unsafeNameChars = ["$", '"', "'", "`", "\n", "\r"];
const hasUnsafeName = (name: string) => unsafeNameChars.some((c) => name.includes(c));

// What a home child is for reach: its own type, or its link target's when that target is a safe
// place inside home. undefined means skip (unreadable, dangling, outside home, nono state).
function reachType(childPath: string, home: string, io: ReachIo): { isDirectory(): boolean; isFile(): boolean } | undefined {
	try {
		const stats = io.lstat(childPath);
		if (!stats.isSymbolicLink()) return stats;
		const target = io.realpath(childPath);
		if (target === home || !isWithin(target, home) || isNonoStateReach(target, home)) return undefined;
		return io.stat(target);
	} catch {
		return undefined;
	}
}

// A link may not carry a grant onto nono's state folder: to it, into it, or to its parent.
function isNonoStateReach(target: string, home: string): boolean {
	const local = path.join(home, ".local");
	return target === local || isWithin(target, path.join(local, "state"));
}

/**
 * Lists the home folder's children once: every child of home except .local, plus every child of
 * home/.local except state (nono refuses a grant overlapping its own state folder). Folders go to
 * read, regular files to readFile; a symlink is kept under its own path only when its real target
 * exists and lies strictly inside home. An unreadable home gives empty lists; an unreadable
 * home/.local gives the home part only.
 */
export function listHumanReach(home: string, io: ReachIo = defaultReachIo): HumanReach {
	const read: string[] = [];
	const readFile: string[] = [];
	const classify = (childPath: string): void => {
		if (hasUnsafeName(path.basename(childPath))) return;
		const type = reachType(childPath, home, io);
		if (type?.isDirectory()) read.push(childPath);
		else if (type?.isFile()) readFile.push(childPath);
	};
	let homeChildren: string[];
	try {
		homeChildren = io.readdir(home);
	} catch {
		return { home, read: [], readFile: [] };
	}
	for (const name of homeChildren) {
		if (name === ".local") continue;
		classify(path.join(home, name));
	}
	let localChildren: string[];
	try {
		localChildren = io.readdir(path.join(home, ".local"));
	} catch {
		localChildren = [];
	}
	for (const name of localChildren) {
		if (name === "state") continue;
		classify(path.join(home, ".local", name));
	}
	read.sort();
	readFile.sort();
	return { home, read, readFile };
}

/** Human reach only on macOS: Linux Landlock cannot deny inside an allowed folder. */
export function profileReach(human: boolean, platform: NodeJS.Platform): "human" | "agent" {
	return human && platform === "darwin" ? "human" : "agent";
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

// pi-subagents puts this tag in every subagent system prompt (buildAgentPrompt); it is the
// hook for detecting child sessions. The constant lives in the leaf module lib/subagent-tag.ts
// (node builtins only) so the delegation rules stay resolvable without installed packages;
// re-exported here so callers and tests keep importing it from lib/sandbox-bash.ts.
export { SUBAGENT_TAG };

/** A cmux worker boots with this marker; the worker routes share this one test of it. */
export function isCmuxWorker(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.CMUX_PI_HOOKS_DISABLED === "1";
}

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
	return platform === "darwin" ? [path.join(home, "Projects")] : [path.join(home, "server")];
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

/** Never granted, nor any folder that holds one: credentials, Pi/nono data, personal folders. */
export function protectedPaths(home: string): string[] {
	const underHome = (...rels: string[]) => rels.map((rel) => path.join(home, rel));
	return [
		...new Set([
			...underHome(...policy.credentialHomeDirs, ...policy.credentialHomeFiles),
			...underHome(".gnupg", ".secrets", ".netrc", ".docker", ".git-credentials", ".config/gh", ".config/nono", ".config/orca", ".orca"),
			...underHome(".pi/agent/auth.json", ".pi/agent/models.json", ".pi/agent/sandbox-run", ".pi/agent/sessions"),
			...underHome(".claude/.credentials.json", ".local/state/nono", "Library/Keychains"),
			// Personal folders are never grantable by a session; a human adds one in pi-local.json.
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
	for (const entry of protectedPaths(ctx.home)) {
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

// The proof lives in a leaf module so the guards can load it without this module's heavy graph.
export { leadEvidence, ownsSubagentsAgentTool, type LeadFacts, type LeadToolFact } from "./session-kind.ts";

// ---- the write fence: one mandate command, writes only in its git checkout and temp folders ----

export type FenceVariant = "net" | "plain";

/**
 * How the fence closes Unix sockets: "named" denies the control sockets by path (cmux, Docker, tmux,
 * screen, and agent sockets other than the one a net call opens); "general" denies every connect and
 * excepts the ssh agent. The live probe showed the general deny breaks gh (it could not connect to
 * api.github.com), so the fence ships the named route; any other Unix socket stays reachable.
 */
export const FENCE_SOCKET_ROUTE: "general" | "named" = "named";

export interface FenceProfileInput {
	top: string;
	cwd: string;
	variant: FenceVariant;
	env: NodeJS.ProcessEnv;
	/** A private script copy the fence may read and never write; its folder is not granted. */
	snapshotFile?: string;
}

export interface FenceInput extends FenceProfileInput {
	command: string;
}

export interface FenceIo {
	platform?: NodeJS.Platform;
}

export type FenceResult =
	| { ok: true; shellCommand: string; env: NodeJS.ProcessEnv; profileSha256: string; cleanup(): void }
	| { ok: false; reason: string };

// Credential and control-socket homes beyond the policy lists; the fence reads the human's real home.
export const FENCE_EXTRA_CREDENTIAL_DIRS = [
	".netrc",
	".docker",
	".git-credentials",
	".config/nono",
	".config/orca",
	".orca",
	".local/state/nono",
	"Library/Keychains",
	".pi/agent/sandbox-run",
	".pi/agent/sessions",
];

const FENCE_SOCKET_HOMES = [".docker", ".orbstack", ".colima", ".screen"];

/**
 * Write deny for `.claude` at any depth under the checkout. The full grantWriteDenyRule also
 * denies `.git` and `.pi` at any depth, which would close the refs, objects and index the
 * fenced git commands must write.
 */
export function claudeWriteDenyRule(top: string): string {
	return writeDeny(`${pathRegex(canonicalPath(top))}(/.+)?/${pathRegex(".claude")}(/.*)?`);
}

function fenceGit(top: string): { revParse: string; common: string; realTop: string } {
	// A GIT_DIR in the pi process would point git at another repository.
	const env = { ...process.env };
	for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[name];
	const run = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"], {
		cwd: top,
		encoding: "utf8",
		timeout: 20_000,
		env,
	});
	// A killed rev-parse reports partial output.
	const lines = run.status === 0 && !run.error && run.signal === null ? run.stdout.trim().split("\n") : [];
	if (lines.length < 3 || !lines[0] || !lines[1] || !lines[2]) throw new Error(`${top} is not a git checkout: git rev-parse failed`);
	const realTop = canonicalPath(lines[2]);
	if (realTop !== canonicalPath(top)) throw new Error(`${top} is not the top of its git checkout (git says ${realTop})`);
	return { revParse: run.stdout, common: canonicalPath(lines[1]), realTop };
}

const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * The profile one mandate command runs with: the base plus the call's checkout as the only
 * writable project path, the in-checkout trust-store denies, credential and socket denies.
 * No command policies and no `--allow-cwd`: gh, ssh and docker run raw, and the write reach
 * is `filesystem.allow` alone. Throws on anything it cannot make safe; prepareFence turns that into a refusal.
 * Rule order matters: Seatbelt lets a later rule beat an earlier one.
 */
export function buildFenceProfile(base: Json, input: FenceProfileInput): Json {
	const { variant, env } = input;
	const home = canonicalPath(env.HOME || os.homedir());
	const top = canonicalPath(input.top);
	const agentDir = canonicalPath(getAgentDir());
	const tmpdir = env.TMPDIR || os.tmpdir();

	const access = startFolderAccess(top, home);
	if (access.access !== "readwrite") throw new Error(`the checkout ${top} is not a safe start folder (${access.reason})`);
	const git = fenceGit(top);
	const main = isRealDirectory(path.join(top, ".git")) && canonicalPath(path.join(top, ".git")) === git.common;
	const literals = gitPointerLiterals(git.common);
	if (!literals) throw new Error(`cannot list the git pointer files under ${git.common}`);
	const gitRules = gitWriteDenyRules({ top, common: git.common, main, literals });
	if (!gitRules) throw new Error(`a git path under ${top} holds a quote or line break, which a Seatbelt rule cannot carry`);
	const auditRules = auditSeatbeltRules(top, agentDir);
	if (!auditRules) throw new Error(`a quote or line break in the checkout or agent folder: ${trustStoreRulesProblem(top, agentDir)}`);
	const linked = linkedWorktreeGitWrites(git.revParse, { cwd: input.cwd, home, tmpdir });

	const rules: string[] = [];
	const add = (...more: string[]) => {
		for (const rule of more) if (!rules.includes(rule)) rules.push(rule);
	};
	add(...(asList(base.unsafe_macos_seatbelt_rules).filter((r): r is string => typeof r === "string")));
	add(...gitRules, ...auditRules, claudeWriteDenyRule(top));

	const homeRegex = pathRegex(home);
	const homeDeny = (rel: string) => readWriteDeny(`${homeRegex}/${pathRegex(rel)}(/.*)?`);
	// ~/.ssh and ~/.config/gh get their own rules below: net opens parts of them.
	const separate = new Set([".ssh", ".config/gh"]);
	for (const rel of [...policy.credentialHomeDirs, ...FENCE_EXTRA_CREDENTIAL_DIRS]) if (!separate.has(rel)) add(homeDeny(rel));
	for (const rel of policy.credentialHomeFiles) add(homeDeny(rel));
	add(readWriteDeny(`${homeRegex}/\\.${anyCase("ssh")}(/.*)?`));
	if (variant === "net") {
		// The deny above comes first, so these later allows win for exactly the two files ssh needs.
		add(`(allow file-read-data (regex #"^${homeRegex}/\\.${anyCase("ssh")}/(${anyCase("config")}|${anyCase("known_hosts")})$"))`);
		// gh reads its token here; a write would let a passed command swap the account.
		add(writeDeny(`${homeRegex}/\\.${anyCase("config")}/${anyCase("gh")}(/.*)?`));
		add(`(allow file-read-data (regex #"^${homeRegex}/\\.${anyCase("config")}/${anyCase("gh")}(/.*)?$"))`);
	} else {
		add(homeDeny(".config/gh"));
	}

	// Container, tmux and screen sockets by name, in every route.
	for (const rel of FENCE_SOCKET_HOMES) add(homeDeny(rel));
	add(readWriteDeny(`/(private/)?var/run/${pathRegex("docker.sock")}`));
	const uid = process.getuid?.();
	if (uid !== undefined) add(readWriteDeny(`/(private/)?tmp/${anyCase("tmux")}-${uid}(/.*)?`));
	const tmuxTmp = env.TMUX_TMPDIR;
	if (tmuxTmp && path.isAbsolute(tmuxTmp)) add(readWriteDeny(`${pathRegex(canonicalPath(tmuxTmp))}(/.*)?`));

	const agent = sshAgentAccess(env);
	const socket = agent.socket && !/["\r\n\0]/.test(agent.socket) ? agent.socket : undefined;
	const covers = (entry: string, target: string) => target === entry || target.startsWith(entry.endsWith("/") ? entry : `${entry}/`);
	// net keeps every agent deny except the entries that would also close the chosen socket.
	const agentDeny = variant === "net" && agent.socket ? agent.deny.filter((entry) => !covers(entry, agent.socket as string)) : agent.deny;

	if (FENCE_SOCKET_ROUTE === "general") {
		add('(deny network-outbound (regex #"^/"))');
		if (variant === "net" && socket) add(`(allow network-outbound (literal "${socket}"))`);
	}
	// connect needs the socket readable as well; it sits outside the home read reach.
	if (variant === "net" && socket) add(`(allow file-read* (regex #"^${pathRegex(socket)}$"))`);

	const limit = seatbeltRuleLimitProblem(rules, { label: "fence checkout", path: top });
	if (limit) throw new Error(limit);

	const profile = structuredClone(base);
	profile.meta = { ...(isPlainObject(base.meta) ? base.meta : {}), name: `pi-mandate-fence-${variant}` };
	const filesystem = isPlainObject(profile.filesystem) ? profile.filesystem : {};
	profile.filesystem = filesystem;
	filesystem.allow = [...asList(filesystem.allow), top, ...linked.allowWrite];
	filesystem.deny = [...asList(filesystem.deny), ...cmuxSocketDeny(env), ...agentDeny];
	if (variant === "net") {
		// ~/.ssh is in nono's required credential group, so a read_file grant alone loses to the group
		// deny; bypass_protection lifts it for exactly these two files and every key stays denied.
		const sshFiles = [path.join(home, ".ssh", "config"), path.join(home, ".ssh", "known_hosts")];
		filesystem.read = [...asList(filesystem.read), path.join(home, ".config", "gh"), path.join(home, ".local", "state", "gh")];
		filesystem.read_file = [...asList(filesystem.read_file), ...sshFiles];
		filesystem.bypass_protection = [...asList(filesystem.bypass_protection), ...sshFiles];
	}
	if (input.snapshotFile !== undefined) {
		if (!path.isAbsolute(input.snapshotFile)) throw new Error(`the snapshot file ${input.snapshotFile} is not an absolute path`);
		// Read only, the file alone: a write grant or the folder would let the command rewrite the script.
		filesystem.read_file = [...asList(filesystem.read_file), canonicalPath(input.snapshotFile)];
	}
	const environment = isPlainObject(profile.environment) ? profile.environment : {};
	profile.environment = environment;
	const setVars = isPlainObject(environment.set_vars) ? { ...environment.set_vars } : {};
	if (variant === "net" && socket) setVars.SSH_AUTH_SOCK = socket;
	environment.set_vars = setVars;
	profile.unsafe_macos_seatbelt_rules = rules;
	return profile;
}

/** `exec nono -s run --profile <p> -- /bin/bash -c <command>`; no `--allow-cwd`, the profile is the whole grant. */
function fenceRunLine(nonoPath: string, profilePath: string, command: string): string {
	return `exec ${shellQuote(nonoPath)} -s run --profile ${shellQuote(profilePath)} -- /bin/bash -c ${shellQuote(command)}`;
}

/**
 * Prepares one fenced run: renders the profile to a private file and returns the run line.
 * Fails closed: every refusal and every throw returns `{ok:false}`, never a run without the fence.
 */
export function prepareFence(input: FenceInput, io: FenceIo = {}): FenceResult {
	let profilePath: string | undefined;
	try {
		if ((io.platform ?? process.platform) !== "darwin") return { ok: false, reason: "the write fence needs macOS (nono with Seatbelt)" };
		const basePath = path.join(path.dirname(defaultBaseProfilePath()), "pi-mandate.json");
		const base = JSON.parse(fs.readFileSync(basePath, "utf8")) as unknown;
		if (!isPlainObject(base)) return { ok: false, reason: `the fence base profile ${basePath} is not a JSON object` };
		const profile = buildFenceProfile(base, input);

		const home = canonicalPath(input.env.HOME || os.homedir());
		const roots = profileWritableRoots(profile, { cwd: input.cwd, home, tmpdir: input.env.TMPDIR || os.tmpdir() }, "none");
		const nonoPath = findNono(input.env.PATH ?? "", roots);
		if (!nonoPath) return { ok: false, reason: `nono not found on PATH outside the fence's writable folders; install nono >= ${NONO_MIN_VERSION} (brew install nono)` };
		const cleanEnv: NodeJS.ProcessEnv = {};
		for (const [key, value] of Object.entries(input.env)) if (!/^NONO_/i.test(key)) cleanEnv[key] = value;
		// The fence's env drops the git-steering variables and pins one config
		// pair, so a folder an earlier segment filled with a git dir is refused
		// by git itself at run time.
		const fenceEnv = fenceGitEnv(cleanEnv);
		const versionRun = spawnSync(nonoPath, ["--version"], { encoding: "utf8", timeout: 10_000, env: fenceEnv });
		const version = parseNonoVersion(versionRun.stdout ?? "");
		if (versionRun.status !== 0 || !version) return { ok: false, reason: `cannot read the nono version from ${nonoPath}` };
		if (!versionAtLeast(version, NONO_MIN_VERSION)) return { ok: false, reason: `nono ${version} is older than ${NONO_MIN_VERSION}; upgrade it (brew upgrade nono)` };

		// Outside every grant, so the command cannot rewrite its own profile.
		const profileDir = path.join(getAgentDir(), "sandbox-run");
		fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
		fs.chmodSync(profileDir, 0o700);
		const file = path.join(profileDir, `${process.pid}-${randomBytes(6).toString("hex")}.json`);
		const bytes = `${JSON.stringify(profile, null, 2)}\n`;
		fs.writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
		profilePath = file;
		return {
			ok: true,
			shellCommand: fenceRunLine(nonoPath, file, input.command),
			env: fenceEnv,
			profileSha256: createHash("sha256").update(bytes).digest("hex"),
			cleanup: () => fs.rmSync(file, { force: true }),
		};
	} catch (error) {
		if (profilePath) fs.rmSync(profilePath, { force: true });
		return { ok: false, reason: `the write fence cannot be prepared: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/** The `/sandbox` lines for a session's lead grants. */
export function leadGrantLines(grants: readonly LeadGrant[]): string[] {
	if (grants.length === 0) return ["Lead grants: none"];
	return ["Lead grants:", ...grants.map((g) => `  ${g.access} ${g.path} — ${g.reason}${g.expiresAt === undefined ? "" : ` (ends ${new Date(g.expiresAt).toISOString()})`}`)];
}
