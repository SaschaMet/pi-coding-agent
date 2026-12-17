import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkPolicy, scanBlockMessage, scanText } from "../.pi/security/guard-core.ts";
import { policy } from "../.pi/security/policy.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// The shipped BIP39 list, read once. Phrases are built from it at run time, so no
// committed file ever holds a literal run of list words.
const words = fs
	.readFileSync(path.join(REPO_ROOT, ".pi/security/bip39-english.txt"), "utf8")
	.split("\n")
	.filter((line) => line !== "");

// A synthetic phrase: the stride is coprime with the list length, so every index is
// distinct for any count up to the list length. Never a real wallet phrase.
const phraseWords = (count: number): string[] => Array.from({ length: count }, (_, i) => words[(i * 389 + 7) % words.length]);
const phrase = (count: number): string => phraseWords(count).join(" ");

// The name and limits come from the policy, never from a literal: the rule may change
// them and these tests must follow.
const expectNoHit = (scan: ReturnType<typeof scanText>) => {
	expect(scan.blocked).not.toContain(policy.seedPhrase.name);
	expect(scan.warned).not.toContain(policy.seedPhrase.name);
};

describe("shipped word list", () => {
	it("ships the BIP39 English list in the shape the rule checks", () => {
		expect(words).toHaveLength(policy.seedPhrase.wordCount);
		expect(new Set(words).size).toBe(words.length);
		expect(words[0]).toBe("abandon");
		expect(words[words.length - 1]).toBe("zoo");
		expect([...words].sort()).toEqual(words);
		for (const word of words) expect(word).toMatch(/^[a-z]{3,8}$/);
	});
});

describe("seed phrase hits", () => {
	// The counts run from the minimum up: a phrase may be any multiple of the standard
	// lengths, and every one must hit.
	it.each([0, 3, 6, 9, 12])("blocks a %i-word phrase in prompt scope", (extra) => {
		const count = policy.seedPhrase.minRun + extra;
		const scan = scanText(phrase(count), policy);
		expect(scan.blocked).toContain(policy.seedPhrase.name);
	});

	it.each([
		["space", " "],
		["newline", "\n"],
		["tab", "\t"],
		["CRLF", "\r\n"],
		// A paste from a web page or a wallet app can carry non-ASCII spaces.
		["no-break space", "\u00a0"],
		["ideographic space", "\u3000"],
	])("blocks a %s-joined phrase", (_label, separator) => {
		const scan = scanText(phraseWords(policy.seedPhrase.minRun).join(separator), policy);
		expect(scan.blocked).toContain(policy.seedPhrase.name);
	});

	// "are:" ends with a colon, so it breaks the run; the phrase itself still hits.
	it("blocks a phrase embedded in surrounding prose", () => {
		const scan = scanText(`my words are: ${phrase(policy.seedPhrase.minRun)} thanks`, policy);
		expect(scan.blocked).toContain(policy.seedPhrase.name);
	});

	it("blocks a phrase with one repeated word", () => {
		// A real 12-word phrase repeats a word in about 3% of cases, so one repeat stays a hit.
		const indices = Array.from({ length: policy.seedPhrase.minDistinct }, (_, i) => (i * 389 + 7) % words.length);
		const tokens = [...indices.map((i) => words[i]), words[indices[0]]];
		expect(tokens).toHaveLength(policy.seedPhrase.minRun);
		expect(new Set(tokens).size).toBe(policy.seedPhrase.minDistinct);
		const scan = scanText(tokens.join(" "), policy);
		expect(scan.blocked).toContain(policy.seedPhrase.name);
	});

	it("blocks a synthetic phrase appended directly after a low-distinct run", () => {
		// The appended phrase alone holds a window of minRun distinct words, so the hit
		// does not need a separator between the run and the phrase.
		const distinct = policy.seedPhrase.minDistinct - 2;
		const indices = Array.from({ length: distinct }, (_, i) => (i * 389 + 7) % words.length);
		const run = Array.from({ length: 30 }, (_, i) => words[indices[i % distinct]]);
		const scan = scanText(`${run.join(" ")} ${phrase(policy.seedPhrase.minRun)}`, policy);
		expect(scan.blocked).toContain(policy.seedPhrase.name);
	});

	it("blocks an upper-case phrase", () => {
		const scan = scanText(phrase(policy.seedPhrase.minRun).toUpperCase(), policy);
		expect(scan.blocked).toContain(policy.seedPhrase.name);
	});

	it("blocks a Title Case phrase", () => {
		const title = phraseWords(policy.seedPhrase.minRun).map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");
		const scan = scanText(title, policy);
		expect(scan.blocked).toContain(policy.seedPhrase.name);
	});
});

