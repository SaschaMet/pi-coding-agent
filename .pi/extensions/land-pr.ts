import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { policy } from "../security/policy.ts";
import { defaultBaseProfilePath, isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { SAFE_GIT_ARGS, runGitWorktree } from "./lib/git-worktree.ts";
import { appendAudit, errorMessage, runArgv, runOutside, type AuditLine, type RunResult } from "./lib/outside-run.ts";
import { findBinary, profileWritableRoots } from "./lib/sandbox-bash.ts";
import {
	advanceProblem,
	buildPlan,
	cleanupItems,
	configKey,
	dialogMessage,
	drift,
	failureDetail,
	hasChangelogLine,
	hostCodeFiles,
	isRecord,
	isUnsafeConfigKey,
	landingTimeouts,
	mergeArgs,
	parseConfig,
	readyArgs,
	refusal,
	repoFromOriginUrl,
	resultMessage,
	sanitizeTitle,
	secondDryRunProblem,
	syncForm,
	syncMatchProblem,
	type CheckoutFacts,
	type ChangelogFact,
	type CleanupItem,
	type LandConfig,
	type LandPlan,
	type LandStep,
	type PrFacts,
	type Stop,
	type SyncLists,
} from "./lib/land-pr.ts";
import { isHumanSession, sessionFacts } from "./lib/session-kind.ts";

// land_pr: one human approval lands a pull request. The gate every call passes
// first — registration, the human proof, the binary rule and the input check —
// then the read phase, the one dialog and the run phase below.

export interface LandPrOptions {
	// The session folder (the main checkout or a linked worktree).
	cwd: string;
	// Absolute paths of the two binaries, resolved by the caller.
	gh: string;
	git: string;
	env?: NodeJS.ProcessEnv;
}

export interface LandPrIo {
	// The single dialog of a landing.
	select: (message: string, options: string[]) => Promise<string | undefined>;
	// The caller ran the human proof (isHumanSession) and passes the result.
	isHuman: boolean;
	appendEntry: (type: string, data: unknown) => void;
	signal?: AbortSignal;
}

export interface LandPrStepReport {
	step: string;
	status: "done" | "failed" | "not run" | "skipped";
	exitCode?: number | null;
	timedOut?: boolean;
	note?: string;
}

export interface LandPrResult {
	outcome: "landed" | "declined" | "stopped" | "refused";
	text: string;
	steps: LandPrStepReport[];
}

// --- the flow: constants, context and the small helpers ----------------------

const LAND_OPTION = "Land it";
const DECLINE_OPTION = "Decline";
// One retry after a bounded pause when git reports an existing index lock.
const INDEX_LOCK_RETRY_DELAY_MS = 1_000;
const FAIL_CONCLUSIONS = ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"];
// The pr view fields the read phase and both re-reads ask for.
const PR_VIEW_JSON = "number,title,url,state,isDraft,mergeable,headRefOid,headRefName,headRepository,isCrossRepository,baseRefName,files,statusCheckRollup";

// Everything a command needs: the two binaries, the per-call timeout, the total
// and sync budgets, whether the total timer has fired, the combined abort
// signal and the environment the children run with.
interface FlowContext {
	gh: string;
	git: string;
	timeoutMs: number;
	totalMs: number;
	syncMs: number;
	totalTimedOut: boolean;
	signal: AbortSignal;
	env: NodeJS.ProcessEnv;
}

// The facts the read phase collects. P0 (the origin default tip before the
// merge) is checkout.originDefaultTip; the main checkout is checkout.mainCheckout.
interface ReadFacts {
	pr: PrFacts;
	checkout: CheckoutFacts;
	config: LandConfig | undefined;
	sync: SyncLists | undefined;
}

// One entry of the run report: a step or a cleanup item.
interface StepRecord {
	kind: string;
	command?: string;
	target?: string;
	status: "done" | "failed" | "not run" | "skipped";
	exitCode?: number | null;
	timedOut?: boolean;
	note?: string;
}

type CmdOutcome =
	| { ok: true; result: RunResult }
	| { ok: false; stop: Stop; output: string; exitCode: number | null; timedOut: boolean };

const outputOf = (result: RunResult): string =>
	[result.stdout, result.stderr].map((s) => s.trim()).filter(Boolean).join("\n");

// The one audit writer: a failed write is a stop that names the audit file.
function audit(line: AuditLine): { ok: true } | { ok: false; stop: Stop } {
	try {
		appendAudit(line);
		return { ok: true };
	} catch (error) {
		return { ok: false, stop: { code: "audit-failed", message: `The audit file could not be written: ${errorMessage(error)}` } };
	}
}

// The fields every audit line shares; v and the timestamp never differ.
function auditLine(entry: Omit<AuditLine, "v" | "at">): AuditLine {
	return { v: 1, at: new Date().toISOString(), ...entry };
}

// The failed outcome both runners share: the timed-out adjustment and the stop
// text. runCmd names the folder, runShell does not.
function failedOutcome(result: RunResult, ctx: FlowContext, commandDisplay: string, cwd?: string): CmdOutcome {
	const timedOut = result.timedOut || (result.exitCode === null && ctx.totalTimedOut);
	const why = timedOut ? "timed out" : `exited ${String(result.exitCode)}`;
	const where = cwd === undefined ? "" : ` in ${cwd}`;
	// The command's own first error line follows the sentence: the read phase shows this
	// message and nothing else, so the cause must be in it.
	const detail = failureDetail(result.stdout, result.stderr);
	return { ok: false, stop: { code: "command-failed", message: `\`${commandDisplay}\` ${why}${where}.${detail ? ` ${detail}` : ""}` }, output: outputOf(result), exitCode: result.exitCode, timedOut };
}

// The tail both runners share: the audit line (a failed write refuses the
// step), then the failure rule. runCmd's failures name the folder they ran
// in; the shell commands' failures do not.
function finishStep(result: RunResult, command: string, cwd: string, step: string, ctx: FlowContext, failureCwd?: string): CmdOutcome {
	const line = audit(auditLine({ phase: "result", command, cwd, reason: `land_pr ${step}`, decision: "land", step, exitCode: result.exitCode, timedOut: result.timedOut }));
	if (!line.ok) return { ok: false, stop: line.stop, output: "", exitCode: null, timedOut: false };
	if (result.exitCode !== 0 || result.timedOut) return failedOutcome(result, ctx, command, failureCwd);
	return { ok: true, result };
}

// The one place a gh or git command starts: it runs the argument list through
// runArgv, writes the audit line, and returns the result or a stop naming the
// command. Nothing else calls runArgv.
async function runCmd(kind: "gh" | "git", args: string[], cwd: string, step: string, ctx: FlowContext): Promise<CmdOutcome> {
	const binary = kind === "gh" ? ctx.gh : ctx.git;
	const fullArgs = kind === "git" ? [...SAFE_GIT_ARGS, ...args] : args;
	// No child sees the session's GIT_* pointers (they would redirect any git the
	// child runs); git children also get GIT_CONFIG_NOSYSTEM, the environment
	// git_worktree gives it.
	const env = { ...ctx.env };
	for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[name];
	if (kind === "git") env.GIT_CONFIG_NOSYSTEM = "1";
	const result = await runArgv(binary, fullArgs, cwd, ctx.timeoutMs, ctx.signal, env);
	return finishStep(result, `${binary} ${fullArgs.join(" ")}`, cwd, step, ctx, cwd);
}

// A configured shell command (the sync and the after-commands) runs through
// runOutside, audited like every step. Only these are shell strings.
async function runShell(command: string, cwd: string, step: string, ctx: FlowContext): Promise<CmdOutcome> {
	const result = await runOutside(command, cwd, ctx.syncMs / 1000, ctx.signal, ctx.env);
	return finishStep(result, command, cwd, step, ctx);
}

// --- defensive JSON parsing: a wrong shape is an unreadable fact, never a crash

function parseJson(text: string): Record<string, unknown> | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	return isRecord(parsed) ? parsed : undefined;
}

