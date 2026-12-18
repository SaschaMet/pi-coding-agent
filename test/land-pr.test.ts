import { describe, expect, it } from "vitest";
import {
	advanceProblem,
	buildPlan,
	cleanupItems,
	dialogDeletes,
	dialogMessage,
	drift,
	hostCodeFiles,
	mergeArgs,
	parseConfig,
	readyArgs,
	refusal,
	repoFromOriginUrl,
	resultMessage,
	sanitizeTitle,
	stepReport,
	syncForm,
	syncMatchProblem,
	secondDryRunProblem,
	DIALOG_FILE_CAP,
	TITLE_MAX_CHARS,
	type CheckoutFacts,
	type LandConfig,
	type LandPlan,
	type PrFacts,
	type SyncLists,
} from "../.pi/extensions/lib/land-pr.ts";

// Tests for the pure land_pr logic (spec land_pr, Step 3). Every fact is
// synthetic; no process, no file system, no network. Each case changes one
// fact and asserts the refusal/stop code and the fixture token named in it,
// never the message's wording.

const HEAD_SHA = "1111111111111111111111111111111111111111";
const OTHER_SHA = "3333333333333333333333333333333333333333";
const TIP_SHA = "2222222222222222222222222222222222222222";

function pr(over: Partial<PrFacts> = {}): PrFacts {
	return {
		number: 42,
		title: "Add widget sync",
		url: "https://github.com/acme/thing/pull/42",
		state: "OPEN",
		isDraft: false,
		mergeable: "MERGEABLE",
		checks: "pass",
		headRefOid: HEAD_SHA,
		headRefName: "handsoff/widget",
		headRepository: "acme/thing",
		baseRepository: "acme/thing",
		baseRefName: "main",
		defaultBranch: "main",
		files: [".pi/extensions/widget.ts", "README.md"],
		deletedFiles: [],
		...over,
	};
}

function checkout(over: Partial<CheckoutFacts> = {}): CheckoutFacts {
	return {
		mainCheckout: "/repo/main",
		originRepo: "acme/thing",
		localConfig: ["user.name=Test", "remote.origin.url=https://github.com/acme/thing.git"],
		squashAllowed: true,
		protectedBranches: [],
		currentBranch: "main",
		headIsAncestorOfOriginDefault: true,
		dirtyFiles: [],
		changelog: { exists: true, hasLine: true },
		head: TIP_SHA,
		originDefaultTip: TIP_SHA,
		worktrees: [],
		sessionFolder: "/repo/main",
		localTip: "absent",
		remoteTip: "absent",
		pendingCommits: [],
		...over,
	};
}

function lists(over: Partial<SyncLists> = {}): SyncLists {
	return { updated: [], deleted: [], directoriesRemoved: [], protectedChanges: [], ...over };
}

function cfg(over: Partial<LandConfig> = {}): LandConfig {
	return {
		sync: { dryRun: "sync-cmd dry", run: "sync-cmd run", runWithDeletes: "sync-cmd del", watch: ".pi" },
		...over,
	};
}

// --- AC2a: origin URL versus the PR's base repository -----------------------

describe("repoFromOriginUrl (AC2a)", () => {
	it("resolves the three supported URL shapes to owner/repo", () => {
		expect(repoFromOriginUrl("https://github.com/acme/thing")).toBe("acme/thing");
		expect(repoFromOriginUrl("https://github.com/acme/thing.git")).toBe("acme/thing");
		expect(repoFromOriginUrl("git@github.com:acme/thing.git")).toBe("acme/thing");
	});

	it("returns undefined for another host or a missing path", () => {
		expect(repoFromOriginUrl("https://gitlab.com/acme/thing")).toBeUndefined();
		expect(repoFromOriginUrl("https://github.com/acme")).toBeUndefined();
		expect(repoFromOriginUrl("git@github.com:acme")).toBeUndefined();
	});
});

describe("refusal: origin repository (AC2a)", () => {
	it("passes when origin resolves to the PR's base repository", () => {
		expect(refusal(pr(), checkout())).toBeUndefined();
	});

	it("refuses and names both repositories when they differ", () => {
		const stop = refusal(pr(), checkout({ originRepo: "other/repo" }));
		expect(stop?.code).toBe("origin-repo-mismatch");
		expect(stop?.message).toContain("other/repo");
		expect(stop?.message).toContain("acme/thing");
	});

	it("refuses and names both when the origin URL is unparseable", () => {
		const stop = refusal(pr(), checkout({ originRepo: undefined }));
		expect(stop?.code).toBe("origin-repo-mismatch");
		expect(stop?.message).toContain("acme/thing");
	});
});

// --- AC2b: local git configuration keys -------------------------------------

describe("refusal: unsafe git config keys (AC2b)", () => {
	const badKeys = [
		"alias.st=status",
		"core.sshcommand=run",
		"core.askpass=ask",
		"core.gitproxy=proxy",
		"credential.helper=store",
		"filter.lfs.smudge=cat",
		"diff.external=diff",
		"protocol.ext.allow=always",
		"url.https://github.com/.insteadof=git@github.com:",
		"url.https://github.com/.pushinsteadof=x",
		"remote.origin.pushinsteadof=x",
	];
	for (const line of badKeys) {
		it(`refuses the key ${line.split("=")[0]} and names it`, () => {
			const key = line.split("=")[0];
			const stop = refusal(pr(), checkout({ localConfig: [...checkout().localConfig, line] }));
			expect(stop?.code).toBe("unsafe-git-config");
			expect(stop?.message.toLowerCase()).toContain(key.toLowerCase());
		});
	}

	it("refuses a key written with different case", () => {
		const stop = refusal(pr(), checkout({ localConfig: ["Core.SshCommand=run"] }));
		expect(stop?.code).toBe("unsafe-git-config");
		expect(stop?.message.toLowerCase()).toContain("core.sshcommand");
	});

	it("passes the allowed keys", () => {
		const ok = refusal(pr(), checkout({ localConfig: ["user.name=Test", "remote.origin.url=x", "core.hookspath=/dev/null"] }));
		expect(ok).toBeUndefined();
	});
});

