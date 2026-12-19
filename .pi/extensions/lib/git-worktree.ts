import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { SEATBELT_SAFE_PATH_CHARS } from "./sandbox-bash.ts";
import { auditFile } from "./delegations.ts";

// A dot-led segment is excluded so ".." can never pass as a name.
export const WORKTREE_BRANCH = /^(handsoff|hill-climb|factory)(\/(?!\.)[A-Za-z0-9._-]+)+$/;

// git runs outside the sandbox: a planted fsmonitor command or hook must not run.
export const SAFE_GIT_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

const BASE_REF = /^[A-Za-z0-9._/~^@{}-]+$/;
const GIT_TIMEOUT_MS = 120_000;
const PARAM_KEYS = new Set(["action", "path", "branch", "base", "repo"]);

// The code graph is git-ignored, so a new worktree checks out without one and `graphify query`
// and the graphify-first guard find nothing. A copy, not a link: a link is a write path into the
// main checkout, and a link named graphify-out is not matched by the .gitignore rule
// `graphify-out/*`. The copy describes main at worktree-creation time, not the branch.
const GRAPH_DIR = "graphify-out";
const GRAPH_FILE = path.join(GRAPH_DIR, "graph.json");
// A few megabytes at a time: the copy never holds a second full graph in memory.
const GRAPH_COPY_CHUNK_BYTES = 1 << 20;

export interface WorktreeParams {
	action: "add" | "remove";
	path: string;
	branch?: string;
	base?: string;
	/** The main checkout of a reachable project every lookup runs in; the session folder stays the session folder. */
	repo?: string;
}

export interface WorktreeResult {
	ok: boolean;
	refused?: string[];
	exitCode?: number;
	stdout?: string;
	stderr?: string;
	gitArgs?: string[];
	linked?: string[];
	/** The main checkout's code graph, copied (never linked) into the new worktree on add. */
	copied?: string[];
	unlinked?: string[];
	/** One outcome line per link after git refused a remove: `relinked <path>` or `could not relink <path>: <why>`. */
	relinked?: string[];
	skippedLinks?: string[];
	/** Why a refusal happened, for the audit line: `repo-not-reachable`, `repo-not-main-checkout`, or unset. */
	code?: string;
}

export interface WorktreeOptions {
	cwd: string;
	realGit: string;
	env?: NodeJS.ProcessEnv;
	/** Real paths of the projects the human marked reachable; with `repo`, membership is checked against them. */
	reachableRoots?: readonly string[];
}