function parseSyncLists(text: string): SyncLists | undefined {
	const parsed = parseJson(text);
	if (!isRecord(parsed)) return undefined;
	const asList = (key: string): string[] | undefined => {
		const value = parsed[key];
		if (!Array.isArray(value)) return undefined;
		// A list that holds a non-string is unreadable, never truncated: the run
		// "did not print one JSON object" and the tool stops.
		return value.every((v) => typeof v === "string") ? (value as string[]) : undefined;
	};
	const updated = asList("updated");
	const deleted = asList("deleted");
	const directoriesRemoved = asList("directoriesRemoved");
	if (updated === undefined || deleted === undefined || directoriesRemoved === undefined) return undefined;
	// protectedChanges is optional, but when it is present it must be all strings.
	let protectedChanges: string[] = [];
	if (parsed.protectedChanges !== undefined) {
		const list = asList("protectedChanges");
		if (list === undefined) return undefined;
		protectedChanges = list;
	}
	return { updated, deleted, directoriesRemoved, protectedChanges };
}

function deriveChecks(rollup: unknown): PrFacts["checks"] {
	if (!Array.isArray(rollup) || rollup.length === 0) return "none";
	for (const entry of rollup) {
		if (!isRecord(entry) || entry.status !== "COMPLETED") return "pending";
		const conclusion = typeof entry.conclusion === "string" ? entry.conclusion : "";
		if (FAIL_CONCLUSIONS.includes(conclusion)) return "fail";
	}
	return "pass";
}

// The pr view answer; baseRepository and defaultBranch come from the repo view.
interface PrViewFacts {
	number: number;
	title: string;
	url: string;
	state: string;
	isDraft: boolean;
	mergeable: string;
	checks: PrFacts["checks"];
	headRefOid: string;
	headRefName: string;
	headRepository: string;
	baseRefName: string;
	files: string[];
	deletedFiles: string[];
}

function parsePrView(text: string): PrViewFacts | undefined {
	const parsed = parseJson(text);
	if (!isRecord(parsed)) return undefined;
	const str = (key: string): string | undefined => (typeof parsed[key] === "string" ? (parsed[key] as string) : undefined);
	const number = typeof parsed.number === "number" ? parsed.number : undefined;
	const title = str("title");
	const url = str("url");
	const state = str("state");
	const isDraft = typeof parsed.isDraft === "boolean" ? parsed.isDraft : undefined;
	const mergeable = str("mergeable");
	const headRefOid = str("headRefOid");
	const headRefName = str("headRefName");
	const baseRefName = str("baseRefName");
	const headRepo = parsed.headRepository;
	const headRepository = isRecord(headRepo) && typeof headRepo.nameWithOwner === "string" ? headRepo.nameWithOwner : undefined;
	if (number === undefined || title === undefined || url === undefined || state === undefined || isDraft === undefined || mergeable === undefined || headRefOid === undefined || headRefName === undefined || baseRefName === undefined || headRepository === undefined) {
		return undefined;
	}
	if (!Array.isArray(parsed.files)) return undefined;
	const files: string[] = [];
	const deletedFiles: string[] = [];
	for (const entry of parsed.files) {
		// A file entry that is not an object with a string path makes the whole
		// answer unreadable, never a dropped entry.
		if (!isRecord(entry) || typeof entry.path !== "string") return undefined;
		// A file path that is absolute or climbs with .. is not a path of the
		// repository: the answer is unreadable, never a file to compare.
		if (entry.path.startsWith("/") || entry.path.split("/").includes("..")) return undefined;
		files.push(entry.path);
		if (entry.changeType === "DELETED") deletedFiles.push(entry.path);
	}
	return { number, title, url, state, isDraft, mergeable, checks: deriveChecks(parsed.statusCheckRollup), headRefOid, headRefName, headRepository, baseRefName, files, deletedFiles };
}

function parseRepoView(text: string): { nameWithOwner: string; defaultBranch: string; squashAllowed: boolean | undefined } | undefined {
	const parsed = parseJson(text);
	if (!isRecord(parsed)) return undefined;
	const nameWithOwner = typeof parsed.nameWithOwner === "string" ? parsed.nameWithOwner : undefined;
	const defaultBranchRef = parsed.defaultBranchRef;
	const defaultBranch = isRecord(defaultBranchRef) && typeof defaultBranchRef.name === "string" ? defaultBranchRef.name : undefined;
	const squashAllowed = typeof parsed.squashMergeAllowed === "boolean" ? parsed.squashMergeAllowed : undefined;
	if (nameWithOwner === undefined || defaultBranch === undefined) return undefined;
	return { nameWithOwner, defaultBranch, squashAllowed };
}

// git worktree list --porcelain: one block per worktree, "worktree <path>" and
// "branch refs/heads/<name>". Cleanliness is read separately, per worktree.
function parseWorktrees(text: string): Array<{ path: string; branch: string }> {
	const worktrees: Array<{ path: string; branch: string }> = [];
	let current: { path: string; branch: string } | undefined;
	for (const line of text.split("\n")) {
		if (line.startsWith("worktree ")) {
			if (current !== undefined) worktrees.push(current);
			current = { path: line.slice("worktree ".length), branch: "" };
		} else if (line.startsWith("branch refs/heads/") && current !== undefined) {
			current.branch = line.slice("branch refs/heads/".length);
		}
	}
	if (current !== undefined) worktrees.push(current);
	return worktrees;
}

// AC14: the worktree path and the session folder are resolved to their real
// paths before any comparison; a path that cannot be resolved leaves the
// worktree out of the list, so its cleanup item is skipped, never done.
function realPath(p: string): string | undefined {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return undefined;
	}
}

