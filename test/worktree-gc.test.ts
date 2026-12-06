import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { T, addWorktree, commit, git, makeRepo, run, scratch, setupWorktreeGcScratch, teardownWorktreeGcScratch } from "./helpers/worktree-gc.ts";

beforeEach(() => {
	setupWorktreeGcScratch();
});
afterEach(() => {
	teardownWorktreeGcScratch();
});

describe("worktree-gc.sh", () => {
	it("dry run removes nothing; --apply removes the worktree and keeps the branch", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt1"));

		const dry = run(["--root", scratch, "--days", "0"]);
		expect(dry.code).toBe(0);
		expect(dry.out).toMatch(new RegExp(`would remove .*${wt}`));
		expect(dry.out).toMatch(/worktree-gc: 1 removed, 0 kept, 0 records pruned \(dry run\)/);
		expect(fs.existsSync(wt)).toBe(true);

		const applied = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(applied.code).toBe(0);
		expect(applied.out).toMatch(new RegExp(`^remove .*${wt}`, "m"));
		expect(applied.out).toMatch(/worktree-gc: 1 removed, 0 kept, 0 records pruned \(applied\)/);
		expect(fs.existsSync(wt)).toBe(false);
		expect(git(repo, "branch", "--list", "feat")).toContain("feat");
	});

	it("keeps a worktree with a dirty tracked file", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		fs.writeFileSync(path.join(wt, "a.txt"), "changed\n");
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(dirty|uncommitted)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
		expect(fs.readFileSync(path.join(wt, "a.txt"), "utf8")).toBe("changed\n");
	});

	it("keeps a worktree with an untracked file", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		fs.writeFileSync(path.join(wt, "new.txt"), "x\n");
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(dirty|uncommitted|untracked)`, "i"));
		expect(fs.existsSync(path.join(wt, "new.txt"))).toBe(true);
	});

	it("ignores ignored files when judging cleanliness", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.txt\n");
		git(repo, "add", ".gitignore");
		git(repo, "commit", "-q", "-m", "ignore");
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		fs.writeFileSync(path.join(wt, "ignored.txt"), "x\n");
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`^remove .*${wt}`, "m"));
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("keeps a locked worktree", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		git(repo, "worktree", "lock", wt);
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*locked`));
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("keeps a worktree with a rebase in progress", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const gitDir = git(wt, "rev-parse", "--absolute-git-dir").trim();
		fs.mkdirSync(path.join(gitDir, "rebase-merge"));
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(in progress|rebase)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("keeps commits that are neither merged nor on any remote branch", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		commit(wt, "b.txt", "b\n");
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(unmerged|remote)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
		expect(git(repo, "branch", "--list", "feat")).toContain("feat");
	});

	it("removes an unmerged worktree whose HEAD is on a remote-tracking branch", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const bare = path.join(scratch, "origin.git");
		git(scratch, "init", "-q", "--bare", bare);
		git(repo, "remote", "add", "origin", bare);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		commit(wt, "b.txt", "b\n");
		git(wt, "push", "-q", "origin", "feat");
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`^remove .*${wt}`, "m"));
		expect(fs.existsSync(wt)).toBe(false);
		expect(git(repo, "branch", "--list", "feat")).toContain("feat");
	});

	it("keeps a worktree that is not idle long enough", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const r = run(["--root", scratch, "--days", "36500", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(idle|days)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("uses the default of 14 days: old commit and old git-dir files count as idle, fresh ones do not", { timeout: T }, () => {
		const old = "2020-01-01T00:00:00Z";
		const repo = path.join(scratch, "repo");
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		commit(repo, "a.txt", "a\n", old);
		const wtOld = addWorktree(repo, path.join(scratch, "wt-old"), "old");
		const wtNew = addWorktree(repo, path.join(scratch, "wt-new"), "new");
		for (const wt of [wtOld]) {
			const gd = git(wt, "rev-parse", "--absolute-git-dir").trim();
			for (const f of ["HEAD", "index", path.join("logs", "HEAD")]) {
				const p = path.join(gd, f);
				if (fs.existsSync(p)) execFileSync("touch", ["-t", "202001010000", p]);
			}
		}
		const r = run(["--root", scratch, "--apply"]);
		expect(r.out).toMatch(new RegExp(`^remove .*${wtOld}`, "m"));
		expect(r.out).toMatch(new RegExp(`keep ${wtNew}: .*(idle|days)`, "i"));
		expect(fs.existsSync(wtOld)).toBe(false);
		expect(fs.existsSync(wtNew)).toBe(true);
	});

	it("lists a record whose folder is gone in a dry run and prunes it with --apply", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		fs.rmSync(wt, { recursive: true, force: true });
		const records = path.join(repo, ".git", "worktrees");

		const dry = run(["--root", scratch, "--days", "0"]);
		expect(dry.out).toMatch(/would prune/);
		expect(dry.out).toMatch(/worktree-gc: 0 removed, 0 kept, 1 records pruned \(dry run\)/);
		expect(fs.readdirSync(records).length).toBe(1);

		const applied = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(applied.out).toMatch(/^prune /m);
		expect(applied.out).toMatch(/1 records pruned \(applied\)/);
		expect(fs.existsSync(records) ? fs.readdirSync(records).length : 0).toBe(0);
	});

	it("never removes the main checkout", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.code).toBe(0);
		expect(r.out).not.toMatch(new RegExp(`remove .*${repo}`));
		expect(fs.existsSync(path.join(repo, ".git"))).toBe(true);
		expect(r.out).toMatch(/0 removed/);
	});

	it("does not scan a folder whose .git is a file as a repo", { timeout: T }, () => {
		const outside = path.join(scratch, "outside");
		fs.mkdirSync(outside);
		const repo = makeRepo(outside);
		const scanRoot = path.join(scratch, "scan");
		fs.mkdirSync(scanRoot);
		const linked = addWorktree(repo, path.join(scanRoot, "linked"));
		expect(fs.statSync(path.join(linked, ".git")).isFile()).toBe(true);

		const r = run(["--root", scanRoot, "--days", "0", "--apply"]);
		expect(r.code).toBe(0);
		expect(r.out).toMatch(/0 removed, 0 kept/);
		expect(r.out).not.toContain(linked);
		expect(fs.existsSync(linked)).toBe(true);
	});

	it("handles paths with spaces", { timeout: T }, () => {
		const repo = makeRepo(scratch, "my repo");
		const wt = addWorktree(repo, path.join(scratch, "wt with space"));
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain(wt);
		expect(r.out).toMatch(/1 removed/);
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("reports a broken repo and still processes the others, exit 0", { timeout: T }, () => {
		const bad = makeRepo(scratch, "a-bad");
		fs.writeFileSync(path.join(bad, ".git", "HEAD"), "garbage\n");
		const good = makeRepo(scratch, "b-good");
		const wt = addWorktree(good, path.join(scratch, "wt-good"));

		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.code).toBe(0);
		expect(r.out).toMatch(new RegExp(`(error|skip|failed).*${bad}|${bad}.*(error|skip|failed)`, "i"));
		expect(r.out).toMatch(new RegExp(`^remove .*${wt}`, "m"));
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("exits non-zero on a usage error or an unusable root", { timeout: T }, () => {
		expect(run(["--bogus"]).code).not.toBe(0);
		expect(run(["--days", "abc", "--root", scratch]).code).not.toBe(0);
		expect(run(["--root", path.join(scratch, "does-not-exist")]).code).not.toBe(0);
		const help = run(["--help"]);
		expect(help.code).toBe(0);
		expect(help.out).toMatch(/--apply/);
	});

	it("reads roots and days from the environment", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const r = run(["--apply"], { WORKTREE_GC_ROOTS: scratch, WORKTREE_GC_DAYS: "0" });
		expect(r.code).toBe(0);
		expect(fs.existsSync(wt)).toBe(false);
	});
});