// --- AC2c: the main checkout -------------------------------------------------

describe("refusal: main checkout (AC2c)", () => {
	it("refuses when the main checkout cannot be resolved", () => {
		const stop = refusal(pr(), checkout({ mainCheckout: undefined }));
		expect(stop?.code).toBe("main-checkout-unresolved");
	});

	it("the plan carries the main checkout folder the dialog names", () => {
		const res = buildPlan(pr(), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.plan.mainCheckout).toBe("/repo/main");
	});
});

// --- AC3: the merge-gating facts ---------------------------------------------

describe("refusal: merge gating (AC3)", () => {
	it("refuses a state that is neither OPEN nor MERGED", () => {
		const stop = refusal(pr({ state: "CLOSE" }), checkout());
		expect(stop?.code).toBe("pr-state");
		expect(stop?.message).toContain("CLOSE");
	});

	it("refuses a base branch that differs from the default branch", () => {
		const stop = refusal(pr({ baseRefName: "release" }), checkout());
		expect(stop?.code).toBe("base-branch-mismatch");
		expect(stop?.message).toContain("release");
		expect(stop?.message).toContain("main");
	});

	it("refuses mergeable that is not MERGEABLE while the PR is open", () => {
		const stop = refusal(pr({ mergeable: "CONFLICTING" }), checkout());
		expect(stop?.code).toBe("not-mergeable");
		expect(stop?.message).toContain("CONFLICTING");
	});

	it("refuses failing checks while the PR is open", () => {
		const stop = refusal(pr({ checks: "fail" }), checkout());
		expect(stop?.code).toBe("checks-failing");
	});

	it("refuses a repository that does not allow squash merges while open", () => {
		const stop = refusal(pr(), checkout({ squashAllowed: false }));
		expect(stop?.code).toBe("squash-not-allowed");
	});

	it("refuses an unreadable squash-allowed fact while open", () => {
		const stop = refusal(pr(), checkout({ squashAllowed: undefined }));
		expect(stop?.code).toBe("squash-unknown");
	});

	it("refuses a head branch that is the default branch", () => {
		const stop = refusal(pr({ headRefName: "main" }), checkout());
		expect(stop?.code).toBe("protected-branch");
	});

	it("refuses a head branch matching a protected pattern (* matches any run)", () => {
		const stop = refusal(pr({ headRefName: "release/1.0" }), checkout({ protectedBranches: ["release/*"] }));
		expect(stop?.code).toBe("protected-branch");
		expect(stop?.message).toContain("release/1.0");
	});

	it("passes a head branch that does not match a protected pattern", () => {
		expect(refusal(pr({ headRefName: "feature/x" }), checkout({ protectedBranches: ["release/*"] }))).toBeUndefined();
	});

	const badNames = ["-upload-pack=x", "feature..x", "feature/.hidden", "feature x", ""];
	for (const name of badNames) {
		it(`refuses the branch name "${name}"`, () => {
			const stop = refusal(pr({ headRefName: name }), checkout());
			expect(stop?.code).toBe("branch-name");
		});
	}

	it("passes a clean branch name", () => {
		expect(refusal(pr({ headRefName: "handsoff/widget-2" }), checkout())).toBeUndefined();
	});

	it("resumes a MERGED PR whatever GitHub reports for mergeable and checks (K1)", () => {
		const ok = refusal(pr({ state: "MERGED", mergeable: "UNKNOWN", checks: "fail" }), checkout({ squashAllowed: false }));
		expect(ok).toBeUndefined();
	});
});

// --- AC4 and AC5: stops before the dialog ------------------------------------

describe("buildPlan stops: changelog (AC4)", () => {
	it("passes when the repository has no CHANGELOG.md", () => {
		expect(buildPlan(pr(), checkout({ changelog: { exists: false } }), undefined, undefined).ok).toBe(true);
	});

	it("passes when the changelog holds the PR's line", () => {
		expect(buildPlan(pr(), checkout({ changelog: { exists: true, hasLine: true } }), undefined, undefined).ok).toBe(true);
	});

	it("stops and names the changelog:line command and the PR number when the line is missing", () => {
		const res = buildPlan(pr(), checkout({ changelog: { exists: true, hasLine: false } }), undefined, undefined);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.stop.code).toBe("changelog-missing-line");
			expect(res.stop.message).toContain("changelog:line");
			expect(res.stop.message).toContain("42");
		}
	});

	it("stops and names the unreadable changelog", () => {
		const res = buildPlan(pr(), checkout({ changelog: undefined }), undefined, undefined);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.stop.code).toBe("changelog-unreadable");
	});
});

describe("buildPlan stops: checkout state (AC5)", () => {
	it("stops when the main HEAD is not on the default branch", () => {
		const res = buildPlan(pr(), checkout({ currentBranch: "feature" }), undefined, undefined);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.stop.code).toBe("head-not-default");
	});

	it("stops when HEAD is not an ancestor of origin/main (local commits)", () => {
		const res = buildPlan(pr(), checkout({ headIsAncestorOfOriginDefault: false }), undefined, undefined);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.stop.code).toBe("head-behind-origin");
	});

	it("stops when a dirty file is among the PR's files", () => {
		const res = buildPlan(pr(), checkout({ dirtyFiles: ["README.md"] }), undefined, undefined);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.stop.code).toBe("dirty-pr-file");
			expect(res.stop.message).toContain("README.md");
		}
	});

	it("passes when the dirty file is not a PR file", () => {
		expect(buildPlan(pr(), checkout({ dirtyFiles: ["docs/other.md"] }), undefined, undefined).ok).toBe(true);
	});
});

