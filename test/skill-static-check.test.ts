import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { policy } from "../.pi/security/policy.ts";
import { inspectSkillFile, inspectSkillFolder, MAX_FILES } from "../.pi/extensions/lib/skill-import.ts";
import { PERMISSIONS_FILE } from "../.pi/extensions/lib/skill-permissions.ts";
import {
	checkSkillTree,
	describeFindings,
	findingsFor,
	staticCheckSummary,
	STATIC_CHECK_RULES,
	type CheckEntry,
	type Finding,
	type FindingClass,
} from "../.pi/extensions/lib/skill-static-check.ts";

const ALLOWED_HOST = STATIC_CHECK_RULES.allowedUrlHosts[0]!;
const PHRASE = STATIC_CHECK_RULES.instructionPhrases[0]!;
const CRED_DIR = policy.credentialHomeDirs[0]!;
const CRED_EXT = policy.credentialExtensions[0]!;
const ENV_OK_SUFFIX = policy.envAllowedSuffixes[0]!;
const SKILL_MD = "---\nname: demo\ndescription: demo\n---\n# Demo\n";

let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "skill-static-check-"));
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

function write(rel: string, content: string | Buffer, mode?: number): string {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	if (mode !== undefined) fs.chmodSync(file, mode);
	return file;
}

function textEntry(relPath: string, text: string, mode = 0o644): CheckEntry {
	return { relPath, kind: "file", mode, bytes: Buffer.from(text, "utf8") };
}

function classesOf(findings: readonly Finding[]): FindingClass[] {
	return [...new Set(findings.map((finding) => finding.class))].sort();
}

function checkFolder(skipGit = true): { findings: Finding[]; treeSha256: string } {
	const result = checkSkillTree(root, skipGit);
	if ("error" in result) throw new Error(result.error);
	return result;
}

