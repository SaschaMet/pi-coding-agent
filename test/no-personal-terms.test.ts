import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The term list lives outside this repo (in a private overlay), so the public tree never names what it hides.
// Every term used in this file is made up.
const SELF = "test/no-personal-terms.test.ts";
const repoRoot = path.resolve(import.meta.dirname, "..");

function termsFileFromEnv(env: NodeJS.ProcessEnv): string | undefined {
	const value = env.PI_PERSONAL_TERMS;
	return value ? value : undefined;
}

// An unreadable file or a list with no term throws: a guard that silently checks nothing is worse than a red run.
function readTerms(file: string): string[] {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		throw new Error(`PI_PERSONAL_TERMS names ${file}, which cannot be read: ${(error as Error).message}`);
	}
	const terms = text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"));
	if (terms.length === 0) throw new Error(`PI_PERSONAL_TERMS names ${file}, which holds no term`);
	return terms;
}

// One line per hit: file, line number and the listed term. The matched line itself is never printed.
// A term in a tracked path leaks as surely as one in the content, so names count too (`path: term`).
function findHits(cwd: string, terms: string[], selfPath = SELF): string[] {
	const hits: string[] = [];
	const listed = spawnSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (listed.status !== 0) throw new Error(`git ls-files failed (${listed.status}): ${listed.stderr.trim()}`);
	const tracked = listed.stdout.split("\0").filter((file) => file !== "" && file !== selfPath);
	for (const term of terms) {
		const needle = term.toLowerCase();
		for (const file of tracked) {
			if (file.toLowerCase().includes(needle)) hits.push(`${file}: ${term}`);
		}
		const res = spawnSync("git", ["grep", "-n", "-I", "-i", "-F", "-e", term, "--", ".", `:(exclude)${selfPath}`], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
		if (res.status === 1) continue;
		if (res.status !== 0) throw new Error(`git grep failed (${res.status}): ${res.stderr.trim()}`);
		for (const line of res.stdout.split("\n").filter(Boolean)) {
			const [file, lineNo] = line.split(":");
			hits.push(`${file}:${lineNo}: ${term}`);
		}
	}
	return hits;
}

const listFile = termsFileFromEnv(process.env);
// vitest swallows console output during collection, so the notice goes straight to stderr.
if (!listFile) process.stderr.write("\nSKIPPED: no-personal-terms (PI_PERSONAL_TERMS is not set)\n");

describe.skipIf(!listFile)("no personal terms in tracked files", () => {
	it("finds none", () => {
		const terms = readTerms(listFile as string);
		expect(findHits(repoRoot, terms), "personal terms in tracked files").toEqual([]);
	});
});

describe("term search helpers", () => {
	const tmpDirs: string[] = [];

	afterEach(() => {
		for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	function scratchRepo(files: Record<string, string>, untracked: Record<string, string> = {}): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-personal-terms-"));
		tmpDirs.push(dir);
		const git = (...args: string[]) => {
			const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
			expect(res.status, res.stderr).toBe(0);
		};
		git("init", "-q");
		const write = (rel: string, text: string) => {
			fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
			fs.writeFileSync(path.join(dir, rel), text);
		};
		for (const [rel, text] of Object.entries(files)) write(rel, text);
		if (Object.keys(files).length > 0) git("add", "--", ...Object.keys(files));
		for (const [rel, text] of Object.entries(untracked)) write(rel, text);
		return dir;
	}

	function termFile(text: string): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-personal-terms-list-"));
		tmpDirs.push(dir);
		const file = path.join(dir, "terms.txt");
		fs.writeFileSync(file, text);
		return file;
	}

	it("reports file, line and term for a planted term, whatever its letter case", () => {
		const repo = scratchRepo({ "docs/a.md": "first line\nsecond line mentions ZORBLAX here\n", "docs/b.md": "clean\n" });
		expect(findHits(repo, ["zorblax"])).toEqual(["docs/a.md:2: zorblax"]);
	});

	it("reports every term and every file that holds one", () => {
		const repo = scratchRepo({ "a.txt": "zorblax\n", "src/b.ts": "// quuxcorp and zorblax\n" });
		expect(findHits(repo, ["zorblax", "quuxcorp"]).sort()).toEqual(["a.txt:1: zorblax", "src/b.ts:1: zorblax", "src/b.ts:1: quuxcorp"].sort());
	});

	it("passes on a repo without any listed term", () => {
		const repo = scratchRepo({ "a.txt": "nothing to see\n", "b/c.ts": "export const x = 1;\n" });
		expect(findHits(repo, ["zorblax", "quuxcorp"])).toEqual([]);
	});

	it("treats a term literally, not as a pattern", () => {
		const repo = scratchRepo({ "a.txt": "plain text\n", "b.txt": "a.c and a+c\n" });
		expect(findHits(repo, ["a.c", "a+c", ".*"])).toEqual(["b.txt:1: a.c", "b.txt:1: a+c"]);
	});

	it("reports a tracked path that holds a term, whatever its letter case", () => {
		const repo = scratchRepo({ "docs/Zorblax-notes.md": "clean\n", "b.txt": "clean\n" });
		expect(findHits(repo, ["zorblax"])).toEqual(["docs/Zorblax-notes.md: zorblax"]);
	});

	it("reports a term in a folder name and in the content of the same file, once each", () => {
		const repo = scratchRepo({ "zorblax/a.txt": "mentions zorblax\n" });
		expect(findHits(repo, ["zorblax"]).sort()).toEqual(["zorblax/a.txt: zorblax", "zorblax/a.txt:1: zorblax"].sort());
	});

	it("matches a term in a path literally, not as a pattern", () => {
		const repo = scratchRepo({ "abc.txt": "clean\n", "a.c.txt": "clean\n" });
		expect(findHits(repo, ["a.c"])).toEqual(["a.c.txt: a.c"]);
	});

	it("ignores an untracked file whose name holds a term", () => {
		const repo = scratchRepo({ "a.txt": "clean\n" }, { "zorblax.txt": "clean\n" });
		expect(findHits(repo, ["zorblax"])).toEqual([]);
	});

	it("searches tracked files only", () => {
		const repo = scratchRepo({ "a.txt": "clean\n" }, { "scratch.txt": "zorblax\n" });
		expect(findHits(repo, ["zorblax"])).toEqual([]);
	});

	it("skips this test file and nothing else", () => {
		const repo = scratchRepo({ [SELF]: "zorblax\n", "test/other.test.ts": "zorblax\n", "docs/test/no-personal-terms.test.ts": "zorblax\n" });
		expect(findHits(repo, ["zorblax"]).sort()).toEqual(["docs/test/no-personal-terms.test.ts:1: zorblax", "test/other.test.ts:1: zorblax"]);
	});

	it("ignores comment lines, blank lines and surrounding spaces in the term file", () => {
		const file = termFile("# zorblax is a comment, not a term\n\n   \n  quuxcorp  \r\n#another\nwidget-9\n");
		expect(readTerms(file)).toEqual(["quuxcorp", "widget-9"]);
		const repo = scratchRepo({ "a.txt": "zorblax appears here\n" });
		expect(findHits(repo, readTerms(file))).toEqual([]);
	});

	it("fails, and names the file, when the term file cannot be read", () => {
		const missing = path.join(os.tmpdir(), "no-personal-terms-missing-xyz", "terms.txt");
		expect(() => readTerms(missing)).toThrow(missing);
	});

	it("fails when the term file holds no term", () => {
		expect(() => readTerms(termFile("# only a comment\n\n"))).toThrow(/no term/);
	});

	it("skips only when the variable is unset or empty", () => {
		expect(termsFileFromEnv({})).toBeUndefined();
		expect(termsFileFromEnv({ PI_PERSONAL_TERMS: "" })).toBeUndefined();
		expect(termsFileFromEnv({ PI_PERSONAL_TERMS: "/tmp/terms.txt" })).toBe("/tmp/terms.txt");
	});
});