// --- AC6 / AC6a / AC6b / AC6c: the dialog and the result ---------------------

describe("dialogMessage (AC6)", () => {
	function shownPlan(): LandPlan {
		const res = buildPlan(
			pr({ isDraft: true, title: "Add widget support", files: ["docs/widget.md", "README.md"] }),
			checkout({
				head: OTHER_SHA,
				localTip: HEAD_SHA,
				remoteTip: HEAD_SHA,
				worktrees: [{ path: "/repo/main/.worktrees/widget", branch: "handsoff/widget", clean: true }],
			}),
			cfg({ after: ["after-cmd check"] }),
			lists({ updated: ["extensions/widget.ts"], deleted: ["extensions/old.ts"] }),
		);
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error("plan build failed");
		return res.plan;
	}

	it("holds the PR number, title, full head commit, repository and main checkout folder", () => {
		const msg = dialogMessage(shownPlan());
		expect(msg).toContain("42");
		expect(msg).toContain("Add widget support");
		expect(msg).toContain(HEAD_SHA);
		expect(msg).toContain("acme/thing");
		expect(msg).toContain("/repo/main");
	});

	it("holds every step in order: ready, merge, fast-forward, sync, after, cleanup", () => {
		const msg = dialogMessage(shownPlan());
		const order = ["ready", "merge", "fast-forward", "sync", "after", "cleanup"];
		const indexes = order.map((kind) => msg.indexOf(kind));
		for (const i of indexes) expect(i).toBeGreaterThanOrEqual(0);
		for (let i = 1; i < indexes.length; i++) expect(indexes[i]).toBeGreaterThan(indexes[i - 1]);
	});

	it("holds the PR file count, each host-code file name, the sync lists and each configured command verbatim", () => {
		const msg = dialogMessage(shownPlan());
		expect(msg).toContain("files: 2");
		expect(msg).toContain("extensions/widget.ts");
		expect(msg).toContain("extensions/old.ts");
		expect(msg).toContain("sync-cmd dry");
		expect(msg).toContain("sync-cmd run");
		expect(msg).toContain("sync-cmd del");
		expect(msg).toContain("after-cmd check");
	});

	it("holds each cleanup item", () => {
		const msg = dialogMessage(shownPlan());
		expect(msg).toContain("/repo/main/.worktrees/widget");
		expect(msg).toContain("refs/heads/handsoff/widget");
	});
});

describe("host code in the dialog (AC6a)", () => {
	const hostCodePaths = ["package.json", "package-lock.json", "scripts/a.ts", ".pi/extensions/x.ts", ".pi/security/x.ts", ".pi/bin/x"];
	for (const file of hostCodePaths) {
		it(`detects ${file} as host code`, () => {
			expect(hostCodeFiles(pr({ files: [file] }), undefined)).toContain(file);
		});
	}

	it("detects a path named by the config's hostCode list", () => {
		expect(hostCodeFiles(pr({ files: ["custom/x.ts"] }), cfg({ hostCode: ["custom/"] }))).toContain("custom/x.ts");
	});

	it("leaves an ordinary file out of the host-code list", () => {
		expect(hostCodeFiles(pr({ files: ["docs/x.md"] }), undefined)).toEqual([]);
	});

	it("a host-code PR keeps merge, fast-forward and cleanup but drops sync and after", () => {
		const res = buildPlan(
			pr({ files: [".pi/extensions/widget.ts"] }),
			checkout({ head: OTHER_SHA }),
			cfg({ after: ["after-cmd check"] }),
			lists(),
		);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const kinds = res.plan.steps.map((s) => s.kind);
		expect(kinds).toContain("merge");
		expect(kinds).toContain("fast-forward");
		expect(kinds).not.toContain("sync");
		expect(kinds).not.toContain("after");
		expect(res.plan.cleanup.length).toBeGreaterThan(0);
	});

	it("the first block names the host-code files and says the sync is not part of this approval", () => {
		const res = buildPlan(
			pr({ files: [".pi/extensions/widget.ts", ".pi/extensions/old.ts"], deletedFiles: [".pi/extensions/old.ts"] }),
			checkout(),
			cfg(),
			lists({ updated: ["extensions/foreign.ts"], deleted: ["extensions/gone.ts"], protectedChanges: ["extensions/prot.ts"] }),
		);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const msg = dialogMessage(res.plan);
		expect(msg).toContain("sync: not part of this approval");
		// Unusual facts first, in this order: host-code files, deletes, foreign sync files, protected-config changes.
		const iHost = msg.indexOf(".pi/extensions/widget.ts");
		const iDel = msg.indexOf("extensions/gone.ts");
		const iForeign = msg.indexOf("extensions/foreign.ts");
		const iProt = msg.indexOf("extensions/prot.ts");
		expect(iHost).toBeGreaterThanOrEqual(0);
		expect(iHost).toBeLessThan(iDel);
		expect(iDel).toBeLessThan(iForeign);
		expect(iForeign).toBeLessThan(iProt);
	});
});

