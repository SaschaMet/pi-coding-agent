import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// A slash-terminated ignore pattern never matches a symlink, so the patterns the worktree
// links rely on are checked against real links in a scratch repo that uses this repo's own
// .gitignore.
const repoRoot = process.cwd();

let scratch: string;
let main: string;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

beforeEach(() => {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wtr-")));
	main = path.join(scratch, "main");
	fs.mkdirSync(main);
	git(main, "init", "-q", "-b", "main");
	git(main, "config", "user.email", "t@example.com");
	git(main, "config", "user.name", "t");
	fs.writeFileSync(path.join(main, "f.txt"), "x\n");
	git(main, "add", "f.txt");
	git(main, "commit", "-q", "-m", "init");
});

afterEach(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

describe("gitignore patterns", () => {
	it("match the shared folder links in a worktree", () => {
		const patterns = fs.readFileSync(path.join(repoRoot, ".gitignore"), "utf8").split("\n");
		expect(patterns.filter((line) => line === ".pi/npm")).toHaveLength(1);
		expect(patterns).toContain("node_modules");

		fs.copyFileSync(path.join(repoRoot, ".gitignore"), path.join(main, ".gitignore"));
		// The file lists itself, so git needs -f to track it.
		git(main, "add", "-f", ".gitignore");
		git(main, "commit", "-q", "-m", "ignore");
		const target = path.join(main, ".worktrees", "a");
		git(main, "worktree", "add", "-q", "-b", "handsoff/t/a", target, "HEAD");
		for (const name of ["node_modules", path.join(".pi", "npm")]) {
			fs.mkdirSync(path.join(main, name), { recursive: true });
			fs.mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
			fs.symlinkSync(path.join(main, name), path.join(target, name), "dir");
		}

		const ignored = spawnSync("git", ["-C", target, "check-ignore", "-v", "node_modules", ".pi/npm"], { encoding: "utf8" });
		expect(ignored.status).toBe(0);
		expect(ignored.stdout).toMatch(/\tnode_modules$/m);
		expect(ignored.stdout).toMatch(/\t\.pi\/npm$/m);
		expect(git(target, "status", "--porcelain")).toBe("");
	});
});

describe("worktree documentation", () => {
	it("pins the worktree setup in test/AGENTS.md", () => {
		const lines = fs.readFileSync(path.join(repoRoot, "test", "AGENTS.md"), "utf8").split("\n");
		expect(lines.filter((line) => line.includes("git_worktree tool links"))).toHaveLength(1);
		expect(lines.some((line) => line.includes("os.tmpdir"))).toBe(true);
		expect(lines.some((line) => line.includes("--configLoader runner"))).toBe(true);
	});
});
