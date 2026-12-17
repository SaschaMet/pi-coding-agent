import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import {
	isWithinRoot,
	resolveInputPath,
	resolvePathWithRealAncestor,
	toPosix,
} from "./extension-helpers.ts";
import { isDirectory, linkedLocalPackages, realPathOrNull } from "./linked-packages.ts";
// linkedLocalPackages and realPathOrNull live in the leaf module lib/linked-packages.ts
// (node builtins only) so the overlay stack resolves without installed packages;
// re-exported here so existing importers keep working.
export { linkedLocalPackages, realPathOrNull } from "./linked-packages.ts";
import { loadAgentPolicy } from "./agent-policy.ts";
import {
	DS_STORE_FILE,
	isError,
	MARKER_FILE,
	MAX_FILES,
	MAX_TOTAL_BYTES,
	NAME_PATTERN,
	readConfig,
	readSkillName,
	isRiskTier,
	type RiskTier,
	treeHash,
	walkTree,
} from "./skill-import.ts";

// Pure logic for the skill audit gate: the ledger (trust store), the path
// classifier for every skill root, and the verification verdicts. fs, path, os
// and crypto only, so the wiring in ../skill-audit-gate.ts stays thin and every
// rule here can be tested without a runtime.

export const LEDGER_SCHEMA = 1;
const LEDGER_DIR = path.join(".pi", "skill-audit");
const LEDGER_FILE = "ledger.json";
const SKILL_FILE = "SKILL.md";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const STANDALONE_PLACES = ["/skill-import"] as const;

/**
 * The one line an agent relays when a skill does not verify: the exact command, and that
 * only the human can run it. A linked package is cleared from a session inside its own
 * folder (two levels above its `.pi/skills` root); every other root from the library repo.
 */
function clearCommandFor(name: string, root?: SkillRoot): string {
	if (!NAME_PATTERN.test(name)) {
		return `fix its name: line first (it must match ${NAME_PATTERN}); only the human can then clear it with ${STANDALONE_PLACES[0]} --reaudit <fixed name>`;
	}
	const where = root?.linked === true ? `in ${path.dirname(path.dirname(root.root))}` : "in the library repo";
	return `only the human can clear this: ${STANDALONE_PLACES[0]} --reaudit ${name} ${where}`;
}

/** Same line for a skill with no readable name: the fix comes first. */
function nameFirstCommand(base: string, root?: SkillRoot): string {
	if (!NAME_PATTERN.test(base)) return clearCommandFor(base, root);
	return `add name: ${base} to its frontmatter; then ${clearCommandFor(base, root)}`;
}

export type LocationKind =
	| "project-skills"
	| "library"
	| "global-skills"
	| "agents-skills"
	| `package:${string}@${string}`;

export type LedgerEntry = {
	/** `${locationKind}:${name}`; the identity a skill folder is verified against. */
	key: string;
	name: string;
	locationKind: LocationKind;
	treeSha256: string;
	verdict: "PASS" | "REVIEW";
	auditedAt: string;
	source: string;
	commit: string | null;
	approvedBy: "human-dialog";
	/** Fingerprint of the approved pi-permissions.json; absent = the skill's permissions are off. */
	permissionsSha256?: string;
	/** Tier the auditor assigned in the audit turn; absent = audited before tiers existed, or no valid tier line. */
	riskTier?: RiskTier;
	/** Absent = a model audit turn ran before the human approved; `static-check` = the file-level check found nothing and the human approved without a model. The gate treats both alike. */
	checkedBy?: "static-check";
};

/** Loaded trust store: entries by key, or an error that blocks every skill (fail closed). */
export type LedgerState = { entries: Map<string, LedgerEntry> } | { error: string };

export type RootKind = "project-skills" | "library" | "global-skills" | "agents-skills" | "package";

export type SkillRoot = {
	/** Absolute skill root, symlink-resolved the same way tool paths are resolved. */
	root: string;
	kind: RootKind;
	/** Package coordinates for `package` roots. */
	pkg?: { name: string; version: string };
	/** True where the loader scans root-level `.md` files as standalone skills. */
	scanned: boolean;
	/** The ledger file that verifies skills under this root. */
	ledgerPath: string;
	/** True for a linked package's root: the package folder can sit inside another
	 * session's write reach, so its hashes never go through the session cache (F2). */
	linked?: boolean;
};

export type PathClass =
	| { kind: "skill-folder"; root: SkillRoot; skillDir: string }
	| { kind: "standalone-skill"; root: SkillRoot; file: string }
	| { kind: "root-level-file"; root: SkillRoot }
	| { kind: "root-dir"; root: SkillRoot }
	| { kind: "outside" };

/** Verdict for one path: not ok blocks, `ledgerError` marks a trust-store failure (AC2). */
export type VerifyResult = { ok: boolean; reason?: string; ledgerError?: boolean };

export type GateCache = {
	/** Parsed ledgers by path, keyed on the file's mtime+size so an install lands instantly. */
	ledger: Map<string, { stamp: string; state: LedgerState }>;
	/** Folder tree hashes by dir, keyed on the folder's stat stamp (AC3 re-hash). */
	hashes: Map<string, { stamp: string; treeSha256: string }>;
};

export type GateState = {
	repoRoot: string;
	agentDir: string;
	home: string;
	cache: GateCache;
	/** Root snapshot, built once per event so package versions cannot shift mid-event. */
	roots?: SkillRoot[];
	/** Folders the session can write; a linked package inside one adds no root. Unset means the real list. */
	writableRoots?: readonly string[];
};

export function createGateCache(): GateCache {
	return { ledger: new Map(), hashes: new Map() };
}

export function projectLedgerPath(repoRoot: string): string {
	return path.join(repoRoot, LEDGER_DIR, LEDGER_FILE);
}

export function globalLedgerPath(agentDir: string): string {
	return path.join(agentDir, "skill-audit", LEDGER_FILE);
}

/**
 * A linked local package's trust record: `<agentDir>/skill-audit/linked/<sha256 of the
 * package's real path>.json`. Sandbox write-denies and the protected-path rules cover
 * the whole agent-dir `skill-audit` folder, and a package folder swapped in from outside
 * can bring its own skills and its own in-package ledger — never this file — so this is
 * the one approval record a swap cannot forge.
 */
export function linkedLedgerPath(agentDir: string, realPkg: string): string {
	const id = crypto.createHash("sha256").update(realPkg.normalize("NFC")).digest("hex");
	return path.join(agentDir, "skill-audit", "linked", `${id}.json`);
}

/**
 * Which ledger verifies project-side roots (D1, review F2): the project ledger only
 * when the repo IS the library repo from `<agentDir>/skill-import.json` (realpath
 * equality, so symlinked spellings agree) or one of its git worktrees; every other
 * cwd — and a missing, unreadable or invalid config — trusts the global ledger only.
 * A repo that creates `.pi/skill-audit/` on its own changes nothing.
 */
function projectLedgerFor(repoRoot: string, agentDir: string): string {
	const config = readConfig(agentDir);
	if (isError(config)) return globalLedgerPath(agentDir);
	return countsAsLibraryRepo(repoRoot, config.libraryRepo)
		? projectLedgerPath(repoRoot)
		: globalLedgerPath(agentDir);
}

/**
 * Whether cwd counts as the library repo (M6, review 2): the repo itself (realpath
 * equality) or a git worktree of it — the same git common dir, parsed from the
 * worktree's `.git` file without running git. Each checkout then uses its own
 * git-tracked `.pi/skill-audit/ledger.json`, so a branch's ledger travels with its
 * checkout and `--audit-all` can bootstrap before a merge.
 */
export function countsAsLibraryRepo(repoRoot: string, libraryRepo: string): boolean {
	const realRepo = realPathOrNull(repoRoot);
	const realLibrary = realPathOrNull(libraryRepo);
	if (realRepo === undefined || realLibrary === undefined) return false;
	if (realRepo === realLibrary) return true;
	return isWorktreeOf(realRepo, realLibrary);
}

/**
 * A worktree's `.git` is a file `gitdir: <path>`; the gitdir's `commondir` file names
 * the main repository's `.git`. Pure fs, any parse failure answers false (fail closed
 * to the global ledger, never to a forged project one).
 */
function isWorktreeOf(repoRoot: string, realLibrary: string): boolean {
	let gitdir: string;
	try {
		const entry = path.join(repoRoot, ".git");
		if (!fs.lstatSync(entry).isFile()) return false;
		const match = /^gitdir:\s*(.+)$/.exec(fs.readFileSync(entry, "utf8").trim());
		if (match === null) return false;
		const raw = match[1]!.trim();
		if (raw === "") return false;
		gitdir = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(repoRoot, raw);
	} catch {
		return false;
	}
	let common: string;
	try {
		const raw = fs.readFileSync(path.join(gitdir, "commondir"), "utf8").trim();
		if (raw === "") return false;
		common = path.resolve(gitdir, raw);
	} catch {
		return false;
	}
	const realCommon = realPathOrNull(common);
	const realLibraryGit = realPathOrNull(path.join(realLibrary, ".git"));
	if (realCommon === undefined || realCommon !== realLibraryGit) return false;
	// N4 (review 3): a forged `.git` file plus a forged gitdir could name any commondir. A
	// real linked worktree's gitdir sits directly under `<library>/.git/worktrees/` and its
	// `gitdir` file points back at this checkout's `.git` file.
	const realGitdir = realPathOrNull(gitdir);
	const realWorktrees = realPathOrNull(path.join(realLibrary, ".git", "worktrees"));
	if (realGitdir === undefined || realWorktrees === undefined) return false;
	if (path.dirname(realGitdir) !== realWorktrees) return false;
	try {
		const back = fs.readFileSync(path.join(gitdir, "gitdir"), "utf8").trim();
		if (back === "") return false;
		const realBack = realPathOrNull(path.resolve(gitdir, back));
		const realEntry = realPathOrNull(path.join(repoRoot, ".git"));
		return realBack !== undefined && realBack === realEntry;
	} catch {
		return false;
	}
}
/** The path itself and every ancestor up to the root, each resolved. */
export function ancestorsOf(start: string): string[] {
	const out: string[] = [];
	let cursor = path.resolve(start);
	for (;;) {
		out.push(cursor);
		const parent = path.dirname(cursor);
		if (parent === cursor) return out;
		cursor = parent;
	}
}

// --- Ledger -----------------------------------------------------------------

/**
 * Symlink, non-directory folder, non-regular file, or a realpath outside the folder
 * fail closed (review F2): a swapped directory must never become the trust store.
 */