function resolvedWorktrees(raw: Array<{ path: string; branch: string }>, sessionFolder: string): Array<{ path: string; branch: string; clean: boolean }> {
	const sessionReal = realPath(sessionFolder);
	const resolved: Array<{ path: string; branch: string; clean: boolean }> = [];
	// A session folder that cannot be resolved makes every worktree item
	// skipped: the comparison below would be unreliable.
	if (sessionReal === undefined) return resolved;
	for (const w of raw) {
		const real = realPath(w.path);
		if (real !== undefined) resolved.push({ path: real, branch: w.branch, clean: true });
	}
	return resolved;
}

// git status --porcelain -z: the changed paths, NUL-terminated and never
// quoted. A record is the two status characters, a space, then the path; a
// rename or copy (R or C) is followed by the original path as the next record.
function parseStatus(text: string): string[] {
	const paths: string[] = [];
	const records = text.split("\0");
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (record.length < 3 || record[2] !== " ") continue;
		const status = record.slice(0, 2);
		paths.push(record.slice(3));
		if (status.startsWith("R") || status.startsWith("C")) {
			i++;
			const original = records[i];
			if (original !== undefined) paths.push(original);
		}
	}
	return paths;
}

// git rev-list: one commit per line.
function parseCommits(text: string): string[] {
	return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

// --- the read phase: every fact, nothing mutating ----------------------------

// A read-phase failure carries its outcome: a policy refusal (the PR, the repo or
// the config must not be landed) is "refused"; a command that failed or a fact
// that could not be read is "stopped".
type ReadFailure = { ok: false; outcome: "refused" | "stopped"; stop: Stop };
type ReadResult = { ok: true; facts: ReadFacts } | ReadFailure;
const refuse = (stop: Stop): ReadFailure => ({ ok: false, outcome: "refused", stop });
const halt = (stop: Stop): ReadFailure => ({ ok: false, outcome: "stopped", stop });

// One part of the read phase: its facts, or the failure that ends the whole
// phase (a part's failure is a read-phase failure as-is).
type ReadPart<T> = { ok: true; value: T } | ReadFailure;

// The tip of a ref: the commit it resolves to, "absent" when the ref does not
// exist, undefined when the read failed. The read phase and the cleanup re-read
// the same facts through this one helper.
async function readTip(ref: string, step: string, cwd: string, ctx: FlowContext): Promise<string | "absent" | undefined> {
	const run = await runCmd("git", ["rev-parse", "--verify", "--quiet", ref], cwd, step, ctx);
	if (run.ok) return run.result.stdout.trim();
	if (run.exitCode === 1 && !run.timedOut) return "absent";
	return undefined;
}

// The worktree list and the PR worktree's cleanliness on fresh facts: the list
// is resolved to real paths, and the status read sets clean only from a
// successful read — a status that cannot be read is NOT clean.
interface WorktreeFacts {
	worktrees: Array<{ path: string; branch: string; clean: boolean }>;
	prWorktree: { path: string; branch: string; clean: boolean } | undefined;
	list: CmdOutcome;
}

async function readWorktreeFacts(mainCheckout: string, sessionFolder: string, branchName: string, ctx: FlowContext): Promise<WorktreeFacts> {
	const list = await runCmd("git", ["worktree", "list", "--porcelain"], mainCheckout, "worktree list", ctx);
	if (!list.ok) return { worktrees: [], prWorktree: undefined, list };
	const worktrees = resolvedWorktrees(parseWorktrees(list.result.stdout), sessionFolder);
	const prWorktree = worktrees.find((w) => w.branch === branchName);
	if (prWorktree !== undefined) {
		const wtStatus = await runCmd("git", ["status", "--porcelain", "-z"], prWorktree.path, "status worktree", ctx);
		prWorktree.clean = wtStatus.ok ? parseStatus(wtStatus.result.stdout).length === 0 : false;
	}
	return { worktrees, prWorktree, list };
}

// 1. The main checkout: the parent of the common dir when it is a real .git.
async function resolveMainCheckout(sessionFolder: string, ctx: FlowContext): Promise<ReadPart<string>> {
	const revParse = await runCmd("git", ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], sessionFolder, "rev-parse", ctx);
	if (!revParse.ok) return halt(revParse.stop);
	const lines = revParse.result.stdout.replace(/\n$/, "").split("\n");
	const unresolved = { code: "main-checkout-unresolved", message: "The main checkout folder could not be resolved." };
	if (lines.length !== 2) return refuse(unresolved);
	let commonDir: string;
	try {
		const real = fs.realpathSync(lines[0]);
		// The stat sits inside the guard: a folder that disappears between the
		// realpath and the stat is a refusal, never a throw.
		if (path.basename(real) !== ".git" || !fs.statSync(real).isDirectory()) return refuse(unresolved);
		commonDir = real;
	} catch {
		return refuse(unresolved);
	}
	return { ok: true, value: path.dirname(commonDir) };
}

// 2. The local git config; the unsafe-key check runs now and alone, before any
// fetch and any gh call. 3. The origin URL resolves to the repository this
// session lands.
async function readOriginFacts(mainCheckout: string, ctx: FlowContext): Promise<ReadPart<{ localConfig: string[]; originRepo: string }>> {
	const configList = await runCmd("git", ["config", "--local", "--list"], mainCheckout, "config", ctx);
	if (!configList.ok) return halt(configList.stop);
	const localConfig = configList.result.stdout.split("\n").filter(Boolean);
	for (const line of localConfig) {
		const key = configKey(line);
		if (isUnsafeConfigKey(key)) {
			return refuse({ code: "unsafe-git-config", message: `The local git configuration holds the key ${key}, which can run a program or rewrite a remote.` });
		}
	}
	const originLine = localConfig.find((l) => configKey(l) === "remote.origin.url");
	const originUrl = originLine === undefined ? undefined : originLine.slice(originLine.indexOf("=") + 1);
	const originRepo = originUrl === undefined ? undefined : repoFromOriginUrl(originUrl);
	if (originRepo === undefined) return halt({ code: "origin-repo-unreadable", message: `The origin URL ${originUrl ?? "is missing"} does not resolve to a GitHub repository.` });
	return { ok: true, value: { localConfig, originRepo } };
}

