// Pure planning and checking logic for the land_pr tool (spec land_pr, Step 3).
// No process, no file system, no clock: the tool reads every fact and passes
// it in, so every refuse/stop decision is testable without gh or the network.
// A refusal or a stop is a returned value, never a throw: the code is stable
// and machine-readable, the message names the fact.

export const TITLE_MAX_CHARS = 120;

// The dialog's second block lists at most this many PR file names; the count
// line above it always holds the true number and host-code files are always all
// named in the first block.
export const DIALOG_FILE_CAP = 100;

// The landing timeouts. The production defaults are pinned; a test-only
// override can only shorten them. The sync budget is fixed: no override touches
// it. The module stays pure: the caller passes the environment.
export function landingTimeouts(env: NodeJS.ProcessEnv): { perCallMs: number; totalMs: number; syncMs: number } {
	const perCallDefault = 120_000;
	const totalDefault = 900_000;
	const shortened = (raw: string | undefined, fallback: number): number => {
		const value = Number(raw);
		return Number.isFinite(value) && value > 0 && value < fallback ? value : fallback;
	};
	return {
		perCallMs: shortened(env.PI_LAND_PR_TIMEOUT_MS, perCallDefault),
		totalMs: shortened(env.PI_LAND_PR_TOTAL_TIMEOUT_MS, totalDefault),
		syncMs: 600_000,
	};
}

export interface PrFacts {
	number: number;
	title: string;
	url: string;
	state: string;
	isDraft: boolean;
	mergeable: string;
	checks: "pass" | "fail" | "pending" | "none";
	headRefOid: string;
	headRefName: string;
	headRepository: string;
	baseRepository: string;
	baseRefName: string;
	defaultBranch: string;
	files: string[];
	deletedFiles: string[];
}

export type ChangelogFact = { exists: false } | { exists: true; hasLine: boolean };

export interface CheckoutFacts {
	mainCheckout: string | undefined;
	originRepo: string | undefined;
	localConfig: string[];
	squashAllowed: boolean | undefined;
	protectedBranches: string[];
	currentBranch: string;
	headIsAncestorOfOriginDefault: boolean;
	dirtyFiles: string[];
	changelog: ChangelogFact | undefined;
	head: string;
	originDefaultTip: string;
	worktrees: Array<{ path: string; branch: string; clean: boolean }>;
	sessionFolder: string;
	localTip: string | "absent" | undefined;
	remoteTip: string | "absent" | undefined;
	pendingCommits: string[];
}

export interface SyncLists {
	updated: string[];
	deleted: string[];
	directoriesRemoved: string[];
	protectedChanges: string[];
}

export interface LandConfig {
	sync: { dryRun: string; run: string; runWithDeletes: string; watch: string };
	after?: string[];
	hostCode?: string[];
}

export interface CleanupItem {
	kind: "worktree" | "local-branch" | "remote-branch";
	target: string;
	action: "remove" | "delete" | "done" | "skipped";
	reason?: string;
}

export interface LandStep {
	kind: "ready" | "merge" | "fast-forward" | "sync" | "after";
	status: "done" | "pending";
	command?: string;
	target?: string;
}

export interface LandPlan {
	pr: PrFacts;
	repo: string;
	mainCheckout: string;
	steps: LandStep[];
	sync?: SyncLists;
	deletes: string[];
	foreign: string[];
	hostCodeFiles: string[];
	cleanup: CleanupItem[];
	commands: string[];
	pendingCommits: string[];
	notes: string[];
}

export type Stop = { code: string; message: string };
export type PlanResult = { ok: true; plan: LandPlan } | { ok: false; stop: Stop };

// --- string helpers ----------------------------------------------------------

// Every string that comes from the pull request is shown stripped of control
// characters: a title, a file path or a branch name must not forge dialog lines.
export function stripControl(text: string): string {
	return text.replace(/[\u0000-\u001F\u007F]/g, "");
}

export function sanitizeTitle(title: string): string {
	return stripControl(title).slice(0, TITLE_MAX_CHARS);
}

// --- AC4: the changelog line --------------------------------------------------

// The changelog line format is owned by scripts/changelog-line.ts: a line
// starts with `- #<n> — ` (em dash U+2014, single spaces). A line for #70
// never counts for #7, and a mention of the number in prose never counts.
export function hasChangelogLine(text: string, n: number): boolean {
	const prefix = `- #${n} \u2014 `;
	return text.split("\n").some((line) => line.startsWith(prefix));
}

