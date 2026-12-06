import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	SEATBELT_SAFE_PATH_CHARS,
	SEATBELT_STRING_MAX,
	auditSeatbeltRules,
	gitWriteDenyRules,
	seatbeltRuleLimitProblem,
} from "../.pi/extensions/lib/sandbox-bash.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const AGENT_DIR = "/Users/me/.pi/agent";

/** A letters-only path of exactly `n` chars; each component stays under macOS's 255-char name limit. */
function allLetterPath(n: number): string {
	const parts: string[] = [];
	for (let left = n - 1; left > 0; left -= 201) parts.push("a".repeat(Math.min(left, 200)));
	return `/${parts.join("/")}`;
}

/** Seatbelt's exit status for a profile: 65 is the parser's rejection ("Error reading string"). */

describe("Seatbelt string limit", () => {
	it("seatbeltRuleLimitProblem accepts a 1023-char regex and names the length for 1024", () => {
		const rule = (n: number) => `(deny file-write* (regex #"^${"a".repeat(n - 2)}$"))`;
		expect(seatbeltRuleLimitProblem([rule(SEATBELT_STRING_MAX)])).toBeUndefined();
		expect(seatbeltRuleLimitProblem([])).toBeUndefined();
		const folder = allLetterPath(260);
		const problem = seatbeltRuleLimitProblem([rule(SEATBELT_STRING_MAX + 1)], { label: "start folder", path: folder });
		expect(problem).toContain(`a Seatbelt rule is ${SEATBELT_STRING_MAX + 1} chars; macOS accepts at most ${SEATBELT_STRING_MAX}.`);
		expect(problem).toContain(`The start folder ${folder} is 260 chars.`);
		expect(problem).toContain(`${SEATBELT_SAFE_PATH_CHARS} chars always fit`);
		expect(problem).toContain(".worktrees/<short-name>");
		// Without a subject the message omits the folder sentence and still names the fix.
		expect(seatbeltRuleLimitProblem([rule(SEATBELT_STRING_MAX + 1)])).not.toContain("start folder");
	});

	it("seatbeltRuleLimitProblem reads literal and subpath strings too", () => {
		const over = "b".repeat(SEATBELT_STRING_MAX + 1);
		const fits = "b".repeat(SEATBELT_STRING_MAX);
		expect(seatbeltRuleLimitProblem([`(deny file-write* (literal "${over}"))`])).toContain(`Seatbelt rule is ${SEATBELT_STRING_MAX + 1} chars`);
		expect(seatbeltRuleLimitProblem([`(deny file-write* (subpath "${over}"))`])).toContain(`Seatbelt rule is ${SEATBELT_STRING_MAX + 1} chars`);
		expect(seatbeltRuleLimitProblem([`(deny file-write* (subpath "${fits}"))`, `(deny file-write* (literal "${fits}"))`])).toBeUndefined();
	});

	// Follow-up review: the message used to name the start folder even when the library path was
	// the long one. A list of subjects names the longest, so the fix advice points at the right folder.
	it("seatbeltRuleLimitProblem names the longest folder when given a list of subjects", () => {
		const rule = (n: number) => `(deny file-write* (regex #"^${"a".repeat(n - 2)}$"))`;
		const library = allLetterPath(300);
		const problem = seatbeltRuleLimitProblem([rule(SEATBELT_STRING_MAX + 1)], [
			{ label: "start folder", path: "/short" },
			{ label: "library repo", path: library },
		]);
		expect(problem).toContain(`The library repo ${library} is 300 chars.`);
		expect(problem).not.toContain("start folder");
		expect(problem).toContain("move the folder named above to a shorter path");
	});
});

describe("real Seatbelt parser (macOS canary)", () => {
	// 65 is the parser's rejection ("Error reading string"); 0 means applied and 71 parsed but refused by an outer sandbox.
	const skip = process.platform !== "darwin" || !fs.existsSync(SANDBOX_EXEC);
	const status = (rules: readonly string[]): number | null =>
		spawnSync(SANDBOX_EXEC, ["-p", `(version 1)(allow default)${rules.join("")}`, "/usr/bin/true"], { encoding: "utf8", timeout: 20_000 }).status;

	it.skipIf(skip)("Seatbelt parses the audit rules rendered for a 230-char all-letter cwd", () => {
		const rules = auditSeatbeltRules(allLetterPath(SEATBELT_SAFE_PATH_CHARS), AGENT_DIR) as string[];
		expect(rules.length).toBeGreaterThan(0);
		expect(status(rules)).not.toBe(65);
	});

	it.skipIf(skip)("Seatbelt parses the git write rules rendered for a 230-char all-letter cwd", () => {
		const rules = gitWriteDenyRules({ top: allLetterPath(SEATBELT_SAFE_PATH_CHARS), common: "/Users/h/p/.git", main: false, literals: [] }) as string[];
		expect(rules.length).toBeGreaterThan(0);
		expect(status(rules)).not.toBe(65);
	});

	it.skipIf(skip)("Seatbelt still rejects a 1024-char regex", () => {
		expect(status([`(deny file-write* (regex #"^${"a".repeat(SEATBELT_STRING_MAX - 1)}$"))`])).toBe(65);
	});
});

describe("docs", () => {
	it("gates-and-guards names the Seatbelt string limit and the fix", () => {
		const doc = fs.readFileSync(path.resolve(import.meta.dirname, "../docs/reference/gates-and-guards.md"), "utf8");
		const lines = doc.split("\n").filter((line) => line.includes(String(SEATBELT_STRING_MAX)));
		expect(lines.length).toBeGreaterThanOrEqual(2);
		expect(doc).toMatch(new RegExp(`start folder over ${SEATBELT_SAFE_PATH_CHARS} characters`));
		expect(doc).toContain(".worktrees/<short-name>");
	});
});