// 4. The base repository, its default branch and the squash fact. The origin
// must resolve to the very repository the answer describes, before any pr view.
async function readRepoFacts(originRepo: string, mainCheckout: string, ctx: FlowContext): Promise<ReadPart<{ nameWithOwner: string; defaultBranch: string; squashAllowed: boolean | undefined }>> {
	// gh repo view names the repository as a positional argument and has no -R flag, unlike the pr commands.
	const repoView = await runCmd("gh", ["repo", "view", originRepo, "--json", "nameWithOwner,defaultBranchRef,squashMergeAllowed"], mainCheckout, "repo view", ctx);
	if (!repoView.ok) return halt(repoView.stop);
	const repo = parseRepoView(repoView.result.stdout);
	if (repo === undefined) return halt({ code: "repo-view-unparsable", message: "The repository answer could not be read." });
	if (repo.nameWithOwner !== originRepo) {
		return refuse({ code: "origin-repo-mismatch", message: `origin resolves to ${originRepo}, the repository answer is ${repo.nameWithOwner}.` });
	}
	return { ok: true, value: repo };
}

// 5. The pull request facts; baseRepository and defaultBranch come from the repo view.
async function readPr(prNumber: number, originRepo: string, repo: { nameWithOwner: string; defaultBranch: string }, mainCheckout: string, ctx: FlowContext): Promise<ReadPart<PrFacts>> {
	const prViewRun = await runCmd("gh", ["pr", "view", String(prNumber), "-R", originRepo, "--json", PR_VIEW_JSON], mainCheckout, "pr view", ctx);
	if (!prViewRun.ok) return halt(prViewRun.stop);
	const prView = parsePrView(prViewRun.result.stdout);
	if (prView === undefined) return halt({ code: "pr-view-unparsable", message: "The pull request answer could not be read." });
	return { ok: true, value: { ...prView, baseRepository: repo.nameWithOwner, defaultBranch: repo.defaultBranch } };
}

// The git-read checkout facts; the config-derived ones are filled in by readPhase.
type GitCheckoutState = Pick<
	CheckoutFacts,
	"currentBranch" | "headIsAncestorOfOriginDefault" | "dirtyFiles" | "changelog" | "head" | "originDefaultTip" | "worktrees" | "localTip" | "remoteTip" | "pendingCommits"
>;

// 6. A fetch so the checkout facts below are fresh. 7. The checkout facts,
// each with its command.
async function readCheckoutState(mainCheckout: string, sessionFolder: string, pr: PrFacts, ctx: FlowContext): Promise<ReadPart<GitCheckoutState>> {
	const fetch = await runCmd("git", ["fetch", "origin"], mainCheckout, "fetch", ctx);
	if (!fetch.ok) return halt(fetch.stop);
	const headRun = await runCmd("git", ["rev-parse", "HEAD"], mainCheckout, "rev-parse HEAD", ctx);
	if (!headRun.ok) return halt(headRun.stop);
	const head = headRun.result.stdout.trim();
	const branchRun = await runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], mainCheckout, "rev-parse branch", ctx);
	if (!branchRun.ok) return halt(branchRun.stop);
	const currentBranch = branchRun.result.stdout.trim();
	const originDefault = `refs/remotes/origin/${pr.defaultBranch}`;
	const originTipRun = await runCmd("git", ["rev-parse", originDefault], mainCheckout, "rev-parse origin default", ctx);
	if (!originTipRun.ok) return halt({ code: "origin-default-unreadable", message: `origin/${pr.defaultBranch} could not be read.` });
	const originDefaultTip = originTipRun.result.stdout.trim();
	const ancestorRun = await runCmd("git", ["merge-base", "--is-ancestor", "HEAD", originDefault], mainCheckout, "merge-base", ctx);
	let headIsAncestorOfOriginDefault: boolean;
	if (ancestorRun.ok) headIsAncestorOfOriginDefault = true;
	else if (ancestorRun.exitCode === 1 && !ancestorRun.timedOut) headIsAncestorOfOriginDefault = false;
	else return halt({ code: "merge-base-unreadable", message: "Whether HEAD is an ancestor of the default branch could not be read." });
	const mainStatus = await runCmd("git", ["status", "--porcelain", "-z"], mainCheckout, "status", ctx);
	if (!mainStatus.ok) return halt(mainStatus.stop);
	const dirtyFiles = parseStatus(mainStatus.result.stdout);
	const wt = await readWorktreeFacts(mainCheckout, sessionFolder, pr.headRefName, ctx);
	if (!wt.list.ok) return halt(wt.list.stop);
	const worktrees = wt.worktrees;
	const localTip = await readTip(`refs/heads/${pr.headRefName}`, "rev-parse local tip", mainCheckout, ctx);
	const remoteTip = await readTip(`refs/remotes/origin/${pr.headRefName}`, "rev-parse remote tip", mainCheckout, ctx);
	const changelogRun = await runCmd("git", ["cat-file", "blob", `${pr.headRefOid}:CHANGELOG.md`], mainCheckout, "cat-file changelog", ctx);
	let changelog: ChangelogFact | undefined;
	if (changelogRun.ok) changelog = { exists: true, hasLine: hasChangelogLine(changelogRun.result.stdout, pr.number) };
	else if (changelogRun.output.includes("path does not exist")) changelog = { exists: false };
	else return halt({ code: "changelog-unreadable", message: "The changelog at the pull request head could not be read." });
	let pendingCommits: string[] = [];
	if (pr.state === "MERGED") {
		const revList = await runCmd("git", ["rev-list", `HEAD..${originDefault}`], mainCheckout, "rev-list pending", ctx);
		if (!revList.ok) return halt(revList.stop);
		pendingCommits = parseCommits(revList.result.stdout);
	}
	return { ok: true, value: { currentBranch, headIsAncestorOfOriginDefault, dirtyFiles, changelog, head, originDefaultTip, worktrees, localTip, remoteTip, pendingCommits } };
}

// 8. The config: the file named by PI_LAND_PR_CONFIG, else the default; a
// missing file means no config.
function readLandConfig(mainCheckout: string): ReadPart<LandConfig | undefined> {
	const configPath = process.env.PI_LAND_PR_CONFIG?.trim() || path.join(os.homedir(), ".config", "pi", "land-pr.json");
	if (!fs.existsSync(configPath)) return { ok: true, value: undefined };
	let text: string;
	try {
		text = fs.readFileSync(configPath, "utf8");
	} catch (error) {
		return halt({ code: "config-unreadable", message: `${configPath}: ${errorMessage(error)}` });
	}
	const parsed = parseConfig(text, configPath, mainCheckout, os.homedir());
	if (!parsed.ok) return refuse({ code: parsed.code, message: parsed.message });
	return { ok: true, value: parsed.config };
}

// 9. The sync dry run, when a sync is configured and the PR changes no host code.
async function readSyncLists(pr: PrFacts, config: LandConfig | undefined, mainCheckout: string, ctx: FlowContext): Promise<ReadPart<SyncLists | undefined>> {
	if (config === undefined || hostCodeFiles(pr, config).length > 0) return { ok: true, value: undefined };
	const dryRun = await runShell(config.sync.dryRun, mainCheckout, "sync dry run", ctx);
	if (!dryRun.ok) return halt(dryRun.stop);
	const lists = parseSyncLists(dryRun.result.stdout);
	if (lists === undefined) return halt({ code: "sync-dry-run-unparsable", message: `\`${config.sync.dryRun}\` did not print one JSON object.` });
	return { ok: true, value: lists };
}