// --- AC2a: the origin URL ----------------------------------------------------

export function repoFromOriginUrl(url: string): string | undefined {
	const https = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/?$/.exec(url);
	if (https) return `${https[1]}/${stripGitSuffix(https[2])}`;
	const scp = /^git@[^:/]+:([^/]+)\/([^/]+)\/?$/.exec(url);
	if (scp) return `${scp[1]}/${stripGitSuffix(scp[2])}`;
	return undefined;
}

function stripGitSuffix(name: string): string {
	return name.endsWith(".git") ? name.slice(0, -4) : name;
}

// --- AC2b: local git configuration keys --------------------------------------

// Git keys are case-insensitive; the deny list is matched lower-cased. A key
// that makes git run a program or rewrite a remote can turn any git command
// into host code execution, so the read phase refuses before git runs.
const DENY_PREFIXES = ["alias.", "credential.", "filter.", "protocol."];
const DENY_EXACT = ["core.sshcommand", "core.askpass", "core.gitproxy", "core.fsmonitor", "diff.external"];
const DENY_REWRITES = [/^url\..+\.(insteadof|pushinsteadof)$/, /^remote\.[^.]+\.pushinsteadof$/];

export function configKey(line: string): string {
	const eq = line.indexOf("=");
	return (eq === -1 ? line : line.slice(0, eq)).trim().toLowerCase();
}

export function isUnsafeConfigKey(key: string): boolean {
	const lower = key.toLowerCase();
	if (DENY_PREFIXES.some((p) => lower.startsWith(p))) return true;
	if (DENY_EXACT.includes(lower)) return true;
	return DENY_REWRITES.some((re) => re.test(lower));
}

// --- AC3: branch names and protected patterns --------------------------------

export function validBranchName(name: string): boolean {
	if (name.length === 0 || name.startsWith("-")) return false;
	if (name.includes("..")) return false;
	if (!/^[A-Za-z0-9._/-]+$/.test(name)) return false;
	return name.split("/").every((seg) => !seg.startsWith("."));
}

// "*" in a protected pattern matches any run of characters; every other
// character is literal.
export function matchesProtected(name: string, patterns: string[]): boolean {
	return patterns.some((pattern) => {
		if (pattern === name) return true;
		const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === "*" ? "\u0000" : `\\${ch}`));
		const re = new RegExp(`^${escaped.replace(/\u0000/g, ".*")}$`);
		return re.test(name);
	});
}

// --- AC2a, AC2b, AC2c, AC3: the refusals before the dialog --------------------

export function refusal(pr: PrFacts, checkout: CheckoutFacts): Stop | undefined {
	if (checkout.mainCheckout === undefined) {
		return { code: "main-checkout-unresolved", message: "The main checkout folder could not be resolved." };
	}
	if (checkout.originRepo !== pr.baseRepository) {
		const origin = checkout.originRepo === undefined ? "unreadable" : checkout.originRepo;
		return { code: "origin-repo-mismatch", message: `origin resolves to ${origin}, the pull request is against ${pr.baseRepository}.` };
	}
	for (const line of checkout.localConfig) {
		const key = configKey(line);
		if (isUnsafeConfigKey(key)) {
			return { code: "unsafe-git-config", message: `The local git configuration holds the key ${key}, which can run a program or rewrite a remote.` };
		}
	}
	if (pr.state !== "OPEN" && pr.state !== "MERGED") {
		return { code: "pr-state", message: `The pull request state is ${pr.state}; only OPEN or MERGED can be landed.` };
	}
	if (pr.baseRefName !== pr.defaultBranch) {
		return { code: "base-branch-mismatch", message: `The base branch is ${pr.baseRefName}, not the default branch ${pr.defaultBranch}.` };
	}
	// The merge-gating facts are required only while the merge is still pending;
	// a MERGED pull request resumes whatever GitHub reports for them.
	if (pr.state === "OPEN") {
		if (pr.mergeable !== "MERGEABLE") {
			return { code: "not-mergeable", message: `GitHub reports mergeable ${pr.mergeable}, not MERGEABLE.` };
		}
		if (pr.checks === "fail") {
			return { code: "checks-failing", message: "The pull request checks are failing." };
		}
		if (checkout.squashAllowed === undefined) {
			return { code: "squash-unknown", message: "The repository's squash-merge setting could not be read." };
		}
		if (!checkout.squashAllowed) {
			return { code: "squash-not-allowed", message: "The repository does not allow squash merges." };
		}
	}
	if (pr.headRefName === pr.defaultBranch || matchesProtected(pr.headRefName, checkout.protectedBranches)) {
		return { code: "protected-branch", message: `The head branch ${pr.headRefName} is the default branch or a protected branch.` };
	}
	if (!validBranchName(pr.headRefName)) {
		return { code: "branch-name", message: `The head branch name ${pr.headRefName} is not a safe branch name.` };
	}
	return undefined;
}

