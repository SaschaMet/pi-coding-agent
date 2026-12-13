import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGitWorktree } from "../../.pi/extensions/lib/git-worktree.ts";

export const realGit = execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim();

// The scratch state is exported mutable: each importing test file repeats a beforeEach that
// calls makeMainRepo, and the live bindings then carry the assigned values into test bodies
// that stay word-for-word as they were written against file-local state.
export let scratch: string;
export let main: string;

export function git(cwd: string, ...args: string[]): string {
	return execFileSync(realGit, ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function tmpDir(prefix: string): string {
	return fs.mkdtempSync(path.join(scratch, prefix));
}

export function run(params: any, cwd: string = main, extra: { realGit?: string; env?: NodeJS.ProcessEnv } = {}) {
	return runGitWorktree(params, { cwd, realGit: extra.realGit ?? realGit, env: extra.env });
}

export function add(target: string, branch: string, cwd: string = main) {
	return run({ action: "add", path: target, branch, base: "HEAD" }, cwd);
}

export function makeMainRepo(): void {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gwt-")));
	main = path.join(scratch, "main");
	fs.mkdirSync(main);
	git(main, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(main, "f.txt"), "x\n");
	git(main, "add", "f.txt");
	// Identity is inlined into the commit instead of two `git config` spawns; nothing else in
	// these tests commits, and seedSharedDirs inlines it for its own commit.
	git(main, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init");
}

export function removeScratch(): void {
	fs.rmSync(scratch, { recursive: true, force: true });
}

export function seedSharedDirs(which: string[] = ["node_modules", path.join(".pi", "npm")]): void {
	// The .pi/npm link needs its parent in the worktree, so the scratch repo tracks a placeholder there.
	fs.mkdirSync(path.join(main, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(main, ".pi", ".keep"), "");
	if (git(main, "ls-files", ".pi/.keep") === "") {
		git(main, "add", "-f", ".pi/.keep");
		git(main, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "keep");
	}
	for (const name of which) {
		fs.mkdirSync(path.join(main, name), { recursive: true });
		fs.writeFileSync(path.join(main, name, "marker.txt"), `${name}\n`);
	}
}

export const graphBytes = '{"nodes":[],"edges":[]}\n';

export function seedGraph(): void {
	// graphify-out is ignored in the real repo, so the graph needs no gitignore or commit here.
	fs.mkdirSync(path.join(main, "graphify-out"));
	fs.writeFileSync(path.join(main, "graphify-out", "graph.json"), graphBytes);
}