describe("dialogMessage title safety (AC6b)", () => {
	it("sanitizeTitle strips control characters and caps the length", () => {
		expect(sanitizeTitle("a\nb")).toBe("ab");
		expect(sanitizeTitle("\u001b[31mred")).toBe("[31mred");
		expect(sanitizeTitle("x".repeat(200)).length).toBe(TITLE_MAX_CHARS);
		expect(TITLE_MAX_CHARS).toBe(120);
	});

	it("the message holds no control character but its own line breaks, and the sanitized title is in it", () => {
		const nasty = `Land\rthis\u001b[31m ${"y".repeat(200)}\u0007`;
		const res = buildPlan(pr({ title: nasty }), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const msg = dialogMessage(res.plan);
		// Every control character except the dialog's own \n is gone; U+007F too.
		expect(msg).not.toMatch(/[\u0000-\u0009\u000B-\u001F\u007F]/);
		expect(msg).toContain(sanitizeTitle(nasty));
		// None of the title's own escape sequences reaches the dialog.
		expect(msg).not.toContain("\u001b");
		expect(msg).not.toContain("\r");
		expect(msg).not.toContain("\u0007");
	});

	it("a PR file path with a control character reaches the dialog stripped", () => {
		const res = buildPlan(pr({ files: ["we\u0000ird\u001b.ts"] }), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const msg = dialogMessage(res.plan);
		expect(msg).toContain("weird.ts");
		expect(msg).not.toContain("\u001b");
		expect(msg).not.toContain("\u0000");
	});

	it("a branch name with an escape sequence reaches the dialog stripped", () => {
		const res = buildPlan(pr({ headRefName: "feature/\u001bx" }), checkout({ localTip: HEAD_SHA }), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const msg = dialogMessage(res.plan);
		expect(msg).toContain("refs/heads/feature/x");
		expect(msg).not.toContain("\u001b");
	});
});

describe("resultMessage for a host-code PR (AC6c)", () => {
	it("marks sync and after as not run because host code changed and prints the configured commands", () => {
		const res = buildPlan(
			pr({ files: [".pi/extensions/widget.ts"] }),
			checkout(),
			cfg({ after: ["after-cmd check"] }),
			lists(),
		);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const report = stepReport(res.plan.steps, res.plan.steps.map(() => ({ exitCode: 0, timedOut: false })));
		const msg = resultMessage(res.plan, report);
		expect(msg).toContain("host code changed");
		expect(msg).toContain("not run");
		expect(msg).toContain("sync-cmd run");
		expect(msg).toContain("after-cmd check");
	});
});

// --- AC7: foreign sync files -------------------------------------------------

describe("foreign sync files (AC7)", () => {
	it("lists a sync file outside the PR's files as foreign, not a PR file under the watched folder", () => {
		const res = buildPlan(
			pr({ files: [".pi/extensions/widget.ts"] }),
			checkout(),
			cfg(),
			lists({ updated: ["extensions/widget.ts", "extensions/foreign.ts"] }),
		);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.plan.foreign).toContain("extensions/foreign.ts");
		expect(res.plan.foreign).not.toContain("extensions/widget.ts");
	});

	it("the dialog shows the foreign list separately", () => {
		const res = buildPlan(
			pr({ files: [".pi/extensions/widget.ts"] }),
			checkout(),
			cfg(),
			lists({ updated: ["extensions/foreign.ts"] }),
		);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const msg = dialogMessage(res.plan);
		expect(msg).toContain("extensions/foreign.ts");
	});
});

// --- AC9 / AC9a: the merge and ready arguments -------------------------------

describe("mergeArgs (AC9)", () => {
	it("is exactly the pinned squash merge and holds none of the forbidden flags", () => {
		const args = mergeArgs(pr(), "acme/thing");
		expect(args).toEqual(["pr", "merge", "42", "-R", "acme/thing", "--squash", "--match-head-commit", HEAD_SHA]);
		for (const bad of ["--admin", "--auto", "--merge", "--rebase", "--delete-branch"]) {
			expect(args).not.toContain(bad);
		}
	});
});

describe("readyArgs (AC9a)", () => {
	it("marks a draft ready with the pinned repository", () => {
		expect(readyArgs(pr({ isDraft: true }), "acme/thing")).toEqual(["pr", "ready", "42", "-R", "acme/thing"]);
	});

	it("a draft plan holds ready as its first step", () => {
		const res = buildPlan(pr({ isDraft: true }), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.plan.steps[0]?.kind).toBe("ready");
	});
});

// --- AC10: drift --------------------------------------------------------------

describe("drift (AC10)", () => {
	function planFor(headRefOid: string): LandPlan {
		const res = buildPlan(pr({ headRefOid }), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error("plan build failed");
		return res.plan;
	}

	it("names both commits when the head commit differs", () => {
		const diff = drift(planFor(HEAD_SHA), planFor(OTHER_SHA));
		expect(diff.length).toBeGreaterThan(0);
		expect(diff.join(" ")).toContain(HEAD_SHA);
		expect(diff.join(" ")).toContain(OTHER_SHA);
	});

	it("is empty for identical plans", () => {
		expect(drift(planFor(HEAD_SHA), planFor(HEAD_SHA))).toEqual([]);
	});
});

// --- AC11a: the default branch advanced ---------------------------------------

describe("advanceProblem (AC11a)", () => {
	it("passes when P0 is an ancestor of T and exactly one commit arrived", () => {
		expect(advanceProblem(HEAD_SHA, TIP_SHA, true, [TIP_SHA])).toBeUndefined();
	});

	it("names the extra commits when more than one arrived", () => {
		const stop = advanceProblem(HEAD_SHA, TIP_SHA, true, [TIP_SHA, OTHER_SHA]);
		expect(stop?.code).toBe("default-branch-advanced");
		expect(stop?.message).toContain(OTHER_SHA);
	});

	it("names it when P0 is not an ancestor of T", () => {
		const stop = advanceProblem(HEAD_SHA, OTHER_SHA, false, []);
		expect(stop?.code).toBe("default-branch-advanced");
		expect(stop?.message).toContain(HEAD_SHA);
		expect(stop?.message).toContain(OTHER_SHA);
	});
});

describe("dialog: checks state and pending commits (K7, AC11a)", () => {
	it("the first block holds one line with the checks state", () => {
		const res = buildPlan(pr({ checks: "pending" }), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const msg = dialogMessage(res.plan);
		expect(msg).toContain("checks: pending");
	});

	it("a resumed run lists the pending commits HEAD..origin/main", () => {
		const res = buildPlan(pr({ state: "MERGED" }), checkout({ pendingCommits: [OTHER_SHA] }), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const msg = dialogMessage(res.plan);
		expect(msg).toContain(OTHER_SHA);
	});
});

// --- AC12 / AC13: the sync lists (K5) -----------------------------------------

describe("dialog delete list (K5, AC12)", () => {
	it("is the shown deletes plus removed folders plus PR-deleted files under the watched folder", () => {
		const shown = lists({ deleted: ["extensions/old.ts"], directoriesRemoved: ["extensions/gone"] });
		const p = pr({ deletedFiles: [".pi/extensions/pr-deleted.ts", "README.md"] });
		const del = dialogDeletes(shown, p, ".pi");
		expect(del).toContain("extensions/old.ts");
		expect(del).toContain("extensions/gone");
		expect(del).toContain("extensions/pr-deleted.ts");
		expect(del).not.toContain("README.md");
	});
});

describe("syncForm (AC12)", () => {
	it("chooses the delete form only when the dialog's delete list is non-empty", () => {
		expect(syncForm(["extensions/old.ts"])).toBe("runWithDeletes");
		expect(syncForm([])).toBe("run");
	});
});

describe("second dry run (AC13)", () => {
	const shown = lists({ updated: ["extensions/a.ts"], deleted: ["extensions/b.ts"], directoriesRemoved: ["extensions/gone"] });
	const p = pr({ files: [".pi/extensions/a.ts"], deletedFiles: [".pi/extensions/gone/y.ts"] });

	it("passes when every item is in the shown lists or is a PR file", () => {
		const d2 = lists({ updated: ["extensions/a.ts"], deleted: ["extensions/b.ts"], directoriesRemoved: ["extensions/gone"] });
		expect(secondDryRunProblem(d2, shown, p, ".pi")).toBeUndefined();
	});

	it("allows a PR file that the shown lists do not hold", () => {
		const d2 = lists({ updated: ["extensions/a.ts", "extensions/new.ts"] });
		const p2 = pr({ files: [".pi/extensions/a.ts", ".pi/extensions/new.ts"] });
		expect(secondDryRunProblem(d2, shown, p2, ".pi")).toBeUndefined();
	});

	it("allows a removed folder that holds a PR-deleted file", () => {
		const d2 = lists({ directoriesRemoved: ["extensions/gone"] });
		expect(secondDryRunProblem(d2, lists(), p, ".pi")).toBeUndefined();
	});

	it("stops on a removed folder without a PR-deleted file inside it", () => {
		const d2 = lists({ directoriesRemoved: ["extensions/strange"] });
		const stop = secondDryRunProblem(d2, lists(), p, ".pi");
		expect(stop?.code).toBe("sync-drift");
		expect(stop?.message).toContain("extensions/strange");
	});

	it("stops on an update or delete that is neither shown nor a PR file", () => {
		const d2 = lists({ updated: ["extensions/unknown.ts"] });
		const stop = secondDryRunProblem(d2, shown, p, ".pi");
		expect(stop?.code).toBe("sync-drift");
		expect(stop?.message).toContain("extensions/unknown.ts");
	});
});

describe("sync match (AC12)", () => {
	const d2 = lists({ updated: ["extensions/a.ts"], deleted: ["extensions/b.ts"], directoriesRemoved: ["extensions/gone"] });

	it("passes when the real lists equal D2's lists, order ignored", () => {
		const real = lists({ updated: ["extensions/a.ts"], deleted: ["extensions/b.ts"], directoriesRemoved: ["extensions/gone"] });
		expect(syncMatchProblem(real, d2)).toBeUndefined();
	});

	it("stops on one extra item and names it", () => {
		const real = lists({ updated: ["extensions/a.ts", "extensions/extra.ts"] });
		const stop = syncMatchProblem(real, d2);
		expect(stop?.code).toBe("sync-mismatch");
		expect(stop?.message).toContain("extensions/extra.ts");
	});

	it("stops on one missing item and names it", () => {
		const real = lists({ updated: ["extensions/a.ts"] });
		const stop = syncMatchProblem(real, d2);
		expect(stop?.code).toBe("sync-mismatch");
		expect(stop?.message).toContain("extensions/b.ts");
	});
});

// --- AC14: cleanup ------------------------------------------------------------

describe("cleanupItems (AC14)", () => {
	const wt = { path: "/repo/main/.worktrees/widget", branch: "handsoff/widget", clean: true };

	it("removes a registered, clean worktree under .worktrees that is not the session folder", () => {
		const items = cleanupItems(pr(), checkout({ worktrees: [wt], localTip: HEAD_SHA, remoteTip: HEAD_SHA }));
		const worktree = items.find((i) => i.kind === "worktree");
		expect(worktree?.action).toBe("remove");
		expect(worktree?.target).toBe(wt.path);
	});

	it("skips a worktree that is not registered", () => {
		const items = cleanupItems(pr(), checkout({ worktrees: [], localTip: HEAD_SHA, remoteTip: HEAD_SHA }));
		const worktree = items.find((i) => i.kind === "worktree");
		expect(worktree?.action).toBe("skipped");
		expect(worktree?.reason).toBe("not-registered");
	});

	it("skips a worktree outside .worktrees", () => {
		const items = cleanupItems(pr(), checkout({ worktrees: [{ ...wt, path: "/elsewhere/widget" }], localTip: HEAD_SHA, remoteTip: HEAD_SHA }));
		expect(items.find((i) => i.kind === "worktree")?.reason).toBe("outside-worktrees");
	});

	it("skips a dirty worktree", () => {
		const items = cleanupItems(pr(), checkout({ worktrees: [{ ...wt, clean: false }], localTip: HEAD_SHA, remoteTip: HEAD_SHA }));
		expect(items.find((i) => i.kind === "worktree")?.reason).toBe("not-clean");
	});

	it("skips the session folder", () => {
		const items = cleanupItems(pr(), checkout({ worktrees: [{ ...wt, path: "/repo/main/.worktrees/main" }], sessionFolder: "/repo/main/.worktrees/main", localTip: HEAD_SHA, remoteTip: HEAD_SHA }));
		expect(items.find((i) => i.kind === "worktree")?.reason).toBe("session-folder");
	});

	it("deletes the local branch only when its tip equals the shown head commit", () => {
		const items = cleanupItems(pr(), checkout({ localTip: HEAD_SHA, remoteTip: "absent" }));
		const local = items.find((i) => i.kind === "local-branch");
		expect(local?.action).toBe("delete");
		expect(local?.target).toBe("refs/heads/handsoff/widget");
	});

	it("counts an absent local branch as done", () => {
		const items = cleanupItems(pr(), checkout({ localTip: "absent", remoteTip: "absent" }));
		expect(items.find((i) => i.kind === "local-branch")?.action).toBe("done");
	});

	it("skips an unreadable or differing local tip", () => {
		expect(cleanupItems(pr(), checkout({ localTip: undefined })).find((i) => i.kind === "local-branch")?.reason).toBe("tip-unreadable");
		expect(cleanupItems(pr(), checkout({ localTip: OTHER_SHA })).find((i) => i.kind === "local-branch")?.reason).toBe("tip-mismatch");
	});

	it("deletes the remote branch on a matching tip and counts an already-gone branch as done", () => {
		const items = cleanupItems(pr(), checkout({ remoteTip: HEAD_SHA }));
		expect(items.find((i) => i.kind === "remote-branch")?.action).toBe("delete");
		const gone = cleanupItems(pr(), checkout({ remoteTip: "absent" }));
		expect(gone.find((i) => i.kind === "remote-branch")?.action).toBe("done");
	});

	it("deletes no branch for a fork PR", () => {
		const items = cleanupItems(pr({ headRepository: "other/fork" }), checkout({ localTip: HEAD_SHA, remoteTip: HEAD_SHA }));
		for (const kind of ["local-branch", "remote-branch"] as const) {
			const item = items.find((i) => i.kind === kind);
			expect(item?.action).toBe("skipped");
			expect(item?.reason).toBe("fork");
		}
	});
});

// --- AC15: a resumed run shows only the remaining steps -----------------------

describe("buildPlan on a resumed run (AC15)", () => {
	it("holds no merge step when the PR is already merged", () => {
		const res = buildPlan(pr({ state: "MERGED" }), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.plan.steps.map((s) => s.kind)).not.toContain("merge");
	});

	it("holds no fast-forward step when HEAD equals origin/main", () => {
		const res = buildPlan(pr({ state: "MERGED" }), checkout({ head: TIP_SHA, originDefaultTip: TIP_SHA }), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.plan.steps.map((s) => s.kind)).not.toContain("fast-forward");
	});

	it("holds no sync step when the dry run lists nothing", () => {
		const res = buildPlan(pr({ state: "MERGED" }), checkout(), cfg(), lists());
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.plan.steps.map((s) => s.kind)).not.toContain("sync");
	});

	it("holds no sync step when host code changed", () => {
		const res = buildPlan(pr({ state: "MERGED", files: ["package.json"] }), checkout(), cfg(), lists({ updated: ["package.json"] }));
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.plan.steps.map((s) => s.kind)).not.toContain("sync");
	});

	it("keeps the pending merge step for an open PR", () => {
		const res = buildPlan(pr(), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.plan.steps.map((s) => s.kind)).toContain("merge");
	});
});

// --- AC16: the step report ----------------------------------------------------

describe("stepReport (AC16)", () => {
	const steps = [
		{ kind: "merge" as const, status: "pending" as const },
		{ kind: "after" as const, status: "pending" as const, command: "after-cmd check" },
		{ kind: "sync" as const, status: "pending" as const },
	];

	it("marks each step done, failed or not run and names the step", () => {
		const report = stepReport(steps, [
			{ exitCode: 0, timedOut: false },
			{ exitCode: 1, timedOut: false },
			{ exitCode: 0, timedOut: false },
		]);
		expect(report.map((r) => r.status)).toEqual(["done", "failed", "not run"]);
		expect(report[1]?.command).toBe("after-cmd check");
	});

	it("marks a timed-out step failed", () => {
		const report = stepReport(steps, [
			{ exitCode: 0, timedOut: false },
			{ exitCode: null, timedOut: true },
			{ exitCode: 0, timedOut: false },
		]);
		expect(report.map((r) => r.status)).toEqual(["done", "failed", "not run"]);
	});

	it("marks a step with no outcome as not run", () => {
		const report = stepReport(steps, [{ exitCode: 0, timedOut: false }, null, null]);
		expect(report.map((r) => r.status)).toEqual(["done", "not run", "not run"]);
	});
});

// --- AC18: the human-owned config file ----------------------------------------

describe("parseConfig (AC18)", () => {
	const text = JSON.stringify({
		repos: {
			"/repo/main": cfg({ after: ["after-cmd check"], hostCode: ["custom/"] }),
			"~/Projects/other/repo": cfg(),
		},
	});

	it("returns the entry for this main checkout", () => {
		const res = parseConfig(text, "/etc/land-pr.json", "/repo/main");
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.config?.sync.run).toBe("sync-cmd run");
	});

	it("returns none for a config of another repository", () => {
		const res = parseConfig(text, "/etc/land-pr.json", "/elsewhere/main");
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.config).toBeUndefined();
	});

	it("accepts an empty repos object and a ~ key", () => {
		const empty = parseConfig(JSON.stringify({ repos: {} }), "/etc/land-pr.json", "/repo/main");
		expect(empty.ok).toBe(true);
		if (empty.ok) expect(empty.config).toBeUndefined();
		const tilde = parseConfig(JSON.stringify({ repos: { "~/Projects/x/repo": cfg() } }), "/etc/land-pr.json", "~/Projects/x/repo");
		expect(tilde.ok).toBe(true);
		if (tilde.ok) expect(tilde.config?.sync.watch).toBe(".pi");
	});

	it("refuses an unknown top-level key and names the file path", () => {
		const res = parseConfig(JSON.stringify({ repos: {}, extra: 1 }), "/etc/land-pr.json", "/repo/main");
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.code).toBe("config-invalid");
			expect(res.message).toContain("/etc/land-pr.json");
		}
	});

	it("refuses an unknown key inside a repository entry", () => {
		const res = parseConfig(JSON.stringify({ repos: { "/repo/main": { ...cfg(), nope: 1 } } }), "/etc/land-pr.json", "/repo/main");
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.message).toContain("/etc/land-pr.json");
	});

	it("refuses a sync block missing one of its four strings", () => {
		const broken = { repos: { "/repo/main": { sync: { dryRun: "a", run: "b", watch: ".pi" } } } };
		const res = parseConfig(JSON.stringify(broken), "/etc/land-pr.json", "/repo/main");
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.message).toContain("/etc/land-pr.json");
	});

	it("refuses a wrong type in after", () => {
		const broken = { repos: { "/repo/main": { ...cfg(), after: "not-a-list" } } };
		const res = parseConfig(JSON.stringify(broken), "/etc/land-pr.json", "/repo/main");
		expect(res.ok).toBe(false);
	});

	it("refuses invalid JSON and names the file path", () => {
		const res = parseConfig("{ not json", "/etc/land-pr.json", "/repo/main");
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.code).toBe("config-invalid");
			expect(res.message).toContain("/etc/land-pr.json");
		}
	});

	it("a plan without a config holds no sync and no after commands", () => {
		const res = buildPlan(pr(), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const kinds = res.plan.steps.map((s) => s.kind);
		expect(kinds).not.toContain("sync");
		expect(kinds).not.toContain("after");
	});
});