// --- AC6a: host code ----------------------------------------------------------

const HOST_CODE_PREFIXES = ["scripts/", ".pi/extensions/", ".pi/security/", ".pi/bin/"];
const HOST_CODE_EXACT = ["package.json", "package-lock.json"];

export function hostCodeFiles(pr: PrFacts, config: LandConfig | undefined): string[] {
	const extra = config?.hostCode ?? [];
	// A config entry names a path: it matches a PR file when it equals the file or
	// is a folder prefix at a path boundary, so "doc" never matches "docs/x".
	const entryMatches = (entry: string, file: string): boolean => {
		const norm = entry.replace(/\/+$/, "");
		return file === norm || file.startsWith(`${norm}/`);
	};
	return pr.files.filter((file) =>
		HOST_CODE_EXACT.includes(file) ||
		HOST_CODE_PREFIXES.some((p) => file.startsWith(p)) ||
		extra.some((p) => entryMatches(p, file)),
	);
}

// A PR file under the watched folder maps to its sync path: <watch>/x -> x.
function mapWatchPath(file: string, watch: string): string | undefined {
	const prefix = `${watch}/`;
	return file.startsWith(prefix) ? file.slice(prefix.length) : undefined;
}

function mappedPrFiles(pr: PrFacts, watch: string): Set<string> {
	return new Set(pr.files.map((f) => mapWatchPath(f, watch)).filter((f): f is string => f !== undefined));
}

// --- AC4, AC5, AC15: the plan --------------------------------------------------

export function buildPlan(pr: PrFacts, checkout: CheckoutFacts, config: LandConfig | undefined, sync: SyncLists | undefined): PlanResult {
	if (checkout.changelog === undefined) {
		return { ok: false, stop: { code: "changelog-unreadable", message: "The changelog at the pull request head could not be read." } };
	}
	if (checkout.changelog.exists && !checkout.changelog.hasLine) {
		return {
			ok: false,
			stop: { code: "changelog-missing-line", message: `The changelog has no line for #${pr.number}. Add it with: npm run changelog:line -- ${pr.number} "<title>. <what changed>"` },
		};
	}
	if (checkout.currentBranch !== pr.defaultBranch) {
		return { ok: false, stop: { code: "head-not-default", message: `The main checkout is on ${checkout.currentBranch}, not on ${pr.defaultBranch}.` } };
	}
	if (!checkout.headIsAncestorOfOriginDefault) {
		return { ok: false, stop: { code: "head-behind-origin", message: `The main checkout HEAD is not an ancestor of origin/${pr.defaultBranch}; it holds local commits.` } };
	}
	const dirty = pr.files.filter((f) => checkout.dirtyFiles.includes(f));
	if (dirty.length > 0) {
		return { ok: false, stop: { code: "dirty-pr-file", message: `The fast-forward would overwrite uncommitted changes in: ${dirty.join(", ")}.` } };
	}

	const hostCode = hostCodeFiles(pr, config);
	const watch = config?.sync.watch ?? ".pi";
	const steps: LandStep[] = [];
	if (pr.isDraft) steps.push({ kind: "ready", status: "pending" });
	// A step counts as done when it has nothing left to do, and done steps are
	// left out: a resumed run shows only the remaining steps.
	if (pr.state !== "MERGED") steps.push({ kind: "merge", status: "pending" });
	// The fast-forward is needed whenever a merge will run (the merge advances the
	// default branch) or the local default branch is already behind origin.
	if (pr.state !== "MERGED" || checkout.head !== checkout.originDefaultTip) steps.push({ kind: "fast-forward", status: "pending" });
	if (config?.sync && hostCode.length === 0 && sync && syncListsNotEmpty(sync)) {
		steps.push({ kind: "sync", status: "pending" });
	}
	if (config?.after && hostCode.length === 0) {
		for (const command of config.after) steps.push({ kind: "after", status: "pending", command });
	}

	const foreign = sync
		? [...sync.updated, ...sync.deleted, ...sync.directoriesRemoved].filter((item) => !mappedPrFiles(pr, watch).has(item))
		: [];
	const deletes = sync ? dialogDeletes(sync, pr, watch) : [];

	return {
		ok: true,
		plan: {
			pr,
			repo: pr.baseRepository,
			mainCheckout: checkout.mainCheckout ?? "",
			steps,
			sync,
			deletes,
			foreign,
			hostCodeFiles: hostCode,
			cleanup: cleanupItems(pr, checkout),
			commands: configCommands(config),
			pendingCommits: pr.state === "MERGED" ? checkout.pendingCommits : [],
			notes: hostCode.length > 0 ? ["host code changed: the sync is not part of this approval"] : [],
		},
	};
}