// The read phase in order: the main checkout, the local config and origin, the
// repository, the pull request, the checkout state, the config file, the sync
// dry run. Each part returns its facts or the stop that ends the phase.
async function readPhase(prNumber: number, sessionFolder: string, ctx: FlowContext): Promise<ReadResult> {
	const main = await resolveMainCheckout(sessionFolder, ctx);
	if (!main.ok) return main;
	const mainCheckout = main.value;

	const origin = await readOriginFacts(mainCheckout, ctx);
	if (!origin.ok) return origin;
	const { localConfig, originRepo } = origin.value;

	const repo = await readRepoFacts(originRepo, mainCheckout, ctx);
	if (!repo.ok) return repo;

	const pr = await readPr(prNumber, originRepo, repo.value, mainCheckout, ctx);
	if (!pr.ok) return pr;

	const state = await readCheckoutState(mainCheckout, sessionFolder, pr.value, ctx);
	if (!state.ok) return state;
	if (!Array.isArray(policy.protectedBranches)) return halt({ code: "policy-unreadable", message: "The repository policy could not be read." });

	const config = readLandConfig(mainCheckout);
	if (!config.ok) return config;

	const sync = await readSyncLists(pr.value, config.value, mainCheckout, ctx);
	if (!sync.ok) return sync;

	const checkout: CheckoutFacts = {
		mainCheckout,
		originRepo,
		localConfig,
		squashAllowed: repo.value.squashAllowed,
		protectedBranches: policy.protectedBranches,
		sessionFolder: realPath(sessionFolder) ?? sessionFolder,
		...state.value,
	};
	return { ok: true, facts: { pr: pr.value, checkout, config: config.value, sync: sync.value } };
}

// --- the run phase: the plan's steps, then the cleanup items -----------------

interface RunDeps {
	plan: LandPlan;
	facts: ReadFacts;
	ctx: FlowContext;
	mainCheckout: string;
	watch: string;
}

// One step or cleanup item's result. halt stops the run: every later step and
// every cleanup item is then "not run".
interface StepRun {
	status: "done" | "failed" | "not run" | "skipped";
	halt: boolean;
	output?: string;
	note?: string;
	exitCode?: number | null;
	timedOut?: boolean;
}

const stepDone = (): StepRun => ({ status: "done", halt: false });
const stepFailed = (run: { output: string; exitCode: number | null; timedOut: boolean }): StepRun => ({
	status: "failed",
	halt: true,
	output: run.output,
	exitCode: run.exitCode,
	timedOut: run.timedOut,
	note: run.timedOut ? "the command timed out" : undefined,
});
const stepStopped = (message: string): StepRun => ({ status: "not run", halt: true, note: message });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// The merge --ff-only, with one retry after a bounded pause when git reports an
// existing index lock.
async function runFfMerge(ref: string, cwd: string, ctx: FlowContext): Promise<CmdOutcome> {
	let run = await runCmd("git", ["merge", "--ff-only", ref], cwd, "merge --ff-only", ctx);
	if (!run.ok && run.output.includes("index.lock")) {
		await sleep(INDEX_LOCK_RETRY_DELAY_MS);
		run = await runCmd("git", ["merge", "--ff-only", ref], cwd, "merge --ff-only", ctx);
	}
	return run;
}

// The PR re-read the merge and the sync step share: the same pr view command,
// the failed run, and the unreadable-answer stop.
async function reReadPr(plan: LandPlan, ctx: FlowContext, cwd: string): Promise<{ ok: true; view: PrViewFacts } | { ok: false; run: StepRun }> {
	const run = await runCmd("gh", ["pr", "view", String(plan.pr.number), "-R", plan.repo, "--json", PR_VIEW_JSON], cwd, "pr view", ctx);
	if (!run.ok) return { ok: false, run: stepFailed(run) };
	const view = parsePrView(run.result.stdout);
	return view === undefined ? { ok: false, run: stepStopped("The pull request answer could not be read.") } : { ok: true, view };
}

// Compare the re-read with the shown plan; a changed head or any drift
// is a stop that names the difference.
async function reReadAndCheckDrift(plan: LandPlan, ctx: FlowContext, cwd: string): Promise<StepRun | undefined> {
	const reread = await reReadPr(plan, ctx, cwd);
	if (!reread.ok) return reread.run;
	const nowPlan: LandPlan = { ...plan, pr: { ...plan.pr, ...reread.view, baseRepository: plan.pr.baseRepository, defaultBranch: plan.pr.defaultBranch } };
	// The ready step (present when the PR was a draft) marks the PR ready, so the
	// draft flag it changes is expected, not drift: compare against the post-ready
	// draft flag.
	const shownForDrift = plan.pr.isDraft ? { ...plan, pr: { ...plan.pr, isDraft: false } } : plan;
	const diffs = drift(shownForDrift, nowPlan);
	return diffs.length > 0 ? stepStopped(diffs.join("; ")) : undefined;
}

async function runReady(deps: RunDeps): Promise<StepRun> {
	const run = await runCmd("gh", readyArgs(deps.plan.pr, deps.plan.repo), deps.mainCheckout, "ready", deps.ctx);
	return run.ok ? stepDone() : stepFailed(run);
}

async function runMerge(deps: RunDeps): Promise<StepRun> {
	const driftStop = await reReadAndCheckDrift(deps.plan, deps.ctx, deps.mainCheckout);
	if (driftStop !== undefined) return driftStop;
	const run = await runCmd("gh", mergeArgs(deps.plan.pr, deps.plan.repo), deps.mainCheckout, "merge", deps.ctx);
	return run.ok ? stepDone() : stepFailed(run);
}