// --- Step 4B: the six gaps the lead found in the pure module ------------------

describe("parseConfig tilde key (Step 4B)", () => {
	it("matches a ~ key against the expanded path", () => {
		const text = JSON.stringify({ repos: { "~/Projects/x/repo": cfg() } });
		const res = parseConfig(text, "/etc/land-pr.json", "/home/tester/Projects/x/repo", "/home/tester");
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.config?.sync.watch).toBe(".pi");
	});

	it("still matches a key without ~ exactly", () => {
		const text = JSON.stringify({ repos: { "/repo/main": cfg() } });
		const res = parseConfig(text, "/etc/land-pr.json", "/repo/main", "/home/tester");
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.config?.sync.run).toBe("sync-cmd run");
	});

	it("does not expand a ~user key", () => {
		const text = JSON.stringify({ repos: { "~tester/Projects/x/repo": cfg() } });
		const res = parseConfig(text, "/etc/land-pr.json", "/home/tester/Projects/x/repo", "/home/tester");
		expect(res.ok).toBe(true);
		if (res.ok) expect(res.config).toBeUndefined();
	});
});

describe("cleanupItems session folder inside the worktree (Step 4B)", () => {
	it("skips a worktree that contains the session folder", () => {
		const items = cleanupItems(
			pr(),
			checkout({
				worktrees: [{ path: "/repo/main/.worktrees/widget", branch: "handsoff/widget", clean: true }],
				sessionFolder: "/repo/main/.worktrees/widget/nested",
				localTip: HEAD_SHA,
				remoteTip: HEAD_SHA,
			}),
		);
		expect(items.find((i) => i.kind === "worktree")?.reason).toBe("session-folder");
	});
});

