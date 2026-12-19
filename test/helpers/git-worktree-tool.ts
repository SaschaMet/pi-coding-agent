import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import * as delegations from "../../.pi/extensions/lib/delegations.ts";
import { systemTempRoots } from "../../.pi/extensions/lib/extension-helpers.ts";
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

export function run(
	params: any,
	cwd: string = main,
	extra: { realGit?: string; env?: NodeJS.ProcessEnv; reachableRoots?: readonly string[] } = {},
) {
	return runGitWorktree(params, {
		cwd,
		realGit: extra.realGit ?? realGit,
		env: extra.env,
		reachableRoots: extra.reachableRoots,
	});
}

export function add(target: string, branch: string, cwd: string = main) {
	return run({ action: "add", path: target, branch, base: "HEAD" }, cwd);
}

// A committed repository at folder: a tracked file, one init commit. makeMainRepo builds the
// session's repo with it; the cross-repo cases build a second project with it too.
export function makeRepo(folder: string): void {
	fs.mkdirSync(folder);
	git(folder, "init", "-q", "-b", "main");
	fs.writeFileSync(path.join(folder, "f.txt"), "x\n");
	git(folder, "add", "f.txt");
	// Identity is inlined into the commit instead of two `git config` spawns; nothing else in
	// these tests commits, and seedSharedDirs inlines it for its own commit.
	git(folder, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init");
}

export function makeMainRepo(): void {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gwt-")));
	main = path.join(scratch, "main");
	makeRepo(main);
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

/** A policy fixture the loader accepts as human-owned. The parser needs project keys inside the
 *  real home, so the folder sits under the home's .pi-sandbox; the loader's writable-root list is
 *  spied down to the temp roots so that folder does not count as agent-writable. */
export interface PolicyFixture {
	/** The 0700 fixture folder under the home's .pi-sandbox. */
	base: string;
	/** The policy file inside it; `PI_AGENT_POLICY` points at it. */
	file: string;
	/** Writes `{ version: 1, projects }` and sets the exact mode the loader checks (chmod, not the mode option). */
	write(projects: Record<string, unknown>): void;
	/** Restores `PI_AGENT_POLICY` and the spied list. The caller removes `base`. */
	restore(): void;
}

export function policyFixture(): PolicyFixture {
	fs.mkdirSync(path.join(os.homedir(), ".pi-sandbox"), { recursive: true });
	const base = fs.mkdtempSync(path.join(os.homedir(), ".pi-sandbox", "gwt-policy-"));
	const file = path.join(base, "agent-policy.json");
	const previousPolicy = process.env.PI_AGENT_POLICY;
	process.env.PI_AGENT_POLICY = file;
	vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([...systemTempRoots()]);
	return {
		base,
		file,
		write(projects: Record<string, unknown>): void {
			fs.writeFileSync(file, `${JSON.stringify({ version: 1, projects })}\n`, { mode: 0o600 });
			fs.chmodSync(file, 0o600);
		},
		restore(): void {
			vi.restoreAllMocks();
			if (previousPolicy === undefined) delete process.env.PI_AGENT_POLICY;
			else process.env.PI_AGENT_POLICY = previousPolicy;
		},
	};
}
