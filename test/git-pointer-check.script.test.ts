import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { common, main, scratch, setupGitPointerRepo, teardownGitPointerRepo } from "./helpers/git-pointer-check.ts";

beforeEach(() => {
	setupGitPointerRepo();
});

afterEach(() => {
	teardownGitPointerRepo();
});

describe("git-pointer-check script", () => {
	const repoRoot = path.resolve(import.meta.dirname, "..");
	const scriptPath = path.join(repoRoot, "scripts", "git-pointer-check.ts");

	function run(args: string[], env: NodeJS.ProcessEnv = process.env) {
		return spawnSync(path.join(repoRoot, "node_modules", ".bin", "tsx"), [scriptPath, ...args], {
			cwd: repoRoot,
			encoding: "utf8",
			env,
		});
	}

	function fakeGitEnv() {
		const fakeBin = fs.mkdtempSync(path.join(scratch, "fakebin-"));
		const marker = path.join(fakeBin, "marker");
		const gitPath = path.join(fakeBin, "git");
		fs.writeFileSync(gitPath, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
		fs.chmodSync(gitPath, 0o755);
		return { marker, env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` } };
	}

	it("prints the worktree count and exits 0 for a clean checkout", { timeout: 120_000 }, () => {
		const result = run([main]);
		expect(result.status).toBe(0);
		expect(result.stdout).toMatch(/^ok 2 worktrees$/m);
	});

	it("prints bad lines and exits 1 for a poisoned checkout", { timeout: 120_000 }, () => {
		fs.writeFileSync(path.join(common, "commondir"), "../elsewhere\n");
		const result = run([main]);
		expect(result.status).toBe(1);
		const lines = result.stdout.split("\n");
		expect(lines.some((line) => line.startsWith("bad ") && line.includes("commondir"))).toBe(true);
	});

	it("prints usage to stderr and exits 2 without an argument", { timeout: 120_000 }, () => {
		const result = run([]);
		expect(result.status).toBe(2);
		expect(result.stderr.trim().length).toBeGreaterThan(0);
	});

	it("never runs git", { timeout: 120_000 }, () => {
		const { marker, env } = fakeGitEnv();
		expect(run([main], env).status).toBe(0);
		expect(fs.existsSync(marker)).toBe(false);
		fs.writeFileSync(path.join(common, "commondir"), "../elsewhere\n");
		expect(run([main], env).status).toBe(1);
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("does not import process-spawning modules", () => {
		const text = fs.readFileSync(scriptPath, "utf8");
		expect(text).not.toMatch(/child_process|spawn|exec/);
	});
});
