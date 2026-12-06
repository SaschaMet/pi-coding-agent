import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// process.cwd() is the vitest worker's cwd (the repo root), so these resolve the same way from
// this helper as from the test files it serves.
export const REPO = process.cwd();
export const GC = path.join(REPO, "scripts", "worktree-gc.sh");
export const T = 20_000;

// Mutable per-file state: vitest isolates test files, so each importer gets its own copy, the
// file's beforeEach (setupWorktreeGcScratch) is the only writer, and live bindings carry the
// value into test bodies written against file-local state.
export let scratch: string;

export function setupWorktreeGcScratch(): void {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wtgc-")));
}

export function teardownWorktreeGcScratch(): void {
	fs.rmSync(scratch, { recursive: true, force: true });
}

const ID = ["-c", "user.email=t@example.com", "-c", "user.name=t"];

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", [...ID, ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
	});
}

export function commit(cwd: string, file: string, content: string, date?: string): void {
	fs.writeFileSync(path.join(cwd, file), content);
	git(cwd, "add", file);
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } as NodeJS.ProcessEnv;
	if (date) {
		env.GIT_COMMITTER_DATE = date;
		env.GIT_AUTHOR_DATE = date;
	}
	execFileSync("git", [...ID, "commit", "-q", "-m", `add ${file}`], { cwd, env });
}

export function makeRepo(root: string, name = "repo"): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	commit(dir, "a.txt", "a\n");
	return dir;
}

export function addWorktree(repo: string, wtPath: string, branch = "feat"): string {
	git(repo, "worktree", "add", "-q", "-b", branch, wtPath);
	return fs.realpathSync(wtPath);
}

export function run(args: string[], env: Record<string, string> = {}) {
	const clean = { ...process.env } as Record<string, string | undefined>;
	delete clean.WORKTREE_GC_DAYS;
	delete clean.WORKTREE_GC_ROOTS;
	const r = spawnSync("bash", [GC, ...args], {
		encoding: "utf8",
		timeout: 15_000,
		env: { ...clean, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env } as NodeJS.ProcessEnv,
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

export function shimDir(files: Record<string, string>): string {
	const dir = path.join(scratch, "shims");
	fs.mkdirSync(dir, { recursive: true });
	for (const [name, body] of Object.entries(files)) {
		fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	}
	return dir;
}
