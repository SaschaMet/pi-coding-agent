import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkGitPointers } from "../.pi/extensions/lib/git-worktree.ts";
import { common, git, main, setupGitPointerRepo, scratch, teardownGitPointerRepo } from "./helpers/git-pointer-check.ts";

beforeEach(() => {
	setupGitPointerRepo();
});

afterEach(() => {
	teardownGitPointerRepo();
});

function expectProblem(fragment: string) {
	const problems = checkGitPointers(main);
	expect(problems.length).toBeGreaterThan(0);
	expect(problems.some((line) => line.includes(fragment))).toBe(true);
	for (const line of problems) expect(line.startsWith("bad ")).toBe(true);
}

describe("checkGitPointers", () => {
	it("returns no problems for a clean checkout with two worktrees", () => {
		expect(checkGitPointers(main)).toEqual([]);
	});

	it("ignores shared folder links inside a worktree", () => {
		for (const name of ["node_modules", path.join(".pi", "npm")]) {
			fs.mkdirSync(path.join(main, name), { recursive: true });
			fs.mkdirSync(path.dirname(path.join(main, ".worktrees", "a", name)), { recursive: true });
			fs.symlinkSync(path.join(main, name), path.join(main, ".worktrees", "a", name), "dir");
		}
		expect(checkGitPointers(main)).toEqual([]);
	});

	it("flags a commondir pointing at another folder", () => {
		const other = fs.mkdtempSync(path.join(scratch, "other-"));
		fs.writeFileSync(path.join(common, "worktrees", "a", "commondir"), `${other}\n`);
		expectProblem("worktrees/a/commondir");
	});

	it("flags a gitdir record naming another folder", () => {
		const other = fs.mkdtempSync(path.join(scratch, "other-"));
		fs.mkdirSync(path.join(other, ".git"));
		fs.writeFileSync(path.join(common, "worktrees", "a", "gitdir"), `${path.join(other, ".git")}\n`);
		expectProblem("worktrees/a/gitdir");
	});

	it("flags a worktree .git file pointing at a sibling record", () => {
		fs.writeFileSync(path.join(main, ".worktrees", "a", ".git"), `gitdir: ${path.join(common, "worktrees", "b")}\n`);
		expectProblem(".worktrees/a/.git");
	});

	it("flags a worktree .git file pointing at a planted folder", () => {
		const planted = fs.mkdtempSync(path.join(scratch, "planted-"));
		fs.writeFileSync(path.join(main, ".worktrees", "a", ".git"), `gitdir: ${planted}\n`);
		expectProblem(".worktrees/a/.git");
	});

	it("flags a worktree .git replaced by a directory", () => {
		const dot = path.join(main, ".worktrees", "a", ".git");
		fs.rmSync(dot);
		fs.mkdirSync(dot);
		expectProblem(".worktrees/a/.git");
	});

	it("flags a worktree .git replaced by a symlink", () => {
		const dot = path.join(main, ".worktrees", "a", ".git");
		fs.rmSync(dot);
		fs.symlinkSync(path.join(common, "worktrees", "a"), dot);
		expectProblem(".worktrees/a/.git");
	});

	it("flags an unreadable commondir", () => {
		const file = path.join(common, "worktrees", "a", "commondir");
		fs.chmodSync(file, 0o000);
		expectProblem("commondir");
	});

	it("flags a per-worktree config.worktree", () => {
		fs.writeFileSync(path.join(common, "worktrees", "a", "config.worktree"), "[core]\n");
		expectProblem("config.worktree");
	});

	it("flags a shared config.worktree", () => {
		fs.writeFileSync(path.join(common, "config.worktree"), "[core]\n");
		expectProblem("config.worktree");
	});

	it("flags a commondir file in the common dir", () => {
		fs.writeFileSync(path.join(common, "commondir"), "../elsewhere\n");
		expectProblem("commondir");
	});

	it("flags submodule storage in the common dir", () => {
		fs.mkdirSync(path.join(common, "modules", "x"), { recursive: true });
		expectProblem("modules");
	});

	it("flags a symlinked main .git", () => {
		fs.renameSync(common, path.join(main, "realgit"));
		fs.symlinkSync(path.join(main, "realgit"), common);
		expectProblem(".git");
	});

	it("flags a worktree folder that was removed while its record stays", () => {
		fs.rmSync(path.join(main, ".worktrees", "b"), { recursive: true, force: true });
		expectProblem(".worktrees/b");
	});

	// The prune is denied inside the sandbox, so the refusal itself must name the fix and where to run it.
	it("names the fix for a stale worktree record: git worktree prune in the main checkout, outside the sandbox", () => {
		fs.rmSync(path.join(main, ".worktrees", "b"), { recursive: true, force: true });
		const stale = checkGitPointers(main).find((line) => line.includes("worktree folder gone"));
		expect(stale).toBeDefined();
		expect(stale).toContain(`git -C ${main} worktree prune`);
		expect(stale).toContain("outside the sandbox");
		expect(stale).toContain("run_outside_sandbox");
	});

	it("flags a nested repository", () => {
		git(main, "init", "-q", "sub");
		expectProblem("sub/.git");
	});

	it("flags a nested repository whose .git folder is spelled in capitals", () => {
		fs.mkdirSync(path.join(main, "sub", ".GIT"), { recursive: true });
		expectProblem("sub/.GIT");
	});

	it("flags a nested pointer file spelled in mixed case", () => {
		fs.mkdirSync(path.join(main, "sub2"));
		fs.writeFileSync(path.join(main, "sub2", ".Git"), "gitdir: /nowhere\n");
		expectProblem("sub2/.Git");
	});

	it("flags a nested pointer file inside a worktree", () => {
		const sub = path.join(main, ".worktrees", "a", "sub2");
		fs.mkdirSync(sub);
		fs.writeFileSync(path.join(sub, ".git"), "gitdir: /nowhere\n");
		expectProblem("sub2/.git");
	});

	it("ignores .git folders under node_modules", () => {
		fs.mkdirSync(path.join(main, "node_modules", "x", ".git"), { recursive: true });
		expect(checkGitPointers(main)).toEqual([]);
	});

	it("fails closed for a non-existent checkout", () => {
		let result: string[] = [];
		expect(() => {
			result = checkGitPointers(path.join(scratch, "does-not-exist"));
		}).not.toThrow();
		expect(result.length).toBeGreaterThan(0);
	});
});