function syncListsNotEmpty(sync: SyncLists): boolean {
	return sync.updated.length > 0 || sync.deleted.length > 0 || sync.directoriesRemoved.length > 0;
}

function configCommands(config: LandConfig | undefined): string[] {
	if (!config) return [];
	return [config.sync.dryRun, config.sync.run, config.sync.runWithDeletes, ...(config.after ?? [])];
}

// --- AC10, AC9, AC9a, AC11a ----------------------------------------------------

// What changed between the shown plan and now; empty when nothing did. Each
// entry names both facts when two values are compared.
export function drift(shown: LandPlan, now: LandPlan): string[] {
	const out: string[] = [];
	if (shown.pr.headRefOid !== now.pr.headRefOid) {
		out.push(`head commit changed: ${shown.pr.headRefOid} -> ${now.pr.headRefOid}`);
	}
	if (shown.pr.state !== now.pr.state) {
		out.push(`state changed: ${shown.pr.state} -> ${now.pr.state}`);
	}
	if (shown.pr.isDraft !== now.pr.isDraft) {
		out.push(`draft changed: ${shown.pr.isDraft} -> ${now.pr.isDraft}`);
	}
	for (const list of ["updated", "deleted", "directoriesRemoved"] as const) {
		const a = shown.sync?.[list] ?? [];
		const b = now.sync?.[list] ?? [];
		for (const item of b) if (!a.includes(item)) out.push(`sync ${list} gained: ${item}`);
		for (const item of a) if (!b.includes(item)) out.push(`sync ${list} lost: ${item}`);
	}
	return out;
}

// The merge is always the pinned squash merge: never --admin, --auto, --merge,
// --rebase or --delete-branch.
export function mergeArgs(pr: PrFacts, repo: string): string[] {
	return ["pr", "merge", String(pr.number), "-R", repo, "--squash", "--match-head-commit", pr.headRefOid];
}

export function readyArgs(pr: PrFacts, repo: string): string[] {
	return ["pr", "ready", String(pr.number), "-R", repo];
}

// AC11a: after the merge, origin/<default> must have gained exactly the one
// squash commit. A resumed run passes HEAD..origin/<default> instead.
export function advanceProblem(p0: string, tip: string, isAncestor: boolean, pendingCommits: string[], resumed = false): Stop | undefined {
	if (!isAncestor) {
		return { code: "default-branch-advanced", message: `${p0} is not an ancestor of ${tip}; the default branch was rewritten.` };
	}
	// A fresh merge must have gained exactly the one squash commit. A resumed run
	// already showed the commits HEAD..origin/<default>, so any number of them is
	// expected, but not none.
	if (resumed) {
		if (pendingCommits.length < 1) {
			return { code: "default-branch-advanced", message: `The resumed run lists no commits between ${p0} and ${tip}.` };
		}
		return undefined;
	}
	if (pendingCommits.length === 0) {
		return { code: "default-branch-advanced", message: `The default branch gained no commit after the merge.` };
	}
	if (pendingCommits.length > 1) {
		return { code: "default-branch-advanced", message: `The default branch gained more than the one merge commit: ${pendingCommits.join(", ")}.` };
	}
	return undefined;
}

// --- AC12, AC13: the sync lists ------------------------------------------------