function bad(target: string, reason: string): string {
	return `bad ${target}: ${reason}`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function lstatOrNone(target: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function realpath(target: string): string {
	return fs.realpathSync.native(target);
}

function samePath(a: string, b: string): boolean {
	try {
		return realpath(a) === realpath(b);
	} catch {
		return false;
	}
}

function isInside(child: string, parent: string): boolean {
	return child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

function readText(file: string, problems: string[]): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		problems.push(bad(file, `unreadable (${errorMessage(error)})`));
		return undefined;
	}
}

/**
 * File reads only, never git: git itself follows these pointers, so they are checked
 * before any git command runs. Every doubt becomes a `bad` line and nothing throws.
 */
export function checkGitPointers(mainCheckout: string): string[] {
	const problems: string[] = [];
	try {
		inspect(mainCheckout, problems);
	} catch (error) {
		problems.push(bad(mainCheckout, `cannot be inspected (${errorMessage(error)})`));
	}
	return problems;
}

function inspect(mainCheckout: string, problems: string[]): void {
	const main = realpath(mainCheckout);
	const common = path.join(main, ".git");
	if (!fs.lstatSync(common).isDirectory()) {
		problems.push(bad(common, "not a real directory"));
		return;
	}
	const commonReal = realpath(common);
	for (const name of ["commondir", "config.worktree", "modules"]) {
		if (lstatOrNone(path.join(common, name))) problems.push(bad(path.join(common, name), "must not exist"));
	}
	const roots = [main];
	const registered = new Set<string>();
	const records = path.join(common, "worktrees");
	const recordsStat = lstatOrNone(records);
	if (recordsStat && !recordsStat.isDirectory()) {
		problems.push(bad(records, "not a real directory"));
	} else if (recordsStat) {
		for (const id of fs.readdirSync(records)) {
			const worktree = checkRecord(path.join(records, id), main, commonReal, problems);
			if (worktree) {
				registered.add(worktree);
				roots.push(worktree);
			}
		}
	}
	for (const root of roots) walk(root, root, registered, problems);
}

function checkRecord(record: string, main: string, commonReal: string, problems: string[]): string | undefined {
	if (!lstatOrNone(record)?.isDirectory()) {
		problems.push(bad(record, "not a real directory"));
		return undefined;
	}
	if (lstatOrNone(path.join(record, "config.worktree"))) {
		problems.push(bad(path.join(record, "config.worktree"), "must not exist"));
	}
	const commondirFile = path.join(record, "commondir");
	const commondir = readText(commondirFile, problems);
	if (commondir !== undefined && !samePath(path.resolve(record, commondir.trim()), commonReal)) {
		problems.push(bad(commondirFile, "does not point at the common dir"));
	}
	const gitdirFile = path.join(record, "gitdir");
	const gitdir = readText(gitdirFile, problems);
	if (gitdir === undefined) return undefined;
	const pointerTarget = path.resolve(record, gitdir.trim());
	if (path.basename(pointerTarget) !== ".git") {
		problems.push(bad(gitdirFile, "does not name a .git file"));
		return undefined;
	}
	const worktree = path.dirname(pointerTarget);
	if (!lstatOrNone(worktree)?.isDirectory()) {
		// The prune is denied inside the sandbox, so the refusal names the fix and where it runs.
		problems.push(
			bad(
				gitdirFile,
				`worktree folder gone: ${worktree}; stale worktree record: run \`git -C ${main} worktree prune\` outside the sandbox `
					+ "(terminal, or the run_outside_sandbox tool), then retry",
			),
		);
		return undefined;
	}
	const pointer = path.join(worktree, ".git");
	if (!lstatOrNone(pointer)?.isFile()) {
		problems.push(bad(pointer, `not a regular file (named by ${gitdirFile})`));
		return realpath(worktree);
	}
	const text = readText(pointer, problems);
	const match = text === undefined ? null : /^gitdir: (.+?)\s*$/.exec(text);
	if (text !== undefined && !match) problems.push(bad(pointer, `not a gitdir pointer (named by ${gitdirFile})`));
	else if (match && !samePath(path.resolve(worktree, match[1]), record)) {
		problems.push(bad(pointer, `does not point at its record (named by ${gitdirFile})`));
	}
	return realpath(worktree);
}

// Other worktree roots are walked as their own roots; symlinks are never followed.
function walk(dir: string, root: string, registered: Set<string>, problems: string[]): void {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		problems.push(bad(dir, "unreadable folder"));
		return;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.name.toLowerCase() === ".git") {
			if (full !== path.join(root, ".git")) problems.push(bad(full, "nested repo"));
			continue;
		}
		if (entry.name === "node_modules" || !entry.isDirectory() || registered.has(full)) continue;
		walk(full, root, registered, problems);
	}
}

function checkBranch(branch: string): string | undefined {
	if (branch.startsWith("-")) return `branch ${branch} must not start with "-"`;
	if (branch.includes("..")) return `branch ${branch} must not contain ".."`;
	for (const segment of branch.split("/")) {
		if (segment.startsWith(".") || segment.endsWith(".lock")) return `branch ${branch} has an invalid segment`;
	}
	if (!WORKTREE_BRANCH.test(branch)) return `branch ${branch} must match handsoff/<name>, hill-climb/<name> or factory/<name>`;
	return undefined;
}

function parseParams(params: unknown): WorktreeParams | string {
	if (typeof params !== "object" || params === null || Array.isArray(params)) return "params must be an object";
	const record = params as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!PARAM_KEYS.has(key)) return `unknown field ${key}`;
	}
	if (record.action !== "add" && record.action !== "remove") return 'action must be "add" or "remove"';
	if (typeof record.path !== "string" || record.path.length === 0) return "path must be a non-empty string";
	for (const key of ["branch", "base", "repo"]) {
		if (record[key] !== undefined && typeof record[key] !== "string") return `${key} must be a string`;
	}
	for (const value of Object.values(record)) {
		if (typeof value === "string" && value.includes("\0")) return "values must not contain NUL";
	}
	return {
		action: record.action,
		path: record.path,
		branch: record.branch as string | undefined,
		base: record.base as string | undefined,
		repo: record.repo as string | undefined,
	};
}

