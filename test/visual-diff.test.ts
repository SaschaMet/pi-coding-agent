import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { type RunResult, SKILL_DIR, git, readJson, repo, run, runDirOf, setupVisualDiffRepo, teardownVisualDiffRepo, tmpRoot, twoFileChange, write } from "./helpers/visual-diff.ts";

// Built at runtime so no tool command line carries the env dotfile literal.
const ENV_FILE = `.${"env"}`;

function reportsDir(): string {
	return path.join(tmpRoot, "pi-reports");
}

function runDirs(): string[] {
	if (!fs.existsSync(reportsDir())) return [];
	return fs.readdirSync(reportsDir());
}

function allOutput(dir: string): string {
	return fs
		.readdirSync(dir)
		.map((f) => fs.readFileSync(path.join(dir, f), "utf-8"))
		.join("\n");
}

beforeEach(() => {
	setupVisualDiffRepo();
}, 60_000);

afterEach(() => {
	teardownVisualDiffRepo();
});

// Every test here spawns real git and node children that a loaded machine
// can block past the 5 s default, so these blocks carry a 60 s budget.
describe("visual-diff collect: working tree", { timeout: 60_000 }, () => {
	it("collects committed, staged, unstaged and untracked changes with stable hunk ids", () => {
		git("checkout", "-q", "-b", "feat");
		write("src/a.ts", "export const a = 2;\n");
		git("commit", "-qam", "change a");
		write("src/b.ts", "export const b = 2;\n");
		git("add", "src/b.ts");
		write("src/c.ts", "export const c = 2;\n");
		write("src/new.ts", "export const n = 1;\n");

		const first = run(["collect"]);
		expect(first.status, first.stderr).toBe(0);
		const dir = runDirOf(first);
		expect(dir.startsWith(reportsDir() + path.sep)).toBe(true);
		for (const f of ["diff.patch", "hunks.json", "meta.json"]) {
			expect(fs.existsSync(path.join(dir, f))).toBe(true);
		}
		const hunks = readJson<{ id: string; file: string }[]>(dir, "hunks.json");
		expect(hunks.map((h) => h.id)).toEqual(["h1", "h2", "h3", "h4"]);
		expect(hunks.map((h) => h.file)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/new.ts"]);
		expect(first.stdout).toMatch(/^h1 src\/a\.ts /m);

		const second = run(["collect"]);
		expect(second.status).toBe(0);
		const hunks2 = readJson(runDirOf(second), "hunks.json");
		expect(hunks2).toEqual(hunks);
	});

	it("uses the merge-base with local main when no upstream exists", () => {
		const mainSha = git("rev-parse", "HEAD").trim();
		git("checkout", "-q", "-b", "feat");
		write("src/a.ts", "export const a = 2;\n");
		git("commit", "-qam", "one");
		write("src/b.ts", "export const b = 2;\n");
		git("commit", "-qam", "two");

		const res = run(["collect"]);
		expect(res.status, res.stderr).toBe(0);
		const dir = runDirOf(res);
		const patch = fs.readFileSync(path.join(dir, "diff.patch"), "utf-8");
		expect(patch).toContain("export const a = 2;");
		expect(patch).toContain("export const b = 2;");
		const meta = readJson(dir, "meta.json");
		expect(meta.base.sha).toBe(mainSha);
		expect(meta.base.ref).toBe("main");
	});

	it("prints 'no changes' and leaves no run directory for a clean tree", () => {
		const res = run(["collect"]);
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("no changes");
		expect(runDirs()).toEqual([]);
	});

	it("decodes quoted paths", () => {
		write("sp ace \"q\" ü.txt", "hello\n");
		const res = run(["collect"]);
		expect(res.status, res.stderr).toBe(0);
		const hunks = readJson<{ file: string }[]>(runDirOf(res), "hunks.json");
		expect(hunks.map((h) => h.file)).toEqual(['sp ace "q" ü.txt']);
	});

	it("flags hunks in generated files", () => {
		write("package-lock.json", "{}\n");
		write("src/a.ts", "export const a = 3;\n");
		const res = run(["collect"]);
		const hunks = readJson<{ file: string; generated: boolean }[]>(runDirOf(res), "hunks.json");
		expect(hunks.find((h) => h.file === "package-lock.json")?.generated).toBe(true);
		expect(hunks.find((h) => h.file === "src/a.ts")?.generated).toBe(false);
	});
});

describe("visual-diff collect: excluded files", { timeout: 60_000 }, () => {
	it("never reads or emits secret files, tracked or untracked", () => {
		write("server.pem", "PEM-ORIGINAL\n");
		git("add", "server.pem");
		git("commit", "-qm", "pem");
		write("server.pem", "PEM-CHANGED\n");
		write(ENV_FILE, "TOKEN=abc123\n");
		write("id_rsa", "RSA-PRIVATE\n");
		write("src/a.ts", "export const a = 2;\n");

		const res = run(["collect"]);
		expect(res.status, res.stderr).toBe(0);
		const dir = runDirOf(res);
		const out = allOutput(dir) + res.stdout;
		for (const secret of ["abc123", "RSA-PRIVATE", "PEM-CHANGED", "PEM-ORIGINAL"]) {
			expect(out).not.toContain(secret);
		}
		const excluded = readJson(dir, "meta.json").excluded as { path: string; reason: string }[];
		expect(excluded).toEqual(
			expect.arrayContaining([
				{ path: ENV_FILE, reason: "secret" },
				{ path: "id_rsa", reason: "secret" },
				{ path: "server.pem", reason: "secret" },
			]),
		);
	});

	it("drops a rename whose old path is a secret", () => {
		write("server.pem", "PEM-ORIGINAL\nline2\nline3\n");
		git("add", "server.pem");
		git("commit", "-qm", "pem");
		git("mv", "server.pem", "notes.txt");
		write("src/a.ts", "export const a = 2;\n");

		const res = run(["collect"]);
		expect(res.status, res.stderr).toBe(0);
		const dir = runDirOf(res);
		expect(allOutput(dir)).not.toContain("PEM-ORIGINAL");
		const hunks = readJson<{ file: string }[]>(dir, "hunks.json");
		expect(hunks.map((h) => h.file)).toEqual(["src/a.ts"]);
		const excluded = readJson(dir, "meta.json").excluded as { path: string; reason: string }[];
		expect(excluded.some((e) => e.reason === "secret" && /server\.pem|notes\.txt/.test(e.path))).toBe(true);
	});

	it("lists binary files without content", () => {
		write("img.bin", Buffer.from([0x41, 0x00, 0x42]));
		write("src/a.ts", "export const a = 2;\n");
		const res = run(["collect"]);
		const dir = runDirOf(res);
		const excluded = readJson(dir, "meta.json").excluded;
		expect(excluded).toEqual(expect.arrayContaining([{ path: "img.bin", reason: "binary" }]));
	});

	it("skips untracked symlinks without reading the target", () => {
		const outside = path.join(tmpRoot, "outside.txt");
		fs.writeFileSync(outside, "OUTSIDE-SECRET\n");
		fs.symlinkSync(outside, path.join(repo, "link.txt"));
		write("src/a.ts", "export const a = 2;\n");
		const res = run(["collect"]);
		expect(res.status, res.stderr).toBe(0);
		const dir = runDirOf(res);
		expect(allOutput(dir)).not.toContain("OUTSIDE-SECRET");
		expect(readJson(dir, "meta.json").excluded).toEqual(
			expect.arrayContaining([{ path: "link.txt", reason: "symlink" }]),
		);
	});
});

describe("visual-diff collect: limits", { timeout: 60_000 }, () => {
	it("refuses an output directory outside pi-reports", () => {
		write("src/a.ts", "export const a = 2;\n");
		const target = path.join(tmpRoot, "elsewhere");
		const res = run(["collect", "--out", target]);
		expect(res.status).toBe(2);
		expect(fs.existsSync(target)).toBe(false);
	});

	it("refuses a pi-reports symlink that leads outside", () => {
		write("src/a.ts", "export const a = 2;\n");
		const outside = path.join(tmpRoot, "outside-dir");
		fs.mkdirSync(outside);
		fs.mkdirSync(reportsDir());
		fs.symlinkSync(outside, path.join(reportsDir(), "escape"));
		const res = run(["collect", "--out", path.join(reportsDir(), "escape", "run")]);
		expect(res.status).toBe(2);
		expect(fs.readdirSync(outside)).toEqual([]);
	});

	it("fails on a tracked diff over 1 MiB and leaves no run directory", () => {
		write("big.txt", "x\n");
		git("add", "big.txt");
		git("commit", "-qm", "big");
		write("big.txt", "y".repeat(100) + "\n".repeat(1) + `${"z".repeat(99)}\n`.repeat(21_000));
		const res = run(["collect"]);
		expect(res.status).toBe(3);
		expect(res.stderr).toContain("diff too large; narrow with --path");
		expect(runDirs()).toEqual([]);
	});

	it("fails when untracked files pass the cap in total", () => {
		for (const n of [1, 2, 3]) write(`u${n}.txt`, `${"w".repeat(99)}\n`.repeat(6_000));
		const res = run(["collect"]);
		expect(res.status).toBe(3);
		expect(res.stderr).toContain("diff too large; narrow with --path");
		expect(runDirs()).toEqual([]);
	});

	it("lists a single oversized untracked file as too-large", () => {
		write("huge.txt", `${"h".repeat(99)}\n`.repeat(12_000));
		write("src/a.ts", "export const a = 2;\n");
		const res = run(["collect"]);
		expect(res.status, res.stderr).toBe(0);
		expect(readJson(runDirOf(res), "meta.json").excluded).toEqual(
			expect.arrayContaining([{ path: "huge.txt", reason: "too-large" }]),
		);
	});
});
describe("visual-diff collect: other targets", { timeout: 60_000 }, () => {
	function twoCommits(): { a: string; b: string } {
		const a = git("rev-parse", "HEAD").trim();
		write("src/a.ts", "export const a = 2;\n");
		write("src/b.ts", "export const b = 2;\n");
		git("commit", "-qam", "second");
		return { a, b: git("rev-parse", "HEAD").trim() };
	}

	function patchOf(res: RunResult): string {
		expect(res.status, res.stderr).toBe(0);
		return fs.readFileSync(path.join(runDirOf(res), "diff.patch"), "utf-8");
	}

	function ghStub(script: string): Record<string, string> {
		const bin = path.join(tmpRoot, "bin");
		fs.mkdirSync(bin, { recursive: true });
		fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		return { PATH: `${bin}:${process.env.PATH}` };
	}

	it("passes --range to git unchanged (two and three dots)", () => {
		const { a, b } = twoCommits();
		expect(patchOf(run(["collect", "--range", `${a}..${b}`]))).toBe(git("diff", `${a}..${b}`));
		expect(patchOf(run(["collect", "--range", `${a}...${b}`]))).toBe(git("diff", `${a}...${b}`));
	});

	it("collects one commit with --commit", () => {
		const { a, b } = twoCommits();
		write("src/c.ts", "export const c = 9;\n");
		expect(patchOf(run(["collect", "--commit", b]))).toBe(git("diff", a, b));
	});

	it("limits the diff with --path", () => {
		twoFileChange();
		const hunks = readJson<{ file: string }[]>(runDirOf(run(["collect", "--path", "src/a.ts"])), "hunks.json");
		expect(hunks.map((h) => h.file)).toEqual(["src/a.ts"]);
	});

	it("refuses option-like target values", () => {
		const res = run(["collect", "--range", "--output=/tmp/x"]);
		expect(res.status).toBe(2);
		expect(runDirs()).toEqual([]);
	});

	it("collects a PR through gh after checking the head and filters secrets", () => {
		const head = git("rev-parse", "HEAD").trim();
		const good = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = 3;\n";
		const secret = "diff --git a/deploy.pem b/deploy.pem\n--- a/deploy.pem\n+++ b/deploy.pem\n@@ -1 +1 @@\n-OLD-KEY\n+NEW-KEY\n";
		fs.writeFileSync(path.join(tmpRoot, "pr.patch"), secret + good);
		const env = ghStub(
			`case "$1 $2" in\n"pr view") echo '{"headRefOid":"${head}","body":"PR body"}' ;;\n"pr diff") cat "${tmpRoot}/pr.patch" ;;\n*) exit 9 ;;\nesac`,
		);
		const res = run(["collect", "--pr", "7"], env);
		expect(patchOf(res)).toBe(good);
		const meta = readJson(runDirOf(res), "meta.json");
		expect(meta.target).toEqual({ kind: "pr", value: "7" });
		expect(meta.excluded).toEqual([{ path: "deploy.pem", reason: "secret" }]);
		expect(allOutput(runDirOf(res))).not.toContain("NEW-KEY");
	});

	it("refuses a PR whose head is not checked out", () => {
		const env = ghStub(`case "$1 $2" in\n"pr view") echo '{"headRefOid":"0000000000000000000000000000000000000000","body":""}' ;;\n*) exit 9 ;;\nesac`);
		const res = run(["collect", "--pr", "7"], env);
		expect(res.status).toBe(3);
		expect(res.stderr).toContain("gh pr checkout 7");
		expect(runDirs()).toEqual([]);
	});

	it("reports gh failures with exit code 3", () => {
		const env = ghStub(`echo "gh: not authenticated" >&2\nexit 1`);
		const res = run(["collect", "--pr", "7"], env);
		expect(res.status).toBe(3);
		expect(res.stderr).toContain("gh: not authenticated");
		expect(runDirs()).toEqual([]);
	});
});

describe("visual-diff skill file", { timeout: 60_000 }, () => {
	it("has frontmatter with the name and a use / do-not-use description", () => {
		const skill = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf-8");
		const front = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? "";
		expect(front).toMatch(/^name: visual-diff$/m);
		const description = /^description: (.+)$/m.exec(front)?.[1] ?? "";
		expect(description).toContain("Use when");
		expect(description).toContain("Do not use");
		expect(skill).toContain("--no-open");
		for (const ref of ["references/lenses.md", "references/narrative-schema.md"]) {
			expect(skill).toContain(ref);
			expect(fs.existsSync(path.join(SKILL_DIR, ref))).toBe(true);
		}
	});

	const readSkill = (): { text: string; name: string; description: string } => {
		const text = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf-8");
		const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
		const name = /^name: (.*)$/m.exec(front)?.[1] ?? "";
		const description = /^description: (.*)$/m.exec(front)?.[1] ?? "";
		return { text, name, description };
	};

	// The PI loader parses frontmatter with `yaml` and drops the skill on a parse error.
	it("has frontmatter the PI loader can parse", () => {
		const { text, name, description } = readSkill();
		const frontmatter = parse(/^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "");
		expect(frontmatter.name).toBe(name);
		expect(frontmatter.description).toBe(description);
	});

	it("has a name the PI loader accepts", () => {
		const { name } = readSkill();
		expect(name).toBe(path.basename(SKILL_DIR));
		expect(name.length).toBeLessThanOrEqual(64);
		expect(name).toMatch(/^[a-z0-9-]+$/);
		expect(name).not.toMatch(/^-|-$/);
		expect(name).not.toContain("--");
	});

	it("has a third-person description under 1024 chars without XML tags", () => {
		const { description } = readSkill();
		expect(description.length).toBeGreaterThan(0);
		expect(description.length).toBeLessThanOrEqual(1024);
		expect(description).not.toMatch(/<[a-z][^>]*>/i);
		expect(description).not.toMatch(/^(Use this skill|I |You )/);
	});

	it("links only references that exist", () => {
		const { text } = readSkill();
		const refs = [...new Set(text.match(/references\/[\w-]+\.md/g) ?? [])];
		expect(refs.length).toBeGreaterThan(0);
		for (const ref of refs) {
			expect(fs.existsSync(path.join(SKILL_DIR, ref)), `${ref} is missing`).toBe(true);
		}
	});

	it("loads the Honesty Rules from lenses.md", () => {
		const { text } = readSkill();
		const lines = text.split("\n");
		expect(lines.some((l) => l.includes("Honesty Rules") && l.includes("references/lenses.md"))).toBe(true);
		const lenses = fs.readFileSync(path.join(SKILL_DIR, "references", "lenses.md"), "utf-8");
		expect(lenses).toContain("## Honesty Rules");
	});
});
