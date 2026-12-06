import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REPO, T, addWorktree, commit, git, makeRepo, run, scratch, setupWorktreeGcScratch, shimDir, teardownWorktreeGcScratch } from "./helpers/worktree-gc.ts";

beforeEach(() => {
	setupWorktreeGcScratch();
});
afterEach(() => {
	teardownWorktreeGcScratch();
});

function commitIgnore(repo: string, content: string): void {
	fs.writeFileSync(path.join(repo, ".gitignore"), content);
	git(repo, "add", ".gitignore");
	git(repo, "commit", "-q", "-m", "ignore");
}

describe("worktree-gc.sh: review round 3", () => {
	it("A1: keeps a clean worktree that holds another, dirty worktree in an ignored folder", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		commitIgnore(repo, ".worktrees/\nvendor/\n");
		const outer = addWorktree(repo, path.join(repo, ".worktrees", "w1"), "w1");
		git(outer, "worktree", "add", "-q", "-b", "w2", path.join(".worktrees", "w2"));
		const inner = path.join(outer, ".worktrees", "w2");
		fs.writeFileSync(path.join(inner, "a.txt"), "dirty\n");
		fs.writeFileSync(path.join(inner, "new.txt"), "x\n");

		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${outer}: contains another worktree`));
		expect(fs.existsSync(outer)).toBe(true);
		expect(fs.readFileSync(path.join(inner, "a.txt"), "utf8")).toBe("dirty\n");
		expect(fs.existsSync(path.join(inner, "new.txt"))).toBe(true);
	});

	it("A1: keeps a clean worktree that holds a nested repo in an ignored folder", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		commitIgnore(repo, "vendor/\n");
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const nested = path.join(wt, "vendor", "lib");
		fs.mkdirSync(nested, { recursive: true });
		git(nested, "init", "-q", "-b", "main");
		fs.writeFileSync(path.join(nested, "file"), "precious\n");

		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: contains a nested repo`));
		expect(fs.existsSync(wt)).toBe(true);
		expect(fs.readFileSync(path.join(nested, "file"), "utf8")).toBe("precious\n");
	});

	it("A3: keeps a detached worktree whose HEAD reflog reaches a commit no ref contains", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = path.join(scratch, "d1");
		git(repo, "worktree", "add", "-q", "--detach", wt);
		commit(wt, "orphan.txt", "o\n");
		const orphan = git(wt, "rev-parse", "HEAD").trim();
		git(wt, "checkout", "-q", "--detach", "main");

		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${fs.realpathSync(wt)}: .*(reflog|unreachable)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
		expect(git(wt, "cat-file", "-t", orphan).trim()).toBe("commit");
	});

	it("keeps a branch worktree whose HEAD reflog holds a commit made detached and left behind", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = path.join(scratch, "b1");
		git(repo, "worktree", "add", "-q", "-b", "b1", wt);
		git(wt, "checkout", "-q", "--detach");
		commit(wt, "excursion.txt", "e\n");
		const left = git(wt, "rev-parse", "HEAD").trim();
		git(wt, "checkout", "-q", "b1");

		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${fs.realpathSync(wt)}: .*reflog`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
		expect(git(wt, "log", "-g", "--format=%H", "HEAD")).toContain(left);
	});

	it("A3 guard: a detached worktree with nothing unreachable is still removed", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = path.join(scratch, "d2");
		git(repo, "worktree", "add", "-q", "--detach", wt);
		const real = fs.realpathSync(wt);
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`^remove .*${real}`, "m"));
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("A4: a check that crashes keeps that worktree and the run goes on with the others", { timeout: T }, () => {
		const a = makeRepo(scratch, "a-repo");
		const b = makeRepo(scratch, "b-repo");
		const wa = addWorktree(a, path.join(scratch, "wa"));
		const wb = addWorktree(b, path.join(scratch, "wb"));
		// `date` is only used by the idle check; garbage there makes the arithmetic fail.
		const shims = shimDir({ date: "echo notanumber" });
		const r = run(["--root", scratch, "--days", "0", "--apply"], { PATH: `${shims}:${process.env.PATH}` });
		expect(r.code).toBe(0);
		expect(r.out).toMatch(new RegExp(`keep ${wa}: check failed`));
		expect(r.out).toMatch(new RegExp(`keep ${wb}: check failed`));
		expect(r.out).toMatch(/2 kept/);
		expect(fs.existsSync(wa)).toBe(true);
		expect(fs.existsSync(wb)).toBe(true);
	});

	it("A4 guard: a worktree whose git dir HEAD is unreadable is kept, the others are processed", { timeout: T }, () => {
		const a = makeRepo(scratch, "a-repo");
		const b = makeRepo(scratch, "b-repo");
		const wa = addWorktree(a, path.join(scratch, "wa"));
		const wb = addWorktree(b, path.join(scratch, "wb"));
		const gd = git(wa, "rev-parse", "--absolute-git-dir").trim();
		fs.chmodSync(path.join(gd, "HEAD"), 0o000);
		try {
			const r = run(["--root", scratch, "--days", "0", "--apply"]);
			expect(r.code).toBe(0);
			expect(r.out).toMatch(new RegExp(`keep ${wa}:`));
			expect(fs.existsSync(wa)).toBe(true);
			expect(fs.existsSync(wb)).toBe(false);
		} finally {
			fs.chmodSync(path.join(gd, "HEAD"), 0o644);
		}
	});

	it("A5: a folder inside the repo whose .git file is gone is not taken for a worktree", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		commitIgnore(repo, ".worktrees/\n");
		const wt = addWorktree(repo, path.join(repo, ".worktrees", "w"), "w");
		fs.rmSync(path.join(wt, ".git"));
		const r = run(["--root", scratch, "--days", "0"]);
		expect(r.out).not.toMatch(new RegExp(`would remove ${wt}`));
		expect(r.out).toMatch(new RegExp(`keep ${wt}: not a worktree`));
	});

	it("A6: repo config cannot run a program (core.fsmonitor) in a dry run or an apply run", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const marker = path.join(scratch, "marker");
		const hook = path.join(scratch, "fsmon.sh");
		fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o755 });
		git(repo, "config", "core.fsmonitor", hook);

		run(["--root", scratch, "--days", "0"]);
		expect(fs.existsSync(marker)).toBe(false);
		run(["--root", scratch, "--days", "0", "--apply"]);
		expect(fs.existsSync(marker)).toBe(false);
		// the job still did its work, so the absence of the marker is not an early exit
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("A7: git without `worktree list -z` skips the repo with an error and keeps everything", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
		const shims = shimDir({
			git: `case " $* " in *" worktree "*" -z "*) echo "error: unknown switch z" >&2; exit 129;; esac\nexec '${realGit}' "$@"`,
		});
		const r = run(["--root", scratch, "--days", "0", "--apply"], { PATH: `${shims}:${process.env.PATH}` });
		expect(r.code).toBe(0);
		expect(r.out).toMatch(/error .*repo/);
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("A7: a worktree path with a newline is handled as one path", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt\nnewline"));
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(/1 removed/);
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("A8: a fresh record of a missing folder survives the default 14-day expiry, an old one is pruned", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		fs.rmSync(wt, { recursive: true, force: true });
		const records = path.join(repo, ".git", "worktrees");

		const dry = run(["--root", scratch]);
		expect(dry.out).not.toMatch(/would prune/);
		const applied = run(["--root", scratch, "--apply"]);
		expect(applied.out).not.toMatch(/^prune /m);
		expect(fs.readdirSync(records).length).toBe(1);

		const record = path.join(records, fs.readdirSync(records)[0]);
		for (const f of ["gitdir", "HEAD", "index"]) {
			if (fs.existsSync(path.join(record, f))) execFileSync("touch", ["-t", "202001010000", path.join(record, f)]);
		}
		execFileSync("touch", ["-t", "202001010000", record]);
		const old = run(["--root", scratch, "--apply"]);
		expect(old.out).toMatch(/^prune /m);
		expect(fs.existsSync(records) ? fs.readdirSync(records).length : 0).toBe(0);
	});

	it.each([
		["MERGE_HEAD", "file"],
		["CHERRY_PICK_HEAD", "file"],
		["REVERT_HEAD", "file"],
		["BISECT_LOG", "file"],
		["sequencer", "dir"],
	])("A9: keeps a worktree with %s in its git dir", { timeout: T }, (marker, kind) => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const gd = git(wt, "rev-parse", "--absolute-git-dir").trim();
		const head = git(wt, "rev-parse", "HEAD").trim();
		if (kind === "dir") fs.mkdirSync(path.join(gd, marker));
		else fs.writeFileSync(path.join(gd, marker), marker === "BISECT_LOG" ? "git bisect start\n" : `${head}\n`);
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*in progress`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("A10: handles a non-ASCII path with a space", { timeout: T }, () => {
		const repo = makeRepo(scratch, "Acmé Shop");
		const wt = addWorktree(repo, path.join(scratch, "Acmé Shop wt"));
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain(wt);
		expect(r.out).toMatch(/1 removed, 0 kept/);
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("A10: keeps a worktree whose last commit is dated in the future", { timeout: T }, () => {
		const repo = path.join(scratch, "repo");
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		commit(repo, "a.txt", "a\n", "2099-01-01T00:00:00Z");
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(idle|days)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("A2: the doc lists what is deleted, the protections and the lock", { timeout: T }, () => {
		const doc = fs.readFileSync(path.join(REPO, "docs", "reference", "worktree-gc.md"), "utf8");
		expect(doc).toMatch(/^## What is deleted/m);
		expect(doc).toMatch(/node_modules/);
		expect(doc).toMatch(/local databases/);
		expect(doc).toMatch(/nested repo/i);
		expect(doc).toMatch(/nested worktree/i);
		expect(doc).toMatch(/detached/i);
		expect(doc).toMatch(/14\.days\.ago|14-day/);
		expect(doc).toMatch(/git worktree lock/);
	});
});