function guessMainCheckout(cwd: string): string | undefined {
	try {
		for (let dir = realpath(cwd); ; dir = path.dirname(dir)) {
			const stat = lstatOrNone(path.join(dir, ".git"));
			if (stat?.isDirectory()) return dir;
			if (stat?.isFile()) {
				const match = /^gitdir: (.+?)\s*$/.exec(fs.readFileSync(path.join(dir, ".git"), "utf8"));
				if (!match) return undefined;
				const common = path.dirname(path.dirname(path.resolve(dir, match[1])));
				return path.basename(common) === ".git" ? path.dirname(common) : undefined;
			}
			if (path.dirname(dir) === dir) return undefined;
		}
	} catch {
		return undefined;
	}
}

function refuse(...lines: string[]): WorktreeResult {
	return { ok: false, refused: lines };
}

// The named repo must be the main checkout of a project the human marked reachable: an
// absolute path whose real path equals one of the listed roots. A relative spelling, a
// subfolder, a worktree, an unlisted checkout or an empty list all miss.
function resolveReachableRepo(repo: string, reachableRoots: readonly string[]): string | undefined {
	if (!path.isAbsolute(repo)) return undefined;
	let realRepo: string;
	try {
		realRepo = realpath(repo);
	} catch {
		return undefined;
	}
	// Plain equality on the stored keys: policy keys are stored real, so re-resolving a
	// listed root would follow a link that replaced the listed folder after the load.
	return reachableRoots.includes(realRepo) ? realRepo : undefined;
}

// Build folders a new worktree links from its main checkout; remove unlinks them first.
// Both stay ignored in .gitignore only without a trailing slash: a slash-terminated
// pattern never matches the symlink.
export const SHARED_DIRS = ["node_modules", path.join(".pi", "npm")] as const;

// A link problem never fails the add: the worktree exists, so the skip names the path and the reason.
// The link's parent must be a real folder of the worktree: a branch can track `.pi` as a
// symlink to anywhere, and following it would write or unlink outside the worktree.
function linkParentIsRealFolder(link: string, target: string): boolean {
	const parent = path.dirname(link);
	return parent === target || lstatOrNone(parent)?.isDirectory() === true;
}

/** A link that was not created: the link path and the reason, so each caller words its own line. */
interface SkippedLink {
	link: string;
	why: string;
}

function linkSharedDirs(
	main: string,
	target: string,
	names: readonly string[] = SHARED_DIRS,
): { linked: string[]; skipped: SkippedLink[] } {
	const linked: string[] = [];
	const skipped: SkippedLink[] = [];
	for (const name of names) {
		const source = path.join(main, name);
		const link = path.join(target, name);
		if (!linkParentIsRealFolder(link, target)) {
			skipped.push({ link, why: `${path.dirname(link)} is not a real folder` });
			continue;
		}
		if (lstatOrNone(link)) {
			skipped.push({ link, why: "already exists" });
			continue;
		}
		if (!lstatOrNone(source)?.isDirectory()) {
			skipped.push({ link, why: `${source} is missing or not a directory` });
			continue;
		}
		try {
			fs.symlinkSync(source, link, "dir");
		} catch (error) {
			skipped.push({ link, why: errorMessage(error) });
			continue;
		}
		const stat = lstatOrNone(link);
		if (stat?.isSymbolicLink() && samePath(link, source)) {
			linked.push(link);
			continue;
		}
		// A parallel process swapped the fresh link: only a link is removed, never what replaced it.
		if (stat?.isSymbolicLink()) {
			try {
				fs.unlinkSync(link);
			} catch {
				// git's own remove reports a stuck link later.
			}
		}
		skipped.push({ link, why: "changed while the tool ran" });
	}
	return { linked, skipped };
}