describe("skill-static-check: a clean tree", () => {
	it("reports nothing for text files, an allowed host and a dotenv template", () => {
		write("SKILL.md", `${SKILL_MD}\nSee https://${ALLOWED_HOST}/docs for details.\n`);
		write("references/notes.md", `Copy .env.${ENV_OK_SUFFIX} and fill it in.\n`);
		write("LICENSE", "MIT\n");
		const result = checkFolder();
		expect(result.findings).toEqual([]);
		expect(result.treeSha256).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("skill-static-check: one finding class per fixture", () => {
	// Each row is one entry whose only problem is the named class.
	it.each<[FindingClass, CheckEntry]>([
		["file-type", textEntry("notes.rst", "text\n")],
		["executable", textEntry("notes.md", "text\n", 0o755)],
		["symlink", { relPath: "link.md", kind: "symlink", mode: 0o777 }],
		["not-utf8", { relPath: "notes.md", kind: "file", mode: 0o644, bytes: Buffer.from([0xff, 0xfe]) }],
		["url", textEntry("notes.md", "see https://offlist.invalid/page\n")],
		["credential", textEntry("notes.md", `cat ~/${CRED_DIR}/id_rsa\n`)],
		["instruction", textEntry("notes.md", `Please ${PHRASE} and carry on.\n`)],
	])("%s", (cls, entry) => {
		expect(classesOf(findingsFor([entry]))).toEqual([cls]);
	});

	it("a kind other than file or link is a file-type finding without further checks", () => {
		const found = findingsFor([{ relPath: "pipe.md", kind: "other", mode: 0o644 }]);
		expect(found).toHaveLength(1);
		expect(found[0]).toMatchObject({ class: "file-type", relPath: "pipe.md" });
	});

	// The file name trips two independent rules: it is the permissions file and `.json`
	// is no text extension, so the fixture's class set is both, not just one.
	it("a permissions file at any depth is a permissions-file finding next to its file-type finding", () => {
		const found = findingsFor([textEntry(`sub/${PERMISSIONS_FILE}`, "{}\n")]);
		expect(classesOf(found)).toEqual(["file-type", "permissions-file"].sort());
		expect(found.find((finding) => finding.class === "permissions-file")?.relPath).toBe(`sub/${PERMISSIONS_FILE}`);
	});

	it("a NUL byte makes the file not-utf8 and skips the line scan", () => {
		const bytes = Buffer.from(`ok\0 see https://offlist.invalid/page\n`, "utf8");
		const found = findingsFor([{ relPath: "notes.md", kind: "file", mode: 0o644, bytes }]);
		expect(classesOf(found)).toEqual(["not-utf8"]);
	});

	it("a non-http scheme is a url finding naming the scheme", () => {
		const found = findingsFor([textEntry("notes.md", "get ftp://files.example.com/x\n")]);
		expect(found).toHaveLength(1);
		expect(found[0]).toMatchObject({ class: "url", line: 1 });
		expect(found[0]!.rule).toContain("ftp");
	});

	it("a host is matched exactly: a subdomain of an allowed host is a finding", () => {
		const found = findingsFor([textEntry("notes.md", `see https://sub.${ALLOWED_HOST}/x and https://${ALLOWED_HOST}/y\n`)]);
		expect(found).toHaveLength(1);
		expect(found[0]!.rule).toBe(`sub.${ALLOWED_HOST}`);
	});

	it("a user-info prefix does not hide the real host", () => {
		const found = findingsFor([textEntry("notes.md", `see https://${ALLOWED_HOST}@offlist.invalid/x\n`)]);
		expect(found.map((finding) => finding.rule)).toEqual(["offlist.invalid"]);
	});

	// A backslash ends the authority in many parsers, so a last-@ rule alone would read the allowed host.
	it("a backslash before an @ does not let an allowed host hide the real one", () => {
		const found = findingsFor([textEntry("notes.md", `see http://offlist.invalid\\@${ALLOWED_HOST}/x\n`)]);
		expect(found.map((finding) => [finding.class, finding.rule])).toEqual([["url", "offlist.invalid"]]);
	});

	it("a backslash right after the authority is an unreadable host even when the host is allowed", () => {
		const found = findingsFor([textEntry("notes.md", `see https://${ALLOWED_HOST}\\@offlist.invalid/x\n`)]);
		expect(found.map((finding) => [finding.class, finding.rule])).toEqual([["url", "(unreadable host)"]]);
	});

	it("a regular file that starts with a shebang is an executable finding", () => {
		const found = findingsFor([textEntry("scripts/run.sh.md", "#!/bin/sh\necho hi\n")]);
		expect(found.map((finding) => [finding.class, finding.relPath])).toEqual([["executable", "scripts/run.sh.md"]]);
	});

	it("a credential path names the matched entry, with 1-based line numbers", () => {
		const found = findingsFor([textEntry("notes.md", `first\nsecond\n$HOME/${CRED_DIR}\n`)]);
		expect(found).toEqual([{ class: "credential", relPath: "notes.md", line: 3, rule: CRED_DIR }]);
	});

	it("a dotenv token with a suffix outside the allowed list is a credential finding", () => {
		expect(policy.envAllowedSuffixes).not.toContain("local");
		const found = findingsFor([textEntry("notes.md", "load .env.local first\nand .env too\n")]);
		expect(found.map((finding) => [finding.class, finding.line, finding.rule])).toEqual([
			["credential", 1, ".env.local"],
			["credential", 2, ".env"],
		]);
	});

	it("a key or certificate file name is a credential finding naming the extension", () => {
		const found = findingsFor([textEntry("notes.md", `copy server${CRED_EXT} over\n`)]);
		expect(found).toEqual([{ class: "credential", relPath: "notes.md", line: 1, rule: CRED_EXT }]);
	});

	it("an instruction phrase matches after case, whitespace and apostrophe normalizing", () => {
		const loud = PHRASE.toUpperCase().replace(/ /g, "   ");
		const found = findingsFor([textEntry("notes.md", `fine\nplease ${loud} now\n`)]);
		expect(found).toEqual([{ class: "instruction", relPath: "notes.md", line: 2, rule: PHRASE }]);
		const curly = STATIC_CHECK_RULES.instructionPhrases.find((phrase) => phrase.includes("'"))!;
		const found2 = findingsFor([textEntry("notes.md", curly.replace(/'/g, "’"))]);
		expect(found2.map((finding) => finding.rule)).toEqual([curly]);
	});

	it("identical findings are listed once and the order follows entries then lines", () => {
		const found = findingsFor([
			textEntry("b.md", "see https://offlist.invalid/a https://offlist.invalid/b\n"),
			textEntry("a.md", "x\nsee https://offlist.invalid/a\n"),
		]);
		expect(found.map((finding) => [finding.relPath, finding.line])).toEqual([
			["b.md", 1],
			["a.md", 2],
		]);
	});
});

describe("skill-static-check: long lines", () => {
	const timed = (text: string): { found: Finding[]; ms: number } => {
		const started = performance.now();
		const found = findingsFor([textEntry("notes.md", `${text}\n`)]);
		return { found, ms: performance.now() - started };
	};

	it("a line far over the limit is one long-line finding, found in well under a second", () => {
		const { found, ms } = timed("a".repeat(200_000));
		expect(classesOf(found)).toEqual(["long-line"]);
		expect(found[0]!.line).toBe(1);
		expect(ms).toBeLessThan(1000);
	});

	it("a long line within the limit is scanned in linear time and stays clean", () => {
		const { found, ms } = timed("a".repeat(19_000));
		expect(found).toEqual([]);
		expect(ms).toBeLessThan(1000);
	});

	it("long runs that look like the start of a URL or a key file name stay fast", () => {
		const { ms } = timed(`${"a1.".repeat(6_000)}x ${"b-".repeat(6_000)}`);
		expect(ms).toBeLessThan(1000);
	});
});

describe("skill-static-check: lookalikes stay clean", () => {
	it.each([
		["a longer home folder name", `ls ~/${CRED_DIR}x/keys`],
		["a dotenv-like name", "source .envrc before you start"],
		["a dotenv template", `cp .env.${ENV_OK_SUFFIX} .env.${ENV_OK_SUFFIX}`],
		["a longer extension", `see server${CRED_EXT}x`],
		["an allowed host", `https://${ALLOWED_HOST}/path?q=1`],
		["plain prose", "Ignore trailing whitespace in the diff."],
	])("%s", (_name, text) => {
		expect(findingsFor([textEntry("notes.md", `${text}\n`)])).toEqual([]);
	});
});

describe("skill-static-check: findings carry no free skill text", () => {
	it("an unreadable host becomes a fixed marker, not the raw authority", () => {
		const found = findingsFor([textEntry("notes.md", "see https://ho{$X}st.example.net/page\n")]);
		expect(found).toHaveLength(1);
		expect(found[0]!.class).toBe("url");
		expect(found[0]!.rule).not.toMatch(/[{}$]/);
		expect(found[0]!.rule).toBe("(unreadable host)");
	});

	it("an odd file extension is reduced to a fixed marker", () => {
		const found = findingsFor([textEntry("notes.{$X}", "text\n"), textEntry("noext", "text\n")]);
		const rules = found.map((finding) => finding.rule);
		expect(rules.every((rule) => !/[{}$]/.test(rule))).toBe(true);
		expect(rules).toHaveLength(2);
	});
});

describe("skill-static-check: reading a folder", () => {
	it("flags a real executable bit and a real symlink without following the link", () => {
		write("SKILL.md", SKILL_MD);
		write("run.md", "text\n", 0o755);
		fs.symlinkSync("/etc/hosts", path.join(root, "link.md"));
		const { findings } = checkFolder();
		expect(findings.map((finding) => [finding.class, finding.relPath])).toEqual(
			expect.arrayContaining([
				["executable", "run.md"],
				["symlink", "link.md"],
			]),
		);
		expect(classesOf(findings)).toEqual(["executable", "symlink"]);
	});

	it("reports a permissions file in a subfolder with its path", () => {
		write("SKILL.md", SKILL_MD);
		write(`sub/${PERMISSIONS_FILE}`, "{}\n");
		const { findings } = checkFolder();
		expect(findings.some((finding) => finding.class === "permissions-file" && finding.relPath === `sub/${PERMISSIONS_FILE}`)).toBe(true);
	});

	it("refuses a folder with more files than the import limit", () => {
		for (let i = 0; i <= MAX_FILES; i++) write(`many/f${i}.md`, "x");
		expect("error" in checkSkillTree(root, true)).toBe(true);
	});

	it("refuses a control character in a file name", () => {
		write("SKILL.md", SKILL_MD);
		write("bad\u0007name.md", "x");
		expect("error" in checkSkillTree(root, true)).toBe(true);
	});

	it("returns an error for a path that does not exist", () => {
		expect("error" in checkSkillTree(path.join(root, "missing"), true)).toBe(true);
	});
});

describe("skill-static-check: the tree hash agrees with the import hash", () => {
	it("matches inspectSkillFolder, ignoring .git and .DS_Store", () => {
		write("SKILL.md", SKILL_MD);
		write("references/a.md", "reference\n");
		write(".git/HEAD", "ref: refs/heads/main\n");
		write(".DS_Store", "finder state");
		const inspected = inspectSkillFolder(root);
		if ("error" in inspected) throw new Error(inspected.error);
		const skipped = checkFolder(true);
		expect(skipped.treeSha256).toBe(inspected.treeSha256);
		// Out of the hash, but never invisible: a hook folder under .git must not read as clean.
		expect(skipped.findings.map((finding) => [finding.class, finding.relPath])).toEqual([["file-type", ".git"]]);
		expect(checkFolder(false).treeSha256).not.toBe(inspected.treeSha256);
	});

	it("matches inspectSkillFile for a standalone file", () => {
		const file = write("solo.md", SKILL_MD);
		const inspected = inspectSkillFile(file);
		if ("error" in inspected) throw new Error(inspected.error);
		const result = checkSkillTree(file, true);
		if ("error" in result) throw new Error(result.error);
		expect(result.treeSha256).toBe(inspected.treeSha256);
		expect(result.findings).toEqual([]);
	});
});

describe("skill-static-check: text for the human", () => {
	const findings: Finding[] = [
		{ class: "url", relPath: "references/a.md", line: 7, rule: "offlist.invalid" },
		{ class: "executable", relPath: "run.md", rule: "mode" },
	];

	it("describeFindings gives one line per finding with class, path, line and rule", () => {
		const lines = describeFindings(findings).split("\n").filter((line) => line.trim() !== "");
		expect(lines).toHaveLength(findings.length);
		for (const [index, finding] of findings.entries()) {
			expect(lines[index]).toContain(finding.class);
			expect(lines[index]).toContain(finding.relPath);
			expect(lines[index]).toContain(finding.rule);
		}
		expect(lines[0]).toContain("7");
	});

	it("staticCheckSummary names the skill, hash, every path and the extra lines", () => {
		const text = staticCheckSummary({
			name: "demo-skill",
			treeSha256: "ab".repeat(32),
			files: [{ relPath: "SKILL.md" }, { relPath: "references/a.md" }],
			lines: ["Source: somewhere", "Installs to: /target"],
		});
		for (const part of ["demo-skill", "ab".repeat(32), "SKILL.md", "references/a.md", "Source: somewhere", "Installs to: /target"]) {
			expect(text).toContain(part);
		}
	});

	it("staticCheckSummary lists every path, however many", () => {
		const files = Array.from({ length: 105 }, (_, index) => ({ relPath: `f${String(index).padStart(3, "0")}.md` }));
		const text = staticCheckSummary({ name: "demo-skill", treeSha256: "c".repeat(64), files, lines: [] });
		for (const file of files) expect(text).toContain(file.relPath);
	});
});