function ledgerGuardError(ledgerPath: string): string | undefined {
	const dir = path.dirname(ledgerPath);
	try {
		const dirStat = fs.lstatSync(dir);
		if (dirStat.isSymbolicLink()) return `the ledger folder is a symlink (${dir})`;
		if (!dirStat.isDirectory()) return `the ledger folder is not a directory (${dir})`;
		const fileStat = fs.lstatSync(ledgerPath);
		if (fileStat.isSymbolicLink()) return `the ledger file is a symlink (${ledgerPath})`;
		if (!fileStat.isFile()) return `the ledger file is not a regular file (${ledgerPath})`;
		// H2 (review 2): a second hard link means the store's bytes are writable through
		// another name; refuse instead of trusting a file someone can swap in place.
		if (fileStat.nlink > 1) return `the ledger file has ${fileStat.nlink} hard links (${ledgerPath})`;
		const realFile = fs.realpathSync.native(ledgerPath);
		const realDir = fs.realpathSync.native(dir);
		if (realFile !== realDir && !realFile.startsWith(realDir + path.sep)) {
			return `the ledger file resolves outside its folder (${realFile})`;
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// A missing file keeps its dedicated "unavailable" error below.
		if (code !== "ENOENT") return `cannot stat the ledger (${code ?? (error as Error).message})`;
	}
	return undefined;
}

/**
 * Which trust store a ledger path is: the global one at `<agentDir>/skill-audit/ledger.json`,
 * or a checkout's project ledger. The scope decides only the wording of a load failure —
 * which skills that failure blocks, and the remedy that actually restores this store.
 */
export type LedgerScope = "project" | "global";

export function ledgerScopeFor(ledgerPath: string, agentDir: string): LedgerScope {
	return ledgerPath === globalLedgerPath(agentDir) ? "global" : "project";
}

/**
 * The tail every ledger load failure carries: the skills the failed store blocks and the
 * remedy that restores it. A missing global ledger is one sync-push away (the library repo
 * holds the audited copy); a project ledger is git-tracked, so checkout or a fresh
 * --audit-all brings it back. Never echoes ledger contents.
 */
function blockedScopeClause(scope: LedgerScope): string {
	return scope === "global"
		? "skills under ~/.pi/agent and ~/.agents are blocked; run `npm run pi:sync-global` from the library repo to copy the ledger"
		: `every project skill is blocked; restore it with git checkout or run ${STANDALONE_PLACES[0]} --audit-all`;
}

export function loadLedger(ledgerPath: string, scope: LedgerScope = "project"): LedgerState {
	const guarded = ledgerGuardError(ledgerPath);
	if (guarded !== undefined) {
		return {
			error: `skill-audit ledger refused at ${ledgerPath}: ${guarded}; remove the link first — ${blockedScopeClause(scope)}`,
		};
	}
	let raw: string;
	try {
		raw = fs.readFileSync(ledgerPath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return {
			error: `skill-audit ledger unavailable at ${ledgerPath} (${code ?? "read failed"}): ${blockedScopeClause(scope)}`,
		};
	}
	return parseLedger(raw, ledgerPath, scope);
}

function parseLedger(raw: string, ledgerPath: string, scope: LedgerScope): LedgerState {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { error: `skill-audit ledger unparsable at ${ledgerPath}: ${(error as Error).message}; ${blockedScopeClause(scope)}` };
	}
	const holder = parsed as Record<string, unknown> | null;
	if (holder === null || typeof holder !== "object" || Array.isArray(holder)) {
		return { error: `skill-audit ledger invalid at ${ledgerPath}: expected an object; ${blockedScopeClause(scope)}` };
	}
	if (holder.schema !== LEDGER_SCHEMA) {
		return { error: `skill-audit ledger invalid at ${ledgerPath}: schema must be ${LEDGER_SCHEMA}; ${blockedScopeClause(scope)}` };
	}
	if (!Array.isArray(holder.entries)) {
		return { error: `skill-audit ledger invalid at ${ledgerPath}: entries must be an array; ${blockedScopeClause(scope)}` };
	}
	const entries = new Map<string, LedgerEntry>();
	for (const candidate of holder.entries) {
		const validated = validateEntry(candidate, ledgerPath);
		if (validated === undefined) {
			return { error: `skill-audit ledger invalid at ${ledgerPath}: an entry does not match the schema; ${blockedScopeClause(scope)}` };
		}
		if (entries.has(validated.key)) {
			return { error: `skill-audit ledger invalid at ${ledgerPath}: duplicate key ${validated.key}; ${blockedScopeClause(scope)}` };
		}
		entries.set(validated.key, validated);
	}
	return { entries };
}

function isLocationKind(value: string): boolean {
	if (value === "project-skills" || value === "library" || value === "global-skills" || value === "agents-skills") {
		return true;
	}
	return value.startsWith("package:") && /^package:.+@.+$/.test(value);
}

/** Strict, whole-ledger validation: one bad entry makes the whole store untrusted (D3). */
function validateEntry(candidate: unknown, ledgerPath: string): LedgerEntry | undefined {
	if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
	const raw = candidate as Record<string, unknown>;
	const strings = ["key", "name", "locationKind", "treeSha256", "auditedAt", "source"] as const;
	for (const field of strings) {
		if (typeof raw[field] !== "string") return undefined;
	}
	if (raw.verdict !== "PASS" && raw.verdict !== "REVIEW") return undefined;
	if (raw.approvedBy !== "human-dialog") return undefined;
	if (raw.commit !== null && typeof raw.commit !== "string") return undefined;
	const entry = candidate as LedgerEntry;
	if (!isLocationKind(entry.locationKind)) return undefined;
	if (!NAME_PATTERN.test(entry.name)) return undefined;
	if (!SHA256_PATTERN.test(entry.treeSha256)) return undefined;
	if (entry.key !== `${entry.locationKind}:${entry.name}`) return undefined;
	if (entry.auditedAt === "" || entry.source === "") return undefined;
	if (raw.permissionsSha256 !== undefined && (typeof raw.permissionsSha256 !== "string" || !SHA256_PATTERN.test(raw.permissionsSha256))) {
		return undefined;
	}
	if (raw.riskTier !== undefined && !isRiskTier(raw.riskTier)) return undefined;
	void ledgerPath;
	return entry;
}

/**
 * Lock timing (item 11, review 2): a second session approving seconds apart must
 * succeed, so an existing lock is retried for `waitMs` before refusing. Mutable on
 * purpose — the one knob tests shorten, never a bypass of the lock itself.
 */
export const ledgerLockSettings = { waitMs: 5000, retryMs: 25 };

const LOCK_WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));

/** The one synchronous sleep Node allows on the main thread: lock retries must not
 * yield to other async work, or the read-modify-write would interleave anyway. */
function sleepSync(ms: number): void {
	Atomics.wait(LOCK_WAIT_CELL, 0, 0, ms);
}

/**
 * The exclusive ledger lock (review F10): O_EXCL create of `ledger.json.lock` next to the
 * ledger, removed in `finally`. An existing lock is retried for `waitMs` (two sessions
 * approving seconds apart both succeed); after that it refuses with a clear error
 * (fail closed); a stale lock after a crash stays until a human removes it.
 */
function withLedgerLock<T>(dir: string, write: () => T): T {
	const lock = path.join(dir, `${LEDGER_FILE}.lock`);
	const deadline = Date.now() + ledgerLockSettings.waitMs;
	let fd: number | undefined;
	for (;;) {
		try {
			fd = fs.openSync(lock, "wx");
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw error;
			if (Date.now() >= deadline) {
				throw new Error(
					`the skill-audit ledger at ${path.join(dir, LEDGER_FILE)} is locked by another writer (${lock}); retry when it finishes, or remove a stale lock in a normal terminal: rm ${lock}`,
				);
			}
			sleepSync(ledgerLockSettings.retryMs);
		}
	}
	try {
		return write();
	} finally {
		try {
			fs.closeSync(fd as number);
		} catch {
			// The write result is what matters; the lock removal below is the cleanup.
		}
		try {
			fs.rmSync(lock, { force: true });
		} catch {
			// A lock that cannot be removed keeps every later write refused (fail closed).
		}
	}
}

/** The raw atomic write: temp file plus rename, entries sorted. Caller holds the lock. */
function writeLedgerFile(dir: string, entries: LedgerEntry[], fileName = LEDGER_FILE): void {
	const file = path.join(dir, fileName);
	const temp = path.join(dir, `.${fileName}.tmp-${crypto.randomBytes(6).toString("hex")}`);
	try {
		fs.writeFileSync(temp, `${JSON.stringify({ schema: LEDGER_SCHEMA, entries }, null, 2)}\n`);
		fs.renameSync(temp, file);
	} catch (error) {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			// The rename failure is the error that matters.
		}
		throw error;
	}
}

/**
 * The only sanctioned ledger writer (the extension side of D8): temp file plus
 * rename, entries sorted by key, under the exclusive lock. Duplicate keys refuse the write.
 */
export function writeLedgerAtomic(repoRoot: string, entries: LedgerEntry[]): void {
	const sorted = [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	const seen = new Set<string>();
	for (const entry of sorted) {
		if (seen.has(entry.key)) throw new Error(`duplicate ledger key ${entry.key}`);
		seen.add(entry.key);
	}
	const dir = path.join(repoRoot, LEDGER_DIR);
	fs.mkdirSync(dir, { recursive: true });
	withLedgerLock(dir, () => writeLedgerFile(dir, sorted));
}

/**
 * The read-modify-write every ledger upsert shares: load under the exclusive lock,
 * merge by key, write atomically, so two Pi processes cannot lose an update (review
 * F10). A missing ledger starts empty (day-one bootstrap); an unreadable one refuses
 * the write rather than replacing evidence of corruption.
 */
function mergeLedgerFile(file: string, dir: string, entries: LedgerEntry[]): void {
	withLedgerLock(dir, () => {
		const loaded: LedgerState = fs.existsSync(file)
			? loadLedger(file, "project")
			: { entries: new Map<string, LedgerEntry>() };
		if ("error" in loaded) throw new Error(loaded.error);
		const merged = new Map(loaded.entries);
		for (const entry of entries) merged.set(entry.key, entry);
		writeLedgerFile(dir, [...merged.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)), path.basename(file));
	});
}

/**
 * The import's ledger write: merges entries into the repo's ledger, replacing by key,
 * with the lock held across the whole read-modify-write.
 */
export function upsertLedgerEntries(repoRoot: string, entries: LedgerEntry[]): void {
	const file = projectLedgerPath(repoRoot);
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true });
	mergeLedgerFile(file, dir, entries);
}

/**
 * The same write for a linked local package's agent-dir ledger. A ledger file inside
 * the package is neither written nor read: it would travel with a folder swapped in
 * from outside, which is exactly the record that must not be forgeable.
 */
export function upsertLinkedLedgerEntries(agentDir: string, realPkg: string, entries: LedgerEntry[]): void {
	const file = linkedLedgerPath(agentDir, realPkg);
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true });
	mergeLedgerFile(file, dir, entries);
}

// --- Skill roots and classification ------------------------------------------

function packageCandidates(npmModulesDir: string, name: string): string[] {
	const dir = path.join(npmModulesDir, name);
	if (!name.startsWith("@")) return [dir];
	try {
		return fs
			.readdirSync(dir)
			.filter((child) => !child.startsWith("."))
			.map((child) => path.join(dir, child));
	} catch {
		return [];
	}
}