async function runFastForward(deps: RunDeps): Promise<StepRun> {
	const { plan, facts, ctx, mainCheckout } = deps;
	const pr = plan.pr;
	const originDefault = `refs/remotes/origin/${pr.defaultBranch}`;
	const fetch = await runCmd("git", ["fetch", "origin"], mainCheckout, "fetch", ctx);
	if (!fetch.ok) return stepFailed(fetch);
	const tipRun = await runCmd("git", ["rev-parse", originDefault], mainCheckout, "rev-parse tip", ctx);
	if (!tipRun.ok) return stepFailed(tipRun);
	const tip = tipRun.result.stdout.trim();
	const resumed = pr.state === "MERGED";
	const base = resumed ? "HEAD" : facts.checkout.originDefaultTip;
	const ancestorRun = await runCmd("git", ["merge-base", "--is-ancestor", base, tip], mainCheckout, "merge-base", ctx);
	let isAncestor: boolean;
	if (ancestorRun.ok) isAncestor = true;
	else if (ancestorRun.exitCode === 1 && !ancestorRun.timedOut) isAncestor = false;
	else return stepFailed(ancestorRun);
	const commitsRun = await runCmd("git", ["rev-list", `${base}..${tip}`], mainCheckout, "rev-list", ctx);
	if (!commitsRun.ok) return stepFailed(commitsRun);
	const problem = advanceProblem(base, tip, isAncestor, parseCommits(commitsRun.result.stdout), resumed);
	if (problem !== undefined) return stepStopped(problem.message);
	// The three AC5 checks, read again on fresh facts before the fast-forward.
	const branchRun = await runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], mainCheckout, "ff branch", ctx);
	if (!branchRun.ok) return stepFailed(branchRun);
	if (branchRun.result.stdout.trim() !== pr.defaultBranch) return stepStopped(`The main checkout is on ${branchRun.result.stdout.trim()}, not on ${pr.defaultBranch}.`);
	const ancRun = await runCmd("git", ["merge-base", "--is-ancestor", "HEAD", originDefault], mainCheckout, "ff ancestor", ctx);
	if (!ancRun.ok && ancRun.exitCode !== 1) return stepFailed(ancRun);
	if (!ancRun.ok && ancRun.exitCode === 1) return stepStopped(`The main checkout HEAD is not an ancestor of origin/${pr.defaultBranch}; it holds local commits.`);
	const statusRun = await runCmd("git", ["status", "--porcelain", "-z"], mainCheckout, "ff status", ctx);
	if (!statusRun.ok) return stepFailed(statusRun);
	const dirty = parseStatus(statusRun.result.stdout).filter((f) => pr.files.includes(f));
	if (dirty.length > 0) return stepStopped(`The fast-forward would overwrite uncommitted changes in: ${dirty.join(", ")}.`);
	const merge = await runFfMerge(originDefault, mainCheckout, ctx);
	return merge.ok ? stepDone() : stepFailed(merge);
}

async function runSync(deps: RunDeps): Promise<StepRun> {
	const { plan, facts, ctx, mainCheckout, watch } = deps;
	const config = facts.config;
	if (config === undefined) return stepDone();
	const pr = plan.pr;
	// The PR is read again: it must be MERGED with the same head.
	const reread = await reReadPr(plan, ctx, mainCheckout);
	if (!reread.ok) return reread.run;
	if (reread.view.state !== "MERGED") return stepStopped(`The pull request state is ${reread.view.state}, not MERGED.`);
	if (reread.view.headRefOid !== pr.headRefOid) return stepStopped(`head commit changed: ${pr.headRefOid} -> ${reread.view.headRefOid}`);
	// The dry run runs again, audited like every step.
	const dryRun = await runShell(config.sync.dryRun, mainCheckout, "sync dry run", ctx);
	if (!dryRun.ok) return stepFailed(dryRun);
	const second = parseSyncLists(dryRun.result.stdout);
	if (second === undefined) return stepStopped(`\`${config.sync.dryRun}\` did not print one JSON object.`);
	const shown = plan.sync ?? { updated: [], deleted: [], directoriesRemoved: [], protectedChanges: [] };
	const driftProblem = secondDryRunProblem(second, shown, pr, watch);
	if (driftProblem !== undefined) return stepStopped(driftProblem.message);
	// The sync: the plain form or the delete form.
	const command = syncForm(plan.deletes) === "runWithDeletes" ? config.sync.runWithDeletes : config.sync.run;
	const run = await runShell(command, mainCheckout, "sync", ctx);
	if (!run.ok) return stepFailed(run);
	const real = parseSyncLists(run.result.stdout);
	if (real === undefined) return stepStopped(`\`${command}\` did not print one JSON object.`);
	const mismatch = syncMatchProblem(real, second);
	if (mismatch !== undefined) {
		// The sync ran and exited 0, but its lists differ from the dry run: the
		// step is failed and its note names the difference, so the human reads
		// that the sync ran but its lists differ.
		return { status: "failed", halt: true, output: mismatch.message, exitCode: 0, timedOut: false, note: mismatch.message };
	}
	return stepDone();
}

async function runStep(step: LandStep, deps: RunDeps): Promise<StepRun> {
	switch (step.kind) {
		case "ready":
			return runReady(deps);
		case "merge":
			return runMerge(deps);
		case "fast-forward":
			return runFastForward(deps);
		case "sync":
			return runSync(deps);
		case "after":
			return runAfterStep(step, deps);
	}
}

// An after-command runs verbatim through runOutside; the tool never turns one
// into an apply.
async function runAfterStep(step: LandStep, deps: RunDeps): Promise<StepRun> {
	if (step.command === undefined) return stepDone();
	const run = await runShell(step.command, deps.mainCheckout, "after", deps.ctx);
	return run.ok ? stepDone() : stepFailed(run);
}

// The cleanup items, each re-checked on fresh facts right before it runs. A
// worktree list that cannot be read stops the run: every cleanup item is
// "not run" and the stop names the command.
async function runCleanup(deps: RunDeps): Promise<{ records: StepRecord[]; stop?: Stop }> {
	const { plan, facts, ctx, mainCheckout } = deps;
	const pr = plan.pr;
	const wt = await readWorktreeFacts(mainCheckout, facts.checkout.sessionFolder, pr.headRefName, ctx);
	if (!wt.list.ok) {
		return { records: plan.cleanup.map((item) => ({ kind: "cleanup", target: item.target, status: "not run" as const })), stop: wt.list.stop };
	}
	const worktrees = wt.worktrees;
	const fresh: CheckoutFacts = {
		...facts.checkout,
		worktrees,
		localTip: await readTip(`refs/heads/${pr.headRefName}`, "rev-parse tip", mainCheckout, ctx),
		remoteTip: await readTip(`refs/remotes/origin/${pr.headRefName}`, "rev-parse tip", mainCheckout, ctx),
	};
	const records: StepRecord[] = [];
	const prWorktreeRegistered = worktrees.some((w) => w.branch === pr.headRefName);
	let worktreeRemoved = false;
	for (const item of cleanupItems(pr, fresh)) {
		if (ctx.signal.aborted) {
			records.push({ kind: item.kind, target: item.target, status: "not run" });
			continue;
		}
		// A branch checked out in a live worktree is never deleted: git's own
		// branch -D refuses it, and the ref deletion must not sneak past that.
		if (item.kind === "local-branch" && item.action === "delete" && prWorktreeRegistered && !worktreeRemoved) {
			records.push({ kind: item.kind, target: item.target, status: "skipped", note: "checked-out" });
			continue;
		}
		const record = await runCleanupItem(item, pr.headRefName, deps);
		if (item.kind === "worktree" && record.status === "done") worktreeRemoved = true;
		records.push(record);
	}
	return { records };
}