describe("seed phrase non-hits", () => {
	it("does not hit a phrase one word short of the run", () => {
		expectNoHit(scanText(phrase(policy.seedPhrase.minRun - 1), policy));
	});

	it("does not hit a run split by a non-list token", () => {
		const tokens = [...phraseWords(6), "qzxv", ...phraseWords(6)];
		expectNoHit(scanText(tokens.join(" "), policy));
	});

	// Dictated prose: 13 list words in a row, but only 9 distinct per 12-word window.
	it("does not hit a sentence of list words that repeats too much", () => {
		expectNoHit(scanText("question what else you need you feel that ready then that ready okay", policy));
	});

	it("does not hit a phrase with only minDistinct - 1 distinct words", () => {
		const indices = Array.from({ length: policy.seedPhrase.minDistinct - 1 }, (_, i) => (i * 389 + 7) % words.length);
		const tokens = [...indices.map((i) => words[i]), words[indices[0]], words[indices[1]]];
		expect(tokens).toHaveLength(policy.seedPhrase.minRun);
		expect(new Set(tokens).size).toBe(policy.seedPhrase.minDistinct - 1);
		expectNoHit(scanText(tokens.join(" "), policy));
	});

	it("does not hit a long run that cycles through few distinct words", () => {
		const distinct = policy.seedPhrase.minDistinct - 2;
		const indices = Array.from({ length: distinct }, (_, i) => (i * 389 + 7) % words.length);
		const run = Array.from({ length: 30 }, (_, i) => words[indices[i % distinct]]);
		expectNoHit(scanText(run.join(" "), policy));
	});

	it.each([
		["comma-space", ", "],
		["comma", ","],
	])("does not hit a phrase joined by %s", (_label, separator) => {
		// Punctuation attached to a word makes it a non-list token, which resets the run.
		expectNoHit(scanText(phraseWords(policy.seedPhrase.minRun).join(separator), policy));
	});

	it("does not hit a phrase with a digit glued to one word", () => {
		const tokens = phraseWords(policy.seedPhrase.minRun);
		tokens[3] += "1";
		expectNoHit(scanText(tokens.join(" "), policy));
	});
});

describe("seed phrase scope", () => {
	it("warns instead of blocking in commit scope", () => {
		// A committed word list or fixture only warns: the commit must succeed.
		const scan = scanText(phrase(policy.seedPhrase.minRun), policy, "commit");
		expect(scan.warned).toContain(policy.seedPhrase.name);
		expect(scan.blocked).not.toContain(policy.seedPhrase.name);
	});
});

describe("seed phrase block message", () => {
	it("names the pattern without echoing the phrase", () => {
		const text = phrase(policy.seedPhrase.minRun);
		const scan = scanText(text, policy);
		const message = scanBlockMessage(scan, policy);
		expect(message).toContain(policy.seedPhrase.name);
		expect(message).not.toContain(text);
		const tokens = text.split(" ");
		for (let i = 0; i + 1 < tokens.length; i++) {
			expect(message, `pair ${i}`).not.toContain(`${tokens[i]} ${tokens[i + 1]}`);
		}
	});
});

describe("seed phrase scan cost", () => {
	it("scans a near-limit text of short runs in linear time", () => {
		const unit = `${phrase(policy.seedPhrase.minRun - 1)} qzxv `;
		const repeats = Math.floor((policy.maxScanChars - 1) / unit.length);
		const text = unit.repeat(repeats);
		expect(text.length).toBeLessThanOrEqual(policy.maxScanChars);
		const start = performance.now();
		const scan = scanText(text, policy);
		const elapsed = performance.now() - start;
		expectNoHit(scan);
		expect(elapsed).toBeLessThan(1000);
	});

	it("scans one huge letter token in linear time", () => {
		const text = "a".repeat(policy.maxScanChars);
		const start = performance.now();
		const scan = scanText(text, policy);
		const elapsed = performance.now() - start;
		expectNoHit(scan);
		expect(elapsed).toBeLessThan(1000);
	});
});

describe("seed phrase fail closed", () => {
	const brokenFiles: string[] = [];
	afterAll(() => {
		for (const file of brokenFiles) fs.rmSync(file, { force: true });
	});

	const writeBrokenList = (content: string): string => {
		const file = path.join(os.tmpdir(), `pi-seed-phrase-broken-${process.pid}-${brokenFiles.length}.txt`);
		fs.writeFileSync(file, content);
		brokenFiles.push(file);
		return file;
	};

	const ruleWithList = (wordListFile: string) => ({ ...policy, seedPhrase: { ...policy.seedPhrase, wordListFile } });

	it("keeps the policy self-check passing", () => {
		expect(() => checkPolicy(policy)).not.toThrow();
	});

	it("fails closed when the word list file is missing", () => {
		const missing = path.join(os.tmpdir(), `pi-seed-phrase-missing-${process.pid}.txt`);
		expect(fs.existsSync(missing)).toBe(false);
		expect(() => checkPolicy(ruleWithList(missing))).toThrow(/word list/);
	});

	it("fails closed when the word list holds the wrong number of words", () => {
		const file = writeBrokenList(words.slice(0, -1).join("\n") + "\n");
		expect(() => checkPolicy(ruleWithList(file))).toThrow(/word list/);
	});

	it("fails closed when the word list repeats a word", () => {
		const file = writeBrokenList([...words.slice(0, -1), words[0]].join("\n") + "\n");
		expect(() => checkPolicy(ruleWithList(file))).toThrow(/word list/);
	});

	it("throws from scanText when the rule's word list is broken", () => {
		// Callers already turn a throw into a drop or exit 2.
		const missing = path.join(os.tmpdir(), `pi-seed-phrase-missing-scan-${process.pid}.txt`);
		expect(() => scanText(phrase(policy.seedPhrase.minRun), ruleWithList(missing))).toThrow(/word list/);
	});
});