function readPackageIdentity(pkgDir: string): { name: string; version: string } {
	const manifest: { name?: unknown; version?: unknown } = {};
	try {
		Object.assign(manifest, JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")));
	} catch {
		// Unreadable manifest: the folder name and an unknown version key the root anyway.
	}
	const name = typeof manifest.name === "string" && manifest.name !== "" ? manifest.name : path.basename(pkgDir);
	const version = typeof manifest.version === "string" && manifest.version !== "" ? manifest.version : "unknown";
	return { name, version };
}

/**
 * The package's skill-root dirs, by Pi's own manifest rules (core/pi-manifest.js
 * readPiManifest plus package-manager.js collectPackageResources): a `pi` object
 * decides the package's resources only when it lists at least one resource field — an
 * array whose every entry is a string — and then ONLY the listed entries load; the
 * conventional `skills/` dir is not consulted. A `pi` object without resource fields,
 * an unparseable manifest, or no manifest at all falls back to that conventional dir.
 * The gate mirrors the parse so its roots are the dirs Pi loads skills from (a manifest
 * entry may name any dir — the noheadroom layout), and refuses any entry that does not
 * stay inside the package after symlink resolution: Pi's resolver would follow it
 * anywhere, but a trust root on ground the model can write is exactly what the gate
 * must not grow. Override patterns and globs are not source dirs, and the gate refuses
 * to guess a glob expansion, so skills behind such entries stay unaudited (fail closed).
 */
function packageSkillRootDirs(pkgDir: string): string[] {
	let manifest: { pi?: unknown } | undefined;
	try {
		manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as { pi?: unknown };
	} catch {
		manifest = undefined;
	}
	const piField =
		manifest !== undefined && manifest !== null && typeof manifest.pi === "object" && manifest.pi !== null && !Array.isArray(manifest.pi)
			? (manifest.pi as Record<string, unknown>)
			: undefined;
	const manifestControls =
		piField !== undefined &&
		["extensions", "skills", "prompts", "themes"].some((field) => {
			const entries = piField[field];
			return Array.isArray(entries) && entries.every((entry) => typeof entry === "string");
		});
	const realPkg = resolvePathWithRealAncestor(pkgDir);
	if (!manifestControls) {
		const conventional = path.join(pkgDir, "skills");
		if (!fs.existsSync(conventional)) return [];
		const realConventional = resolvePathWithRealAncestor(conventional);
		return isWithinRoot(realConventional, realPkg) ? [realConventional] : [];
	}
	const declared = piField!["skills"];
	if (!Array.isArray(declared) || !declared.every((entry) => typeof entry === "string")) return [];
	const roots: string[] = [];
	for (const entry of declared) {
		if (entry.trim() === "") continue;
		if (entry.startsWith("!") || entry.startsWith("+") || entry.startsWith("-")) continue;
		if (entry.includes("*") || entry.includes("?")) continue;
		const resolved = resolvePathWithRealAncestor(path.resolve(pkgDir, entry));
		if (!isWithinRoot(resolved, realPkg)) continue;
		roots.push(resolved);
	}
	return roots;
}

/**
 * The one skill root a linked local package may have: `<realPkg>/.pi/skills`, only when
 * the manifest's `pi.skills` names it and the folder is no symlink. The sandbox write
 * denies cover a package's `.pi/skills` and `.pi/skill-audit` and nothing else in it, so
 * any other folder (a second manifest entry, the conventional `skills/`, a `.pi/skills`
 * that points elsewhere) would be a trust root the model can rewrite.
 */
export function linkedPackageSkillRoot(realPkg: string): string | undefined {
	let manifest: unknown;
	try {
		manifest = JSON.parse(fs.readFileSync(path.join(realPkg, "package.json"), "utf8"));
	} catch {
		return undefined;
	}
	if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return undefined;
	const piField = (manifest as { pi?: unknown }).pi;
	if (piField === null || typeof piField !== "object" || Array.isArray(piField)) return undefined;
	const declared = (piField as Record<string, unknown>).skills;
	if (!Array.isArray(declared) || !declared.every((entry) => typeof entry === "string")) return undefined;
	const expected = path.join(realPkg, ".pi", "skills");
	const named = declared.some((entry) => entry.trim() !== "" && path.resolve(realPkg, entry) === expected);
	if (!named) return undefined;
	try {
		const stat = fs.lstatSync(expected);
		if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
	} catch {
		return undefined;
	}
	return realPathOrNull(expected) === expected ? expected : undefined;
}

function packageSkillRoots(npmModulesDir: string, ledgerPath: string): SkillRoot[] {
	const roots: SkillRoot[] = [];
	let names: string[];
	try {
		names = fs.readdirSync(npmModulesDir);
	} catch {
		return roots;
	}
	for (const name of names) {
		if (name.startsWith(".")) continue;
		for (const pkgDir of packageCandidates(npmModulesDir, name)) {
			const { name: pkgName, version } = readPackageIdentity(pkgDir);
			for (const dir of packageSkillRootDirs(pkgDir)) {
				roots.push({
					root: dir,
					kind: "package",
					pkg: { name: pkgName, version },
					scanned: true,
					ledgerPath,
				});
			}
		}
	}
	return roots;
}

export function skillRoots(
	repoRoot: string,
	agentDir: string,
	home = os.homedir(),
	writableRoots?: readonly string[],
): SkillRoot[] {
	const projectLedger = projectLedgerFor(repoRoot, agentDir);
	const globalLedger = globalLedgerPath(agentDir);
	const roots: SkillRoot[] = [];
	roots.push(...packageSkillRoots(path.join(repoRoot, ".pi", "npm", "node_modules"), projectLedger));
	roots.push(...packageSkillRoots(path.join(agentDir, "npm", "node_modules"), globalLedger));
	// A linked package's skills are audited from a session inside it, which records the
	// package's own `project-skills` entries in its agent-dir ledger, so the root keeps
	// that kind and verifies against that file from any cwd. It goes ahead of the cwd
	// root: a session inside the package would otherwise fall back to the global ledger,
	// which holds none of these entries.
	// A package strictly below the cwd is dropped: from there bash can rename the whole
	// package folder away and move a forged one (own ledger, own skills) into its place,
	// which the `.pi` write denies do not cover. cwd == package stays supported.
	const realCwd = resolvePathWithRealAncestor(repoRoot);
	const linkedRoots = new Set<string>();
	for (const pkgDir of linkedLocalPackages(agentDir, home, writableRoots)) {
		if (pkgDir !== realCwd && isWithinRoot(pkgDir, realCwd)) continue;
		const dir = linkedPackageSkillRoot(pkgDir);
		if (dir === undefined || linkedRoots.has(dir) || roots.some((existing) => existing.root === dir)) continue;
		linkedRoots.add(dir);
		roots.push({
			root: dir,
			kind: "project-skills",
			scanned: true,
			ledgerPath: linkedLedgerPath(agentDir, pkgDir),
			linked: true,
		});
	}
	// A project overlay linked in the human-owned policy file adds its skill root
	// only in the project it was linked for: the key matches when the cwd is the
	// key or lies inside it, so a worktree of the project matches too. The file's
	// own drop rules (session cwd, writable roots, agent dir) already ran when it
	// loaded; the strictly-below rule stays because the parser judges the session
	// cwd while this loop judges the repo root. A policy problem contributes
	// nothing, like every other source here.
	const policy = loadAgentPolicy(undefined, { home, agentDir, realCwd, agentWritableRoots: writableRoots });
	if (policy.ok) {
		for (const [key, project] of Object.entries(policy.policy.projects)) {
			if (realCwd !== key && !isWithinRoot(realCwd, key)) continue;
			for (const overlayDir of project.overlays ?? []) {
				if (overlayDir !== realCwd && isWithinRoot(overlayDir, realCwd)) continue;
				const dir = linkedPackageSkillRoot(overlayDir);
				if (dir === undefined || linkedRoots.has(dir) || roots.some((existing) => existing.root === dir)) continue;
				linkedRoots.add(dir);
				roots.push({
					root: dir,
					kind: "project-skills",
					scanned: true,
					ledgerPath: linkedLedgerPath(agentDir, overlayDir),
					linked: true,
				});
			}
		}
	}
	const cwdSkills = resolvePathWithRealAncestor(path.join(repoRoot, ".pi", "skills"));
	if (!linkedRoots.has(cwdSkills)) {
		roots.push({
			root: cwdSkills,
			kind: "project-skills",
			scanned: true,
			ledgerPath: projectLedger,
		});
	}
	roots.push({
		root: resolvePathWithRealAncestor(path.join(repoRoot, ".pi", "skill-library")),
		kind: "library",
		scanned: false,
		ledgerPath: projectLedger,
	});
	for (const ancestor of ancestorsOf(repoRoot)) {
		roots.push({
			root: resolvePathWithRealAncestor(path.join(ancestor, ".agents", "skills")),
			kind: "agents-skills",
			scanned: true,
			ledgerPath: isWithinRoot(ancestor, path.resolve(repoRoot)) ? projectLedger : globalLedger,
		});
	}
	roots.push({
		root: resolvePathWithRealAncestor(path.join(agentDir, "skills")),
		kind: "global-skills",
		scanned: true,
		ledgerPath: globalLedger,
	});
	roots.push({
		root: resolvePathWithRealAncestor(path.join(agentDir, "skill-library")),
		kind: "library",
		scanned: false,
		ledgerPath: globalLedger,
	});
	roots.push({
		root: resolvePathWithRealAncestor(path.join(home, ".agents", "skills")),
		kind: "agents-skills",
		scanned: true,
		ledgerPath: globalLedger,
	});
	return roots;
}

function rootsOf(state: GateState): SkillRoot[] {
	if (state.roots === undefined) {
		state.roots = skillRoots(state.repoRoot, state.agentDir, state.home, state.writableRoots);
	}
	return state.roots;
}

export function loadGateState(
	repoRoot: string,
	agentDir: string,
	home = os.homedir(),
	cache = createGateCache(),
	writableRoots?: readonly string[],
): GateState {
	return { repoRoot: path.resolve(repoRoot), agentDir: path.resolve(agentDir), home: path.resolve(home), cache, writableRoots };
}

function fileExists(p: string): boolean {
	try {
		return fs.statSync(p).isFile();
	} catch {
		return false;
	}
}

/**
 * Maps any path to its skill-root classification (AC6, AC7). Deeper paths belong to the
 * direct child folder of the root — a folder inside a skill root without a ledger entry
 * is unreadable whether or not it holds a SKILL.md, which is the fail-closed reading.
 */
export function classifyPath(
	repoRoot: string,
	agentDir: string,
	p: string,
	home = os.homedir(),
	cache?: GateCache,
): PathClass {
	const state = cache === undefined ? loadGateState(repoRoot, agentDir, home) : { repoRoot: path.resolve(repoRoot), agentDir: path.resolve(agentDir), home: path.resolve(home), cache };
	return classifyInState(state, resolveInputPath(p, state.repoRoot));
}

function classifyInState(state: GateState, resolved: string): PathClass {
	for (const root of rootsOf(state)) {
		if (!isWithinRoot(resolved, root.root)) continue;
		if (fileExists(path.join(root.root, SKILL_FILE))) {
			// The root itself is one skill (loader rule: a directory containing SKILL.md is
			// a skill root and is not recursed into) — including the root dir itself, so a
			// manifest-declared dir verifies and enumerates like any skill folder instead
			// of passing as root metadata.
			return { kind: "skill-folder", root, skillDir: root.root };
		}
		if (resolved === root.root) return { kind: "root-dir", root };
		const segments = path.relative(root.root, resolved).split(path.sep);
		if (segments.length === 1 && segments[0] !== "") {
			if (isDirectory(resolved)) return { kind: "skill-folder", root, skillDir: resolved };
			if (root.scanned && segments[0]!.endsWith(".md")) {
				return { kind: "standalone-skill", root, file: resolved };
			}
			return { kind: "root-level-file", root };
		}
		return { kind: "skill-folder", root, skillDir: path.join(root.root, segments[0]!) };
	}
	return { kind: "outside" };
}

// --- Hashing ------------------------------------------------------------------

// One file's identity for the cache stamp. mtimeMs and size catch an edit; dev, ino and
// ctimeMs catch a replaced file: `touch -r` copies atime/mtime but never ctime, and a
// renamed-in file keeps its own new inode, so a swapped-in folder re-hashes.
type StatFile = { relPath: string; mtimeMs: number; size: number; ino: number; dev: number; ctimeMs: number };

/**
 * Stat-only walk mirroring `walkTree`'s traversal rules exactly (same skips, same
 * refusals), so the stamp below can never go stale against the hashed file set.
 */
function statWalk(root: string, skipGit: boolean): { files: StatFile[] } | { error: string } {
	const files: StatFile[] = [];
	let total = 0;
	const walk = (dir: string, rel: string): string | undefined => {
		let names: string[];
		try {
			names = fs.readdirSync(dir).sort();
		} catch (error) {
			return `Cannot read ${rel || "."}: ${(error as Error).message}`;
		}
		for (const name of names) {
			if (skipGit && name === ".git") continue;
			if (/[\u0000-\u001f\u007f]/.test(name)) {
				return `Refused: control character in a file name under ${rel || "."}`;
			}
			const full = path.join(dir, name);
			const relPath = rel ? `${rel}/${name}` : name;
			let stat: fs.Stats;
			try {
				stat = fs.lstatSync(full);
			} catch (error) {
				return `Cannot stat ${relPath}: ${(error as Error).message}`;
			}
			if (stat.isSymbolicLink()) return `Refused: symlink at ${relPath}`;
			if (stat.isDirectory()) {
				const failure = walk(full, relPath);
				if (failure) return failure;
				continue;
			}
			if (!stat.isFile()) return `Refused: non-regular file at ${relPath}`;
			// Mirrors walkTree's Finder skip: the stamp must track exactly the hashed file
			// set, or a rewritten .DS_Store would force needless re-hashes and drift the cache.
			if (name === DS_STORE_FILE) continue;
			if (name === MARKER_FILE) return `Refused: ${MARKER_FILE} at ${relPath}`;
			if (files.length + 1 > MAX_FILES) return `Refused: more than ${MAX_FILES} files`;
			total += stat.size;
			if (total > MAX_TOTAL_BYTES) return `Refused: more than ${MAX_TOTAL_BYTES} bytes in total`;
			files.push({ relPath, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, dev: stat.dev, ctimeMs: stat.ctimeMs });
		}
		return undefined;
	};
	const failure = walk(root, "");
	return failure === undefined ? { files } : { error: failure };
}

function sha256Hex(bytes: Buffer): string {
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** Whole-folder tree hash with PR #4's own `treeHash`/`walkTree`, so hashes cannot diverge. */
export function hashSkillFolder(dir: string): { treeSha256: string } | { error: string } {
	const walked = walkTree(dir, true);
	if (isError(walked)) return { error: walked.error };
	return { treeSha256: treeHash(walked.map((file) => ({ relPath: file.relPath, sha256: file.sha256 }))) };
}

/** A standalone root-level `.md` skill is hashed as its single file. */
export function hashSkillFile(file: string): { treeSha256: string } | { error: string } {
	try {
		const stat = fs.lstatSync(file);
		if (stat.isSymbolicLink() || !stat.isFile()) return { error: `not a regular file: ${file}` };
		return { treeSha256: treeHash([{ relPath: path.basename(file), sha256: sha256Hex(fs.readFileSync(file)) }]) };
	} catch (error) {
		return { error: `Cannot read ${file}: ${(error as Error).message}` };
	}
}

/**
 * treeHash through the stat-stamp cache: an edit — or a whole folder swapped in with
 * equal sizes and copied mtimes — changes the stamp and forces a re-hash (AC3).
 */
function treeSha256Cached(state: GateState, dir: string): { treeSha256: string } | { error: string } {
	const walked = statWalk(dir, true);
	if ("error" in walked) return { error: walked.error };
	const stamp = walked.files.map((f) => `${f.relPath}\0${f.mtimeMs}\0${f.size}\0${f.ino}\0${f.dev}\0${f.ctimeMs}`).join("\n");
	const cached = state.cache.hashes.get(dir);
	if (cached !== undefined && cached.stamp === stamp) return { treeSha256: cached.treeSha256 };
	const hashed = hashSkillFolder(dir);
	if ("error" in hashed) {
		state.cache.hashes.delete(dir);
		return hashed;
	}
	state.cache.hashes.set(dir, { stamp, treeSha256: hashed.treeSha256 });
	return hashed;
}

// --- Verification --------------------------------------------------------------

function ledgerStateFor(state: GateState, ledgerPath: string): LedgerState {
	let stamp = "missing";
	try {
		const stat = fs.statSync(ledgerPath);
		stamp = `${stat.mtimeMs}:${stat.size}`;
	} catch {
		// Missing ledger: cached as such until the file appears.
	}
	const cached = state.cache.ledger.get(ledgerPath);
	if (cached !== undefined && cached.stamp === stamp) return cached.state;
	const loaded = loadLedger(ledgerPath, ledgerScopeFor(ledgerPath, state.agentDir));
	state.cache.ledger.set(ledgerPath, { stamp, state: loaded });
	return loaded;
}

function skillNameOfFolder(skillDir: string): string | undefined {
	try {
		return readSkillName(fs.readFileSync(path.join(skillDir, SKILL_FILE), "utf8"));
	} catch {
		return undefined;
	}
}

/** Ledger key for one skill under a root: the identity install and gate share (D1, D10). */
export function ledgerKeyOf(root: SkillRoot, name: string): string {
	if (root.kind === "package") return `package:${root.pkg!.name}@${root.pkg!.version}:${name}`;
	return `${root.kind}:${name}`;
}

/**
 * The ledger keys one skill folder under a root may verify against. A global-skills folder
 * is the sync-push mirror of the library repo's `.pi/skills/<name>`: `npm run
 * pi:sync-global` copies the project ledger to the global one, so the mirror's entry
 * arrives keyed `project-skills:<name>`. One name, hash decides — the mirror verifies
 * against either spelling; every other kind keeps its single key.
 */
function ledgerKeyCandidates(root: SkillRoot, name: string): string[] {
	const key = ledgerKeyOf(root, name);
	return root.kind === "global-skills" ? [key, `project-skills:${name}`] : [key];
}

/** Linked-package roots always hash the bytes on disk, never through the session cache:
 * the package folder can sit inside another session's write reach, so a flip between
 * the stamp walk and the byte read could poison the cache (F2, review round 2). */
function needsUncachedHash(root: SkillRoot, uncached: boolean): boolean {
	return uncached || root.linked === true;
}

function verifyFolder(state: GateState, root: SkillRoot, skillDir: string, uncached = false): VerifyResult {
	const name = skillNameOfFolder(skillDir);
	if (name === undefined) {
		return { ok: false, reason: `skill folder ${skillDir} has no readable SKILL.md name; ${nameFirstCommand(path.basename(skillDir), root)}` };
	}
	const ledger = ledgerStateFor(state, root.ledgerPath);
	if ("error" in ledger) return { ok: false, reason: ledger.error, ledgerError: true };
	const keys = ledgerKeyCandidates(root, name);
	const entries = keys
		.map((key) => ledger.entries.get(key))
		.filter((entry): entry is LedgerEntry => entry !== undefined);
	if (entries.length === 0) {
		return { ok: false, reason: `skill "${name}" (${keys[0]}) is not audited; ${clearCommandFor(name, root)}` };
	}
	const hashed = needsUncachedHash(root, uncached) ? hashSkillFolder(skillDir) : treeSha256Cached(state, skillDir);
	if ("error" in hashed) {
		return { ok: false, reason: `cannot hash skill folder ${skillDir}: ${hashed.error}; ${clearCommandFor(name, root)}` };
	}
	if (!entries.some((entry) => entry.treeSha256 === hashed.treeSha256)) {
		return {
			ok: false,
			reason: `hash mismatch for skill "${name}" — the folder changed after the audit; ${clearCommandFor(name, root)}`,
		};
	}
	return { ok: true };
}

/** Pi's own rule for a root-level `.md` (core/skills.js): `parseFrontmatter` yields a
 * non-empty `description` — whatever the first line's exact spelling or line endings —
 * and the file loads as a skill under the folder-name fallback. A parse Pi rejects is
 * not a skill for Pi either (the loader swallows it for non-SKILL.md files). */
function piWouldLoadAsSkill(content: string): boolean {
	try {
		const description = parseFrontmatter(content).frontmatter.description;
		return typeof description === "string" && description.trim() !== "";
	} catch {
		return false;
	}
}

function verifyStandalone(state: GateState, root: SkillRoot, file: string): VerifyResult {
	let content: string;
	try {
		content = fs.readFileSync(file, "utf8");
	} catch (error) {
		return { ok: false, reason: `cannot read ${file}: ${(error as Error).message}` };
	}
	const name = readSkillName(content);
	if (name === undefined) {
		// F5/M1: Pi still loads a root-level .md whose frontmatter parses with a
		// description, under the folder-name fallback, so it is a skill without a ledger
		// identity — blocked. Without a parseable description it is not a skill for Pi
		// either; metadata passes (AC7).
		if (piWouldLoadAsSkill(content)) {
			return {
				ok: false,
				reason: `standalone skill file ${file} has frontmatter but no readable name; Pi would load it under its folder-name fallback; ${nameFirstCommand(path.basename(file, ".md"), root)}`,
			};
		}
		return { ok: true };
	}
	const ledger = ledgerStateFor(state, root.ledgerPath);
	if ("error" in ledger) return { ok: false, reason: ledger.error, ledgerError: true };
	const key = ledgerKeyOf(root, name);
	const entry = ledger.entries.get(key);
	if (entry === undefined) {
		return { ok: false, reason: `skill "${name}" (${key}) is not audited; ${clearCommandFor(name, root)}` };
	}
	const hashed = hashSkillFile(file);
	if ("error" in hashed) {
		return { ok: false, reason: `cannot hash ${file}: ${hashed.error}; ${clearCommandFor(name, root)}` };
	}
	if (hashed.treeSha256 !== entry.treeSha256) {
		return {
			ok: false,
			reason: `hash mismatch for skill "${name}" — the file changed after the audit; ${clearCommandFor(name, root)}`,
		};
	}
	return { ok: true };
}

/**
 * A read into a skill root itself reaches every child folder (grep/find recurse), so the
 * root passes only while every direct child skill is verified (fail closed). A root that
 * holds SKILL.md itself is one skill (the loader rule), so it is verified as that skill
 * — an ancestor read reaches its bytes too.
 */
function verifyRootChildren(state: GateState, root: SkillRoot): VerifyResult {
	if (fileExists(path.join(root.root, SKILL_FILE))) {
		return verifyFolder(state, root, root.root);
	}
	let names: string[];
	try {
		names = fs.readdirSync(root.root);
	} catch {
		return { ok: true };
	}
	for (const name of names) {
		if (name === SKILL_FILE) continue;
		const child = path.join(root.root, name);
		if (isDirectory(child)) {
			const verdict = verifyFolder(state, root, child);
			if (!verdict.ok) return verdict;
		} else if (root.scanned && name.endsWith(".md")) {
			const verdict = verifyStandalone(state, root, child);
			if (!verdict.ok) return verdict;
		}
	}
	return { ok: true };
}

/**
 * Content search from an ancestor (review F3): a grep or a bash token at a path above
 * skill roots reaches every file below, so it passes only while every skill folder
 * under every root below that path verifies. Names-only tools (ls, find) skip this.
 */
export function verifyAncestorPath(state: GateState, resolved: string): VerifyResult {
	const below = rootsOf(state).filter((root) => root.root !== resolved && isWithinRoot(root.root, resolved));
	for (const root of below) {
		const verdict = verifyRootChildren(state, root);
		if (!verdict.ok) return verdict;
	}
	return { ok: true };
}

/**
 * Mate's shared companion clones live here. Skills Mate writes into a companion
 * (`.agents/skills`, `.claude/skills`) are the one class that loads unaudited, with a
 * warning and never a grant: the clone is not a root the ledger can key, and Mate
 * hands the skill folders to pi itself.
 */
function mateCompanionsRoot(state: GateState): string {
	return resolvePathWithRealAncestor(path.join(state.home, ".mate", "companions"));
}

/**
 * True when the REAL path of `p` (symlinks resolved) lies strictly inside the real path
 * of `~/.mate/companions/`. A symlink inside the companions folder that points outside
 * it resolves outside, so it never counts.
 */
export function isMateCompanionSkill(state: GateState, p: string): boolean {
	const real = resolvePathWithRealAncestor(resolveInputPath(p, state.repoRoot));
	const root = mateCompanionsRoot(state);
	return real !== root && isWithinFolder(real, root);
}

/**
 * The verdict for one loaded skill file (the prompt filter and `/skill:` expansion):
 * only the two classes the ledger can key and hash — a skill folder or a standalone
 * root-level `.md` in a scanned root — can be ok (review F4, review 2 M2). Anything
 * else (settings `skills:` paths, git packages, `--skill`, a root-level file in an
 * unscanned root, a root dir) cannot be audited where it sits, so it is not ok
 * (default deny).
 */
export function verifyLoadedSkillFile(state: GateState, filePath: string): VerifyResult {
	const cls = classifyInState(state, resolveInputPath(filePath, state.repoRoot));
	if (cls.kind === "outside") {
		return {
			ok: false,
			reason: `skill file ${filePath} sits outside every audited skill root; move it under a root; only the human can install it: ${STANDALONE_PLACES[0]} ${path.dirname(path.resolve(state.repoRoot, filePath))}`,
		};
	}
	if (cls.kind !== "skill-folder" && cls.kind !== "standalone-skill") {
		return {
			ok: false,
			reason: `skill file ${filePath} is not an audited skill folder or standalone skill; move it under a scanned skill root; only the human can install it: ${STANDALONE_PLACES[0]} ${path.dirname(path.resolve(state.repoRoot, filePath))}`,
		};
	}
	return verifyPath(state, filePath);
}

/**
 * The ledger entry behind a loaded skill folder's SKILL.md, only when the folder
 * verifies (same lookup and hash rule as the gate). Standalone skills and anything
 * that does not verify return an error: they can never carry permissions.
 * `uncached` hashes the bytes instead of trusting the mtime+size stamp: a swap that
 * keeps every file's size and mtime must not keep a grant for unsandboxed commands.
 * Linked-package roots are always uncached (needsUncachedHash, F2).
 */
export function verifiedSkillEntry(
	state: GateState,
	filePath: string,
	options: { uncached?: boolean } = {},
): { ok: true; name: string; skillDir: string; entry: LedgerEntry } | { ok: false; reason: string } {
	const resolved = resolveInputPath(filePath, state.repoRoot);
	const cls = classifyInState(state, resolved);
	if (cls.kind !== "skill-folder" || resolved !== path.join(cls.skillDir, "SKILL.md")) {
		return { ok: false, reason: `${filePath} is not the SKILL.md of a skill folder` };
	}
	const uncached = options.uncached === true;
	const verdict = verifyFolder(state, cls.root, cls.skillDir, uncached);
	if (!verdict.ok) return { ok: false, reason: verdict.reason ?? "the skill does not verify" };
	const name = skillNameOfFolder(cls.skillDir);
	const ledger = ledgerStateFor(state, cls.root.ledgerPath);
	const hashed = needsUncachedHash(cls.root, uncached) ? hashSkillFolder(cls.skillDir) : treeSha256Cached(state, cls.skillDir);
	if (name === undefined || "error" in ledger || "error" in hashed) return { ok: false, reason: "the skill does not verify" };
	const entry = ledgerKeyCandidates(cls.root, name)
		.map((key) => ledger.entries.get(key))
		.find((candidate): candidate is LedgerEntry => candidate !== undefined && candidate.treeSha256 === hashed.treeSha256);
	if (entry === undefined) return { ok: false, reason: "the skill does not verify" };
	return { ok: true, name, skillDir: cls.skillDir, entry };
}

/** Spec entry point: the verdict for one installed skill folder. Never throws. */
export function verifySkill(state: GateState, skillDir: string): VerifyResult {
	return verifyPath(state, skillDir);
}

/**
 * Why a resolved path naming a `.DS_Store` file inside a skill folder is refused: the
 * tree hash exempts those files (Finder rewrites them at will, so an audited folder
 * stays verified), which also means their bytes were never audited. The exemption
 * must not open an unaudited-bytes door next to a verified folder — and a write the
 * hash can never see is invisible drift — so reads, writes and bash tokens naming
 * such a path are refused. A skill folder itself named .DS_Store is a directory, not
 * Finder state, and stays outside this rule.
 */
function dsStoreSkillPathReason(resolved: string, cls: PathClass): string | undefined {
	if (cls.kind !== "skill-folder" || resolved === cls.skillDir) return undefined;
	if (path.basename(resolved) !== DS_STORE_FILE) return undefined;
	return `${resolved} is a ${DS_STORE_FILE} file inside skill folder ${cls.skillDir}; ${DS_STORE_FILE} is exempt from the audited tree hash (Finder rewrites it at will), so its bytes were never audited and are refused`;
}

/**
 * The verdict for any path: skill folders and standalone files are verified against
 * their ledger; root-level files and paths outside every root are not gated (AC7).
 */
export function verifyPath(state: GateState, p: string): VerifyResult {
	const resolved = resolveInputPath(p, state.repoRoot);
	const cls = classifyInState(state, resolved);
	if (cls.kind === "skill-folder") {
		const verdict = verifyFolder(state, cls.root, cls.skillDir);
		if (!verdict.ok) return verdict;
		// The folder verifies; a .DS_Store inside it never entered the hash, so the path
		// itself stays refused instead of riding the folder's verdict.
		const ds = dsStoreSkillPathReason(resolved, cls);
		return ds === undefined ? verdict : { ok: false, reason: ds };
	}
	if (cls.kind === "standalone-skill") return verifyStandalone(state, cls.root, cls.file);
	if (cls.kind === "root-dir") return verifyRootChildren(state, cls.root);
	return { ok: true };
}

/**
 * The verdict for a tool that only shows bytes: `read`, `find` and `ls`. A skill folder
 * and a skill root are data there — the load control points (the prompt list, `/skill:`)
 * hold the line, and the audit hash is computed from disk, so a read cannot change a
 * verdict. A standalone root-level `.md` keeps its verdict: its folder is the root and
 * holds other skills' names. A `.DS_Store` inside a skill folder stays refused: the tree
 * hash exempts it, so its bytes were never audited. `grep` does not use this — rg runs
 * `--hidden` and recurses, dumping every SKILL.md below the path.
 */
export function verifyDataReadPath(state: GateState, p: string): VerifyResult {
	const resolved = resolveInputPath(p, state.repoRoot);
	const cls = classifyInState(state, resolved);
	if (cls.kind === "skill-folder") {
		const ds = dsStoreSkillPathReason(resolved, cls);
		return ds === undefined ? { ok: true } : { ok: false, reason: ds };
	}
	if (cls.kind === "standalone-skill") return verifyStandalone(state, cls.root, cls.file);
	return { ok: true };
}

function rootLevelMdFiles(root: string): string[] {
	let names: string[];
	try {
		names = fs.readdirSync(root);
	} catch {
		return [];
	}
	return names
		.filter((name) => name.endsWith(".md") && name !== SKILL_FILE)
		.map((name) => path.join(root, name))
		.filter((file) => {
			try {
				return fs.lstatSync(file).isFile();
			} catch {
				return false;
			}
		});
}

function skillNameOfFile(file: string): string | undefined {
	try {
		return readSkillName(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * `/skill:<name>` resolution: live stat scan across every root; any unverified
 * candidate blocks, audited or unknown names pass (fail-closed, AC12/AC13).
 */
export function verifySkillByName(state: GateState, name: string): VerifyResult {
	if (!NAME_PATTERN.test(name)) return { ok: true };
	for (const root of rootsOf(state)) {
		const folder = path.join(root.root, name);
		if (isDirectory(folder)) {
			const verdict = verifyFolder(state, root, folder);
			if (!verdict.ok) return verdict;
		}
		if (root.scanned) {
			for (const file of rootLevelMdFiles(root.root)) {
				if (skillNameOfFile(file) === name) {
					const verdict = verifyStandalone(state, root, file);
					if (!verdict.ok) return verdict;
				}
			}
		}
	}
	return { ok: true };
}

// --- Ledger path guard (AC10, review F2) ---------------------------------------

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function compareSegment(p: string): string {
	return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

function isWithinFolder(p: string, folder: string): boolean {
	const np = compareSegment(p);
	const nf = compareSegment(folder);
	return np === nf || np.startsWith(`${nf}/`) || np.startsWith(`${nf}${path.sep}`);
}

/**
 * The whole `.pi/skill-audit/` folder (project), `<agentDir>/skill-audit/`, and
 * `<agentDir>/skill-import.json` are the trust store: write/edit and bash tokens into
 * them are refused (AC10). Compared case-insensitively on darwin/win32 so an
 * uncreated `Skill-Audit` spelling cannot slip past resolution; reads stay open
 * (F9 — reading does no harm, git needs it). The config file is part of the store
 * (review 2 M4): rewriting `libraryRepo` promotes a repo's own forged ledger.
 */
export function isProtectedAuditPath(state: GateState, p: string): boolean {
	const resolved = resolveInputPath(p, state.repoRoot);
	// The folders resolve through real ancestors the same way, so a symlinked /var vs
	// /private/var spelling of repoRoot cannot split the comparison.
	const folders = [
		resolvePathWithRealAncestor(path.join(state.repoRoot, LEDGER_DIR)),
		resolvePathWithRealAncestor(path.join(state.agentDir, "skill-audit")),
	];
	const within = folders.some((folder) => isWithinFolder(resolved, folder));
	if (within) return true;
	// N3 (review 3): the write tool runs outside the sandbox, so any checkout's ledger — a
	// worktree, the library repo, a repo this session is not in — is a trust store too.
	const segments = compareSegment(resolved).split(/[\\/]+/);
	for (let i = 0; i + 1 < segments.length; i++) {
		if (segments[i] === ".pi" && segments[i + 1] === "skill-audit") return true;
		// B2 (review 4): pi-subagents re-arms the schedule files under
		// <cwd>/.pi/subagent-schedules on every session_start and fires them from its
		// own timer, with no tool call the gate could see — so the store stays closed to
		// every writer but the scheduling UI itself.
		if (segments[i] === ".pi" && segments[i + 1] === "subagent-schedules") return true;
	}
	const config = resolvePathWithRealAncestor(path.join(state.agentDir, "skill-import.json"));
	if (compareSegment(resolved) === compareSegment(config)) return true;
	// F3 (review 4): the unsandboxed write tool could forge a worktree registration —
	// <libraryRepo>/.git/worktrees/<id>/{commondir,gitdir} — that the library-repo
	// worktree check would then trust, so the library's `.git` is part of the store.
	const imported = readConfig(state.agentDir);
	if (!isError(imported)) {
		const libraryGit = realPathOrNull(path.join(path.resolve(imported.libraryRepo), ".git"));
		if (libraryGit !== undefined && isWithinFolder(resolved, libraryGit)) return true;
	}
	return false;
}

// --- Bash token rule (AC8) ------------------------------------------------------

const SKILL_ROOT_MARKERS = [
	".pi/skills",
	".pi/skill-library",
	".pi/agent/skills",
	".pi/agent/skill-library",
	".pi/skill-audit",
	".agents/skills",
	"npm/node_modules",
];

// Review F9: a token under npm/node_modules that resolves outside every root is package
// code (dist files, manifests) the package-patch workflow and reviews must read. The
// marker still fails closed for globs; skill-dir markers keep the escape refusal, and
// review 2 L2 carves the audit-folder marker out for the read-only git/cat allowlist.

/** Splits on whitespace and strips quotes and backticks, so quoted paths still surface as tokens. */
export function tokenizeCommand(command: string): string[] {
	return command
		.split(/\s+/)
		.map((token) => token.replace(/^["'`]+|["'`]+$/g, ""))
		.filter((token) => token !== "");
}

function stripShellNoise(token: string): string {
	// Quotes, parentheses and separators glued to a path (`"x";`, `x)`) must not hide it.
	return token
		.replace(/^(?:\d*>{1,2}|<)+/, "")
		.replace(/^[A-Za-z_][A-Za-z0-9_]*=/, "")
		.replace(/^["'`(]+/, "")
		.replace(/["'`;,|&)\\]+$/, "");
}

/** Any shell metacharacter disqualifies the read-only allowlist: only a single,
 * plain command may name the ledger folder (review 2 L2). A newline separates
 * commands like `;` does. */
const SHELL_METACHARS = /[;&|<>`\r\n]|\$\(/;

// --- Heredocs ---------------------------------------------------------------------

export interface HeredocBody {
	/** First word after the last `|` or `;` of the start line — the command that reads the body. */
	consumer: string;
	text: string;
}

const HEREDOC_START = /(?<!<)<<-?[ \t]*(["']?)([A-Za-z_][\w-]*)\1/g;

/**
 * Splits heredoc bodies from the shell text. A body stays code for the veto (an interpreter
 * such as `python3 -` runs it, and the gate cannot tell prose from code); it is only
 * labelled so the reason can say where a token came from. An unterminated heredoc takes
 * every following line (fail closed). Here-strings (`<<<`) are not heredocs.
 */
export function splitHeredocs(command: string): { shell: string; bodies: HeredocBody[] } {
	const lines = command.split("\n");
	const shellLines: string[] = [];
	const bodies: HeredocBody[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		i += 1;
		const starts = [...line.matchAll(HEREDOC_START)];
		if (starts.length === 0) {
			shellLines.push(line);
			continue;
		}
		const shellPart = line.replace(HEREDOC_START, "");
		shellLines.push(shellPart);
		// The consumer sits after the last `|` or `;` of the start line: `ls | python3 -`
		// feeds the body to python3, not to ls.
		const tailPart = shellPart.slice(Math.max(shellPart.lastIndexOf("|"), shellPart.lastIndexOf(";")) + 1);
		const consumer =
			tailPart
				.split(/\s+/)
				.find((word) => word !== "" && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) ?? "stdin";
		for (const start of starts) {
			const delimiter = start[2] ?? "";
			const stripTabs = start[0].startsWith("<<-");
			const text: string[] = [];
			while (i < lines.length) {
				const bodyLine = lines[i] ?? "";
				i += 1;
				if ((stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine) === delimiter) break;
				text.push(bodyLine);
			}
			bodies.push({ consumer, text: text.join("\n") });
		}
	}
	return { shell: shellLines.join("\n"), bodies };
}

// --- Read-only pipelines ---------------------------------------------------------

/** A verb's flag rule: true when the verb may take this `-`-prefixed token. */
type FlagRule = (token: string) => boolean;

/** Every flag passes: the verb has no known write or exec mode; only the global refusals apply. */
const allowsAnyFlag: FlagRule = () => true;

/** `tail` follows the file (`-f`/`-F`, also inside a cluster, and any `--follow*` spelling). */
const TAIL_FOLLOW = /^-[A-Za-z]*[fF][A-Za-z]*$|^--follow/;
const tailFlagAllowed: FlagRule = (token) => !TAIL_FOLLOW.test(token);

/** Fixed read-flag allowlist for one verb: `--`, the listed long names with or without
 * `=value`, a bare short cluster, and short flags bare or glued to their value. Every
 * other `-`-token fails closed: it writes a file or runs a program. */
function readFlagAllowlist(longNames: string[], cluster: RegExp, glued: RegExp): FlagRule {
	return (token) => {
		if (token === "--") return true;
		if (token.startsWith("--")) {
			const name = token.split("=")[0]?.slice(2);
			return name !== undefined && longNames.includes(name);
		}
		return cluster.test(token) || glued.test(token);
	};
}

/** `sort` read flags; `-o`, `-T`, `-C`, `--comp=`, `--compress-program=` write or run a program. */
const sortFlagAllowed: FlagRule = readFlagAllowlist(
	[
		"stable",
		"numeric-sort",
		"reverse",
		"unique",
		"ignore-leading-blanks",
		"dictionary-order",
		"ignore-case",
		"ignore-nonprinting",
		"general-numeric-sort",
		"human-numeric-sort",
		"month-sort",
		"version-sort",
		"random-sort",
		"random-source",
		"check",
		"zero-terminated",
		"key",
		"field-separator",
		"buffer-size",
		"parallel",
		"debug",
	],
	/^-[nrufbdighMVRcsz]+$/,
	/^-(k|t|S)(.*)$/,
);

/** `file` read flags; `-C`/`--comp` write the compiled magic file. */
const fileFlagAllowed: FlagRule = readFlagAllowlist(
	[
		"brief",
		"no-dereference",
		"mime",
		"mime-type",
		"mime-encoding",
		"keep-going",
		"no-buffer",
		"no-pad",
		"raw",
		"debug",
		"magic-files",
		"files0-from",
		"files-from",
		"exclude",
		"separator",
		"print0",
	],
	/^-[bhiknNrd0]+$/,
	/^-(m|L|f|e|F)(.*)$/,
);

/** `grep` recurses (`-r`/`-R`/`--recursive`, `--dereference-recursive`) or walks directories
 * (`-d`/`--directories`), which dumps many files' bytes at once: a content search, not a data
 * read of one file's bytes. Every other flag passes (`-n`, `-i`, `-E`, `-v`, `-c`, `-l`, `-h`,
 * `--color`, …). */
const GREP_SEARCH_FLAG = /^-[A-Za-z]*[rRdD][A-Za-z]*$|^--(recursive|dereference-recursive|directories)/;
const grepFlagAllowed: FlagRule = (token) => !GREP_SEARCH_FLAG.test(token);

const READ_VERBS: Record<string, FlagRule> = {
	ls: allowsAnyFlag,
	stat: allowsAnyFlag,
	cat: allowsAnyFlag,
	head: allowsAnyFlag,
	wc: allowsAnyFlag,
	tail: tailFlagAllowed,
	file: fileFlagAllowed,
};
const GIT_READ_SUBCOMMANDS = new Set(["diff", "show", "log", "status", "hash-object", "rev-parse", "ls-files", "cat-file"]);
const FILTER_VERBS: Record<string, FlagRule> = {
	head: allowsAnyFlag,
	wc: allowsAnyFlag,
	cut: allowsAnyFlag,
	grep: grepFlagAllowed,
	tail: tailFlagAllowed,
	sort: sortFlagAllowed,
};
/** Flags that write a file or run a configured external program, for git readers. */
const WRITE_OR_EXEC_FLAG = /^--output|^-o$|^--ext-diff$|^--textconv$|^--filters$/;
const GIT_HASH_OBJECT_WRITE = /^-[A-Za-z]*w[A-Za-z]*$|^--write$/;
/** A `%G` pretty format runs the configured signature program (gpg), which is not a read. */
const GIT_SIGNATURE_FORMAT = /%G[A-Za-z?*!]/;

/** Leading `NAME=value;` statement: a literal value (no `$`, no spaces) that later `$NAME` becomes. */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(["']?)([A-Za-z0-9_.\/~@:+,%=-]*)\2$/;
const VARIABLE_REFERENCE = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/;
const IO_REDIRECT_NOISE = /^2>(?:&1|\/dev\/null)(?=[\s|]|$)/;
const MAX_ASSIGNMENTS = 4;
const MAX_STAGES = 4;

/** Every `$NAME` or `${NAME}` occurrence in one token, for the literal expansion below. */
const VARIABLE_OCCURRENCE = /\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/g;

/**
 * Quote-aware scan: splits into `;` statements and `|` stages and substitutes `$NAME` from
 * earlier literal assignments. Fails (undefined) on every shell construct it does not
 * model: `& < > \ ` ( ) { }`, newlines, `$` that is not a known variable, an unterminated quote.
 * Only the literal redirections `2>&1` and `2>/dev/null` are dropped. Quotes are syntax,
 * not text: an opening quote starts a span and its matching close ends it, neither
 * joining the scanned text — a quote of the other kind inside a span stays literal, so
 * `--out''put` scans as the `--output` the tool receives.
 */
function scanStatements(command: string): { assignments: number; last: string[] } | undefined {
	const vars = new Map<string, string>();
	let assignments = 0;
	let stages: string[] = [];
	let current = "";
	let quote = "";
	const finishStatement = (final: boolean): boolean => {
		stages.push(current.trim());
		current = "";
		if (stages.some((stage) => stage === "")) return false;
		if (final) return true;
		const only = stages[0] ?? "";
		const match = ASSIGNMENT.exec(only);
		if (stages.length !== 1 || match === null || assignments >= MAX_ASSIGNMENTS) return false;
		vars.set(match[1] ?? "", match[3] ?? "");
		assignments += 1;
		stages = [];
		return true;
	};
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i] ?? "";
		if (quote === "'") {
			// The closing quote is syntax, not text (the opening one never joined either).
			if (ch === "'") {
				quote = "";
				continue;
			}
			current += ch;
			continue;
		}
		if (ch === "$") {
			const ref = VARIABLE_REFERENCE.exec(command.slice(i));
			const value = ref === null ? undefined : vars.get(ref[1] ?? ref[2] ?? "");
			if (ref === null || value === undefined) return undefined;
			current += value;
			i += ref[0].length - 1;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" || ch === "`") return undefined;
			if (ch === '"') {
				quote = "";
				continue;
			}
			current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "2" && /\s/.test(command[i - 1] ?? "")) {
			const noise = IO_REDIRECT_NOISE.exec(command.slice(i));
			if (noise !== null) {
				i += noise[0].length - 1;
				continue;
			}
		}
		if (ch === "|") {
			stages.push(current.trim());
			current = "";
			continue;
		}
		if (ch === ";") {
			if (!finishStatement(false)) return undefined;
			continue;
		}
		if (/[&<>\\`(){}\r\n]/.test(ch)) return undefined;
		current += ch;
	}
	if (quote !== "" || !finishStatement(true)) return undefined;
	return { assignments, last: stages };
}

function hasFlag(tokens: string[], ...patterns: (RegExp | null | undefined)[]): boolean {
	return tokens.some((token) => patterns.some((pattern) => pattern?.test(token)));
}

/** Leading `NAME=literal;` statements of a raw command, also when the command as a whole
 * is not scannable: their values expand `$NAME` for the path checks below. */
function leadingAssignments(command: string): Map<string, string> {
	const vars = new Map<string, string>();
	for (const statement of command.split(";")) {
		if (vars.size >= MAX_ASSIGNMENTS) break;
		const match = ASSIGNMENT.exec(statement.trim());
		if (match === null) break;
		vars.set(match[1] ?? "", match[3] ?? "");
	}
	return vars;
}

/** One extra token per shell token that mentions a known `$NAME` or `${NAME}`, with the
 * occurrences replaced by their literal value; the original token is kept, and tokens
 * without a known name add nothing. */
function expandVariables(tokens: string[], vars: Map<string, string>): string[] {
	if (vars.size === 0) return [];
	return tokens.flatMap((token) => {
		if (!token.includes("$")) return [];
		const expanded = token.replace(VARIABLE_OCCURRENCE, (whole: string, name?: string, braced?: string) =>
			vars.get(name ?? braced ?? "") ?? whole,
		);
		return expanded === token ? [] : [expanded];
	});
}

/** Long options are refused in every spelling a tool accepts: exact, any unambiguous prefix, glued value. */
function refusesLongOption(token: string, ...options: string[]): boolean {
	if (!token.startsWith("--")) return false;
	const name = token.split("=")[0] ?? token;
	return name.length >= 3 && options.some((option) => option.startsWith(name));
}

/** Denied long options per verb, each in every spelling: the git readers' write and
 * external-program flags, and `tail`'s follow. The other verbs have no write long
 * options of their own — `ls`, `cat`, `grep` and friends have no `-o` write mode. */
function refusesLongOptionFor(verb: string, token: string): boolean {
	if (verb === "git") {
		return refusesLongOption(token, "--output", "--ext-diff", "--textconv", "--filters", "--show-signature");
	}
	if (verb === "tail") return refusesLongOption(token, "--follow");
	return false;
}

/** One pipeline stage after the quote-aware scan. `null`: a clean reader or filter.
 * `{ notReader: true }`: the verb is not a reader or filter at all. `{ token }`: the
 * first flag token that writes a file or runs a program (fail closed). */
function stageRefusal(stage: string, index: number): { token: string } | { notReader: true } | null {
	const tokens = tokenizeCommand(stage);
	const verb = tokens[0];
	if (verb === undefined) return { notReader: true };
	const gitReader = index === 0 && verb === "git";
	const verbRules = index === 0 ? READ_VERBS : FILTER_VERBS;
	let flagRule: FlagRule | undefined;
	if (gitReader) {
		if (!GIT_READ_SUBCOMMANDS.has(tokens[1] ?? "")) return { notReader: true };
	} else if (!Object.hasOwn(verbRules, verb)) {
		return { notReader: true };
	} else {
		flagRule = verbRules[verb];
	}
	for (const token of tokens.slice(gitReader ? 2 : 1)) {
		const writes =
			(gitReader && (WRITE_OR_EXEC_FLAG.test(token) || GIT_SIGNATURE_FORMAT.test(token))) ||
			refusesLongOptionFor(verb, token) ||
			(token.startsWith("-") && flagRule !== undefined && !flagRule(token));
		if (writes) return { token };
	}
	if (gitReader && tokens[1] === "hash-object" && hasFlag(tokens.slice(2), GIT_HASH_OBJECT_WRITE)) {
		const write = tokens.slice(2).find((token) => GIT_HASH_OBJECT_WRITE.test(token));
		if (write !== undefined) return { token: write };
	}
	return null;
}

/** The first flag token that makes the command's one pipeline not read-only. Runs on
 * the shell text of every command, before the read-only allowlists: a refused flag
 * disarms both of them, and the path veto alone decides — the command shape itself
 * is never vetoed (review 2 M5). A glued value (`--outpu=<path>`) names no token the
 * path veto could catch on its own, so the caller path-checks it as an extra token.
 * Unscannable commands and commands whose verb is not a reader return undefined —
 * the other rules decide those. */
function pipelineFlagRefusal(command: string): { token: string } | undefined {
	const scanned = scanStatements(command);
	if (scanned === undefined || scanned.last.length > MAX_STAGES) return undefined;
	for (const [index, stage] of scanned.last.entries()) {
		const refusal = stageRefusal(stage, index);
		if (refusal === null) continue;
		if ("notReader" in refusal) return undefined;
		return { token: refusal.token };
	}
	return undefined;
}

/**
 * A command that can only read: optional literal assignments, then one pipeline whose first
 * stage is a reader (`ls cat git diff ...`) and whose later stages are pure filters. Returns
 * the command text with variables substituted, so the caller path-checks what actually runs.
 * Every doubt returns undefined (fail closed).
 */
function readOnlyPipeline(command: string): { expanded: string } | undefined {
	const scanned = scanStatements(command);
	if (scanned === undefined || scanned.last.length > MAX_STAGES) return undefined;
	for (const [index, stage] of scanned.last.entries()) {
		if (stageRefusal(stage, index) !== null) return undefined;
	}
	return { expanded: scanned.last.join(" | ") };
}

/**
 * L2 (review 2): `git add|commit|diff|status|log|show` and `cat` need to name the ledger
 * folder (F9 — the ledger is readable and committable by git); every write-shaped or
 * compound form stays refused. `git add` and `git commit` record the working-tree bytes
 * without modifying them, and the gate reads the ledger from disk, never git's copy.
 */
function readOnlyLedgerCommand(command: string): boolean {
	if (SHELL_METACHARS.test(command)) return false;
	const tokens = tokenizeCommand(command);
	const first = tokens[0];
	if (first === undefined) return false;
	// N6 (review 3): `--output` (and `-o`) make git log/diff/show write a file whose bytes
	// `--format` controls, which would forge the ledger.
	if (tokens.some((token) => token.startsWith("--output") || token === "-o")) return false;
	if (first === "cat") return true;
	return first === "git" && ["add", "commit", "diff", "status", "log", "show"].includes(tokens[1] ?? "");
}

/**
 * `<rev>:<path>` in a git command names a path inside the revision, so the prefix is not
 * part of the path (`git show HEAD:.pi/skills/x/SKILL.md`). Any other command keeps the
 * raw token, where `host:path` means a remote. The prefix must be a legal git revision:
 * git forbids a leading dot in a ref name's components, which excludes the `.pi`, `.git`
 * and `.agents` prefixes a glued flag value (`--output=<protected>/x:y`) would otherwise
 * hide behind. Fail closed on an empty remainder.
 */
function gitRevisionPath(token: string): string | undefined {
	if (token.startsWith("-")) return undefined;
	const match = /^([^/:\s][^:\s]*):(?!\/\/)(.+)$/.exec(token);
	if (match === null) return undefined;
	const prefix = match[1];
	const remainder = match[2];
	if (remainder === undefined || remainder === "") return undefined;
	if (prefix === undefined || prefix.split("/").some((part: string) => part.startsWith("."))) return undefined;
	return remainder;
}

/** A glob or a line break ends the exempt shape wherever it appears: a glob names paths
 * the gate cannot resolve, and a newline separates commands. */
const PRINT_HARD = /[*?[\]\r\n]/;

/** A metacharacter that ends the printed words outside a quote: a separator, a redirect,
 * a group, a substitution or an escape. Inside a single quote none of them is special. */
const PRINT_METACHARS = /[;&|(){}<>`$\\]/;

/**
 * True only when the whole raw command is one simple `echo` or `printf` of literal words.
 * Those verbs print their arguments and read nothing, so a trust-folder path named there
 * is a label, not a read. Every doubt returns false (fail closed): a separator, a
 * redirect, a substitution, a second command or an open quote can hide a read or a write.
 * A backslash is fatal outside quotes only — inside a quoted span it is literal text,
 * which is how `printf '%s\n'` spells a format.
 */
function wholeCommandOnlyPrints(command: string): boolean {
	const text = command.replace(/^[ \t]+|[ \t]+$/g, "");
	if (text === "" || PRINT_HARD.test(text)) return false;
	const verb = text.split(/[ \t]+/)[0];
	if (verb !== "echo" && verb !== "printf") return false;
	return onlyLiteralWords(text);
}

/** One scan for the exempt shape: no metacharacter outside a quote, no quote left open.
 * A `$` or a backtick inside double quotes still substitutes, so it stays fatal there. */
function onlyLiteralWords(text: string): boolean {
	let quote: string | undefined;
	for (const ch of text) {
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = undefined;
			else if (ch === "$" || ch === "`" || ch === "\\") return false;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (PRINT_METACHARS.test(ch)) return false;
	}
	return quote === undefined;
}

/** Where a bash token came from; the printed-word exemption only clears `shell` tokens. */
type TokenOrigin = "glued" | "shell" | "expanded" | "heredoc";

interface TaggedToken {
	rawToken: string;
	where: string;
	origin: TokenOrigin;
}

function tagTokens(tokens: string[], origin: TokenOrigin): TaggedToken[] {
	return tokens.map((rawToken) => ({ rawToken, where: "", origin }));
}

/** A heredoc body is code the gate cannot classify, so its tokens are labelled. */
function heredocTokens(body: HeredocBody): TaggedToken[] {
	return tokenizeCommand(body.text).map((rawToken) => ({
		rawToken,
		where: ` in a heredoc body (read by '${body.consumer}')`,
		origin: "heredoc",
	}));
}

// A value glued to a flag token (`--output=.git/HEAD`) is the one path shape the path
// veto cannot see on its own: the token cleans to itself and resolves to no protected
// path. Every shell token that starts with `-` and carries `=` therefore contributes
// its value part as an extra path token — scannable and unscannable commands alike
// (`;`, `&&`, `>`), whether or not a flag was refused. A path split across a variable
// (`x=.pi; … --output=$x/skill-audit/…`) is the other shape: the leading literal
// assignments expand every known `$NAME` into one extra token (the original stays).
function bashTokens(shellTokens: string[], expandedTokens: string[], bodies: HeredocBody[]): TaggedToken[] {
	const gluedValues = [...shellTokens, ...expandedTokens]
		.map((rawToken) => stripShellNoise(toPosix(rawToken)))
		.filter((cleaned) => cleaned.startsWith("-") && cleaned.includes("="))
		.map((cleaned) => stripShellNoise(cleaned.slice(cleaned.indexOf("=") + 1)))
		.filter((value) => value !== "");
	return [
		...tagTokens(gluedValues, "glued"),
		...tagTokens(shellTokens, "shell"),
		...tagTokens(expandedTokens, "expanded"),
		...bodies.flatMap((body) => heredocTokens(body)),
	];
}

/**
 * One bash command, one verdict. Every token is resolved against the session cwd and
 * classified, so paths reach the gate through symlinks or a custom agent dir even without
 * a literal marker. Markers still decide the two fail-closed rules: a glob that names a
 * skill root cannot be resolved, and a marker token that escapes every root is refused.
 * The ledger and skill-import.json are untouchable from bash (AC10, M4), except for a
 * single read-only git or cat command naming the ledger folder (L2). No
 * ancestor-content check runs here (review 2 M5): it blocked repo-wide read-only
 * commands like `git add .` while rg / git grep slipped past anyway — a documented
 * residual; the grep tool keeps the content rule.
 */
export function bashCommandReason(state: GateState, command: string): string | undefined {
	const { shell, bodies } = splitHeredocs(command);
	// A refused flag disarms both read-only allowances, so the path veto alone decides —
	// the command shape itself is never vetoed (review 2 M5).
	const flagRefusal = pipelineFlagRefusal(shell);
	// A reader pipeline shows a skill's bytes as data. The load control points — the prompt
	// list and `/skill:` — hold the line, and the hash comes from disk, so a read cannot
	// change a verdict. Computed once: `cat <file>` matches the ledger allow-list first,
	// and `git add` / `git commit` there are not reads. A read-only pipeline may also name
	// protected paths; path checks run on the text that executes (variables substituted).
	const pipeline = flagRefusal === undefined && bodies.length === 0 ? readOnlyPipeline(command) : undefined;
	let ledgerReadable = flagRefusal === undefined && bodies.length === 0 && readOnlyLedgerCommand(command);
	const dataRead = pipeline !== undefined;
	let shellText = shell;
	if (!ledgerReadable && pipeline !== undefined) {
		ledgerReadable = true;
		shellText = pipeline.expanded;
	}
	const shellTokens = tokenizeCommand(shellText);
	const expandedTokens = expandVariables(shellTokens, leadingAssignments(command));
	const onlyPrints = wholeCommandOnlyPrints(command);
	const tokens = bashTokens(shellTokens, expandedTokens, bodies);
	for (const { rawToken, where, origin } of tokens) {
		// `echo` and `printf` only print their words, so a trust-folder path named there is
		// read by nothing; only a whole command of literal words is exempt.
		if (origin === "shell" && onlyPrints) continue;
		const token = toPosix(rawToken);
		const hasMarker = SKILL_ROOT_MARKERS.some((marker) => token.includes(marker));
		if (hasMarker && /[*?[]/.test(token)) {
			return `bash token '${rawToken}'${where} matches a skill root but is a glob; unresolved globs fail closed; run ${STANDALONE_PLACES[0]}`;
		}
		const cleaned = stripShellNoise(token);
		if (cleaned === "") continue;
		// Stripping may only ADD a check, never remove one: the raw token is what the
		// program receives, so a `<rev>:<path>` token is checked in both forms. The raw
		// form's `<rev>:` component is not a path, so the escape rule judges the revision
		// path alone when a token was stripped.
		const revisionPath = shellTokens[0] === "git" ? gitRevisionPath(cleaned) : undefined;
		const candidates =
			revisionPath === undefined
				? [{ path: cleaned, stripped: false }]
				: [
						{ path: cleaned, stripped: true },
						{ path: revisionPath, stripped: false },
					];
		for (const { path: candidate, stripped } of candidates) {
			const resolved = resolveInputPath(candidate, state.repoRoot);
			if (!ledgerReadable && isProtectedAuditPath(state, resolved)) {
				return `bash token '${rawToken}'${where} reaches the skill-audit trust folder; it is written by ${STANDALONE_PLACES[0]} only`;
			}
			const cls = classifyInState(state, resolved);
			// Mate companion skills (real path under ~/.mate/companions) may be named even when the
			// clone's own skills folder is a project root; the trust-folder check above stays.
			if (cls.kind !== "outside" && isMateCompanionSkill(state, resolved)) continue;
			if (cls.kind === "skill-folder") {
				if (!dataRead) {
					const verdict = verifyFolder(state, cls.root, cls.skillDir);
					if (!verdict.ok) return verdict.reason;
				}
				const ds = dsStoreSkillPathReason(resolved, cls);
				if (ds !== undefined) return ds;
			} else if (cls.kind === "standalone-skill") {
				const verdict = verifyStandalone(state, cls.root, cls.file);
				if (!verdict.ok) return verdict.reason;
			} else if (cls.kind === "root-dir") {
				// A root names many skills at once. Only a command that can only read clears it
				// without every child verified; a command that could delete, move or fill the
				// root still meets the verdict.
				if (!dataRead) {
					const verdict = verifyRootChildren(state, cls.root);
					if (!verdict.ok) return verdict.reason;
				}
			} else if (cls.kind === "outside") {
				// A stripped token's raw form is not a path (its `<rev>:` component is a
				// revision), so the escape rule judges the revision candidate alone.
				if (stripped) continue;
				// Mate companion skill folders carry root markers but are the warned class.
				if (isMateCompanionSkill(state, resolved)) continue;
				const markers = SKILL_ROOT_MARKERS.filter((marker) => token.includes(marker));
				// npm/node_modules markers stay allowed (F9 package code); the rest escape-
				// fail-closed — unless a read-only git/cat command names only the ledger folder (L2).
				const escaped = markers.filter((marker) => marker !== "npm/node_modules");
				const ledgerOnly = escaped.length > 0 && escaped.every((marker) => marker === ".pi/skill-audit");
				if (escaped.length > 0 && !(ledgerReadable && ledgerOnly)) {
					return `bash token '${rawToken}'${where} names a skill root but resolves outside every skill root (${resolved}); fail closed; run ${STANDALONE_PLACES[0]}`;
				}
			}
			// root-level-file: metadata only, not blocked (AC7).
		}
	}
	return undefined;
}

// --- Agent-config veto (review F7) ----------------------------------------------

const GATE_EXTENSION_NAME = "skill-audit-gate";

/** One `extensions:`/`exclude_extensions:` entry — does it name this gate? */
function extensionEntryNamesGate(entry: string): boolean {
	if (entry === "*") return true;
	if (entry.includes("/") || entry.includes("\\") || entry.startsWith("~")) {
		// Path entry: the gate file itself (index files by their folder, like
		// pi-subagents' extensionCanonicalName).
		const base = path.basename(entry).replace(/\.(ts|js)$/, "");
		const name = base === "index" ? path.basename(path.dirname(entry)) : base;
		return name.toLowerCase() === GATE_EXTENSION_NAME;
	}
	return entry.toLowerCase() === GATE_EXTENSION_NAME;
}

/**
 * Whether an agent definition file would start a child that loads Pi's skills with the
 * gate off (agent-runner.js: `extensions: false`, an `extensions:` allowlist without the
 * gate, or `exclude_extensions` naming it). `skills: false` and `isolated: true` load no
 * skills, so they stay safe. Frontmatter is parsed with Pi's own `parseFrontmatter` —
 * the parser pi-subagents uses — and invalid YAML disables nothing because the loader
 * rejects the file too.
 */
export function agentConfigDisablesGate(content: string): { disables: boolean; reason?: string } {
	let fm: Record<string, unknown>;
	try {
		fm = parseFrontmatter(content.startsWith("\uFEFF") ? content.slice(1) : content).frontmatter;
	} catch {
		return { disables: false };
	}
	if (fm.skills === false || fm.isolated === true) return { disables: false };
	if (fm.extensions === false) {
		return { disables: true, reason: "extensions: false" };
	}
	if (Array.isArray(fm.extensions)) {
		const keeps = fm.extensions.some((entry) => typeof entry === "string" && extensionEntryNamesGate(entry));
		if (!keeps) return { disables: true, reason: "extensions: without skill-audit-gate" };
	}
	if (
		Array.isArray(fm.exclude_extensions) &&
		fm.exclude_extensions.some((entry) => typeof entry === "string" && extensionEntryNamesGate(entry))
	) {
		return { disables: true, reason: "exclude_extensions: skill-audit-gate" };
	}
	return { disables: false };
}

/**
 * The agent-definition fields exactly as pi-subagents' loader normalizes them
 * (custom-agents.js): `inheritField` parses `skills`/`extensions`/`inherit_skills`/
 * `inherit_extensions` into `true | false | string[]` — `true`/omitted inherits all,
 * `false`/"none"/empty loads none, a CSV or YAML list allows only the listed entries —
 * and `csvListOptional` splits `exclude_extensions` (string or list) into `string[]`.
 * The spawn-time check (H1) works on these parsed values, so string, alias, block
 * and CSV spellings cannot slip past it the way raw-frontmatter checks do.
 */
export type AgentSpawnConfig = {
	skills?: boolean | readonly string[];
	extensions?: boolean | readonly string[];
	excludeExtensions?: readonly string[];
	isolated?: boolean;
};

function schedulingReason(why: string): string {
	return (
		`pi-subagents scheduling is enabled (${why}): a scheduled job fires from ` +
		`pi-subagents' own timer with no tool call, so this gate's spawn-time check would ` +
		`never see it; set "schedulingEnabled": false in .pi/subagents.json (or subagents.json ` +
		`in the agent dir) to spawn subagents through the gate (review 4 B2)`
	);
}

/**
 * B2 (review 4): pi-subagents re-arms the jobs stored under
 * `<cwd>/.pi/subagent-schedules/*.json` on every session_start and fires them from its
 * own timer through `manager.spawn` — no tool call, so the spawn-time check would never
 * see that spawn. While scheduling is enabled every Agent/SubagentWorkflow call is
 * refused, with a reason naming the setting. The effective value is read the way
 * pi-subagents reads it (dist/settings.js `loadSettings`): `<agentDir>/subagents.json`
 * provides the defaults, `<repoRoot>/.pi/subagents.json` overrides key by key, and only
 * boolean `false` turns scheduling off. A missing key or file means the shipped default
 * (on) — and a file that cannot be read or parsed, or a non-boolean value, blocks too
 * (fail closed; pi-subagents itself keeps scheduling on for a malformed file).
 */
export function subagentSchedulingBlockReason(repoRoot: string, agentDir: string): string | undefined {
	const files = [
		path.join(path.resolve(agentDir), "subagents.json"),
		path.join(path.resolve(repoRoot), ".pi", "subagents.json"),
	];
	let effective: boolean | undefined;
	for (const file of files) {
		if (!fs.existsSync(file)) continue;
		let raw: unknown;
		try {
			raw = JSON.parse(fs.readFileSync(file, "utf-8"));
		} catch (error) {
			return schedulingReason(`its settings file ${file} cannot be read (${(error as Error).message})`);
		}
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
			return schedulingReason(`its settings file ${file} is not a JSON object`);
		}
		const value = (raw as Record<string, unknown>).schedulingEnabled;
		if (value === undefined) continue;
		if (typeof value !== "boolean") {
			return schedulingReason(`its settings file ${file} carries a non-boolean schedulingEnabled`);
		}
		effective = value;
	}
	if (effective === false) return undefined;
	return schedulingReason(
		effective === true ? "schedulingEnabled is true" : "no settings file sets schedulingEnabled to false",
	);
}

/**
 * H1 (review 2): why one loaded agent definition would run a child outside the gate.
 * `isolated: true` loads no extensions and no skills (agent-runner.js), and
 * `skills: false` loads no skills, so either may turn the gate off safely. Any list
 * form of `skills` preloads the named skills' SKILL.md bytes straight into the child
 * prompt — a path no extension hook sees. Otherwise the gate must survive extension
 * resolution: `extensions: false`, an allowlist without it, or an exclude list naming
 * it, while skills still load.
 */
export function agentDefinitionNonCompliance(config: AgentSpawnConfig): string | undefined {
	if (config.isolated === true) return undefined;
	if (Array.isArray(config.skills)) {
		return `skills: [${[...config.skills].join(", ")}] preloads skill bytes into the child prompt`;
	}
	if (config.skills === false) return undefined;
	if (config.extensions === false) return "extensions: false";
	if (
			Array.isArray(config.extensions) &&
			!config.extensions.some((entry) => typeof entry === "string" && extensionEntryNamesGate(entry))
	) {
		return `extensions: [${[...config.extensions].join(", ")}] without skill-audit-gate`;
	}
	if (
			Array.isArray(config.excludeExtensions) &&
			config.excludeExtensions.some((entry) => typeof entry === "string" && extensionEntryNamesGate(entry))
	) {
		return "exclude_extensions: skill-audit-gate";
	}
	return undefined;
}

/**
 * The four agent-definition roots pi-subagents scans (custom-agents.js: `<cwd>/.pi/agents`,
 * `<cwd>/.agents/agents`, `getAgentDir()/agents`, and the user-level `~/.agents/agents`).
 */
function agentDefinitionRoots(state: GateState): string[] {
	return [
		path.join(state.repoRoot, ".pi", "agents"),
		path.join(state.repoRoot, ".agents", "agents"),
		path.join(state.agentDir, "agents"),
		path.join(state.home, ".agents", "agents"),
	].map((dir) => resolvePathWithRealAncestor(dir));
}

/** Whether a resolved path is an agent definition `.md` file in one of those roots. */
export function isAgentDefinitionFile(state: GateState, resolved: string): boolean {
	if (!resolved.endsWith(".md")) return false;
	return agentDefinitionRoots(state).some(
		(dir) => resolved === dir || resolved.startsWith(`${dir}${path.sep}`) || resolved.startsWith(`${dir}/`),
	);
}

function normalizeLf(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * The content a write or edit call would leave in an agent file, or undefined when the
 * result cannot be computed (missing/unreadable file, unappliable edits). The edit path
 * applies exact-text replacements the way Pi's edit tool does — BOM stripped, LF-normalized,
 * every oldText matched once against the original, applied back to front; edits that need
 * the tool's fuzzy matcher cannot be computed here and block instead (fail closed).
 */
export function agentFileResult(
	file: string,
	toolName: "write" | "edit",
	input: Record<string, unknown>,
): string | undefined {
	if (toolName === "write") {
		const content = input.content;
		return typeof content === "string" ? content : undefined;
	}
	let current: string;
	try {
		current = fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	let edits: unknown = input.edits;
	if (!Array.isArray(edits) && typeof input.oldText === "string" && typeof input.newText === "string") {
		edits = [{ oldText: input.oldText, newText: input.newText }];
	}
	if (!Array.isArray(edits) || edits.length === 0) return undefined;
	const bom = current.startsWith("\uFEFF") ? "\uFEFF" : "";
	const body = normalizeLf(bom === "" ? current : current.slice(1));
	const matched: { index: number; length: number; newText: string }[] = [];
	for (const edit of edits) {
		if (edit === null || typeof edit !== "object") return undefined;
		const { oldText, newText } = edit as { oldText?: unknown; newText?: unknown };
		if (typeof oldText !== "string" || typeof newText !== "string") return undefined;
		const old = normalizeLf(oldText);
		if (old === "") return undefined;
		const index = body.indexOf(old);
		if (index === -1 || body.indexOf(old, index + 1) !== -1) return undefined;
		matched.push({ index, length: old.length, newText: normalizeLf(newText) });
	}
	matched.sort((a, b) => a.index - b.index);
	for (let i = 1; i < matched.length; i++) {
		if (matched[i - 1]!.index + matched[i - 1]!.length > matched[i]!.index) return undefined;
	}
	let result = body;
	for (const m of matched.reverse()) {
		result = result.slice(0, m.index) + m.newText + result.slice(m.index + m.length);
	}
	return bom + result;
}

// --- Audit-turn exemption (AC11, review F1/F8) --------------------------------

const AUDIT_TURNS_KEY = Symbol.for("pi.extensions.skill-audit-gate.audit-turns");

export type AuditTurns = WeakMap<object, { prompt: string }>;

/**
 * The sessions holding an active `/skill-import` audit turn, keyed by the session
 * manager object. Shared through `Symbol.for` like the registration guards so
 * skill-import and the gate agree on one registry per process. Only skill-import
 * writes it (`startAuditTurn`); a pi-subagents child owns a different session
 * manager and never inherits a turn, whatever prompt text it carries.
 */
export function auditTurns(): AuditTurns {
	const holder = globalThis as Record<PropertyKey, unknown>;
	const existing = holder[AUDIT_TURNS_KEY];
	if (existing instanceof WeakMap) return existing as AuditTurns;
	const created: AuditTurns = new WeakMap();
	holder[AUDIT_TURNS_KEY] = created;
	return created;
}

/** Registers one audit turn for one session; the gate matches `event.prompt` against it. */
export function startAuditTurn(session: object, prompt: string): void {
	auditTurns().set(session, { prompt });
}

const RUN_PROMPTS_KEY = Symbol.for("pi.extensions.skill-audit-gate.run-prompts");

/** The prompt of the run currently in flight for one session (review 2 L3). */
function runPrompts(): WeakMap<object, string> {
	const holder = globalThis as Record<PropertyKey, unknown>;
	const existing = holder[RUN_PROMPTS_KEY];
	if (existing instanceof WeakMap) return existing as WeakMap<object, string>;
	const created: WeakMap<object, string> = new WeakMap();
	holder[RUN_PROMPTS_KEY] = created;
	return created;
}

/** Remembers the last run prompt seen for one session (`before_agent_start`). */
export function recordRunPrompt(session: object | undefined, prompt: string): void {
	if (session === undefined) return;
	runPrompts().set(session, prompt);
}

/**
 * Ends the audit turn on settle only when the settled run is the turn's own (L3):
 * load order must not decide whether skill-import's just-registered NEXT turn
 * survives. A run the gate never saw (the turn never started) ends it — fail closed.
 */
export function endAuditTurnOnSettle(session: object | undefined): void {
	if (session === undefined) return;
	const registered = auditTurns().get(session);
	if (registered === undefined) return;
	const inFlight = runPrompts().get(session);
	if (inFlight === undefined || inFlight === registered.prompt) endAuditTurn(session);
}

/** Ends the audit turn for one session: settle, abort, reject, session_start. */
export function endAuditTurn(session: object): void {
	auditTurns().delete(session);
}

/** Whether tool calls in this session run under the audit-turn read exemption. */
export function auditTurnActive(session: object | undefined): boolean {
	return session !== undefined && auditTurns().has(session);
}

/** The prompt filter's check: this exact prompt starts this session's registered turn. */
export function auditTurnPromptMatches(session: object | undefined, prompt: string): boolean {
	if (session === undefined) return false;
	const entry = auditTurns().get(session);
	return entry !== undefined && entry.prompt === prompt;
}