// The worktree removal: one audit line before it runs and one after it with
// the exit code; when the first cannot be written, the removal does not run.
function removeWorktree(item: CleanupItem, deps: RunDeps): StepRecord {
	const { ctx, mainCheckout } = deps;
	const command = `${ctx.git} worktree remove -- ${item.target}`;
	const line = (exitCode: number | null): AuditLine => auditLine({
		phase: "result",
		command,
		cwd: mainCheckout,
		reason: "land_pr worktree remove",
		decision: "land",
		step: "worktree remove",
		exitCode,
		timedOut: false,
	});
	const before = audit(line(null));
	if (!before.ok) return { kind: item.kind, target: item.target, status: "skipped", note: before.stop.message };
	const result = runGitWorktree({ action: "remove", path: item.target }, { cwd: mainCheckout, realGit: ctx.git, env: ctx.env });
	const after = audit(line(result.ok ? 0 : 1));
	const note = result.ok ? undefined : result.refused?.join("; ") ?? result.stderr ?? "the worktree was not removed";
	// The removal already ran: a failed after line is reported in the note, it
	// does not change the removal's result.
	const auditNote = after.ok ? undefined : after.stop.message;
	return {
		kind: item.kind,
		target: item.target,
		status: result.ok ? "done" : "skipped",
		note: [note, auditNote].filter(Boolean).join("; ") || undefined,
	};
}

async function runCleanupItem(item: CleanupItem, branchName: string, deps: RunDeps): Promise<StepRecord> {
	const { ctx, mainCheckout } = deps;
	if (item.action === "done") return { kind: item.kind, target: item.target, status: "done" };
	if (item.action === "skipped") return { kind: item.kind, target: item.target, status: "skipped", note: item.reason };
	if (item.kind === "worktree") return removeWorktree(item, deps);
	if (item.kind === "local-branch") {
		// The ref is passed as refs/heads/<name>, never a bare name; git's branch
		// -D does not accept the full ref, so the ref deletion is used. The caller
		// skips this item when the branch is checked out in a live worktree.
		const run = await runCmd("git", ["update-ref", "-d", `refs/heads/${branchName}`], mainCheckout, "branch delete", ctx);
		return run.ok
			? { kind: item.kind, target: item.target, status: "done" }
			: { kind: item.kind, target: item.target, status: "skipped", note: run.output };
	}
	const run = await runCmd("git", ["push", "origin", "--delete", `refs/heads/${branchName}`], mainCheckout, "push --delete", ctx);
	return run.ok
		? { kind: item.kind, target: item.target, status: "done" }
		: { kind: item.kind, target: item.target, status: "skipped", note: run.output };
}

// The result text: the step report, the skipped items with their reason, and
// the details of what failed or stopped.
function buildResultText(plan: LandPlan, records: StepRecord[], details: string): string {
	// resultMessage takes steps without a "skipped" status; the skipped cleanup
	// items are appended with their reason.
	const messageEntries = records
		.filter((r) => r.status !== "skipped")
		.map((r) => ({ kind: r.kind, command: r.command, target: r.target, status: r.status as "done" | "failed" | "not run" }));
	let text = resultMessage(plan, messageEntries);
	for (const r of records) {
		if (r.status === "skipped") text += `\n${r.kind}: skipped (${r.note ?? ""})`;
	}
	if (details) text += `\n${details}`;
	return text;
}

// The run phase: the attempt audit line, the plan's steps in order, then the
// cleanup items. A failed or timed-out step, or a stop, halts the run: every
// later step and every cleanup item is "not run".
async function runPhase(deps: RunDeps, io: LandPrIo): Promise<LandPrResult> {
	const { plan, ctx, mainCheckout } = deps;
	const records: StepRecord[] = [];
	let details = "";
	let halted = false;

	// The attempt audit line: when it cannot be written, nothing runs.
	const attempt = audit(auditLine({
		phase: "attempt",
		command: `land_pr ${plan.pr.number}`,
		cwd: mainCheckout,
		reason: sanitizeTitle(plan.pr.title),
		decision: "land",
		step: "attempt",
	}));
	if (!attempt.ok) {
		return { outcome: "stopped", text: `${attempt.stop.message}; NEEDS_HUMAN`, steps: [] };
	}

	for (const step of plan.steps) {
		if (halted || ctx.signal.aborted) {
			records.push({ kind: step.kind, command: step.command, target: step.target, status: "not run" });
			continue;
		}
		const run = await runStep(step, deps);
		records.push({ kind: step.kind, command: step.command, target: step.target, status: run.status, exitCode: run.exitCode, timedOut: run.timedOut, note: run.note });
		const extra = [run.output, run.note].filter(Boolean).join("\n");
		if (extra) details += (details ? "\n" : "") + extra;
		if (run.halt) halted = true;
	}

	if (halted || ctx.signal.aborted) {
		for (const item of plan.cleanup) records.push({ kind: item.kind, target: item.target, status: "not run" });
	} else {
		const cleanup = await runCleanup(deps);
		records.push(...cleanup.records);
		if (cleanup.stop !== undefined) {
			halted = true;
			details += (details ? "\n" : "") + cleanup.stop.message;
		}
	}

	const stepReports: LandPrStepReport[] = records.map((r) => ({ step: r.kind, status: r.status, exitCode: r.exitCode, timedOut: r.timedOut, note: r.note }));
	const outcome = halted || ctx.signal.aborted ? "stopped" : "landed";
	const text = buildResultText(plan, records, details);
	io.appendEntry("land-pr", { pr: plan.pr.number, outcome, steps: stepReports });
	return { outcome, text, steps: stepReports };
}

// Folders the session may write; a binary inside one could be swapped by the
// agent, so findBinary skips them. The same rule the git_worktree registration
// in sandbox-bash.ts uses: the base profile's readwrite roots, with a safe
// fallback when the profile cannot be read.
function writableRoots(cwd: string): string[] {
	const vars = { cwd, home: os.homedir(), tmpdir: os.tmpdir() };
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(defaultBaseProfilePath(), "utf8"));
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("not a JSON object");
		return profileWritableRoots(raw as Record<string, unknown>, vars, "readwrite");
	} catch {
		return [cwd, os.tmpdir(), "/tmp", "/var/tmp"];
	}
}

// The input check inside the core: the registered schema is the first gate, this
// is the second (a caller that bypasses the schema — a test fake, a nested call —
// still cannot smuggle a field or a bad pr). Returns the refusal reason, or
// undefined when the input is good.
function checkInput(params: unknown): string | undefined {
	if (typeof params !== "object" || params === null || Array.isArray(params)) {
		return "the input must be an object with a pr field";
	}
	const record = params as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (key !== "pr") return `unknown field ${key}; the tool has no folder input`;
	}
	if (!("pr" in record)) return "the pr field is missing";
	const pr = record.pr;
	if (typeof pr !== "number" || !Number.isInteger(pr)) return "pr must be an integer";
	if (pr < 1) return "pr must be at least 1";
	return undefined;
}