// A copy problem never fails the add: the worktree exists, so the skip names the path and the
// reason. The copy runs by descriptor, not copyFileSync: this trusted process reads bytes a
// sandboxed session could not reach, so nothing may be read through a link or swapped in between
// the check and the read. Real bytes, no APFS clone: ~4 MB per worktree, deleted with it.
function copyGraph(main: string, target: string): { copied: string[]; skipped: SkippedLink[] } {
	const copied: string[] = [];
	const skipped: SkippedLink[] = [];
	const srcDir = path.join(main, GRAPH_DIR);
	const source = path.join(main, GRAPH_FILE);
	const copy = path.join(target, GRAPH_FILE);
	let sourceFd: number | undefined;
	let copyFd: number | undefined;
	try {
		const srcDirStat = lstatOrNone(srcDir);
		// No graphify-out in the main checkout is the normal case, not a problem worth a line.
		if (!srcDirStat) return { copied, skipped };
		if (!srcDirStat.isDirectory()) {
			skipped.push({ link: copy, why: `${srcDir} is not a real folder` });
			return { copied, skipped };
		}
		try {
			// O_NOFOLLOW refuses a link at the final name outright; O_NONBLOCK keeps a fifo's
			// open from hanging the add.
			sourceFd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		} catch (error) {
			const why = (error as NodeJS.ErrnoException).code === "ELOOP" ? `${source} is not a regular file` : errorMessage(error);
			skipped.push({ link: copy, why });
			return { copied, skipped };
		}
		const opened = fs.fstatSync(sourceFd);
		if (!opened.isFile()) {
			skipped.push({ link: copy, why: `${source} is not a regular file` });
			return { copied, skipped };
		}
		if (!sourceStillTrusted(main, srcDir, source, opened)) {
			skipped.push({ link: copy, why: "changed while the tool ran" });
			return { copied, skipped };
		}
		const problem = prepareGraphDestination(target);
		if (problem) {
			skipped.push({ link: copy, why: problem });
			return { copied, skipped };
		}
		// Exclusive creation and O_NOFOLLOW: nothing present is ever overwritten or followed.
		copyFd = fs.openSync(copy, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
		copyGraphBytes(sourceFd, copyFd);
		copied.push(copy);
	} catch (error) {
		// A half-written copy would arm the graphify guard on a broken graph, so a copy this run
		// created goes again; only a regular file is unlinked, never anything a swap put there.
		if (copyFd !== undefined && lstatOrNone(copy)?.isFile()) {
			try {
				fs.unlinkSync(copy);
			} catch {
				// The skip line already names the copy; git's own remove reports a leftover.
			}
		}
		skipped.push({ link: copy, why: errorMessage(error) });
	} finally {
		for (const fd of [sourceFd, copyFd]) {
			if (fd === undefined) continue;
			try {
				fs.closeSync(fd);
			} catch {
				// The copy's outcome is already decided; a failed close never fails the add.
			}
		}
	}
	return { copied, skipped };
}

// The path must still name the folder and file that were opened: a swap in between, or a link
// anywhere on the source path, makes the opened descriptor untrustworthy.
function sourceStillTrusted(main: string, srcDir: string, source: string, opened: fs.Stats): boolean {
	const nowStat = lstatOrNone(source);
	if (!nowStat || !nowStat.isFile()) return false;
	return realpath(srcDir) === path.join(realpath(main), GRAPH_DIR) && nowStat.ino === opened.ino && nowStat.dev === opened.dev;
}

// Prepares the worktree side for the copy: a branch can track graphify-out as a link to anywhere
// or as a file, and writing through or over it would leave the worktree, so only a real, still
// free folder is written into. Returns the skip reason when the destination cannot be used.
function prepareGraphDestination(target: string): string | undefined {
	const dir = path.join(target, GRAPH_DIR);
	const copy = path.join(target, GRAPH_FILE);
	const dirStat = lstatOrNone(dir);
	if (dirStat && !dirStat.isDirectory()) return `${dir} is not a real folder`;
	if (lstatOrNone(copy)) return "already exists";
	if (!dirStat) fs.mkdirSync(dir);
	// The target path was verified real after git ran, so a different real path means a swap.
	if (realpath(dir) !== dir) return "changed while the tool ran";
	return undefined;
}

function copyGraphBytes(sourceFd: number, copyFd: number): void {
	const buffer = Buffer.allocUnsafe(GRAPH_COPY_CHUNK_BYTES);
	for (;;) {
		const read = fs.readSync(sourceFd, buffer, 0, buffer.length, null);
		if (read === 0) break;
		for (let written = 0; written < read; ) {
			written += fs.writeSync(copyFd, buffer, written, read - written);
		}
	}
}

// The shared links are untracked, so git refuses a clean remove while they exist.
// Only links at the two shared names go; a real folder is left for git's own clean-or-dirty verdict.
function unlinkSharedDirs(target: string): string[] {
	const unlinked: string[] = [];
	for (const name of SHARED_DIRS) {
		const link = path.join(target, name);
		if (!linkParentIsRealFolder(link, target)) continue;
		if (!lstatOrNone(link)?.isSymbolicLink()) continue;
		try {
			fs.unlinkSync(link);
			unlinked.push(link);
		} catch {
			// git's own remove reports the failure; a stuck link is left for it to name.
		}
	}
	return unlinked;
}

// git refuses the common case, a dirty worktree: without its links that worktree could no
// longer run tests and typecheck, and nothing would say why. One outcome line per link.
function relinkSharedDirs(main: string, target: string, unlinked: readonly string[]): string[] {
	const names = unlinked.map((link) => path.relative(target, link));
	const { skipped } = linkSharedDirs(main, target, names);
	// Same order as `unlinked`, so each outcome reads next to the line that removed the link.
	// Every name yields exactly one entry, linked or skipped, so a link not skipped was linked.
	const failed = new Map(skipped.map(({ link, why }) => [link, why] as const));
	return unlinked.map((link) => (failed.has(link) ? `could not relink ${link}: ${failed.get(link)}` : `relinked ${link}`));
}

export function runGitWorktree(params: unknown, options: WorktreeOptions): WorktreeResult {
	try {
		return execute(params, options);
	} catch (error) {
		return refuse(`unexpected failure: ${errorMessage(error)}`);
	}
}

// One JSON line per git_worktree call that names a repo, in the same folder as the
// run_outside_sandbox audit; the registration writes them, the library only defines the shape.
export interface GitWorktreeAuditLine {
	v: 1;
	at: string;
	kind: "session" | "cmux-worker";
	worker?: string;
	cwd: string;
	repo: string;
	action: "add" | "remove";
	path: string;
	branch?: string;
	decision: "created" | "removed" | "failed" | "refused";
	code?: string;
	reason?: string;
	exitCode?: number;
}

export function gitWorktreeAuditFile(): string {
	return path.join(path.dirname(auditFile()), "git-worktree.jsonl");
}

// The write and the "can a line be written" proof in one: with no line it creates the folder
// (0o700) and opens the file for append (0o600) without writing, so an unwritable audit is
// caught before git runs. Any error means no.
export function appendGitWorktreeAudit(line?: GitWorktreeAuditLine): boolean {
	try {
		const file = gitWorktreeAuditFile();
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		fs.appendFileSync(file, line === undefined ? "" : `${JSON.stringify(line)}\n`, { mode: 0o600 });
		return true;
	} catch {
		return false;
	}
}

function execute(rawParams: unknown, { cwd, realGit, env, reachableRoots = [] }: WorktreeOptions): WorktreeResult {
	const parsed = parseParams(rawParams);
	if (typeof parsed === "string") return refuse(parsed);
	const params = parsed;
	if (!path.isAbsolute(realGit)) return refuse("git path must be absolute");

	// With repo, every lookup runs in the named checkout; the session folder stays the session
	// folder, because the self-remove check keeps using it.
	let workDir = cwd;
	if (params.repo !== undefined) {
		const real = resolveReachableRepo(params.repo, reachableRoots);
		if (!real) {
			return {
				ok: false,
				code: "repo-not-reachable",
				refused: [`${params.repo} is not a reachable project in the agent policy file`],
			};
		}
		workDir = real;
	}

	const gitEnv: NodeJS.ProcessEnv = { ...(env ?? process.env), GIT_CONFIG_NOSYSTEM: "1" };
	for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete gitEnv[name];
	const git = (args: string[]) =>
		spawnSync(realGit, [...SAFE_GIT_ARGS, ...args], { cwd: workDir, env: gitEnv, encoding: "utf8", timeout: GIT_TIMEOUT_MS });

	const revParse = git(["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"]);
	const lines = revParse.status === 0 ? revParse.stdout.replace(/\n$/, "").split("\n") : [];
	if (lines.length !== 2) {
		// A planted pointer can make git itself fail, so name it instead of hiding it.
		const guess = guessMainCheckout(workDir);
		const problems = guess ? checkGitPointers(guess) : [];
		return problems.length > 0 ? { ok: false, refused: problems } : refuse("main checkout cannot be determined");
	}
	const common = realpath(lines[0]);
	if (path.basename(common) !== ".git" || !fs.lstatSync(common).isDirectory()) {
		return refuse("main checkout cannot be determined");
	}
	const main = path.dirname(common);
	if (params.repo !== undefined && !samePath(main, workDir)) {
		return { ok: false, code: "repo-not-main-checkout", refused: [`${params.repo} is listed but is not a main checkout`] };
	}
	const top = realpath(lines[1]);

	const pointerProblems = checkGitPointers(main);
	if (pointerProblems.length > 0) return { ok: false, refused: pointerProblems };

	const list = git(["worktree", "list", "--porcelain"]);
	if (list.status !== 0) return refuse("worktree list failed");
	const registered = new Set<string>();
	for (const line of list.stdout.split("\n")) {
		if (!line.startsWith("worktree ")) continue;
		try {
			const real = realpath(line.slice("worktree ".length));
			if (real !== main) registered.add(real);
		} catch {
			// A folder that is gone cannot be a target.
		}
	}
	const owners = [main];
	if (top !== main && registered.has(top)) owners.push(top);

	const finish = (args: string[]): WorktreeResult => {
		const result = git(args);
		if (result.error) return refuse(`git failed to run: ${result.error.message}`);
		return {
			ok: result.status === 0,
			exitCode: result.status ?? undefined,
			stdout: result.stdout,
			stderr: result.stderr,
			gitArgs: [...SAFE_GIT_ARGS, ...args],
		};
	};

	if (params.action === "remove") {
		const target = realpath(path.resolve(workDir, params.path));
		if (!registered.has(target)) return refuse(`${target} is not a registered worktree`);
		if (!owners.some((owner) => isInside(target, path.join(owner, ".worktrees")))) {
			return refuse(`${target} is not under an allowed .worktrees folder`);
		}
		const here = realpath(cwd);
		if (here === target || isInside(here, target)) return refuse("cannot remove the worktree this session runs in");
		const unlinked = unlinkSharedDirs(target);
		const result = finish(["worktree", "remove", "--", target]);
		// The links go back only when git refused: a clean remove has no worktree left to link into.
		const relinked = result.ok ? [] : relinkSharedDirs(main, target, unlinked);
		return { ...result, unlinked, relinked };
	}

	const branch = params.branch;
	if (!branch) return refuse("branch is required for add");
	const branchProblem = checkBranch(branch);
	if (branchProblem) return refuse(branchProblem);
	if (git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0) {
		return refuse(`branch ${branch} already exists`);
	}
	const base = params.base ?? "HEAD";
	if (base.startsWith("-") || !BASE_REF.test(base)) return refuse(`base ${base} is not an allowed ref`);
	const resolved = git(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]);
	if (resolved.status !== 0) return refuse(`base ${base} does not resolve to a commit`);
	const sha = resolved.stdout.trim();

	if (params.path.split(/[\\/]/).includes("..")) return refuse('path must not contain ".."');
	const target = path.resolve(workDir, params.path);
	const container = [...owners, ...registered]
		.filter((owner) => isInside(target, owner))
		.sort((a, b) => b.length - a.length)[0];
	if (!container || !owners.includes(container)) return refuse(`${target} is inside another worktree`);
	const root = path.join(container, ".worktrees");
	if (!isInside(target, root)) return refuse(`${target} must be inside ${root}`);
	// A session in a longer path could not load its own Seatbelt rules, so the worktree would sit unused.
	if (target.length > SEATBELT_SAFE_PATH_CHARS) {
		return refuse(
			`${target} is ${target.length} chars; a sandboxed session cannot start in a path over ${SEATBELT_SAFE_PATH_CHARS} chars (Seatbelt rule limit). Use a shorter name, for example .worktrees/<short-name>.`,
		);
	}

	const chain = [root];
	for (const part of path.relative(root, path.dirname(target)).split(path.sep).filter(Boolean)) {
		chain.push(path.join(chain[chain.length - 1], part));
	}
	for (const dir of chain) {
		const stat = lstatOrNone(dir);
		if (!stat) break;
		if (!stat.isDirectory()) return refuse(`${dir} is not a real folder`);
	}
	if (lstatOrNone(target)) return refuse(`${target} already exists`);

	fs.mkdirSync(path.dirname(target), { recursive: true });
	// A sandboxed process can swap a folder for a symlink between the check and mkdir, and this git runs outside the sandbox.
	if (realpath(path.dirname(target)) !== path.dirname(target) || lstatOrNone(target)) {
		return refuse(`${path.dirname(target)} changed while the tool ran`);
	}
	const added = finish(["worktree", "add", "-b", branch, "--", target, sha]);
	if (!added.ok) return added;
	// A parallel process can swap the new folder for a symlink while git runs.
	let landed: string | undefined;
	try {
		landed = realpath(target);
	} catch {
		landed = undefined;
	}
	if (landed !== target) return { ...added, ok: false, refused: [`${target} moved while git ran`] };
	// Tests and typecheck run in the new worktree through the main checkout's installed folders.
	const links = linkSharedDirs(main, target);
	// The graph copy needs the same nothing-fails-the-add guarantee as the links.
	const graph = copyGraph(main, target);
	return {
		...added,
		linked: links.linked,
		copied: graph.copied,
		skippedLinks: [...links.skipped, ...graph.skipped].map(({ link, why }) => `${link}: ${why}`),
	};
}