describe("advanceProblem resumed runs (Step 4B)", () => {
	it("stops on zero new commits for a fresh merge", () => {
		const stop = advanceProblem(HEAD_SHA, TIP_SHA, true, []);
		expect(stop?.code).toBe("default-branch-advanced");
	});

	it("allows several commits on a resumed run", () => {
		expect(advanceProblem(HEAD_SHA, TIP_SHA, true, [TIP_SHA, OTHER_SHA], true)).toBeUndefined();
	});

	it("stops on zero commits on a resumed run", () => {
		const stop = advanceProblem(HEAD_SHA, TIP_SHA, true, [], true);
		expect(stop?.code).toBe("default-branch-advanced");
	});
});

describe("hostCode entries name paths (Step 4B)", () => {
	it("matches a hostCode entry only at a path boundary", () => {
		expect(hostCodeFiles(pr({ files: ["docs/x.md"] }), cfg({ hostCode: ["doc"] }))).toEqual([]);
		expect(hostCodeFiles(pr({ files: ["doc/x.md"] }), cfg({ hostCode: ["doc"] }))).toContain("doc/x.md");
		expect(hostCodeFiles(pr({ files: ["doc/x.md"] }), cfg({ hostCode: ["doc/"] }))).toContain("doc/x.md");
	});
});

