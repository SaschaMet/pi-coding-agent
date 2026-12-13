import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Mutable per-file state: vitest isolates test files, so each importer gets its own copy, the
// file's beforeEach (setupGitPointerRepo) is the only writer, and live bindings carry the
// values into test bodies written against file-local state.
export let scratch: string;
export let main: string;
export let common: string;

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function setupGitPointerRepo(): void {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gpc-")));
	main = path.join(scratch, "main");
	fs.mkdirSync(main);
	git(main, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(main, "f.txt"), "x\n");
	git(main, "add", "f.txt");
	// Identity inlined into the commit instead of two `git config` spawns; nothing commits after setup.
	git(main, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init");
	git(main, "worktree", "add", "-q", "-b", "handsoff/t/a", path.join(main, ".worktrees", "a"), "HEAD");
	git(main, "worktree", "add", "-q", "-b", "handsoff/t/b", path.join(main, ".worktrees", "b"), "HEAD");
	common = path.join(main, ".git");
}

export function teardownGitPointerRepo(): void {
	const lock = path.join(common, "worktrees", "a", "commondir");
	try {
		fs.chmodSync(lock, 0o600);
	} catch {
		// file may not exist in this fixture
	}
	fs.rmSync(scratch, { recursive: true, force: true });
}