// The gate every call passes: the human proof, then the input, then the flow.
// A refusal is a returned result, never a throw.
export async function runLandPr(params: unknown, options: LandPrOptions, io: LandPrIo): Promise<LandPrResult> {
	if (io.isHuman === false) {
		return { outcome: "refused", text: "land_pr: only a human session can land a pull request; NEEDS_HUMAN", steps: [] };
	}
	const inputError = checkInput(params);
	if (inputError !== undefined) {
		return { outcome: "refused", text: `land_pr: ${inputError}; NEEDS_HUMAN`, steps: [] };
	}
	const prNumber = (params as { pr: number }).pr;

	const env = options.env ?? process.env;
	const timeouts = landingTimeouts(env);
	// The combined signal: the caller's signal, plus the total-timeout timer that
	// starts at the yes (below). The timer is cleared when the call ends.
	const controller = new AbortController();
	const ctx: FlowContext = {
		gh: options.gh,
		git: options.git,
		timeoutMs: timeouts.perCallMs,
		totalMs: timeouts.totalMs,
		syncMs: timeouts.syncMs,
		totalTimedOut: false,
		signal: controller.signal,
		env,
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	if (io.signal !== undefined) {
		if (io.signal.aborted) controller.abort();
		else io.signal.addEventListener("abort", () => controller.abort(), { once: true });
	}

	try {
		// An already-aborted signal stops everything before the first process.
		if (controller.signal.aborted) {
			return { outcome: "stopped", text: "land_pr: the landing was aborted before it started; NEEDS_HUMAN", steps: [] };
		}

		const read = await readPhase(prNumber, options.cwd, ctx);
		if (!read.ok) {
			io.appendEntry("land-pr", { pr: prNumber, outcome: read.outcome, steps: [] });
			return { outcome: read.outcome, text: `${read.stop.message}; NEEDS_HUMAN`, steps: [] };
		}
		const { pr, checkout, config, sync } = read.facts;

		const refuse = refusal(pr, checkout);
		if (refuse !== undefined) {
			io.appendEntry("land-pr", { pr: prNumber, outcome: "refused", steps: [] });
			return { outcome: "refused", text: `${refuse.message}; NEEDS_HUMAN`, steps: [] };
		}
		const planResult = buildPlan(pr, checkout, config, sync);
		if (!planResult.ok) {
			io.appendEntry("land-pr", { pr: prNumber, outcome: "stopped", steps: [] });
			return { outcome: "stopped", text: `${planResult.stop.message}; NEEDS_HUMAN`, steps: [] };
		}
		const plan = planResult.plan;

		// The one dialog of the whole landing; the approving option is the first.
		const choice = await io.select(dialogMessage(plan), [LAND_OPTION, DECLINE_OPTION]);
		if (choice !== LAND_OPTION) {
			const declined = audit(auditLine({
				phase: "attempt",
				command: `land_pr ${prNumber}`,
				cwd: checkout.mainCheckout ?? options.cwd,
				reason: sanitizeTitle(pr.title),
				decision: "declined",
				step: "declined",
			}));
			// AC8 requires the declined line to exist: when it cannot be written,
			// the outcome is a stop naming the audit file, not a silent decline.
			if (!declined.ok) {
				io.appendEntry("land-pr", { pr: prNumber, outcome: "stopped", steps: [] });
				return { outcome: "stopped", text: `${declined.stop.message}; NEEDS_HUMAN`, steps: [] };
			}
			io.appendEntry("land-pr", { pr: prNumber, outcome: "declined", steps: [] });
			return { outcome: "declined", text: `land_pr: the landing of #${prNumber} was declined; NEEDS_HUMAN`, steps: [] };
		}

		// The total-timeout timer starts at the yes: the read phase and the dialog
		// are bounded by their own timeouts, so this budget covers the run phase only.
		timer = setTimeout(() => {
			ctx.totalTimedOut = true;
			controller.abort();
		}, timeouts.totalMs);
		const deps: RunDeps = { plan, facts: read.facts, ctx, mainCheckout: checkout.mainCheckout ?? options.cwd, watch: config?.sync.watch ?? ".pi" };
		return await runPhase(deps, io);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export default function landPrExtension(pi: ExtensionAPI): void {
	if (isShadowedProjectCopy(import.meta.url)) return;
	const marker = Symbol.for("pi.extensions.land-pr.registered");
	// SAFETY: the dedup marker lives on the pi object itself, keyed by a Symbol.for like every other
	// extension here; the public ExtensionAPI type has no index signature for it.
	const anyPi = pi as unknown as Record<symbol, boolean>;
	if (anyPi[marker]) return;
	anyPi[marker] = true;

	pi.registerTool({
		name: "land_pr",
		label: "land a pull request (one approval)",
		executionMode: "sequential",
		description:
			"Land one pull request with a single approval: merge it, fast-forward the default branch, "
			+ "run the configured sync, and clean up the branch and worktree. Only a human-driven session "
			+ "can call it; an agent session is refused. It shows every fact in one dialog and asks once; "
			+ "a refusal ends with NEEDS_HUMAN. An agent posts its gate and review evidence in the "
			+ "conversation first, then asks the human to call it.",
		parameters: Type.Object({ pr: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
		async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
			// The human proof runs first: an agent session does nothing else — no process, no
			// dialog, no audit line.
			if (!isHumanSession(sessionFacts(pi, ctx))) {
				return {
					content: [{ type: "text" as const, text: "land_pr: only a human session can land a pull request; NEEDS_HUMAN" }],
					details: { outcome: "refused", steps: [] },
				};
			}
			// The two binaries, resolved outside every folder an agent can write.
			const gh = findBinary("gh", process.env.PATH ?? "", writableRoots(ctx.cwd));
			const git = findBinary("git", process.env.PATH ?? "", writableRoots(ctx.cwd));
			if (gh === undefined || git === undefined) {
				const missing: string[] = [];
				if (gh === undefined) missing.push("gh");
				if (git === undefined) missing.push("git");
				return {
					content: [{ type: "text" as const, text: `land_pr: ${missing.join(" and ")} not found on PATH outside writable folders; NEEDS_HUMAN` }],
					details: { outcome: "stopped", steps: [] },
				};
			}
			const io: LandPrIo = {
				select: (message, options) => ctx.ui.select(message, options),
				isHuman: true,
				appendEntry: (type, data) => pi.appendEntry(type, data),
				signal,
			};
			const result = await runLandPr(rawParams, { cwd: ctx.cwd, gh, git }, io);
			return { content: [{ type: "text" as const, text: result.text }], details: { outcome: result.outcome, steps: result.steps } };
		},
	});
}