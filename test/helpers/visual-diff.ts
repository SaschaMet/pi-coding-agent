import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// One folder deeper than the test files this helper serves, so the skill-library path resolves
// to the repository root from either location.
export const SKILL_DIR = path.join(import.meta.dirname, "../..", ".pi", "skill-library", "visual-diff");
const SCRIPT = path.join(SKILL_DIR, "scripts", "visual-diff.mjs");

export interface RunResult {
	status: number;
	stdout: string;
	stderr: string;
}

const GIT_ENV = {
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
};

// Mutable per-file state: vitest isolates test files, so each importer gets its own copy, the
// file's beforeEach (setupVisualDiffRepo) is the only writer, and live bindings carry the
// values into test bodies written against file-local state.
export let tmpRoot: string;
export let repo: string;

export function git(...args: string[]): string {
	return execFileSync("git", args, { cwd: repo, env: { ...process.env, ...GIT_ENV }, encoding: "utf-8" });
}

export function write(rel: string, contents: string | Buffer): void {
	const file = path.join(repo, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, contents);
}

export function run(args: string[], extraEnv: Record<string, string> = {}): RunResult {
	const res = spawnSync(process.execPath, [SCRIPT, ...args], {
		cwd: repo,
		env: { ...process.env, ...GIT_ENV, TMPDIR: tmpRoot, ...extraEnv },
		encoding: "utf-8",
	});
	if (res.error) throw res.error;
	return { status: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

export function runDirOf(res: RunResult): string {
	const line = res.stdout.split("\n").find((l) => l.startsWith("run: "));
	if (!line) throw new Error(`no run line in stdout:\n${res.stdout}\n${res.stderr}`);
	return line.slice("run: ".length);
}

export function readJson<T = any>(dir: string, name: string): T {
	return JSON.parse(fs.readFileSync(path.join(dir, name), "utf-8")) as T;
}

function initRepo(): void {
	fs.mkdirSync(repo, { recursive: true });
	git("init", "-q", "-b", "main");
	write("src/a.ts", "export const a = 1;\n");
	write("src/b.ts", "export const b = 1;\n");
	write("src/c.ts", "export const c = 1;\n");
	git("add", "-A");
	git("commit", "-q", "-m", "init");
}

export function twoFileChange(): void {
	write("src/a.ts", "export const a = 2;\n");
	write("src/b.ts", "export const b = 2;\n");
}

export function setupVisualDiffRepo(): void {
	tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vd-test-")));
	repo = path.join(tmpRoot, "repo");
	initRepo();
}

export function teardownVisualDiffRepo(): void {
	fs.rmSync(tmpRoot, { recursive: true, force: true });
}