describe("dialogMessage main checkout and file cap (Step 4B)", () => {
	it("puts the main checkout folder in the first block", () => {
		const res = buildPlan(pr(), checkout({ mainCheckout: "/repo/main" }), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const firstBlock = dialogMessage(res.plan).split("\n\n")[0];
		expect(firstBlock).toContain("main checkout: /repo/main");
	});

	it("caps the file list at DIALOG_FILE_CAP and shows the true count", () => {
		const files = Array.from({ length: 150 }, (_, i) => `file${i}.txt`);
		const res = buildPlan(pr({ files }), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		const msg = dialogMessage(res.plan);
		expect(msg).toContain("files: 150");
		expect(msg).toContain("file0.txt");
		expect(msg).toContain(`file${DIALOG_FILE_CAP - 1}.txt`);
		expect(msg).not.toContain(`file${DIALOG_FILE_CAP}.txt`);
		expect(msg).toContain(`and ${150 - DIALOG_FILE_CAP} more`);
	});

	it("shows no more line for a PR with fewer files", () => {
		const res = buildPlan(pr({ files: ["a.txt", "b.txt"] }), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(dialogMessage(res.plan)).not.toContain("more");
	});
});

// Finding 1 (lead review): the changelog check must be exact. The format is
// owned by scripts/changelog-line.ts (entryPrefix: `- #<n> — ` with the em
// dash U+2014); the pure module must export hasChangelogLine and the tool
// must use it, so a line for #70 never counts for #7.
describe("hasChangelogLine (lead finding 1)", () => {
	const EM_DASH = "\u2014";

	it("a line starting with the exact prefix counts", async () => {
		const lib = (await import("../.pi/extensions/lib/land-pr.ts")) as unknown as Record<string, unknown>;
		const hasChangelogLine = lib.hasChangelogLine as ((text: string, n: number) => boolean) | undefined;
		expect(typeof hasChangelogLine, "the module must export hasChangelogLine").toBe("function");
		const fn = hasChangelogLine as (text: string, n: number) => boolean;
		expect(fn(`# Changelog\n\n## 2026-12-18\n\n- #7 ${EM_DASH} Add widget. Done\n`, 7)).toBe(true);
	});

	it("a line for another number does not count", async () => {
		const lib = (await import("../.pi/extensions/lib/land-pr.ts")) as unknown as Record<string, unknown>;
		const hasChangelogLine = lib.hasChangelogLine as ((text: string, n: number) => boolean) | undefined;
		expect(typeof hasChangelogLine, "the module must export hasChangelogLine").toBe("function");
		const fn = hasChangelogLine as (text: string, n: number) => boolean;
		const text = `# Changelog\n\n## 2026-12-18\n\n- #70 ${EM_DASH} Other. Done\n`;
		expect(fn(text, 7)).toBe(false);
	});

	it("a mention of the number in prose does not count", async () => {
		const lib = (await import("../.pi/extensions/lib/land-pr.ts")) as unknown as Record<string, unknown>;
		const hasChangelogLine = lib.hasChangelogLine as ((text: string, n: number) => boolean) | undefined;
		expect(typeof hasChangelogLine, "the module must export hasChangelogLine").toBe("function");
		const fn = hasChangelogLine as (text: string, n: number) => boolean;
		expect(fn(`# Changelog\n\nsee #7 below\n`, 7)).toBe(false);
	});

	it("a hyphen instead of the em dash does not count", async () => {
		const lib = (await import("../.pi/extensions/lib/land-pr.ts")) as unknown as Record<string, unknown>;
		const hasChangelogLine = lib.hasChangelogLine as ((text: string, n: number) => boolean) | undefined;
		expect(typeof hasChangelogLine, "the module must export hasChangelogLine").toBe("function");
		const fn = hasChangelogLine as (text: string, n: number) => boolean;
		expect(fn(`# Changelog\n\n## 2026-12-18\n\n- #7 - Add widget. Done\n`, 7)).toBe(false);
	});

	it("a line under a date heading among other lines counts", async () => {
		const lib = (await import("../.pi/extensions/lib/land-pr.ts")) as unknown as Record<string, unknown>;
		const hasChangelogLine = lib.hasChangelogLine as ((text: string, n: number) => boolean) | undefined;
		expect(typeof hasChangelogLine, "the module must export hasChangelogLine").toBe("function");
		const fn = hasChangelogLine as (text: string, n: number) => boolean;
		const text = [
			"# Changelog",
			"",
			"## 2026-12-18",
			"",
			`- #12 ${EM_DASH} Older line. Done`,
			`- #7 ${EM_DASH} Add widget. Done`,
			"",
			"## 2026-12-17",
			"",
			`- #3 ${EM_DASH} Even older. Done`,
			"",
		].join("\n");
		expect(fn(text, 7)).toBe(true);
	});
});

// Finding L1 (adversarial pass): core.fsmonitor can run a program, so it joins
// the refused keys. Every git call already carries -c core.fsmonitor=false, but
// the read phase must refuse the key like the other program-running keys.
describe("isUnsafeConfigKey core.fsmonitor (adversarial L1)", () => {
	it("refuses core.fsmonitor, in any case", async () => {
		const lib = (await import("../.pi/extensions/lib/land-pr.ts")) as unknown as Record<string, unknown>;
		const isUnsafeConfigKey = lib.isUnsafeConfigKey as ((key: string) => boolean) | undefined;
		expect(typeof isUnsafeConfigKey, "the module must export isUnsafeConfigKey").toBe("function");
		const fn = isUnsafeConfigKey as (key: string) => boolean;
		expect(fn("core.fsmonitor")).toBe(true);
		expect(fn("Core.FSMonitor")).toBe(true);
	});
});

// Review F4: drift also compares the PR state and the draft flag, so a change
// in the dialog window is named before the merge instead of failing inside it.
describe("drift state and draft (review F4)", () => {
	function planFor(over: Partial<PrFacts> = {}): LandPlan {
		const res = buildPlan(pr(over), checkout(), undefined, undefined);
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error("plan build failed");
		return res.plan;
	}

	it("names both states when the state differs", () => {
		expect(drift(planFor({ state: "OPEN" }), planFor({ state: "MERGED" }))).toEqual(["state changed: OPEN -> MERGED"]);
	});

	it("names the draft flag when it differs", () => {
		const diff = drift(planFor({ isDraft: false }), planFor({ isDraft: true }));
		expect(diff.length).toBe(1);
		expect(diff[0]).toContain("draft");
	});

	it("is empty when state and draft are identical", () => {
		expect(drift(planFor({ state: "OPEN", isDraft: false }), planFor({ state: "OPEN", isDraft: false }))).toEqual([]);
	});
});