// The dialog's delete list is what the sync will delete: the shown deletes,
// the removed folders, and the PR-deleted files under the watched folder, so
// the human sees every delete the sync will make.
export function dialogDeletes(shown: SyncLists, pr: PrFacts, watch: string): string[] {
	const prDeletes = pr.deletedFiles.map((f) => mapWatchPath(f, watch)).filter((f): f is string => f !== undefined);
	return [...shown.deleted, ...shown.directoriesRemoved, ...prDeletes];
}

// The delete form of the sync command is used only when the dialog's delete
// list is non-empty; otherwise the plain form.
export function syncForm(dialogDeletes: string[]): "run" | "runWithDeletes" {
	return dialogDeletes.length > 0 ? "runWithDeletes" : "run";
}

// AC13: right before the sync the caller dry-runs again. Every item of the new
// lists must be in the shown lists or be a PR file; a removed folder counts as
// a PR file when a PR-deleted file under the watched folder lies inside it.
export function secondDryRunProblem(d2: SyncLists, shown: SyncLists, pr: PrFacts, watch: string): Stop | undefined {
	const prFiles = mappedPrFiles(pr, watch);
	const prDeletes = pr.deletedFiles.map((f) => mapWatchPath(f, watch)).filter((f): f is string => f !== undefined);
	for (const item of d2.updated) {
		if (!shown.updated.includes(item) && !prFiles.has(item)) {
			return { code: "sync-drift", message: `The sync dry run lists ${item}, which was neither shown nor a file of the pull request.` };
		}
	}
	for (const item of d2.deleted) {
		if (!shown.deleted.includes(item) && !prDeletes.includes(item)) {
			return { code: "sync-drift", message: `The sync dry run lists the delete of ${item}, which was neither shown nor a deleted file of the pull request.` };
		}
	}
	for (const dir of d2.directoriesRemoved) {
		const holdsPrDelete = prDeletes.some((f) => f.startsWith(`${dir}/`));
		if (!shown.directoriesRemoved.includes(dir) && !holdsPrDelete) {
			return { code: "sync-drift", message: `The sync dry run removes the folder ${dir}, which was neither shown nor holds a deleted file of the pull request.` };
		}
	}
	return undefined;
}

// AC12: the real run's three lists must equal the second dry run's lists,
// order ignored; a difference stops the tool after the sync.
export function syncMatchProblem(real: SyncLists, expected: SyncLists): Stop | undefined {
	for (const list of ["updated", "deleted", "directoriesRemoved"] as const) {
		const a = real[list];
		const b = expected[list];
		for (const item of a) if (!b.includes(item)) return { code: "sync-mismatch", message: `The real sync lists ${item} in ${list}, the shown run does not.` };
		for (const item of b) if (!a.includes(item)) return { code: "sync-mismatch", message: `The real sync misses ${item} in ${list}, the shown run lists it.` };
	}
	return undefined;
}

// --- AC14: cleanup --------------------------------------------------------------

// Cleanup removes the worktree only when it is registered, under .worktrees,
// clean and not the session folder; deletes a branch only when its tip equals
// the shown head commit. Any condition false: the item is skipped with a
// reason, never forced. A fork PR deletes no branch, local or remote.
export function cleanupItems(pr: PrFacts, checkout: CheckoutFacts): CleanupItem[] {
	const items: CleanupItem[] = [];
	const fork = pr.headRepository !== pr.baseRepository;

	const worktree = checkout.worktrees.find((w) => w.branch === pr.headRefName);
	if (worktree === undefined) {
		items.push({ kind: "worktree", target: pr.headRefName, action: "skipped", reason: "not-registered" });
	} else if (!worktree.path.includes("/.worktrees/")) {
		items.push({ kind: "worktree", target: worktree.path, action: "skipped", reason: "outside-worktrees" });
	} else if (!worktree.clean) {
		items.push({ kind: "worktree", target: worktree.path, action: "skipped", reason: "not-clean" });
	} else if (worktree.path === checkout.sessionFolder || checkout.sessionFolder.startsWith(`${worktree.path}/`)) {
		// The session runs in the worktree or anywhere inside it: removing it would
		// pull the floor out from under the session.
		items.push({ kind: "worktree", target: worktree.path, action: "skipped", reason: "session-folder" });
	} else {
		items.push({ kind: "worktree", target: worktree.path, action: "remove" });
	}

	const ref = `refs/heads/${pr.headRefName}`;
	for (const [kind, tip] of [
		["local-branch", checkout.localTip],
		["remote-branch", checkout.remoteTip],
	] as const) {
		if (fork) {
			items.push({ kind, target: ref, action: "skipped", reason: "fork" });
		} else if (tip === "absent") {
			items.push({ kind, target: ref, action: "done" });
		} else if (tip === undefined) {
			items.push({ kind, target: ref, action: "skipped", reason: "tip-unreadable" });
		} else if (tip !== pr.headRefOid) {
			items.push({ kind, target: ref, action: "skipped", reason: "tip-mismatch" });
		} else {
			items.push({ kind, target: ref, action: "delete" });
		}
	}
	return items;
}

// --- AC18: the human-owned config file ------------------------------------------

export type ParseConfigResult =
	| { ok: true; config: LandConfig | undefined }
	| { ok: false; code: "config-invalid"; message: string };

// Strict: an unknown key or a wrong type anywhere refuses the whole file, and
// the refusal names the file path it was given. A repository file can never add
// commands: only this human-owned file does.
// A config key that is exactly "~" or starts with "~/" is expanded with the home
// directory before the lookup; a "~user" key is left alone. The module stays pure:
// the caller passes the home directory.
function expandTildeKey(key: string, home: string | undefined): string {
	if (home && (key === "~" || key.startsWith("~/"))) return home + key.slice(1);
	return key;
}

export function parseConfig(text: string, filePath: string, mainCheckout: string, home?: string): ParseConfigResult {
	const invalid = (what: string): ParseConfigResult => ({ ok: false, code: "config-invalid", message: `${filePath}: ${what}.` });
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return invalid("invalid JSON");
	}
	if (!isRecord(parsed) || Object.keys(parsed).some((k) => k !== "repos")) return invalid("the top level holds only the repos key");
	const repos = (parsed as { repos: unknown }).repos;
	if (!isRecord(repos)) return invalid("repos must be an object");
	for (const [key, entry] of Object.entries(repos)) {
		if (!isRecord(entry) || Object.keys(entry).some((k) => k !== "sync" && k !== "after" && k !== "hostCode")) {
			return invalid(`the entry ${key} holds only the keys sync, after and hostCode`);
		}
		const sync = (entry as { sync?: unknown }).sync;
		if (!isRecord(sync) || Object.keys(sync).some((k) => k !== "dryRun" && k !== "run" && k !== "runWithDeletes" && k !== "watch")) {
			return invalid(`the sync block of ${key} holds exactly dryRun, run, runWithDeletes and watch`);
		}
		for (const field of ["dryRun", "run", "runWithDeletes", "watch"]) {
			const value = (sync as Record<string, unknown>)[field];
			if (typeof value !== "string" || value.length === 0) return invalid(`the sync field ${field} of ${key} must be a non-empty string`);
		}
		for (const field of ["after", "hostCode"] as const) {
			const value = (entry as Record<string, unknown>)[field];
			if (value === undefined) continue;
			if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.length === 0)) {
				return invalid(`the ${field} list of ${key} must be a list of non-empty strings`);
			}
		}
	}
	let entry: unknown;
	for (const [key, value] of Object.entries(repos)) {
		if (expandTildeKey(key, home) === mainCheckout) {
			entry = value;
			break;
		}
	}
	return { ok: true, config: entry === undefined ? undefined : (entry as LandConfig) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// --- AC6, AC6a, AC6b, K7: the dialog -------------------------------------------

// Multi-line, blocks separated by a blank line, one item per line: the shape of
// the existing dialogs. Every string that comes from the pull request is shown
// stripped of control characters; the configured commands come from the
// human's own file and stay verbatim.
export function dialogMessage(plan: LandPlan): string {
	const blocks: string[] = [];

	// The first block leads with the main checkout folder, then the unusual facts,
	// in this order: host-code files, deletes, foreign sync files, protected-config
	// changes.
	const first: string[] = [`main checkout: ${stripControl(plan.mainCheckout)}`];
	if (plan.hostCodeFiles.length > 0) {
		first.push("host code:");
		for (const file of plan.hostCodeFiles) first.push(`  ${stripControl(file)}`);
		first.push("sync: not part of this approval");
	}
	if (plan.deletes.length > 0) {
		first.push("deletes:");
		for (const item of plan.deletes) first.push(`  ${stripControl(item)}`);
	}
	if (plan.foreign.length > 0) {
		first.push("foreign files:");
		for (const item of plan.foreign) first.push(`  ${stripControl(item)}`);
	}
	if (plan.sync && plan.sync.protectedChanges.length > 0) {
		first.push("protected-config changes:");
		for (const item of plan.sync.protectedChanges) first.push(`  ${stripControl(item)}`);
	}
	// The human sees that checks still run before approving.
	first.push(`checks: ${plan.pr.checks}`);
	if (plan.pendingCommits.length > 0) {
		first.push("pending commits:");
		for (const sha of plan.pendingCommits) first.push(`  ${stripControl(sha)}`);
	}
	if (first.length > 0) blocks.push(first.join("\n"));

	const pr = plan.pr;
	// The second block lists at most DIALOG_FILE_CAP file names; the count line above
	// it always holds the true number and host-code files are all named in the first
	// block, so a hundreds-file PR stays readable.
	const shownFiles = pr.files.slice(0, DIALOG_FILE_CAP).map((f) => `  ${stripControl(f)}`);
	if (pr.files.length > DIALOG_FILE_CAP) shownFiles.push(`  \u2026 and ${pr.files.length - DIALOG_FILE_CAP} more`);
	blocks.push(
		[
			`#${pr.number} \u2014 ${sanitizeTitle(pr.title)}`,
			`repository: ${stripControl(plan.repo)}`,
			`head commit: ${stripControl(pr.headRefOid)}`,
			`branch: ${stripControl(pr.headRefName)}`,
			`url: ${stripControl(pr.url)}`,
			`files: ${pr.files.length}`,
			...shownFiles,
		].join("\n"),
	);

	if (plan.steps.length > 0) {
		const lines = plan.steps.map((step, i) => {
			const name = step.command ?? step.target ?? "";
			return `  ${i + 1}. ${step.kind}${name ? `: ${stripControl(name)}` : ""}`;
		});
		blocks.push(["steps:", ...lines].join("\n"));
	}

	if (plan.sync) {
		const syncLines = ["sync updates:", ...plan.sync.updated.map((f) => `  ${stripControl(f)}`), "sync deletes:", ...plan.sync.deleted.map((f) => `  ${stripControl(f)}`)];
		blocks.push(syncLines.join("\n"));
	}

	if (plan.commands.length > 0) {
		blocks.push(["commands:", ...plan.commands.map((c) => `  ${c}`)].join("\n"));
	}

	if (plan.cleanup.length > 0) {
		const cleanupLines = plan.cleanup.map((item) => `  ${item.kind} ${stripControl(item.target)}: ${item.action}${item.reason ? ` (${item.reason})` : ""}`);
		blocks.push(["cleanup:", ...cleanupLines].join("\n"));
	}

	return blocks.join("\n\n");
}

// --- AC16, AC6c: the report ----------------------------------------------------

export interface StepOutcome {
	exitCode: number | null;
	timedOut: boolean;
}

export interface StepReportEntry {
	kind: string;
	command?: string;
	target?: string;
	status: "done" | "failed" | "not run";
}

// After a failed or timed-out step no later step is done.
export function stepReport(steps: LandStep[], outcomes: Array<StepOutcome | null>): StepReportEntry[] {
	const report: StepReportEntry[] = [];
	let stopped = false;
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		const outcome = outcomes[i] ?? null;
		let status: StepReportEntry["status"];
		if (stopped || outcome === null) {
			status = "not run";
		} else if (outcome.exitCode === 0 && !outcome.timedOut) {
			status = "done";
		} else {
			status = "failed";
			stopped = true;
		}
		report.push({ kind: step.kind, command: step.command, target: step.target, status });
	}
	return report;
}

// For a host-code PR the sync and the after commands are left to the human:
// the result marks them not run because host code changed and prints the
// configured commands.
export function resultMessage(plan: LandPlan, report: StepReportEntry[]): string {
	const lines: string[] = [];
	for (const entry of report) {
		const name = entry.command ?? entry.target ?? "";
		lines.push(`${entry.kind}: ${entry.status}${name ? ` (${name})` : ""}`);
	}
	if (plan.hostCodeFiles.length > 0) {
		lines.push("sync: not run (host code changed)");
		lines.push("after: not run (host code changed)");
		for (const command of plan.commands) lines.push(`  ${command}`);
	}
	return lines.join("\n");
}