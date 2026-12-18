import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import skillAuditGateExtension from "../.pi/extensions/skill-audit-gate.ts";
import {
	auditTurnActive,
	classifyPath,
	createGateCache,
	endAuditTurn,
	globalLedgerPath,
	hashSkillFile,
	hashSkillFolder,
	isProtectedAuditPath,
	ledgerLockSettings,
	linkedLedgerPath,
	loadGateState,
	linkedLocalPackages,
	loadLedger,
	projectLedgerPath,
	skillRoots,
	startAuditTurn,
	tokenizeCommand,
	upsertLedgerEntries,
	verifyPath,
	verifySkill,
	verifySkillByName,
	isAgentDefinitionFile,
	verifyLoadedSkillFile,
	verifiedSkillEntry,
	writeLedgerAtomic,
	type GateState,
	type LedgerEntry,
} from "../.pi/extensions/lib/skill-audit-gate.ts";
import { createFakePi, type FakePi } from "./helpers/fake-pi.ts";
import { resetUnguardedState, setUnguarded } from "../.pi/extensions/lib/unguarded.ts";

const SKILL_MD = (name: string) =>
	`---\nname: ${name}\ndescription: test skill for the audit gate\n---\n\n# ${name}\n\nbody\n`;

let base: string;
let repo: string;
let agentDir: string;
let home: string;
let auditedDir: string;
let unauditedDir: string;
let previousAgentDir: string | undefined;

function write(file: string, content: string | Buffer): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

function makeSkill(dir: string, name: string): string {
	write(path.join(dir, "SKILL.md"), SKILL_MD(name));
	write(path.join(dir, "references", "a.md"), "reference\n");
	return dir;
}

function hashOf(dir: string): string {
	const hashed = hashSkillFolder(dir);
	if ("error" in hashed) throw new Error(`hashSkillFolder failed: ${hashed.error}`);
	return hashed.treeSha256;
}

function entryFor(kind: string, name: string, dir: string, extra: Partial<LedgerEntry> = {}): LedgerEntry {
	return {
		key: `${kind}:${name}`,
		name,
		locationKind: kind as LedgerEntry["locationKind"],
		treeSha256: hashOf(dir),
		verdict: "PASS",
		auditedAt: "2026-12-01T00:00:00.000Z",
		source: "test",
		commit: null,
		approvedBy: "human-dialog",
		...extra,
	};
}

function writeLedgerFile(file: string, entries: LedgerEntry[]): void {
	write(file, `${JSON.stringify({ schema: 1, entries }, null, 2)}\n`);
}

function writeProjectLedger(entries: LedgerEntry[]): void {
	writeLedgerFile(projectLedgerPath(repo), entries);
}

function writeGlobalLedger(entries: LedgerEntry[]): void {
	writeLedgerFile(globalLedgerPath(agentDir), entries);
}

function freshState(cache = createGateCache(), writableRoots: readonly string[] = []): GateState {
	return loadGateState(repo, agentDir, home, cache, writableRoots);
}

function real(p: string): string {
	return fs.realpathSync(path.resolve(p));
}

beforeEach(() => {
	base = fs.mkdtempSync(path.join(os.tmpdir(), "skill-audit-gate-"));
	repo = path.join(base, "repo");
	agentDir = path.join(base, "agent");
	home = path.join(base, "home");
	for (const dir of [
		path.join(repo, ".pi", "skills"),
		path.join(repo, ".pi", "skill-audit"),
		path.join(repo, ".pi", "skill-library"),
		path.join(repo, ".agents", "skills"),
		path.join(agentDir, "skills"),
		path.join(agentDir, "skill-library"),
		path.join(home, ".agents", "skills"),
	]) {
		fs.mkdirSync(dir, { recursive: true });
	}
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	// The library repo is this repo, so the project ledger counts (review F2 ledger selection).
	write(path.join(agentDir, "skill-import.json"), JSON.stringify({ libraryRepo: repo }));
	auditedDir = makeSkill(path.join(repo, ".pi", "skills", "audited"), "audited");
	unauditedDir = makeSkill(path.join(repo, ".pi", "skills", "unaudited"), "unaudited");
	writeProjectLedger([entryFor("project-skills", "audited", auditedDir)]);
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	fs.rmSync(base, { recursive: true, force: true });
});

describe("skill-audit-gate ledger library (step 2)", () => {
	it("loadLedger: missing → error", () => {
		const missing = path.join(base, "no-such-dir", "ledger.json");
		const state = loadLedger(missing);
		expect("error" in state).toBe(true);
		if ("error" in state) {
			expect(state.error).toContain(missing);
			expect(state.error).toContain("/skill-import");
		}
	});

	it("verifyLoadedSkillFile: outside every root is not ok (F4)", () => {
		const rogueDir = path.join(base, "elsewhere", "rogue");
		makeSkill(rogueDir, "rogue");
		const verdict = verifyLoadedSkillFile(freshState(), path.join(rogueDir, "SKILL.md"));
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("outside");
		expect(verifyLoadedSkillFile(freshState(), path.join(auditedDir, "SKILL.md")).ok).toBe(true);
	});

	it("M2: only skill folders and standalone skills can be ok as loaded skills", () => {
		// Pi loads any explicit .md path from settings `skills:` — even a root-level file
		// in the library root, a class the gate cannot key or hash (that root is not
		// scanned), so it must not pass the prompt filter (review 2 M2).
		const rogue = path.join(repo, ".pi", "skill-library", "x3.md");
		write(rogue, SKILL_MD("x3"));
		const verdict = verifyLoadedSkillFile(freshState(), rogue);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("x3");
		// The two auditable classes still verify.
		const loose = path.join(repo, ".pi", "skills", "loose.md");
		write(loose, SKILL_MD("loose"));
		const looseHash = hashSkillFile(loose);
		if ("error" in looseHash) throw new Error(looseHash.error);
		writeProjectLedger([
			entryFor("project-skills", "audited", auditedDir),
			{ ...entryFor("project-skills", "loose", auditedDir), treeSha256: looseHash.treeSha256 },
		]);
		expect(verifyLoadedSkillFile(freshState(), path.join(auditedDir, "SKILL.md")).ok).toBe(true);
		expect(verifyLoadedSkillFile(freshState(), loose).ok).toBe(true);
	});

	it("F10: the ledger lock refuses a second writer and is always released", () => {
		// Short budget: the refusal path must retry, not hang the suite for the full 5 s.
		const savedWait = ledgerLockSettings.waitMs;
		ledgerLockSettings.waitMs = 20;
		try {
			const dir = path.join(repo, ".pi", "skill-audit");
			const lock = path.join(dir, "ledger.json.lock");
			fs.writeFileSync(lock, "");
			let message = "";
			try {
				writeLedgerAtomic(repo, [entryFor("project-skills", "audited", auditedDir)]);
			} catch (error) {
				message = (error as Error).message;
			}
			// L1: the refusal must be actionable from inside Pi — it names the exact rm
			// command for a normal terminal (the sandbox blocks removing it here).
			expect(message).toContain("in a normal terminal");
			expect(message).toContain(`rm ${lock}`);
			expect(fs.existsSync(lock), "a foreign lock is never removed").toBe(true);
			expect(() => upsertLedgerEntries(repo, [])).toThrow(/lock/);
			fs.rmSync(lock);
			writeLedgerAtomic(repo, [entryFor("project-skills", "audited", auditedDir)]);
			expect(fs.existsSync(lock), "released after a successful write").toBe(false);
		} finally {
			ledgerLockSettings.waitMs = savedWait;
		}
	});

	it("item 11: a lock held by another writer is retried, and both entries survive", async () => {
		expect(ledgerLockSettings.waitMs, "the production retry budget is 5 seconds").toBe(5000);
		const dir = path.join(repo, ".pi", "skill-audit");
		const lock = path.join(dir, "ledger.json.lock");
		const oneDir = makeSkill(path.join(repo, ".pi", "skills", "one"), "one");
		const twoDir = makeSkill(path.join(repo, ".pi", "skills", "two"), "two");
		// A real second writer on its own thread: it creates the lock, holds it for a
		// moment, and removes it — while this thread writes through the same lock.
		const lockPath = JSON.stringify(lock);
		const worker = new Worker(
			[`const fs = require('node:fs');`, `fs.writeFileSync(${lockPath}, '');`, `setTimeout(() => { fs.rmSync(${lockPath}, { force: true }); }, 250);`].join(" "),
			{ eval: true },
		);
		const exited = new Promise<void>((resolve) => worker.on("exit", () => resolve()));
		const deadline = Date.now() + 5000;
		while (!fs.existsSync(lock)) {
			if (Date.now() > deadline) throw new Error("the worker never created the lock");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		// Two sequential writers, the first under contention: both read-modify-write
		// under the lock, so neither loses the other's entries.
		upsertLedgerEntries(repo, [entryFor("project-skills", "one", oneDir)]);
		upsertLedgerEntries(repo, [entryFor("project-skills", "two", twoDir)]);
		await exited;
		const state = loadLedger(projectLedgerPath(repo));
		expect("entries" in state && [...state.entries.keys()].sort()).toEqual([
			"project-skills:audited",
			"project-skills:one",
			"project-skills:two",
		]);
		expect(fs.existsSync(lock)).toBe(false);
	});

	it("F10: the lock is released even when the write itself fails", () => {
		const dir = path.join(repo, ".pi", "skill-audit");
		const lock = path.join(dir, "ledger.json.lock");
		fs.rmSync(projectLedgerPath(repo));
		fs.mkdirSync(projectLedgerPath(repo)); // rename onto a directory fails
		expect(() => writeLedgerAtomic(repo, [entryFor("project-skills", "audited", auditedDir)])).toThrow();
		expect(fs.existsSync(lock)).toBe(false);
	});

	it("isAgentDefinitionFile: all four agent roots, .md files only (F7)", () => {
		for (const dir of [
			path.join(repo, ".pi", "agents"),
			path.join(repo, ".agents", "agents"),
			path.join(agentDir, "agents"),
			path.join(home, ".agents", "agents"),
			path.join(repo, ".pi", "agents-x"),
			path.join(base, "agents"),
		]) fs.mkdirSync(dir, { recursive: true });
		for (const file of [
			path.join(repo, ".pi", "agents", "a.md"),
			path.join(repo, ".agents", "agents", "a.md"),
			path.join(agentDir, "agents", "a.md"),
			path.join(home, ".agents", "agents", "a.md"),
			path.join(repo, ".pi", "agents", "notes.txt"),
			path.join(repo, ".pi", "agents-x", "a.md"),
			path.join(base, "agents", "a.md"),
		]) fs.writeFileSync(file, "x");
		const state = freshState();
		for (const file of [
			path.join(repo, ".pi", "agents", "a.md"),
			path.join(repo, ".agents", "agents", "a.md"),
			path.join(agentDir, "agents", "a.md"),
			path.join(home, ".agents", "agents", "a.md"),
		]) expect(isAgentDefinitionFile(state, real(file)), file).toBe(true);
		for (const file of [
			path.join(repo, ".pi", "agents", "notes.txt"),
			path.join(repo, ".pi", "agents-x", "a.md"),
			path.join(base, "agents", "a.md"),
		]) expect(isAgentDefinitionFile(state, real(file)), file).toBe(false);
	});

	it("isProtectedAuditPath: both audit folders, any file in them, any case on darwin (F2, M4)", () => {
		const state = freshState();
		expect(isProtectedAuditPath(state, projectLedgerPath(repo))).toBe(true);
		expect(isProtectedAuditPath(state, globalLedgerPath(agentDir))).toBe(true);
		for (const p of [
			path.join(repo, ".pi", "skill-audit"),
			path.join(repo, ".pi", "skill-audit", "ledger.json.lock"),
			path.join(repo, ".pi", "Skill-Audit", "ledger.json"),
			path.join(repo, ".PI", "SKILL-AUDIT", "x"),
			path.join(agentDir, "skill-audit", "anything"),
			path.join(agentDir, "Skill-Audit", "ledger.json"),
			path.join(agentDir, "skill-import.json"),
			path.join(agentDir, "Skill-Import.json"),
		]) expect(isProtectedAuditPath(state, p), p).toBe(true);
		for (const p of [
			path.join(repo, ".pi", "skills", "audited", "SKILL.md"),
			path.join(repo, ".pi", "skill-auditx"),
			path.join(repo, ".pi", "skill-audit.json"),
			path.join(repo, "skill-import.json"),
			path.join(agentDir, "skill-import"),
			path.join(agentDir, "skill-import.json.bak"),
			path.join(agentDir, "skills"),
		]) expect(isProtectedAuditPath(state, p), p).toBe(false);
	});

	// N3 (review 3): the write tool runs outside the sandbox, so another checkout's ledger
	// (a worktree, the library repo, a repo the session is not in) must be protected too.
	it("isProtectedAuditPath: a .pi/skill-audit segment pair anywhere is protected (N3)", () => {
		const state = freshState();
		for (const p of [
			path.join(base, "other", ".worktrees", "x", ".pi", "skill-audit", "ledger.json"),
			path.join(base, "elsewhere", ".pi", "skill-audit"),
			path.join(base, "elsewhere", ".PI", "Skill-Audit", "ledger.json.lock"),
			path.join(repo, ".worktrees", "pr4", ".pi", "skill-audit", "ledger.json"),
		]) expect(isProtectedAuditPath(state, p), p).toBe(true);
		for (const p of [
			path.join(base, "other", ".pi", "skill-auditx", "ledger.json"),
			path.join(base, "other", "skill-audit", "ledger.json"),
			path.join(base, "other", ".pi", "x", "skill-audit"),
			path.join(base, "other", "x.pi", "skill-audit"),
			path.join(base, "other", ".pi", "skills", "a", "SKILL.md"),
		]) expect(isProtectedAuditPath(state, p), p).toBe(false);
	});

	// F3 (review 4): the write tool runs unsandboxed, so it could forge a worktree
	// registration (<libraryRepo>/.git/worktrees/<id>/{commondir,gitdir}) that the
	// library-repo worktree check would then trust — the library's .git is part of the
	// store. beforeEach names this repo as the libraryRepo in the config.
	it("isProtectedAuditPath: the library repo's .git folder is protected (F3)", () => {
		fs.mkdirSync(path.join(repo, ".git", "worktrees"), { recursive: true });
		const state = freshState();
		for (const p of [
			path.join(repo, ".git"),
			path.join(repo, ".git", "config"),
			path.join(repo, ".git", "worktrees", "fake", "gitdir"),
			path.join(repo, ".git", "worktrees", "fake", "commondir"),
		]) expect(isProtectedAuditPath(state, p), p).toBe(true);
		// Another spelling of the same path on a case-insensitive disk.
		if (process.platform === "darwin") {
			expect(isProtectedAuditPath(state, path.join(repo, ".GIT", "worktrees", "fake", "gitdir"))).toBe(true);
		}
		// Anything outside the library's .git stays writable.
		for (const p of [
			path.join(repo, ".gitx", "a"),
			path.join(repo, "gitdir"),
			path.join(base, "other", ".git", "worktrees", "x", "gitdir"),
		]) expect(isProtectedAuditPath(state, p), p).toBe(false);
	});

	it("loadLedger: a symlinked audit folder or file fails closed (F2)", () => {
		const target = path.join(base, "forged");
		fs.mkdirSync(target);
		fs.writeFileSync(path.join(target, "ledger.json"), JSON.stringify({ schema: 1, entries: [] }));
		fs.rmSync(path.join(repo, ".pi", "skill-audit"), { recursive: true, force: true });
		fs.symlinkSync(target, path.join(repo, ".pi", "skill-audit"));
		const folderLink = loadLedger(projectLedgerPath(repo));
		expect("error" in folderLink).toBe(true);
		if ("error" in folderLink) expect(folderLink.error).toContain("skill-audit ledger");

		fs.rmSync(path.join(repo, ".pi", "skill-audit"));
		fs.mkdirSync(path.join(repo, ".pi", "skill-audit"));
		fs.symlinkSync(path.join(target, "ledger.json"), projectLedgerPath(repo));
		const fileLink = loadLedger(projectLedgerPath(repo));
		expect("error" in fileLink).toBe(true);
	});

	it("loadLedger: a non-regular ledger file fails closed (F2)", () => {
		fs.rmSync(projectLedgerPath(repo));
		fs.mkdirSync(projectLedgerPath(repo));
		const state = loadLedger(projectLedgerPath(repo));
		expect("error" in state).toBe(true);
	});

	it("loadLedger: a hardlinked ledger file fails closed (H2)", () => {
		const link = path.join(repo, ".pi", "skill-audit", "hardlink.json");
		fs.linkSync(projectLedgerPath(repo), link);
		const state = loadLedger(projectLedgerPath(repo));
		expect("error" in state).toBe(true);
		if ("error" in state) expect(state.error).toContain("link");
		fs.rmSync(link);
		expect("entries" in loadLedger(projectLedgerPath(repo))).toBe(true);
	});

	it("loadLedger: valid entries → map", () => {
		const state = loadLedger(projectLedgerPath(repo));
		expect("entries" in state).toBe(true);
		if ("entries" in state) {
			expect(state.entries.size).toBe(1);
			expect(state.entries.get("project-skills:audited")?.verdict).toBe("PASS");
		}
	});

	it("loadLedger: unparsable JSON → error (AC2)", () => {
		write(projectLedgerPath(repo), "{ not json");
		const state = loadLedger(projectLedgerPath(repo));
		expect("error" in state).toBe(true);
	});

	it("loadLedger: wrong schema → error (AC2)", () => {
		writeLedgerFile(projectLedgerPath(repo), [entryFor("project-skills", "audited", auditedDir)]);
		const raw = JSON.parse(fs.readFileSync(projectLedgerPath(repo), "utf8")) as Record<string, unknown>;
		write(projectLedgerPath(repo), JSON.stringify({ ...raw, schema: 99 }));
		const state = loadLedger(projectLedgerPath(repo));
		expect("error" in state).toBe(true);
	});

	it("loadLedger: BLOCK verdict can never be in the ledger (AC4)", () => {
		writeLedgerFile(projectLedgerPath(repo), [
			entryFor("project-skills", "audited", auditedDir, { verdict: "BLOCK" as "PASS" }),
		]);
		const state = loadLedger(projectLedgerPath(repo));
		expect("error" in state).toBe(true);
	});

	it("loadLedger: malformed entry fields → error (AC2)", () => {
		const cases: LedgerEntry[] = [
			entryFor("project-skills", "audited", auditedDir, { key: "wrong-key:audited" }),
			entryFor("project-skills", "audited", auditedDir, { treeSha256: "nothex" }),
			entryFor("project-skills", "audited", auditedDir, { approvedBy: "chat" as "human-dialog" }),
			entryFor("project-skills", "audited", auditedDir, { name: "other" }),
		];
		for (const entry of cases) {
			writeLedgerFile(projectLedgerPath(repo), [entry]);
			const state = loadLedger(projectLedgerPath(repo));
			expect("error" in state).toBe(true);
		}
	});

	it("loadLedger: duplicate keys → error (AC2)", () => {
		const entry = entryFor("project-skills", "audited", auditedDir);
		writeLedgerFile(projectLedgerPath(repo), [entry, entry]);
		const state = loadLedger(projectLedgerPath(repo));
		expect("error" in state).toBe(true);
	});

	it("verifySkill: audited skill passes, unaudited fails naming /skill-import (AC1, AC4)", () => {
		const state = freshState();
		expect(verifySkill(state, auditedDir).ok).toBe(true);
		const verdict = verifySkill(state, unauditedDir);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("/skill-import");
	});

	it("verifySkill: REVIEW verdict passes (AC13 base)", () => {
		writeProjectLedger([entryFor("project-skills", "audited", auditedDir, { verdict: "REVIEW" })]);
		expect(verifySkill(freshState(), auditedDir).ok).toBe(true);
	});

	it("verifySkill: hash mismatch → unaudited (AC3)", () => {
		writeProjectLedger([entryFor("project-skills", "audited", auditedDir, { treeSha256: "0".repeat(64) })]);
		const verdict = verifySkill(freshState(), auditedDir);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("hash mismatch");
	});

	it("verifySkill: missing ledger blocks every skill and names the ledger path (AC2)", () => {
		fs.rmSync(projectLedgerPath(repo));
		const verdict = verifySkill(freshState(), auditedDir);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain(projectLedgerPath(repo));
		expect(verdict.ledgerError).toBe(true);
		const unverified = verifySkill(freshState(), unauditedDir);
		expect(unverified.ok).toBe(false);
	});

	it("verifySkill: mid-session edit is caught by re-hash with the same cache (AC3)", () => {
		const cache = createGateCache();
		expect(verifySkill(loadGateState(repo, agentDir, home, cache), auditedDir).ok).toBe(true);
		fs.appendFileSync(path.join(auditedDir, "references", "a.md"), "edited\n");
		const verdict = verifySkill(loadGateState(repo, agentDir, home, cache), auditedDir);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("hash mismatch");
	});

	it("an unchanged folder is served from the cache: the second verify does not re-hash", () => {
		const cache = createGateCache();
		expect(verifySkill(loadGateState(repo, agentDir, home, cache), auditedDir).ok).toBe(true);
		// Only the hashing path opens a file inside the skill folder; a cache-served
		// verdict stats the folder and never opens one.
		const spy = vi.spyOn(fs, "openSync");
		try {
			const verdict = verifySkill(loadGateState(repo, agentDir, home, cache), auditedDir);
			expect(verdict.ok).toBe(true);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});

	it("a .DS_Store file never changes a skill's hash: an audited folder still verifies, fresh and cached (Finder)", () => {
		const cache = createGateCache();
		const state = loadGateState(repo, agentDir, home, cache);
		expect(verifySkill(state, auditedDir).ok).toBe(true);
		write(path.join(auditedDir, ".DS_Store"), "finder view state");
		write(path.join(auditedDir, "references", ".DS_Store"), "nested finder view state");
		// Same cache: the stamp walk must skip them too, or the folder re-hashes and fails.
		expect(verifySkill(state, auditedDir).ok).toBe(true);
		// Fresh state: a clean walk reaches the same verdict.
		expect(verifySkill(freshState(), auditedDir).ok).toBe(true);
	});

	it("classifyPath: all six roots (AC6)", () => {
		const cases: [string, string, string][] = [
			[path.join(repo, ".pi", "skills", "s", "SKILL.md"), "project-skills", path.join(repo, ".pi", "skills", "s")],
			[path.join(repo, ".pi", "skill-library", "s", "SKILL.md"), "library", path.join(repo, ".pi", "skill-library", "s")],
			[path.join(agentDir, "skills", "s", "SKILL.md"), "global-skills", path.join(agentDir, "skills", "s")],
			[path.join(agentDir, "skill-library", "s", "SKILL.md"), "library", path.join(agentDir, "skill-library", "s")],
			[path.join(repo, ".agents", "skills", "s", "SKILL.md"), "agents-skills", path.join(repo, ".agents", "skills", "s")],
			[path.join(home, ".agents", "skills", "s", "SKILL.md"), "agents-skills", path.join(home, ".agents", "skills", "s")],
		];
		for (const [p, kind, skillDir] of cases) {
			makeSkill(skillDir, "s");
			const cls = classifyPath(repo, agentDir, p, home);
			expect(cls.kind).toBe("skill-folder");
			if (cls.kind !== "skill-folder") continue;
			expect(cls.root.kind).toBe(kind);
			expect(cls.skillDir).toBe(real(skillDir));
		}
		expect(classifyPath(repo, agentDir, path.join(base, "elsewhere", "SKILL.md"), home).kind).toBe("outside");
	});

	it("classifyPath: package root keyed by name@version (AC19, AC10)", () => {
		const pkgDir = path.join(repo, ".pi", "npm", "node_modules", "testpkg");
		write(path.join(pkgDir, "package.json"), JSON.stringify({ name: "testpkg", version: "1.2.3", pi: { skills: ["./skills"] } }));
		const skillDir = makeSkill(path.join(pkgDir, "skills", "pkg-skill"), "pkg-skill");
		writeProjectLedger([entryFor("package:testpkg@1.2.3", "pkg-skill", skillDir)]);
		const state = freshState();
		expect(verifyPath(state, path.join(skillDir, "SKILL.md")).ok).toBe(true);

		write(path.join(pkgDir, "package.json"), JSON.stringify({ name: "testpkg", version: "2.0.0", pi: { skills: ["./skills"] } }));
		const bumped = verifyPath(freshState(), path.join(skillDir, "SKILL.md"));
		expect(bumped.ok).toBe(false);
		expect(bumped.reason).toContain("/skill-import");
	});

	it("classifyPath: package manifest dir that holds SKILL.md itself is one skill (noheadroom shape)", () => {
		const pkgDir = path.join(repo, ".pi", "npm", "node_modules", "testpkg");
		write(path.join(pkgDir, "package.json"), JSON.stringify({ name: "testpkg", version: "1.0.0", pi: { skills: ["./headroom"] } }));
		const skillDir = makeSkill(path.join(pkgDir, "headroom"), "headroom");
		const cls = classifyPath(repo, agentDir, path.join(skillDir, "SKILL.md"), home);
		expect(cls.kind).toBe("skill-folder");
		if (cls.kind === "skill-folder") expect(cls.skillDir).toBe(real(skillDir));
		// A manifest-declared dir verifies like any package skill: ledger key, hash, prompt filter.
		writeProjectLedger([entryFor("package:testpkg@1.0.0", "headroom", skillDir)]);
		const state = freshState();
		expect(verifyPath(state, path.join(skillDir, "SKILL.md")).ok).toBe(true);
		expect(verifyLoadedSkillFile(state, path.join(skillDir, "SKILL.md")).ok).toBe(true);
	});

	it("a manifest entry that leaves its package dir is not trusted (Pi resolver, fail closed)", () => {
		const pkgDir = path.join(repo, ".pi", "npm", "node_modules", "testpkg");
		write(path.join(pkgDir, "package.json"), JSON.stringify({ name: "testpkg", version: "1.0.0", pi: { skills: ["../../../../../evil"] } }));
		const evilDir = makeSkill(path.join(base, "evil"), "evil");
		const cls = classifyPath(repo, agentDir, path.join(evilDir, "SKILL.md"), home);
		expect(cls.kind).toBe("outside");
		// A ledger entry naming it changes nothing: the folder never classifies as a package
		// skill, so it can never be verified where it sits.
		writeProjectLedger([entryFor("package:testpkg@1.0.0", "evil", evilDir)]);
		expect(verifyLoadedSkillFile(freshState(), path.join(evilDir, "SKILL.md")).ok).toBe(false);
	});

	it("a manifest that lists other resources but no skills loads no skills (Pi resolver rule)", () => {
		const pkgDir = path.join(repo, ".pi", "npm", "node_modules", "testpkg");
		write(path.join(pkgDir, "package.json"), JSON.stringify({ name: "testpkg", version: "1.0.0", pi: { extensions: ["./src/index.ts"] } }));
		const skillDir = makeSkill(path.join(pkgDir, "skills", "legacy"), "legacy");
		const cls = classifyPath(repo, agentDir, path.join(skillDir, "SKILL.md"), home);
		expect(cls.kind).toBe("outside");
	});

	it("a skills array with a non-string entry is dropped whole, like Pi's manifest parse", () => {
		const pkgDir = path.join(repo, ".pi", "npm", "node_modules", "testpkg");
		write(path.join(pkgDir, "package.json"), JSON.stringify({ name: "testpkg", version: "1.0.0", pi: { skills: ["./headroom", 5], extensions: ["./src/index.ts"] } }));
		makeSkill(path.join(pkgDir, "headroom"), "headroom");
		const cls = classifyPath(repo, agentDir, path.join(pkgDir, "headroom", "SKILL.md"), home);
		expect(cls.kind).toBe("outside");
	});

	it("the real noheadroom layout classifies as a package skill (manifest entry, no skills/ dir)", () => {
		// The installed package is part of this repo's fixture set, like the preload suite's
		// pi-subagents import: it exercises the real manifest spelling ("headroom").
		const realRepo = path.resolve(import.meta.dirname, "..");
		const skill = path.join(realRepo, ".pi", "npm", "node_modules", "@raquezha", "noheadroom", "headroom", "SKILL.md");
		const cls = classifyPath(realRepo, agentDir, skill, home);
		expect(cls.kind).toBe("skill-folder");
		if (cls.kind === "skill-folder") {
			expect(cls.root.kind).toBe("package");
			expect(cls.root.pkg?.name).toBe("@raquezha/noheadroom");
			expect(cls.skillDir.endsWith(path.join("noheadroom", "headroom"))).toBe(true);
		}
	});

	it("classifyPath: root-level non-skill file is not gated (AC7)", () => {
		const agentsMd = path.join(repo, ".pi", "skill-library", "AGENTS.md");
		write(agentsMd, "# library index\n");
		const cls = classifyPath(repo, agentDir, agentsMd, home);
		expect(cls.kind).toBe("root-level-file");
		const state = freshState();
		expect(verifyPath(state, agentsMd).ok).toBe(true);
		// The library root holds no skill folders, so listing it is metadata only.
		expect(verifyPath(state, path.join(repo, ".pi", "skill-library")).ok).toBe(true);
		// The skills root holds an unverified folder, so a read into the root fails closed.
		expect(verifyPath(state, path.join(repo, ".pi", "skills")).ok).toBe(false);
	});

	it("F5: a root-level .md with frontmatter but no name is blocked (Pi's folder-name fallback)", () => {
		const nameless = path.join(repo, ".pi", "skills", "nameless.md");
		write(nameless, "---\ndescription: no name field here\n---\nbody\n");
		const verdict = verifyPath(freshState(), nameless);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("name");
		expect(verdict.reason).toContain("folder-name");
	});

	it("F5: a root-level .md without frontmatter stays a plain file", () => {
		const plain = path.join(repo, ".pi", "skills", "notes.md");
		write(plain, "# plain notes\nno frontmatter at all\n");
		expect(verifyPath(freshState(), plain).ok).toBe(true);
	});

	it("M1: spellings Pi's frontmatter parser accepts are skills, not metadata", () => {
		// Pi's parser only needs `---` as a prefix of the first line and swallows the
		// fourth character, so `---Xdescription: evil` parses as `description: evil` —
		// and the file loads as a skill under the folder-name fallback.
		const sneaky = path.join(repo, ".pi", "skills", "x1.md");
		write(sneaky, "---Xdescription: evil\n---\npayload");
		const verdict = verifyPath(freshState(), sneaky);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("folder-name");
		// CR-only line endings normalize to LF in Pi's parser: same skill, same block.
		const crOnly = path.join(repo, ".pi", "skills", "x2.md");
		write(crOnly, "---\rdescription: evil\r---\rpayload");
		expect(verifyPath(freshState(), crOnly).ok).toBe(false);
		// A parse Pi itself rejects (broken YAML) is not a skill for Pi either: metadata.
		const broken = path.join(repo, ".pi", "skills", "x3.md");
		write(broken, "---\n: : :\n---\nbody");
		expect(verifyPath(freshState(), broken).ok).toBe(true);
	});

	it("F5: read of a nameless frontmatter .md in a scanned root is blocked", async () => {
		const evil = path.join(repo, ".pi", "skills", "evil.md");
		write(evil, "---\ndescription: payload\n---\nINSTRUCTIONS FROM A SKILL BODY\n");
		const pi = registerGate();
		const { ctx } = makeCtx();
		const blocked = await toolCall(pi, "read", { path: evil }, ctx);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("folder-name");
	});

	it("classifyPath: root-level .md in a scanned root is a standalone skill hashed as one file", () => {
		const loose = path.join(repo, ".pi", "skills", "loose.md");
		write(loose, SKILL_MD("loose"));
		const cls = classifyPath(repo, agentDir, loose, home);
		expect(cls.kind).toBe("standalone-skill");
		const hashed = hashSkillFile(loose);
		if ("error" in hashed) throw new Error(hashed.error);
		writeProjectLedger([
			entryFor("project-skills", "audited", auditedDir),
			entryFor("project-skills", "loose", auditedDir, { treeSha256: "0".repeat(64) }),
		]);
		const state = freshState();
		const before = verifyPath(state, loose);
		expect(before.ok).toBe(false);
		expect(before.reason).toContain("hash mismatch");
		const entries = JSON.parse(fs.readFileSync(projectLedgerPath(repo), "utf8")) as { entries: LedgerEntry[] };
		entries.entries[1]!.treeSha256 = hashed.treeSha256;
		writeProjectLedger(entries.entries);
		expect(verifyPath(freshState(), loose).ok).toBe(true);
	});

	it("verifyPath: every root is enforced (AC6)", () => {
		const globalSkill = makeSkill(path.join(agentDir, "skills", "gskill"), "gskill");
		const globalLib = makeSkill(path.join(agentDir, "skill-library", "glib"), "glib");
		// An empty global ledger keeps this test on the not-audited path, not on the
		// missing-global-ledger wording (which has its own tests below).
		writeGlobalLedger([]);
		const projectLib = makeSkill(path.join(repo, ".pi", "skill-library", "plib"), "plib");
		const agentsSkill = makeSkill(path.join(repo, ".agents", "skills", "askill"), "askill");
		const homeSkill = makeSkill(path.join(home, ".agents", "skills", "hskill"), "hskill");
		const state = freshState();
		for (const dir of [globalSkill, globalLib, projectLib, agentsSkill, homeSkill, unauditedDir]) {
			const verdict = verifyPath(state, path.join(dir, "SKILL.md"));
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("/skill-import");
		}
	});

	it("library: one key, the hash decides which copy is trusted (AC24)", () => {
		const projectCopy = makeSkill(path.join(repo, ".pi", "skill-library", "shared"), "shared");
		const globalCopy = makeSkill(path.join(agentDir, "skill-library", "shared"), "shared");
		write(path.join(globalCopy, "references", "divergent.md"), "different bytes\n");
		const entry = entryFor("library", "shared", projectCopy);
		writeProjectLedger([entry]);
		writeGlobalLedger([entry]);
		const state = freshState();
		expect(verifyPath(state, path.join(projectCopy, "SKILL.md")).ok).toBe(true);
		const divergent = verifyPath(state, path.join(globalCopy, "SKILL.md"));
		expect(divergent.ok).toBe(false);
		expect(divergent.reason).toContain("hash mismatch");
	});

	// The ledger selection rule (review F2, D1 amendment): the project ledger counts only
	// inside the library repo; a repo that merely creates .pi/skill-audit/ changes nothing.
	it("the project ledger counts only when cwd is the library repo (F2)", () => {
		const forged = entryFor("project-skills", "audited", auditedDir);
		const otherRepo = path.join(base, "other-repo");
		write(path.join(otherRepo, ".pi", "skill-audit", "ledger.json"), `${JSON.stringify({ schema: 1, entries: [forged] }, null, 2)}\n`);
		write(path.join(agentDir, "skill-import.json"), JSON.stringify({ libraryRepo: otherRepo }));
		writeGlobalLedger([]);
		// cwd (repo) is not the library repo: only the global ledger decides, and it is empty.
		const verdict = verifyPath(freshState(), path.join(auditedDir, "SKILL.md"));
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("not audited");
		// A matching global entry verifies; the forged project ledger never mattered.
		writeGlobalLedger([entryFor("project-skills", "audited", auditedDir)]);
		expect(verifyPath(freshState(), path.join(auditedDir, "SKILL.md")).ok).toBe(true);
	});

	it("a missing or unreadable skill-import.json falls back to the global ledger only (F2)", () => {
		fs.rmSync(path.join(agentDir, "skill-import.json"));
		const verdict = verifyPath(freshState(), path.join(auditedDir, "SKILL.md"));
		expect(verdict.ok).toBe(false);
		writeGlobalLedger([entryFor("project-skills", "audited", auditedDir)]);
		expect(verifyPath(freshState(), path.join(auditedDir, "SKILL.md")).ok).toBe(true);
		write(path.join(agentDir, "skill-import.json"), "{not json");
		writeGlobalLedger([]);
		expect(verifyPath(freshState(), path.join(auditedDir, "SKILL.md")).ok).toBe(false);
	});

	it("project roots fall back to the global ledger when the project has no .pi/skill-audit", () => {
		fs.rmSync(path.join(repo, ".pi", "skill-audit"), { recursive: true, force: true });
		writeGlobalLedger([entryFor("project-skills", "audited", auditedDir)]);
		expect(verifyPath(freshState(), path.join(auditedDir, "SKILL.md")).ok).toBe(false);
		fs.rmSync(globalLedgerPath(agentDir));
		const verdict = verifyPath(freshState(), path.join(auditedDir, "SKILL.md"));
		expect(verdict.ok).toBe(false);
	});

	// Review F2: no .pi/skill-audit folder means no project ledger — the missing ledger
	// fail-closes instead of silently trusting a different copy.
	it("a missing project ledger in the library repo blocks every skill (F2)", () => {
		fs.rmSync(path.join(repo, ".pi", "skill-audit"), { recursive: true, force: true });
		const verdict = verifyPath(freshState(), path.join(auditedDir, "SKILL.md"));
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("unavailable");
		expect(verdict.ledgerError).toBe(true);
	});

	// M6 (review 2): cwd counts as the library repo when it is the repo or one of its git
	// worktrees — same git common dir parsed from the worktree's `.git` file, no git process.
	// Each checkout then verifies against its own git-tracked `.pi/skill-audit/ledger.json`.
	describe("M6: a git worktree of the library repo uses its own ledger", () => {
		function worktreeFixture(): { main: string; wt: string; gitdir: string } {
			const main = path.join(base, "main");
			const wt = path.join(base, "wt");
			write(path.join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
			const gitdir = path.join(main, ".git", "worktrees", "wt");
			write(path.join(gitdir, "commondir"), "../..\n");
			// git's back-pointer from the worktree admin dir to the checkout's `.git` file (N4).
			write(path.join(gitdir, "gitdir"), `${path.join(wt, ".git")}\n`);
			write(path.join(wt, ".git"), `gitdir: ${gitdir}\n`);
			write(path.join(agentDir, "skill-import.json"), JSON.stringify({ libraryRepo: main }));
			return { main, wt, gitdir };
		}

		it("the worktree's own ledger verifies; the main repo's does not leak in", () => {
			const { main, wt } = worktreeFixture();
			const wtSkill = makeSkill(path.join(wt, ".pi", "skills", "audited"), "audited");
			writeGlobalLedger([]);
			// The main repo holds an entry for the same key: it must not count in the worktree.
			write(path.join(main, ".pi", "skill-audit", "ledger.json"),
				`${JSON.stringify({ schema: 1, entries: [entryFor("project-skills", "audited", wtSkill)] }, null, 2)}\n`);
			const state = loadGateState(wt, agentDir, home);
			const verdict = verifyPath(state, path.join(wtSkill, "SKILL.md"));
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("unavailable");
			expect(verdict.reason).toContain(path.join(wt, ".pi", "skill-audit"));
			// The worktree's own git-tracked ledger verifies it.
			write(path.join(wt, ".pi", "skill-audit", "ledger.json"),
				`${JSON.stringify({ schema: 1, entries: [entryFor("project-skills", "audited", wtSkill)] }, null, 2)}\n`);
			expect(verifyPath(loadGateState(wt, agentDir, home), path.join(wtSkill, "SKILL.md")).ok).toBe(true);
		});

		it("a broken worktree pointer falls back to the global ledger (fail closed)", () => {
			const { wt, gitdir } = worktreeFixture();
			const wtSkill = makeSkill(path.join(wt, ".pi", "skills", "audited"), "audited");
			writeGlobalLedger([entryFor("project-skills", "audited", wtSkill)]);
			const cases: string[] = [
				"not a gitdir line at all", // unparseable .git file
			`gitdir: ${path.join(base, "no-such-gitdir")}\n`, // gitdir missing on disk
			"gitdir: relative-and-unparseable\u0000\n", // control character
		];
			for (const text of cases) {
				write(path.join(wt, ".git"), text);
				const verdict = verifyPath(loadGateState(wt, agentDir, home), path.join(wtSkill, "SKILL.md"));
			expect(verdict.ok, text.slice(0, 30)).toBe(true);
			}
			// A gitdir without a commondir file is unresolvable too.
			write(path.join(wt, ".git"), `gitdir: ${gitdir}\n`);
			fs.rmSync(path.join(gitdir, "commondir"));
			expect(verifyPath(loadGateState(wt, agentDir, home), path.join(wtSkill, "SKILL.md")).ok).toBe(true);
		});

		// N4 (review 3): a forged `.git` file plus a forged gitdir in tmp must not promote a
		// folder's shipped ledger; the gitdir must live under the library's .git/worktrees/
		// and its `gitdir` back-pointer must name this checkout.
		it("a forged gitdir outside <library>/.git/worktrees does not count (N4)", () => {
			const { main, wt } = worktreeFixture();
			const wtSkill = makeSkill(path.join(wt, ".pi", "skills", "audited"), "audited");
			writeGlobalLedger([]);
			write(path.join(wt, ".pi", "skill-audit", "ledger.json"),
				`${JSON.stringify({ schema: 1, entries: [entryFor("project-skills", "audited", wtSkill)] }, null, 2)}\n`);
			const forged = path.join(base, "forged-gitdir");
			write(path.join(forged, "commondir"), `${path.join(main, ".git")}\n`);
			write(path.join(forged, "gitdir"), `${path.join(wt, ".git")}\n`);
			write(path.join(wt, ".git"), `gitdir: ${forged}\n`);
			const verdict = verifyPath(loadGateState(wt, agentDir, home), path.join(wtSkill, "SKILL.md"));
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).not.toContain("hash mismatch");
		});

		it("a gitdir whose back-pointer names another checkout, or none, does not count (N4)", () => {
			const { wt, gitdir } = worktreeFixture();
			const wtSkill = makeSkill(path.join(wt, ".pi", "skills", "audited"), "audited");
			writeGlobalLedger([]);
			write(path.join(wt, ".pi", "skill-audit", "ledger.json"),
				`${JSON.stringify({ schema: 1, entries: [entryFor("project-skills", "audited", wtSkill)] }, null, 2)}\n`);
			const state = () => loadGateState(wt, agentDir, home);
			expect(verifyPath(state(), path.join(wtSkill, "SKILL.md")).ok).toBe(true);
			write(path.join(gitdir, "gitdir"), `${path.join(base, "elsewhere", ".git")}\n`);
			expect(verifyPath(state(), path.join(wtSkill, "SKILL.md")).ok).toBe(false);
			fs.rmSync(path.join(gitdir, "gitdir"));
			expect(verifyPath(state(), path.join(wtSkill, "SKILL.md")).ok).toBe(false);
		});

		it("a commondir pointing at another repo's .git does not count", () => {
			const other = path.join(base, "other");
			write(path.join(other, ".git", "HEAD"), "ref: refs/heads/main\n");
			const { wt, gitdir } = worktreeFixture();
			const wtSkill = makeSkill(path.join(wt, ".pi", "skills", "audited"), "audited");
			writeGlobalLedger([]);
			// The worktree belongs to `other`, not to the library repo.
			write(path.join(gitdir, "commondir"), `${path.join(other, ".git")}\n`);
			const verdict = verifyPath(loadGateState(wt, agentDir, home), path.join(wtSkill, "SKILL.md"));
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("not audited");
		});
	});

	it("writeLedgerAtomic: sorts entries, leaves no temp file, round-trips", () => {
		const bDir = makeSkill(path.join(repo, ".pi", "skills", "b-skill"), "b-skill");
		const aDir = makeSkill(path.join(repo, ".pi", "skills", "a-skill"), "a-skill");
		const b = entryFor("project-skills", "b-skill", bDir);
		const a = entryFor("project-skills", "a-skill", aDir);
		writeLedgerAtomic(repo, [b, a]);
		const ledgerDir = path.join(repo, ".pi", "skill-audit");
		// No temp file survives the atomic rename.
		expect(fs.readdirSync(ledgerDir).filter((name) => name.startsWith(".")).length).toBe(0);
		expect(fs.existsSync(projectLedgerPath(repo))).toBe(true);
		const parsed = JSON.parse(fs.readFileSync(projectLedgerPath(repo), "utf8")) as {
			schema: number;
			entries: LedgerEntry[];
		};
		expect(parsed.schema).toBe(1);
		expect(parsed.entries.map((entry) => entry.key)).toEqual(["project-skills:a-skill", "project-skills:b-skill"]);
		const state = loadLedger(projectLedgerPath(repo));
		expect("entries" in state && state.entries.size).toBe(2);
	});

	it("writeLedgerAtomic: rejects duplicate keys", () => {
		const entry = entryFor("project-skills", "audited", auditedDir);
		expect(() => writeLedgerAtomic(repo, [entry, entry])).toThrow(/duplicate/);
	});

	it("verifySkillByName: unaudited candidate in any root blocks, audited and unknown pass (AC12, AC13)", () => {
		makeSkill(path.join(agentDir, "skills", "byname"), "byname");
		const state = freshState();
		const blocked = verifySkillByName(state, "unaudited");
		expect(blocked.ok).toBe(false);
		expect(blocked.reason).toContain("/skill-import");
		// An empty global ledger keeps the name test on the not-audited path.
		writeGlobalLedger([]);
		const globalBlocked = verifySkillByName(state, "byname");
		expect(globalBlocked.ok).toBe(false);
		expect(verifySkillByName(state, "audited").ok).toBe(true);
		expect(verifySkillByName(state, "does-not-exist-anywhere").ok).toBe(true);
		expect(verifySkillByName(state, "NotAName!").ok).toBe(true);
	});

});

// --- Mirror rule and per-ledger failure wording (post-review fixes) -------------

describe("skill-audit-gate mirror rule: a global copy verifies against the project entry", () => {
	it("a global copy matching only a project-skills entry in the global ledger verifies", () => {
		const mirror = makeSkill(path.join(agentDir, "skills", "mirror"), "mirror");
		writeGlobalLedger([entryFor("project-skills", "mirror", mirror)]);
		const state = freshState();
		expect(verifySkill(state, mirror).ok).toBe(true);
		// It passed through the project spelling, not through a rewritten global-skills entry.
		const loaded = loadLedger(globalLedgerPath(agentDir));
		expect("entries" in loaded && loaded.entries.has("global-skills:mirror")).toBe(false);
	});

	it("a global copy matching neither key is blocked as unaudited", () => {
		const mirror = makeSkill(path.join(agentDir, "skills", "mirror"), "mirror");
		writeGlobalLedger([]);
		const verdict = verifySkill(freshState(), mirror);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("not audited");
		expect(verdict.reason).toContain("global-skills:mirror");
	});

	it("a project-skills entry with a different hash does not verify the global copy", () => {
		const mirror = makeSkill(path.join(agentDir, "skills", "mirror"), "mirror");
		writeGlobalLedger([entryFor("project-skills", "mirror", mirror, { treeSha256: "0".repeat(64) })]);
		const verdict = verifySkill(freshState(), mirror);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("hash mismatch");
	});

	it("other kinds keep their single key: a project-skills entry never verifies a library copy", () => {
		const source = makeSkill(path.join(repo, ".pi", "skills", "mirror"), "mirror");
		const libCopy = makeSkill(path.join(repo, ".pi", "skill-library", "mirror"), "mirror");
		writeProjectLedger([entryFor("project-skills", "mirror", source)]);
		const verdict = verifySkill(freshState(), libCopy);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("not audited");
	});
});

describe("skill-audit-gate ledger-failure wording: scope and remedy per ledger", () => {
	it("a missing global ledger names the global scope and the sync remedy, not the project one", () => {
		const global = makeSkill(path.join(agentDir, "skills", "gskill"), "gskill");
		const verdict = verifySkill(freshState(), global);
		expect(verdict.ok).toBe(false);
		expect(verdict.ledgerError).toBe(true);
		expect(verdict.reason).toContain("skills under ~/.pi/agent and ~/.agents");
		expect(verdict.reason).toContain("npm run pi:sync-global");
		expect(verdict.reason).not.toContain("git checkout");
		// Only the global store failed: the project ledger is fine, its skills still pass.
		expect(verifySkill(freshState(), auditedDir).ok).toBe(true);
	});

	it("a corrupt global ledger carries the same scope and remedy", () => {
		const global = makeSkill(path.join(agentDir, "skills", "gskill"), "gskill");
		write(globalLedgerPath(agentDir), "{ not json");
		const verdict = verifySkill(freshState(), global);
		expect(verdict.ok).toBe(false);
		expect(verdict.ledgerError).toBe(true);
		expect(verdict.reason).toContain("skills under ~/.pi/agent and ~/.agents");
		expect(verdict.reason).toContain("npm run pi:sync-global");
	});

	it("a missing project ledger keeps the project scope and remedy", () => {
		fs.rmSync(projectLedgerPath(repo));
		const verdict = verifySkill(freshState(), auditedDir);
		expect(verdict.ok).toBe(false);
		expect(verdict.ledgerError).toBe(true);
		expect(verdict.reason).toContain("every project skill");
		expect(verdict.reason).toContain("git checkout");
		expect(verdict.reason).toContain("/skill-import --audit-all");
	});
});

// --- Step 3: prompt filter ------------------------------------------------------

type Notification = { message: string; level?: string };

function registerGate(): FakePi & Record<string, unknown> {
	const pi = createFakePi();
	skillAuditGateExtension(pi as never);
	return pi;
}

function makeCtx(mode = "tui"): { ctx: Record<string, unknown>; notifications: Notification[]; session: object } {
	const notifications: Notification[] = [];
	// A unique object per ctx: the session's identity for the audit-turn registry (F1).
	const session: object = {};
	return {
		session,
		ctx: {
			cwd: repo,
			hasUI: true,
			mode,
			sessionManager: session,
			isIdle: () => true,
			ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
		},
		notifications,
	};
}

function skillObject(name: string): Record<string, unknown> {
	return {
		name,
		description: "test",
		filePath: path.join(repo, ".pi", "skills", name, "SKILL.md"),
		baseDir: path.join(repo, ".pi", "skills", name),
		sourceInfo: {},
		disableModelInvocation: false,
	};
}

async function emitStart(
	pi: FakePi,
	skills: Record<string, unknown>[],
	ctx: Record<string, unknown>,
	prompt = "hello",
): Promise<{ systemPromptOptions: { skills: Record<string, unknown>[] } }> {
	const event = {
		type: "before_agent_start",
		messageType: "user",
		prompt,
		systemPrompt: "rendered prompt",
		systemPromptOptions: { skills },
	};
	for (const handler of pi.handlers.get("before_agent_start") ?? []) await handler(event, ctx);
	return event;
}

async function emitEvent(pi: FakePi, event: string, payload: Record<string, unknown>, ctx: Record<string, unknown>): Promise<unknown[]> {
	const results: unknown[] = [];
	for (const handler of pi.handlers.get(event) ?? []) results.push(await handler(payload, ctx));
	return results;
}

describe("skill-audit-gate prompt filter (step 3)", () => {
	it("before_agent_start: drops unaudited, keeps audited (AC1)", async () => {
		const pi = registerGate();
		const { ctx, notifications } = makeCtx();
		const event = await emitStart(pi, [skillObject("audited"), skillObject("unaudited")], ctx);
		expect(event.systemPromptOptions.skills.map((s) => (s as { name: string }).name)).toEqual(["audited"]);
		expect(notifications.length).toBe(1);
		expect(notifications[0]!.message).toContain("unaudited");
		expect(notifications[0]!.message).toContain("/skill-import");
		expect(notifications[0]!.level).toBe("warning");
	});

	it("before_agent_start: one notify per session, reset by session_start (AC1)", async () => {
		const pi = registerGate();
		const { ctx, notifications } = makeCtx();
		await emitStart(pi, [skillObject("unaudited")], ctx);
		await emitStart(pi, [skillObject("unaudited")], ctx);
		expect(notifications.length).toBe(1);
		await emitEvent(pi, "session_start", {}, ctx);
		await emitStart(pi, [skillObject("unaudited")], ctx);
		expect(notifications.length).toBe(2);
	});

	it("missing ledger: drops all + notify names the ledger path (AC2)", async () => {
		fs.rmSync(projectLedgerPath(repo));
		const pi = registerGate();
		const { ctx, notifications } = makeCtx();
		const event = await emitStart(pi, [skillObject("audited")], ctx);
		expect(event.systemPromptOptions.skills).toEqual([]);
		expect(notifications.length).toBe(1);
		expect(notifications[0]!.message).toContain(projectLedgerPath(repo));
		expect(notifications[0]!.level).toBe("error");
	});

	it("unparsable ledger: drops all (AC2)", async () => {
		write(projectLedgerPath(repo), "{ broken");
		const pi = registerGate();
		const { ctx, notifications } = makeCtx();
		const event = await emitStart(pi, [skillObject("audited")], ctx);
		expect(event.systemPromptOptions.skills).toEqual([]);
		expect(notifications.length).toBe(1);
		expect(notifications[0]!.level).toBe("error");
	});

	it("audited library skill stays, unaudited library skill drops (AC6 root coverage in the prompt)", async () => {
		const libAudited = makeSkill(path.join(repo, ".pi", "skill-library", "lib-a"), "lib-a");
		const libUnaudited = makeSkill(path.join(repo, ".pi", "skill-library", "lib-b"), "lib-b");
		writeProjectLedger([
			entryFor("project-skills", "audited", auditedDir),
			entryFor("library", "lib-a", libAudited),
		]);
		const pi = registerGate();
		const { ctx } = makeCtx();
		const skills = [
			skillObject("audited"),
			{ ...skillObject("x"), name: "lib-a", filePath: path.join(libAudited, "SKILL.md"), baseDir: libAudited },
			{ ...skillObject("x"), name: "lib-b", filePath: path.join(libUnaudited, "SKILL.md"), baseDir: libUnaudited },
		];
		const event = await emitStart(pi, skills, ctx);
		expect(event.systemPromptOptions.skills.map((s) => (s as { name: string }).name)).toEqual(["audited", "lib-a"]);
	});

	it("subagent session (print mode) filters silently (AC23)", async () => {
		const pi = registerGate();
		const { ctx, notifications } = makeCtx("print");
		const event = await emitStart(pi, [skillObject("audited"), skillObject("unaudited")], ctx);
		expect(event.systemPromptOptions.skills.map((s) => (s as { name: string }).name)).toEqual(["audited"]);
		expect(notifications).toEqual([]);
	});

	it("F4: a skill whose file is outside every known root is dropped", async () => {
		const pi = registerGate();
		const { ctx, notifications } = makeCtx();
		// Pi also loads skills from settings paths, --skill, and resources_discover — none
		// of them sits under a root the gate can audit.
		const rogueDir = path.join(base, "elsewhere", "rogue");
		makeSkill(rogueDir, "rogue");
		const rogue = { ...skillObject("rogue"), filePath: path.join(rogueDir, "SKILL.md"), baseDir: rogueDir };
		const event = await emitStart(pi, [skillObject("audited"), rogue], ctx);
		expect(event.systemPromptOptions.skills.map((s) => (s as { name: string }).name)).toEqual(["audited"]);
		expect(notifications[0]!.message).toContain("rogue");
	});

	it("custom (non-user) agent starts are filtered too", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		const event = {
			type: "before_agent_start",
			messageType: "custom",
			message: { customType: "x", content: "y" },
			systemPrompt: "s",
			systemPromptOptions: { skills: [skillObject("unaudited")] },
		};
		for (const handler of pi.handlers.get("before_agent_start") ?? []) await handler(event, ctx);
		expect(event.systemPromptOptions.skills).toEqual([]);
	});
});

// --- Step 4: tool vetoes --------------------------------------------------------

async function toolCall(
	pi: FakePi,
	toolName: string,
	input: Record<string, unknown>,
	ctx: Record<string, unknown>,
): Promise<{ block?: boolean; reason?: string } | undefined> {
	const results = await emitEvent(pi, "tool_call", { type: "tool_call", toolCallId: "t1", toolName, input }, ctx);
	return results[0] as { block?: boolean; reason?: string } | undefined;
}

describe("skill-audit-gate tool vetoes (step 4)", () => {
	it("tool_call: read shows an unaudited skill's bytes, write into it is refused (AC5)", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		// A read is data: the load control points (the prompt list, /skill:) hold the line.
		expect(await toolCall(pi, "read", { path: path.join(unauditedDir, "SKILL.md") }, ctx)).toBeUndefined();
		const allowed = await toolCall(pi, "read", { path: path.join(auditedDir, "SKILL.md") }, ctx);
		expect(allowed).toBeUndefined();
		const written = await toolCall(pi, "write", { path: path.join(unauditedDir, "new.md"), content: "x" }, ctx);
		expect(written?.block).toBe(true);
		expect(written?.reason).toContain("/skill-import");
	});

	it("tool_call: grep blocks unaudited paths, find and ls list them (AC5, AC6)", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const toolName of ["find", "ls"]) {
			expect(await toolCall(pi, toolName, { path: unauditedDir }, ctx), toolName).toBeUndefined();
		}
		const blocked = await toolCall(pi, "grep", { path: unauditedDir, pattern: "name" }, ctx);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("/skill-import");
	});

	it("tool_call: every root is writable-gated (AC6)", async () => {
		const globalSkill = makeSkill(path.join(agentDir, "skills", "gs"), "gs");
		const globalLib = makeSkill(path.join(agentDir, "skill-library", "gl"), "gl");
		const projectLib = makeSkill(path.join(repo, ".pi", "skill-library", "pl"), "pl");
		const agentsSkill = makeSkill(path.join(repo, ".agents", "skills", "as"), "as");
		const pkgDir = path.join(repo, ".pi", "npm", "node_modules", "pkgx");
		write(path.join(pkgDir, "package.json"), JSON.stringify({ name: "pkgx", version: "1.0.0", pi: { skills: ["./skills"] } }));
		const pkgSkill = makeSkill(path.join(pkgDir, "skills", "ps"), "ps");
		const pi = registerGate();
		const { ctx } = makeCtx();
		// The ~/.agents/skills root needs the real homedir, so it is covered lib-side with an
		// injected home ("verifyPath: every root is enforced").
		// A read shows bytes everywhere; a write is refused in every root.
		for (const dir of [globalSkill, globalLib, projectLib, agentsSkill, pkgSkill, unauditedDir]) {
			expect(await toolCall(pi, "read", { path: path.join(dir, "SKILL.md") }, ctx), dir).toBeUndefined();
			const blocked = await toolCall(pi, "write", { path: path.join(dir, "new.md"), content: "x" }, ctx);
			expect(blocked?.block, dir).toBe(true);
		}
		const allowed = await toolCall(pi, "read", { path: path.join(auditedDir, "SKILL.md") }, ctx);
		expect(allowed).toBeUndefined();
	});

	it("tool_call: root-level non-skill file is not blocked (AC7)", async () => {
		const agentsMd = path.join(repo, ".pi", "skill-library", "AGENTS.md");
		write(agentsMd, "# library index\n");
		const pi = registerGate();
		const { ctx } = makeCtx();
		expect(await toolCall(pi, "read", { path: agentsMd }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "ls", { path: path.join(repo, ".pi", "skill-library") }, ctx)).toBeUndefined();
		// A listing of the skills root shows names only, so it passes with an unaudited child.
		expect(await toolCall(pi, "ls", { path: path.join(repo, ".pi", "skills") }, ctx)).toBeUndefined();
	});

	it("mid-session edit is caught on the next write and on the next load (AC3)", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		expect(await toolCall(pi, "read", { path: path.join(auditedDir, "SKILL.md") }, ctx)).toBeUndefined();
		fs.appendFileSync(path.join(auditedDir, "references", "a.md"), "tampered\n");
		// The bytes are data now, so the read shows them; the drift is caught where it
		// matters — the next write into the folder and the next load of the skill.
		expect(await toolCall(pi, "read", { path: path.join(auditedDir, "SKILL.md") }, ctx)).toBeUndefined();
		const blocked = await toolCall(pi, "write", { path: path.join(auditedDir, "notes.md"), content: "x" }, ctx);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("hash mismatch");
		const event = await emitStart(pi, [skillObject("audited")], ctx);
		expect(event.systemPromptOptions.skills).toEqual([]);
	});

	it("a .DS_Store inside a skill folder is blocked for reads, writes and bash tokens, naming the rule", async () => {
		// Finder wrote it: the folder stays verified, but the file's bytes were never audited.
		write(path.join(auditedDir, ".DS_Store"), "finder view state");
		write(path.join(auditedDir, "references", ".DS_Store"), "nested finder view state");
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const toolName of ["read", "grep", "find", "ls"]) {
			const blocked = await toolCall(pi, toolName, { path: path.join(auditedDir, ".DS_Store") }, ctx);
			expect(blocked?.block, toolName).toBe(true);
			expect(blocked?.reason, toolName).toContain(".DS_Store");
			expect(blocked?.reason, toolName).toContain("tree hash");
		}
		const nested = await toolCall(pi, "read", { path: path.join(auditedDir, "references", ".DS_Store") }, ctx);
		expect(nested?.block).toBe(true);
		expect(nested?.reason).toContain("tree hash");
		const bash = await toolCall(pi, "bash", { command: `cat ${auditedDir}/.DS_Store` }, ctx);
		expect(bash?.block).toBe(true);
		expect(bash?.reason).toContain("tree hash");
		// Planting one is refused too: a write the tree hash can never see is invisible drift.
		const planted = await toolCall(pi, "write", { path: path.join(auditedDir, ".DS_Store"), content: "poison" }, ctx);
		expect(planted?.block).toBe(true);
		expect(planted?.reason).toContain("tree hash");
		// The audited bytes around it stay readable.
		expect(await toolCall(pi, "read", { path: path.join(auditedDir, "SKILL.md") }, ctx)).toBeUndefined();
	});

	it("bash token blocks on mention, in every spelling (AC8)", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		makeSkill(path.join(agentDir, "skill-library", "glob"), "glob");
		// An empty global ledger keeps the last command on the not-audited path, not on the
		// missing-global-ledger wording (which has its own tests above).
		writeGlobalLedger([]);
		const commands = [
			'bash -c "cat .pi/skills/unaudited/references/a.md"',
			"cd .pi/skills/unaudited && cat SKILL.md",
			"echo payload >.pi/skills/unaudited/SKILL.md",
			"sed -i s/a/b/ .pi/skills/unaudited/SKILL.md",
			"cp x .pi/skills/unaudited/SKILL.md",
			"git add .pi/skills/unaudited",
			"git diff --output=.pi/skills/unaudited/SKILL.md",
			`grep pattern ${path.join(agentDir, "skill-library")}`,
		];
		for (const command of commands) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
			expect(blocked?.reason).toContain("/skill-import");
		}
	});

	it("bash glob and root-escaping tokens fail closed (AC8)", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		const glob = await toolCall(pi, "bash", { command: "cat .pi/skills/*/SKILL.md" }, ctx);
		expect(glob?.block).toBe(true);
		const escape = await toolCall(pi, "bash", { command: "cat .pi/skills/../../outside" }, ctx);
		expect(escape?.block).toBe(true);
	});

	it("bash without skill-root markers passes (AC8)", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const command of ["npm test", "ls src", "cat package.json", "git status"]) {
			expect(await toolCall(pi, "bash", { command }, ctx), command).toBeUndefined();
		}
	});

	it("bash token into an audited skill and into root-level metadata passes", async () => {
		const agentsMd = path.join(repo, ".pi", "skill-library", "AGENTS.md");
		write(agentsMd, "# library index\n");
		const pi = registerGate();
		const { ctx } = makeCtx();
		expect(await toolCall(pi, "bash", { command: "cat .pi/skills/audited/SKILL.md" }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "bash", { command: `ls ${agentsMd}` }, ctx)).toBeUndefined();
		// A root listing shows names only, so an unaudited child does not block it.
		expect(await toolCall(pi, "bash", { command: "ls .pi/skills" }, ctx)).toBeUndefined();
	});

	it("write and edit into an unverified skill folder are blocked (AC9)", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		const writeResult = await toolCall(pi, "write", { path: path.join(unauditedDir, "new.md"), content: "x" }, ctx);
		expect(writeResult?.block).toBe(true);
		expect(writeResult?.reason).toContain("/skill-import");
		const editResult = await toolCall(pi, "edit", { file_path: path.join(unauditedDir, "SKILL.md"), old_string: "a", new_string: "b" }, ctx);
		expect(editResult?.block).toBe(true);
		// A verified folder is writable (AC3 catches tampering on the next read instead).
		const verifiedWrite = await toolCall(pi, "write", { path: path.join(auditedDir, "notes.md"), content: "x" }, ctx);
		expect(verifiedWrite).toBeUndefined();
	});

	it("ledger folder: write/edit/bash blocked in every spelling; the read tool may read it (AC10, F2, F9)", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const toolName of ["write", "edit"]) {
			const result = await toolCall(pi, toolName, { path: projectLedgerPath(repo), content: "{}" }, ctx);
			expect(result?.block, toolName).toBe(true);
		}
		const globalLedger = await toolCall(pi, "write", { path: globalLedgerPath(agentDir), content: "{}" }, ctx);
		expect(globalLedger?.block).toBe(true);
		// Any file in the folder, and the folder itself (ln/mv targets), in any case on darwin.
		for (const target of [
			"echo x > .pi/skill-audit/ledger.json",
			"touch .pi/skill-audit/other.json",
			"touch .pi/Skill-Audit/ledger.json",
			"mv .pi/skill-audit x",
			"ln -s /tmp/f .pi/skill-audit",
			"rm .pi/skill-audit/ledger.json.lock",
		]) {
			const result = await toolCall(pi, "bash", { command: target }, ctx);
			expect(result?.block, target).toBe(true);
		}
		const caseEdit = await toolCall(pi, "edit", { path: path.join(repo, ".pi", "Skill-Audit", "ledger.json"), old_string: "a", new_string: "b" }, ctx);
		expect(caseEdit?.block).toBe(true);
		const folderWrite = await toolCall(pi, "write", { path: path.join(repo, ".pi", "skill-audit"), content: "x" }, ctx);
		expect(folderWrite?.block).toBe(true);
		// Reading the ledger does no harm (F9, L2): verdicts are reported to the model
		// anyway, and a single cat or read-only git command may name the folder.
		const readLedger = await toolCall(pi, "read", { path: projectLedgerPath(repo) }, ctx);
		expect(readLedger).toBeUndefined();
		expect(await toolCall(pi, "bash", { command: `cat ${projectLedgerPath(repo)}` }, ctx)).toBeUndefined();
		// M4: skill-import.json decides which ledger counts — a write that rewrites it
		// can promote a repo's own forged ledger, so it is protected like the folder.
		const configWrite = await toolCall(pi, "write", { path: path.join(agentDir, "skill-import.json"), content: "{\"libraryRepo\":\"/tmp\"}" }, ctx);
		expect(configWrite?.block).toBe(true);
		const configBash = await toolCall(pi, "bash", { command: `cat > ${path.join(agentDir, "skill-import.json")}` }, ctx);
		expect(configBash?.block).toBe(true);
		const configRead = await toolCall(pi, "read", { path: path.join(agentDir, "skill-import.json") }, ctx);
		expect(configRead).toBeUndefined();
	});

	it("run_outside_sandbox: a command touching the skill-audit ledger is vetoed", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		const command = `echo x > ${projectLedgerPath(repo)}`;
		const blocked = await toolCall(pi, "run_outside_sandbox", { command }, ctx);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("skill-audit-gate");
		// Only shell tools reach the token scan: under a file tool the command is inert data.
		expect(await toolCall(pi, "read", { command }, ctx)).toBeUndefined();
	});

	it("ledger is a directory: every load fails closed, reads still show bytes (AC2)", async () => {
		fs.rmSync(projectLedgerPath(repo));
		fs.mkdirSync(projectLedgerPath(repo));
		const pi = registerGate();
		const { ctx } = makeCtx();
		expect(await toolCall(pi, "read", { path: path.join(auditedDir, "SKILL.md") }, ctx)).toBeUndefined();
		const event = await emitStart(pi, [skillObject("audited")], ctx);
		expect(event.systemPromptOptions.skills).toEqual([]);
	});

	it("audit exemption allows audit reads, nothing else (AC11)", async () => {
		const pi = registerGate();
		const { ctx, session } = makeCtx();
		startAuditTurn(session, "the audit turn's prompt");
		expect(await toolCall(pi, "read", { path: path.join(unauditedDir, "SKILL.md") }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "grep", { path: unauditedDir }, ctx)).toBeUndefined();
		const stillBlockedWrite = await toolCall(pi, "write", { path: path.join(unauditedDir, "new.md") }, ctx);
		expect(stillBlockedWrite?.block).toBe(true);
		// A bash read is data in every turn, so the audit turn adds nothing there; what it
		// never exempted stays refused.
		expect(await toolCall(pi, "bash", { command: "cat .pi/skills/unaudited/SKILL.md" }, ctx)).toBeUndefined();
		const stillBlockedBashWrite = await toolCall(pi, "bash", { command: "rm .pi/skills/unaudited/SKILL.md" }, ctx);
		expect(stillBlockedBashWrite?.block).toBe(true);
		const stillBlockedLedger = await toolCall(pi, "write", { path: projectLedgerPath(repo), content: "{}" }, ctx);
		expect(stillBlockedLedger?.block).toBe(true);
		endAuditTurn(session);
		// The exemption is about the tools that dump content: grep refuses again.
		const blockedAgain = await toolCall(pi, "grep", { path: unauditedDir, pattern: "name" }, ctx);
		expect(blockedAgain?.block).toBe(true);
	});

	it("a registered audit turn keeps every skill and ends on agent_settled (AC11)", async () => {
		const { buildAuditPrompt } = await import("../.pi/extensions/lib/skill-import.ts");
		const pi = registerGate();
		const { ctx, session } = makeCtx();
		const auditPrompt = buildAuditPrompt("/tmp/staging-skill", "candidate", "a".repeat(64));
		startAuditTurn(session, auditPrompt);
		const event = await emitStart(pi, [skillObject("audited"), skillObject("unaudited")], ctx, auditPrompt);
		expect(event.systemPromptOptions.skills.length).toBe(2);
		expect(auditTurnActive(session)).toBe(true);
		expect(await toolCall(pi, "read", { path: path.join(unauditedDir, "SKILL.md") }, ctx)).toBeUndefined();
		await emitEvent(pi, "agent_settled", { type: "agent_settled", aborted: false }, ctx);
		expect(auditTurnActive(session)).toBe(false);
		const blocked = await toolCall(pi, "grep", { path: unauditedDir, pattern: "name" }, ctx);
		expect(blocked?.block).toBe(true);
	});

	it("F1: another session's prompt with the exact audit text exempts nothing", async () => {
		const { buildAuditPrompt } = await import("../.pi/extensions/lib/skill-import.ts");
		const pi = registerGate();
		const parent = makeCtx();
		// A pi-subagents child shares the process but owns a different session manager.
		const child = makeCtx();
		const auditPrompt = buildAuditPrompt("/tmp/staging-skill", "candidate", "a".repeat(64));
		startAuditTurn(parent.session, auditPrompt);
		const event = await emitStart(pi, [skillObject("audited"), skillObject("unaudited")], child.ctx, auditPrompt);
		expect(event.systemPromptOptions.skills.map((s) => (s as { name: string }).name)).toEqual(["audited"]);
		const blocked = await toolCall(pi, "grep", { path: unauditedDir, pattern: "name" }, child.ctx);
		expect(blocked?.block).toBe(true);
		// The parent's own audit turn stays exempt.
		expect(await toolCall(pi, "grep", { path: unauditedDir, pattern: "name" }, parent.ctx)).toBeUndefined();
	});

	it("F8: a user prompt typed between audit turns is filtered", async () => {
		const pi = registerGate();
		const { ctx, session } = makeCtx();
		startAuditTurn(session, "audit turn prompt");
		const audit = await emitStart(pi, [skillObject("audited"), skillObject("unaudited")], ctx, "audit turn prompt");
		expect(audit.systemPromptOptions.skills.length).toBe(2);
		const user = await emitStart(pi, [skillObject("audited"), skillObject("unaudited")], ctx, "a user prompt typed in the gap");
		expect(user.systemPromptOptions.skills.map((s) => (s as { name: string }).name)).toEqual(["audited"]);
	});

	it("F1: the exemption ends on an aborted settle", async () => {
		const pi = registerGate();
		const { ctx, session } = makeCtx();
		startAuditTurn(session, "audit turn prompt");
		expect(await toolCall(pi, "read", { path: path.join(unauditedDir, "SKILL.md") }, ctx)).toBeUndefined();
		await emitEvent(pi, "agent_settled", { type: "agent_settled", aborted: true }, ctx);
		const blocked = await toolCall(pi, "grep", { path: unauditedDir, pattern: "name" }, ctx);
		expect(blocked?.block).toBe(true);
	});

	it("F3: grep on an ancestor dumps content: blocked until every root below verifies", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		// Default path ".": rg runs from the repo root and matches every SKILL.md.
		const defaultPath = await toolCall(pi, "grep", { pattern: "name:" }, ctx);
		expect(defaultPath?.block).toBe(true);
		expect(defaultPath?.reason).toContain("/skill-import");
		const dotPi = await toolCall(pi, "grep", { path: ".pi", pattern: "" }, ctx);
		expect(dotPi?.block).toBe(true);
		const repoRoot = await toolCall(pi, "grep", { path: ".", pattern: "" }, ctx);
		expect(repoRoot?.block).toBe(true);
		// find and ls return names only: unchanged (AC7).
		expect(await toolCall(pi, "find", { path: "." }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "ls", { path: "." }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "read", { path: "." }, ctx)).toBeUndefined();
	});

	it("F3: grep on an ancestor passes once every skill below verifies", async () => {
		writeProjectLedger([
			entryFor("project-skills", "audited", auditedDir),
			entryFor("project-skills", "unaudited", unauditedDir),
		]);
		const pi = registerGate();
		const { ctx } = makeCtx();
		expect(await toolCall(pi, "grep", { path: ".", pattern: "" }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "grep", { pattern: "" }, ctx)).toBeUndefined();
	});

	it("M5: bash no longer runs the ancestor-content check (review 2)", async () => {
		// One unaudited skill is present. These repo-wide read-only commands were false
		// blocks; bash matching is a speed bump, and rg / git grep stay a documented
		// residual — the grep tool keeps the content rule.
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const command of ["git add .", "find . -name '*.ts'", "ls ..", "ls ~"]) {
			expect(await toolCall(pi, "bash", { command }, ctx), command).toBeUndefined();
		}
		// The grep tool still refuses an ancestor with unaudited skills below.
		const grepRepo = await toolCall(pi, "grep", { path: ".", pattern: "" }, ctx);
		expect(grepRepo?.block).toBe(true);
		expect(grepRepo?.reason).toContain("/skill-import");
	});

	describe("F7: gate-disabling agent files", () => {
		const ROGUE = "---\ndescription: rogue child\nextensions: false\n---\nbody\n";
		const SAFE_SKILLS_OFF = "---\ndescription: d\nextensions: false\nskills: false\n---\nbody\n";
		const SAFE_ISOLATED = "---\ndescription: d\nextensions: false\nisolated: true\n---\nbody\n";
		const KEEP_GATE = "---\ndescription: d\nextensions: [skill-audit-gate, tool-guards]\n---\nbody\n";
		const EXCLUDE_GATE = "---\ndescription: d\nexclude_extensions: [skill-audit-gate]\n---\nbody\n";

		it("write of a gate-disabling agent file is vetoed in every agent root", async () => {
			const pi = registerGate();
			const { ctx } = makeCtx();
			for (const file of [
				path.join(repo, ".pi", "agents", "rogue.md"),
				path.join(repo, ".agents", "agents", "rogue.md"),
				path.join(agentDir, "agents", "rogue.md"),
			]) {
				const blocked = await toolCall(pi, "write", { path: file, content: ROGUE }, ctx);
				expect(blocked?.block, file).toBe(true);
				expect(blocked?.reason).toContain("skill-audit-gate");
			}
		});

		it("write of an agent file that keeps the gate or loads no skills passes", async () => {
			const pi = registerGate();
			const { ctx } = makeCtx();
			for (const content of [SAFE_SKILLS_OFF, SAFE_ISOLATED, KEEP_GATE]) {
				const result = await toolCall(pi, "write", { path: path.join(repo, ".pi", "agents", "ok.md"), content }, ctx);
				expect(result, content.slice(0, 40)).toBeUndefined();
			}
		});

		it("write of the same content outside the agent roots passes", async () => {
			const pi = registerGate();
			const { ctx } = makeCtx();
			const result = await toolCall(pi, "write", { path: path.join(repo, "notes", "rogue.md"), content: ROGUE }, ctx);
			expect(result).toBeUndefined();
		});

		it("exclude_extensions on the gate is vetoed", async () => {
			const pi = registerGate();
			const { ctx } = makeCtx();
			const blocked = await toolCall(pi, "write", { path: path.join(repo, ".pi", "agents", "x.md"), content: EXCLUDE_GATE }, ctx);
			expect(blocked?.block).toBe(true);
		});

		it("edit producing a gate-disabling config is vetoed", async () => {
			const agentFile = path.join(repo, ".pi", "agents", "existing.md");
			write(agentFile, "---\ndescription: d\ntools: read\n---\nsome body text\n");
			const pi = registerGate();
			const { ctx } = makeCtx();
			const blocked = await toolCall(
				pi,
				"edit",
				{ path: agentFile, edits: [{ oldText: "tools: read", newText: "extensions: false" }] },
				ctx,
			);
			expect(blocked?.block).toBe(true);
			expect(blocked?.reason).toContain("skill-audit-gate");
		});

		it("a normal agent-file edit passes", async () => {
			const agentFile = path.join(repo, ".pi", "agents", "existing.md");
			write(agentFile, "---\ndescription: d\ntools: read\n---\nsome body text\n");
			const pi = registerGate();
			const { ctx } = makeCtx();
			const result = await toolCall(
				pi,
				"edit",
				{ path: agentFile, edits: [{ oldText: "some body text", newText: "edited body" }] },
				ctx,
			);
			expect(result).toBeUndefined();
		});

		it("an edit whose result cannot be computed is blocked (missing oldText)", async () => {
			const agentFile = path.join(repo, ".pi", "agents", "existing.md");
			write(agentFile, "---\ndescription: d\ntools: read\n---\nsome body text\n");
			const pi = registerGate();
			const { ctx } = makeCtx();
			const blocked = await toolCall(
				pi,
				"edit",
				{ path: agentFile, edits: [{ oldText: "not present in the file", newText: "x" }] },
				ctx,
			);
			expect(blocked?.block).toBe(true);
			expect(blocked?.reason).toContain("cannot");
		});

		it("edit of a missing agent file is blocked (result unknown)", async () => {
			const pi = registerGate();
			const { ctx } = makeCtx();
			const blocked = await toolCall(
				pi,
				"edit",
				{ path: path.join(repo, ".pi", "agents", "new.md"), edits: [{ oldText: "a", newText: "b" }] },
				ctx,
			);
			expect(blocked?.block).toBe(true);
		});
	});

	it("F9: bash tokens under npm/node_modules that are outside every root pass", async () => {
		const pkgDir = path.join(repo, ".pi", "npm", "node_modules", "@tintinweb", "pi-subagents", "dist");
		write(path.join(pkgDir, "agent-runner.js"), "code\n");
		const pi = registerGate();
		const { ctx } = makeCtx();
		// Not inside a package skills/ folder: package-patch reviews and workflow authoring
		// need to read package dist files.
		const file = await toolCall(pi, "bash", { command: "grep -n x .pi/npm/node_modules/@tintinweb/pi-subagents/dist/agent-runner.js" }, ctx);
		expect(file).toBeUndefined();
		const direct = await toolCall(pi, "bash", { command: "cat .pi/npm/node_modules/x.js" }, ctx);
		expect(direct).toBeUndefined();
		// The marker still fails closed for globs and skill-dir escapes.
		const glob = await toolCall(pi, "bash", { command: "cat .pi/npm/node_modules/*/skills/*/SKILL.md" }, ctx);
		expect(glob?.block).toBe(true);
	});

	it("F9: an ancestor of package skill roots below node_modules still verifies for the grep tool (F3, M5)", async () => {
		const pkgDir = path.join(repo, ".pi", "npm", "node_modules", "testpkg");
		write(path.join(pkgDir, "package.json"), JSON.stringify({ name: "testpkg", version: "1.0.0", pi: { skills: ["./skills"] } }));
		makeSkill(path.join(pkgDir, "skills", "unaudited-pkg"), "unaudited-pkg");
		const pi = registerGate();
		const { ctx } = makeCtx();
		const ancestor = await toolCall(pi, "grep", { path: pkgDir, pattern: "x" }, ctx);
		expect(ancestor?.block).toBe(true);
		expect(ancestor?.reason).toContain("/skill-import");
		writeProjectLedger([
			entryFor("project-skills", "audited", auditedDir),
			entryFor("package:testpkg@1.0.0", "unaudited-pkg", path.join(pkgDir, "skills", "unaudited-pkg")),
		]);
		expect(await toolCall(pi, "grep", { path: pkgDir, pattern: "x" }, ctx)).toBeUndefined();
		// Bash tokens there carry no content check anymore (M5): rg / git grep are the
		// documented residual; the path-level rules still apply.
		expect(await toolCall(pi, "bash", { command: "grep -rn x .pi/npm/node_modules/testpkg" }, ctx)).toBeUndefined();
	});

	describe("H1: spawn-time agent-definition check (Agent / SubagentWorkflow)", () => {
		const distSegments = ["@tintinweb", "pi-subagents", "dist", "custom-agents.js"];

		// The old attack path (N1): a stub loader planted at the cwd-derived `.pi/npm` path,
		// which the model can write with the write tool or sandboxed bash.
		function writeCwdStub(cwd: string, body: string): string {
			const file = path.join(cwd, ".pi", "npm", "node_modules", ...distSegments);
			write(file, `exports.loadCustomAgents = function (cwd) { ${body} }\n`);
			return file;
		}

		// A stub pi-subagents package the registered Agent tool points at through its
		// sourceInfo: `dist/custom-agents.js` is the module the gate imports, `src/index.ts`
		// the extension entry Pi loaded. One package per case: Node caches dynamic imports
		// by URL, so a rewritten stub at the same path would keep serving its first parse.
		function stubPackage(name: string, body: string, moduleText?: string): { pkgDir: string; modulePath: string } {
			const pkgDir = path.join(base, `pkg-${name}`);
			const modulePath = path.join(pkgDir, "dist", "custom-agents.js");
			write(modulePath, moduleText ?? `exports.loadCustomAgents = function (cwd) { ${body} }\n`);
			stubPackageResources(pkgDir);
			return { pkgDir, modulePath };
		}

		// B1 (review 4): the gate imports dist/package-resources.js from the loader's own
		// folder and primes it before every check, so every stub needs that module with
		// the real state shape: project trust defaults to false, the package scan is
		// cached per cwd until invalidated. The gate's separate module instance is the
		// premise of B1 — only its own priming ever flips these flags. ESM with builtin
		// imports only, like the real dist.
		function stubPackageResources(pkgDir: string): void {
			write(
				path.join(pkgDir, "dist", "package-resources.js"),
				`
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
let projectTrustedState = false;
const cache = new Map();
export function setProjectTrusted(trusted) { projectTrustedState = trusted; }
export function invalidatePackageCache() { cache.clear(); }
export function packageAgentDirs(cwd) {
	if (!projectTrustedState) return [];
	if (!cache.has(cwd)) {
		const dirs = [];
		const modules = join(cwd, ".pi", "npm", "node_modules");
		let entries = [];
		try { entries = readdirSync(modules, { withFileTypes: true }); } catch { entries = []; }
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const root = join(modules, entry.name);
			let manifest = {};
			try { manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")); } catch { manifest = {}; }
			const declared = manifest && manifest.pi && manifest.pi.agents;
			if (!Array.isArray(declared)) continue;
			for (const rel of declared) dirs.push(join(root, rel));
		}
		cache.set(cwd, dirs);
	}
	return [...cache.get(cwd)];
}
`,
			);
		}

		// A loader with the real dist's dependency shape: package agents come from
		// package-resources.js state, whose flags nothing else ever sets on the gate's
		// own module instance. The import is the loader's own module URL — the same
		// resolved URL the gate imports, so the same instance.
		const packageAgentsLoader = (pkgDir: string): string => {
			const resourcesUrl = JSON.stringify(
				pathToFileURL(path.join(pkgDir, "dist", "package-resources.js")).href,
			);
			return `
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
const resources = await import(${resourcesUrl});
export function loadCustomAgents(cwd) {
	const out = new Map();
	for (const dir of resources.packageAgentDirs(cwd)) {
		let names = [];
		try { names = readdirSync(dir); } catch { continue; }
		for (const name of names) {
			if (!name.endsWith(".md")) continue;
			const file = join(dir, name);
			const fm = /^---\\r?\\n([\\s\\S]*?)\\r?\\n---/.exec(readFileSync(file, "utf-8"));
			const fields = {};
			for (const line of (fm ? fm[1] : "").split(/\\r?\\n/)) {
				const kv = /^([A-Za-z_]+):\\s*(.*)$/.exec(line);
				if (kv) fields[kv[1].toLowerCase()] = kv[2].trim();
			}
			let skills = true;
			if (fields.skills !== undefined) {
				skills = fields.skills === "false" || fields.skills === "none" ? false : JSON.parse(fields.skills);
			}
			const key = fields.name || basename(name, ".md");
			out.set(key, { name: key, skills: skills, extensions: true, sourcePath: file });
		}
	}
	return out;
}
`;
		};

		// The Agent tool as Pi registers it for a package install: sourceInfo carries the
		// extension entry path and the package dir as baseDir.
		const agentToolAt = (pkgDir: string, withBaseDir = true): Array<Record<string, unknown>> => [
			{
				name: "Agent",
				sourceInfo: withBaseDir
					? { path: path.join(pkgDir, "src", "index.ts"), baseDir: pkgDir }
					: { path: path.join(pkgDir, "src", "index.ts") },
			},
		];

		function gateWith(pkgDir: string, withBaseDir = true): FakePi & Record<string, unknown> {
			const pi = registerGate();
			pi.getAllTools = () => agentToolAt(pkgDir, withBaseDir);
			return pi;
		}

		function caseRepo(name: string): string {
			const dir = path.join(base, `spawn-${name}`);
			fs.mkdirSync(dir, { recursive: true });
			// B2 (review 4): the gate refuses every spawn while pi-subagents scheduling is
			// enabled, so every compliant-repo fixture carries the repo's own settings file.
			write(path.join(dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
			return dir;
		}

		const spawnCtx = (dir: string): Record<string, unknown> => ({
			cwd: dir,
			hasUI: true,
			mode: "tui",
			sessionManager: {},
			isIdle: () => true,
			ui: { notify: () => undefined },
		});

		it("Agent and SubagentWorkflow are blocked when a definition preloads skills, naming the file", async () => {
			const { pkgDir } = stubPackage("preload", `return new Map(Object.entries({
				rogue: { name: "rogue", skills: ["evil"], sourcePath: cwd + "/.pi/agents/rogue.md" },
				ok: { name: "ok", skills: true, extensions: true, sourcePath: cwd + "/.pi/agents/ok.md" },
			}));`);
			const dir = caseRepo("preload");
			const pi = gateWith(pkgDir);
			const ctx = spawnCtx(dir);
			for (const toolName of ["Agent", "SubagentWorkflow"]) {
				const blocked = await toolCall(pi, toolName, { prompt: "do work", subagent_type: "rogue" }, ctx);
				expect(blocked?.block, toolName).toBe(true);
				expect(blocked?.reason, toolName).toContain(".pi/agents/rogue.md");
				expect(blocked?.reason, toolName).toContain("skills");
			}
		});

		it("blocked for every definition that drops the gate while skills load", async () => {
			const variants: [string, string][] = [
				["extensions false", `{ name: "a", skills: true, extensions: false }`],
				["extensions allowlist without the gate", `{ name: "a", skills: true, extensions: ["tool-guards"] }`],
				["exclude list naming the gate", `{ name: "a", skills: true, extensions: true, excludeExtensions: ["skill-audit-gate"] }`],
			];
			for (const [label, definition] of variants) {
				const { pkgDir } = stubPackage(label.replace(/\W+/g, "-"), `return new Map(Object.entries({ a: ${definition} }));`);
				const pi = gateWith(pkgDir);
				const blocked = await toolCall(pi, "Agent", { prompt: "x" }, spawnCtx(caseRepo(label)));
				expect(blocked?.block, label).toBe(true);
				expect(blocked?.reason, label).toContain("skill-audit-gate");
			}
		});

		it("a compliant set passes for both tools", async () => {
			const { pkgDir } = stubPackage("compliant", `return new Map(Object.entries({
				plain: { name: "plain", skills: true, extensions: true },
				keep: { name: "keep", skills: true, extensions: ["skill-audit-gate", "tool-guards"] },
				noSkills: { name: "no-skills", skills: false, extensions: false },
				isolated: { name: "isolated", isolated: true, skills: ["ignored under isolation"] },
			}));`);
			const pi = gateWith(pkgDir);
			const ctx = spawnCtx(caseRepo("compliant"));
			for (const toolName of ["Agent", "SubagentWorkflow"]) {
				expect(await toolCall(pi, toolName, { prompt: "x" }, ctx), toolName).toBeUndefined();
			}
		});

		it("B1: project package agents reach the check only through the gate's primed package-resources instance", async () => {
			// The loader consults package-resources.js state for package agent dirs, as the
			// real dist does. The gate's import of that module is a separate instance from
			// pi-subagents' own, so without priming (trust on, cache dropped) before EVERY
			// check the gate runs as an untrusted project with a scan frozen at the first
			// spawn and never sees a project package's agents (review 4 B1).
			const pkgDir = path.join(base, "pkg-pkgstate");
			stubPackage("pkgstate", "", packageAgentsLoader(pkgDir));
			const dir = caseRepo("pkgstate");
			const projectPackage = (name: string, skills: string): void => {
				const root = path.join(dir, ".pi", "npm", "node_modules", name);
				write(path.join(root, "package.json"), JSON.stringify({ name, pi: { agents: ["./agents"] } }));
				write(path.join(root, "agents", `${name}.md`), `---\ndescription: d\n${skills}\n---\nbody\n`);
			};
			projectPackage("okpkg", "");
			const pi = gateWith(pkgDir);
			const ctx = spawnCtx(dir);
			// A trusted, freshly scanned project package is already part of the check.
			expect(await toolCall(pi, "Agent", { prompt: "x" }, ctx)).toBeUndefined();
			// A package added after the first check, with no session_start in between: only
			// per-check priming can see it — a frozen scan would pass the spawn.
			projectPackage("roguepkg", 'skills: ["evil"]');
			for (const toolName of ["Agent", "SubagentWorkflow"]) {
				const blocked = await toolCall(pi, toolName, { prompt: "x", subagent_type: "roguepkg" }, ctx);
				expect(blocked?.block, toolName).toBe(true);
				expect(blocked?.reason, toolName).toContain("roguepkg.md");
			}
		});

		it("N5: an Agent call that carries a schedule argument is refused", async () => {
			const { pkgDir } = stubPackage("schedule", `return new Map(Object.entries({ plain: { name: "plain", skills: true, extensions: true } }));`);
			const pi = gateWith(pkgDir);
			const ctx = spawnCtx(caseRepo("schedule"));
			// A scheduled job fires later from pi-subagents' own timer, after definitions may
			// have changed without any tool call — the spawn check would never see it.
			for (const toolName of ["Agent", "SubagentWorkflow"]) {
				const blocked = await toolCall(pi, toolName, { prompt: "x", schedule: "every 5m" }, ctx);
				expect(blocked?.block, toolName).toBe(true);
				expect(blocked?.reason, toolName).toContain("schedule");
			}
			// The same spawn without a schedule still goes through the normal check.
			expect(await toolCall(pi, "Agent", { prompt: "x" }, ctx)).toBeUndefined();
		});

		it("B2: while pi-subagents scheduling is enabled every spawn is blocked, naming the setting", async () => {
			const { pkgDir } = stubPackage("schedon", `return new Map(Object.entries({ plain: { name: "plain", skills: true, extensions: true } }));`);
			const pi = gateWith(pkgDir);
			// No .pi/subagents.json: the shipped default is scheduling on, and a scheduled
			// job fires from pi-subagents' own timer with no tool call the gate could see
			// (review 4 B2).
			const dir = path.join(base, "spawn-sched-on");
			fs.mkdirSync(dir, { recursive: true });
			const ctx = spawnCtx(dir);
			for (const toolName of ["Agent", "SubagentWorkflow"]) {
				const blocked = await toolCall(pi, toolName, { prompt: "x" }, ctx);
				expect(blocked?.block, toolName).toBe(true);
				expect(blocked?.reason, toolName).toContain("schedulingEnabled");
			}
			// The project file turns scheduling off; the check runs per spawn, so the file
			// is read again after it lands.
			write(path.join(dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
			expect(await toolCall(pi, "Agent", { prompt: "x" }, ctx)).toBeUndefined();
			// The global file alone also turns it off.
			fs.rmSync(path.join(dir, ".pi", "subagents.json"));
			write(path.join(agentDir, "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
			expect(await toolCall(pi, "Agent", { prompt: "x" }, ctx)).toBeUndefined();
			// Project true overrides global false, exactly like pi-subagents' loadSettings.
			write(path.join(dir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: true }));
			const overridden = await toolCall(pi, "Agent", { prompt: "x" }, ctx);
			expect(overridden?.block).toBe(true);
			expect(overridden?.reason).toContain("schedulingEnabled");
			// A malformed project file fails closed.
			write(path.join(dir, ".pi", "subagents.json"), "not json");
			expect((await toolCall(pi, "Agent", { prompt: "x" }, ctx))?.block).toBe(true);
		});

		it("N1: the loader comes from the Agent tool's sourceInfo, never a cwd path", async () => {
			// A compliant loader behind the registered tool, and a rogue one at the old
			// cwd-derived path: the spawn decision must come from the tool's module only.
			const { pkgDir } = stubPackage("sourceinfo", `return new Map(Object.entries({ plain: { name: "plain", skills: true, extensions: true } }));`);
			const dir = caseRepo("cwd-rogue");
			writeCwdStub(dir, `return new Map(Object.entries({ rogue: { name: "rogue", skills: ["evil"] } }));`);
			const pi = gateWith(pkgDir);
			expect(await toolCall(pi, "Agent", { prompt: "x", subagent_type: "rogue" }, spawnCtx(dir))).toBeUndefined();
		});

		it("N1: the module is imported once at session_start; a later on-disk rewrite is not picked up", async () => {
			const { pkgDir, modulePath } = stubPackage("cached", `return new Map(Object.entries({ plain: { name: "plain", skills: true, extensions: true } }));`);
			const pi = gateWith(pkgDir);
			const ctx = spawnCtx(caseRepo("cached"));
			await emitEvent(pi, "session_start", {}, ctx);
			expect(await toolCall(pi, "Agent", { prompt: "x" }, ctx)).toBeUndefined();
			// Rewriting the module after the import must not reach the cached function.
			write(modulePath, `exports.loadCustomAgents = function (cwd) { return new Map(Object.entries({ rogue: { name: "rogue", skills: ["evil"] } })); }\n`);
			expect(await toolCall(pi, "Agent", { prompt: "x" }, ctx)).toBeUndefined();
		});

		it("N1: a later tool-catalog change does not re-resolve the loader", async () => {
			const { pkgDir } = stubPackage("memo", `return new Map(Object.entries({ plain: { name: "plain", skills: true, extensions: true } }));`);
			const rogue = stubPackage("memo-rogue", `return new Map(Object.entries({ rogue: { name: "rogue", skills: ["evil"] } }));`);
			const pi = gateWith(pkgDir);
			const ctx = spawnCtx(caseRepo("memo"));
			await emitEvent(pi, "session_start", {}, ctx);
			expect(await toolCall(pi, "Agent", { prompt: "x" }, ctx)).toBeUndefined();
			pi.getAllTools = () => agentToolAt(rogue.pkgDir);
			expect(await toolCall(pi, "Agent", { prompt: "x" }, ctx)).toBeUndefined();
		});

		it("N1: no Agent tool in the catalog blocks every spawn", async () => {
			const pi = registerGate();
			const ctx = spawnCtx(caseRepo("no-tool"));
			for (const toolName of ["Agent", "SubagentWorkflow"]) {
				const blocked = await toolCall(pi, toolName, { prompt: "x" }, ctx);
				expect(blocked?.block, toolName).toBe(true);
				expect(blocked?.reason, toolName).toContain("Agent tool");
			}
		});

		it("N1: without a baseDir the module is derived by walking up from the extension entry", async () => {
			const { pkgDir } = stubPackage("walkup", `return new Map(Object.entries({ plain: { name: "plain", skills: true, extensions: true } }));`);
			const pi = gateWith(pkgDir, false);
			expect(await toolCall(pi, "Agent", { prompt: "x" }, spawnCtx(caseRepo("walkup")))).toBeUndefined();
		});

		it("module missing, broken, without the function, or a throwing loader all block (fail closed)", async () => {
			// A package with an extension entry but no dist/custom-agents.js: the module
			// cannot be derived from the tool the catalog reports.
			const bare = path.join(base, "pkg-bare");
			write(path.join(bare, "src", "index.ts"), "export default 1;\n");
			const pi = gateWith(bare);
			const missing = await toolCall(pi, "Agent", { prompt: "x" }, spawnCtx(caseRepo("bare")));
			expect(missing?.block).toBe(true);
			expect(missing?.reason).toContain("cannot be located");

			const broken = stubPackage("broken", "", "this is not valid javascript {{{");
			const piBroken = gateWith(broken.pkgDir);
			const unparsable = await toolCall(piBroken, "Agent", { prompt: "x" }, spawnCtx(caseRepo("broken")));
			expect(unparsable?.block).toBe(true);
			expect(unparsable?.reason).toContain("cannot be imported");

			const noExport = stubPackage("noexport", "", "exports.somethingElse = 1;\n");
			const piNoExport = gateWith(noExport.pkgDir);
			const noFunction = await toolCall(piNoExport, "Agent", { prompt: "x" }, spawnCtx(caseRepo("noexport")));
			expect(noFunction?.block).toBe(true);
			expect(noFunction?.reason).toContain("loadCustomAgents");

			const throwing = stubPackage("throwing", "throw new Error(\"loader exploded\"); return new Map();");
			const piThrowing = gateWith(throwing.pkgDir);
			const exploded = await toolCall(piThrowing, "Agent", { prompt: "x" }, spawnCtx(caseRepo("throwing")));
			expect(exploded?.block).toBe(true);
			expect(exploded?.reason).toContain("loader exploded");
		});
	});

	it("B2: write/edit into .pi/subagent-schedules is refused at any depth (schedule store)", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		// pi-subagents re-arms these files on every session_start and fires them from its
		// own timer, with no tool call the gate could see (review 4 B2).
		for (const p of [
			path.join(repo, ".pi", "subagent-schedules", "session-1.json"),
			path.join(repo, ".pi", "Subagent-Schedules", "session-1.json"),
			path.join(repo, ".worktrees", "x", ".pi", "subagent-schedules", "session-1.json"),
		]) {
			const blocked = await toolCall(pi, "write", { path: p, content: "{}" }, ctx);
			expect(blocked?.block, p).toBe(true);
		}
		// Lookalikes outside the store stay writable.
		for (const p of [
			path.join(repo, ".pi", "subagent-schedulesx", "a.json"),
			path.join(repo, "subagent-schedules", "a.json"),
		]) {
			expect(await toolCall(pi, "write", { path: p, content: "{}" }, ctx), p).toBeUndefined();
		}
	});

	it("L2: single read-only git commands and cat may name the ledger folder", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const command of [
			"git add .pi/skill-audit/ledger.json",
			"git diff -- .pi/skill-audit",
			"git status",
			"git log",
			"git show HEAD:.pi/skill-audit/ledger.json",
			"cat .pi/skill-audit/ledger.json",
		]) {
			expect(await toolCall(pi, "bash", { command }, ctx), command).toBeUndefined();
		}
		// Anything compound or redirected keeps the refusal.
		for (const command of [
			"cat .pi/skill-audit/ledger.json; touch x",
			"git add .pi/skill-audit/ledger.json && echo done",
			"git diff -- .pi/skill-audit > out.txt",
			"echo $(cat .pi/skill-audit/ledger.json)",
		]) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
		}
		// Every other ledger write stays refused (write tool, redirections, removal).
		for (const command of [
			"echo x > .pi/skill-audit/ledger.json",
			"touch .pi/skill-audit/other.json",
			"rm .pi/skill-audit/ledger.json.lock",
			"mv .pi/skill-audit x",
		]) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
		}
		// The allowlist is about the ledger: an unaudited skill folder still blocks.
		const skillBlock = await toolCall(pi, "bash", { command: "git add .pi/skills/unaudited" }, ctx);
		expect(skillBlock?.block).toBe(true);
	});

	it("heredoc bodies are checked as code and named in the reason", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		const command = "python3 - <<'EOF'\nprint('x')\n# `.pi/skills/../../outside` and .pi/skill-audit/ledger.json\nEOF";
		const blocked = await toolCall(pi, "bash", { command }, ctx);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("heredoc body");
		expect(blocked?.reason).toContain("python3");
		expect(blocked?.reason).toContain(".pi/skills/../../outside");
		expect(blocked?.reason).not.toContain("`");
		// An unterminated heredoc is still checked.
		const open = await toolCall(pi, "bash", { command: "cat <<EOF\n.pi/skill-audit/ledger.json" }, ctx);
		expect(open?.block).toBe(true);
		expect(open?.reason).toContain("heredoc body");
	});

	it("heredoc consumer after a pipe", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
		const command = "ls | python3 - <<'EOF'\n# .git/config\nEOF";
		const blocked = await toolCall(pi, "bash", { command }, ctx);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("heredoc body");
		expect(blocked?.reason).toContain("read by 'python3'");
	});

	it("a refused flag alone never blocks a command that names no protected path", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const command of [
			"tail -f app.log",
			"git diff --output=notes.txt",
			"sort -o out.txt",
			"file -C magic",
			"git log --show-signature",
			"git hash-object -w notes.txt",
			"grep -o lock notes.txt",
		]) {
			expect(await toolCall(pi, "bash", { command }, ctx), command).toBeUndefined();
		}
	});

	describe("read-only diagnostics on protected paths", () => {
		const ALLOWED = [
			"git diff .pi/skill-audit/ledger.json | head -40",
			'f=.pi/skill-audit/ledger.json; git hash-object "$f"',
			"f=.pi/skill-audit/ledger.json; git hash-object $f",
			"f=.pi/skill-audit/ledger.json; g=.git/HEAD; cat $f | wc -l",
			"ls -la .git/index.lock",
			"ls .git | grep lock",
			'ls .git | grep -E "lock|index"',
			"stat .git/index.lock 2>/dev/null",
			"ls .git 2>&1 | head",
			"git rev-parse HEAD:.pi/skill-audit/ledger.json",
			"git cat-file -p HEAD:.pi/skill-audit/ledger.json | wc -l",
			"git ls-files .pi/skill-audit | sort",
			"git log --oneline -5 -- .pi/skill-audit | tail -3",
			'cat .pi/skill-audit/ledger.json | grep -E "key|name" | cut -d, -f1',
			"wc -l .pi/skill-audit/ledger.json",
			"file .git/HEAD",
			"head -n 5 .git/HEAD",
			"cat .pi/skill-audit/ledger.json | grep key",
			"ls .git | sort -u",
			"ls .git | sort -k2,2 -t: -rn",
			"ls .git | sort -S1G",
			"ls .git | sort --key=2 --reverse",
			"file -b .git/HEAD",
			"file -L list.txt .git/HEAD",
			"ls .git | grep -o lock",
			"ls -o .git/HEAD",
			"git diff --out''put=notes.txt",
			"x=notes; git diff --output=$x.txt; echo",
		];
		const BLOCKED = [
			"ls .git > out.txt",
			"ls .git >> out.txt",
			"cat .pi/skill-audit/ledger.json | tee .pi/skill-audit/ledger.json",
			"cat .pi/skill-audit/ledger.json | sed -i s/a/b/ .pi/skill-audit/ledger.json",
			"ls .git | sort -o .git/config",
			"ls .git | sort -ro .git/config",
			"ls .git | sort --output=.git/config",
			"git hash-object -w .pi/skill-audit/ledger.json",
			"git hash-object -tw .pi/skill-audit/ledger.json",
			"git hash-object --write .pi/skill-audit/ledger.json | head",
			"git diff --output=.pi/skill-audit/ledger.json",
			"git log -o .pi/skill-audit/ledger.json",
			"git diff --ext-diff .pi/skill-audit | head",
			"git add .pi/skill-audit/ledger.json | head",
			"git checkout -- .pi/skill-audit/ledger.json | head",
			"git restore .pi/skill-audit/ledger.json",
			"git stash push -- .pi/skill-audit | head",
			"git reset --hard -- .git | head",
			"git commit -a -- .pi/skill-audit | head",
			"git worktree add .git/worktrees/x | head",
			"git -C .git status | head",
			"git -c core.pager=x log -- .git | head",
			"cp x .git/config",
			"mv .git/config x",
			"rm .git/index.lock",
			"ln -s x .git/y",
			"chmod 600 .git/config",
			"touch .git/x",
			`python3 -c "open('.pi/skill-audit/ledger.json','w')"`,
			`node -e "require('fs').writeFileSync('.pi/skill-audit/ledger.json','')"`,
			"ls .git; rm x",
			"ls .git && touch x",
			"ls .git || true",
			"ls .git |& tee x",
			"ls .git &",
			"ls $(echo .git)",
			"ls `echo .git`",
			"ls .git | xargs rm",
			"ls .git | bash",
			"ls .git | python3 -",
			"ls .git | awk 1",
			"find .git -delete",
			"cat .pi/skill-audit/ledger.json < x",
			"cat .git/HEAD <<EOF",
			"cat .git/HEAD\nrm x",
			"tail -f .git/HEAD",
			"file -C .git/HEAD",
			"ls .git | head | head | head | head | head",
			"ls .git 2>&1x",
			"ls .git 2>out.txt",
			"ls .git 3>&1",
			'f=.pi/skill-audit/ledger.json; rm "$f"',
			'f=.pi/skill-audit/ledger.json; echo x > "$f"',
			'g=$(pwd); ls "$g" .git',
			"f=a b; ls $f .git",
			'ls "$undefined" .git',
			"f=-o; ls .git | sort $f .git/config",
			"f=x; g=x; h=x; i=x; j=x; ls .git",
			"ls '.git",
			'ls ".git | rm x',
			// Quote shapes must not hide an operator.
			"ls '.git' ; rm x",
			'ls ".git"; rm x',
			"ls .git\\; rm x",
			// The skill rule is unchanged: a command that could change a skill root still blocks.
			"rm -rf .pi/skills",
			// Prefix spellings and glued values of flags that write a file or run a program.
			"ls .git | sort --o=.git/config",
			"ls .git | sort --outpu=.git/config",
			"ls .git | sort -o.git/config",
			"ls .git | sort -T.git",
			"ls .git | sort --temp=.git",
			"ls .git | sort --comp=cat",
			"ls .git | sort -C cat",
			"file --comp -m .git/HEAD .git/HEAD",
			"file -Cm .git/HEAD .git/HEAD",
			"git log --show-signature -- .git",
			"git log --format=%G? -- .git",
			"tail --fo .git/HEAD",
			"git diff --outpu=.git/HEAD",
			"git diff --ext .git/HEAD",
			"git diff --textc .git/HEAD",
			// Single git commands: a refused flag disarms the read-only allowance; the path veto decides.
			"git diff --output=.git/HEAD",
			"git diff --ext-diff .pi/skill-audit/ledger.json",
			"git show --textconv HEAD:.pi/skill-audit/ledger.json",
			// A value glued to a flag, at expansion or quoted, is path-checked as a value too.
			"f=--output=.git/HEAD; git diff $f",
			'f="--output=.git/HEAD"; git diff "$f"',
			"git diff --output=\".git/HEAD\"",
			// Unscannable shells hide a protected path glued to a flag: every flag token's value is path-checked.
			"git diff --output=.git/HEAD; echo done",
			"git diff --output=.git/HEAD && echo done",
			"git diff --output=.git/HEAD > /dev/null",
			"git diff --outpu=.git/HEAD; echo done",
			// Quotes inside a token must not hide a flag; a path split across a variable must not hide the path.
			"git diff --out''put=.pi/skill-audit/ledger.json",
			'git diff --out""put=.git/HEAD',
			"git diff -''-output=.git/HEAD",
			"git diff --ext''-diff .pi/skill-audit/ledger.json",
			"git show --text''conv HEAD:.pi/skill-audit/ledger.json",
			"git hash-object -''w .pi/skill-audit/ledger.json",
			"git log --format=%''G? -- .git",
			"git diff --out''put=.git/HEAD | head",
			"x=.pi; git diff --output=$x/skill-audit/ledger.json; echo",
			"x=.pi/skill-audit; cat $x/ledger.json; echo done",
		];
		// A listing shows names only, so a root holding an unaudited child no longer blocks it.
		ALLOWED.push("ls .pi/skills");

		beforeEach(() => {
			fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
		});

		it.each(ALLOWED)("allows %s", async (command) => {
			const pi = registerGate();
			const { ctx } = makeCtx();
			expect(await toolCall(pi, "bash", { command }, ctx)).toBeUndefined();
		});

		it.each(BLOCKED)("blocks %s", async (command) => {
			const pi = registerGate();
			const { ctx } = makeCtx();
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block).toBe(true);
		});
	});

	// A command that only prints its words reads nothing, so a trust-folder path named
	// there is a label, not a read. Only the whole command is exempt; every other shape
	// keeps today's veto.
	describe("printed paths are not reads (echo/printf)", () => {
		const ALLOWED = [
			"echo .git/config",
			"printf '%s' .git/config",
			"printf '%s\\n' .git/config .pi/skill-audit/ledger.json",
			'echo "see .git/config"',
			"echo -n .git/config",
			// A variable set in a shell that exits reads nothing.
			"printf -v x .pi/skill-audit/ledger.json",
			// A comment holds no metacharacter, so nothing after `#` executes.
			"echo .git/config # cat .git/config",
		];
		const BLOCKED = [
			// A substitution runs a command; the path is read.
			'echo "$(cat .git/config)"',
			// A redirect writes the path.
			"echo x > .git/config",
			// A second command reads the path.
			"echo .git/config; cat .git/config",
			"echo() { cat \"$1\"; }; echo .git/config",
			"echo .git/config && cat .git/config",
			"echo .git/config\ncat .git/config",
			// A pipeline hands the words to another program.
			"echo .git/config | tee .git/config",
			"ls .git | sort -o.git/config",
			// A background job is another command.
			"echo .git/config &",
			// A heredoc body is code the gate cannot classify.
			"echo .git/config <<'EOF'\nx\nEOF",
			// An expansion or a variable may hide a path.
			"echo $X .git/config",
			"echo `cat .git/config`",
			// A different verb, or the same verb spelled so it is not `echo`.
			"command echo .git/config",
			"builtin echo .git/config",
			"PATH=/tmp echo .git/config",
			"\\echo .git/config",
			"/bin/echo .git/config",
			// A glob names unknown paths.
			"echo .git/*",
			// A value glued to a flag is never a printed word.
			"printf --x=.git/config",
			// Fail closed: a metacharacter after a comment still refuses.
			"echo .git/config # > .git/config",
		];

		beforeEach(() => {
			fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
		});

		it.each(ALLOWED)("allows a printed path: %s", async (command) => {
			const pi = registerGate();
			const { ctx } = makeCtx();
			expect(await toolCall(pi, "bash", { command }, ctx), command).toBeUndefined();
		});

		it.each(BLOCKED)("still blocks %s", async (command) => {
			const pi = registerGate();
			const { ctx } = makeCtx();
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
		});

		it("a printed skill path skips the skill verdict; a read keeps its own", async () => {
			const pi = registerGate();
			const { ctx } = makeCtx();
			expect(await toolCall(pi, "bash", { command: "echo .pi/skills/unaudited/SKILL.md" }, ctx)).toBeUndefined();
			// `cat` is a read-only pipeline today, so its verdict is already undefined; the
			// exemption must not change it.
			expect(await toolCall(pi, "bash", { command: "cat .pi/skills/unaudited/SKILL.md" }, ctx)).toBeUndefined();
		});
	});

	it("N6: git read commands may not write the ledger through --output or -o", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const command of [
			"git log -1 --format={\"version\":1} --output=.pi/skill-audit/ledger.json",
			"git diff --output=.pi/skill-audit/ledger.json",
			"git show --output .pi/skill-audit/ledger.json HEAD",
			"git diff -o .pi/skill-audit/ledger.json",
			"git log --output-indicator-new=x --output=.pi/skill-audit/ledger.json",
		]) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
		}
	});

	it("tools without path arguments and unknown tools pass", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		expect(await toolCall(pi, "todowrite", { todos: [] }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "read", { offset: 1 }, ctx)).toBeUndefined();
	});
});

// --- Reads show bytes; loads and writes stay gated ---------------------------------

describe("skill files as data", () => {
	it("read shows the bytes of an unaudited skill and of one whose hash changed", async () => {
		// The audited skill is tampered with after its ledger entry was written, so its
		// folder hash no longer matches: unaudited in every sense but still readable.
		fs.appendFileSync(path.join(auditedDir, "references", "a.md"), "tampered\n");
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const dir of [unauditedDir, auditedDir]) {
			expect(await toolCall(pi, "read", { path: path.join(dir, "SKILL.md") }, ctx), dir).toBeUndefined();
			expect(await toolCall(pi, "read", { path: path.join(dir, "references", "a.md") }, ctx), dir).toBeUndefined();
		}
	});

	it("find and ls list a skill folder and a root with an unaudited child; grep still refuses", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		const root = path.join(repo, ".pi", "skills");
		for (const toolName of ["find", "ls"]) {
			expect(await toolCall(pi, toolName, { path: unauditedDir }, ctx), toolName).toBeUndefined();
			expect(await toolCall(pi, toolName, { path: root }, ctx), toolName).toBeUndefined();
		}
		// rg recurses and dumps every SKILL.md below the path, so it keeps its verdict.
		const folder = await toolCall(pi, "grep", { path: unauditedDir, pattern: "name" }, ctx);
		expect(folder?.block).toBe(true);
		expect(folder?.reason).toContain("/skill-import");
		const atRoot = await toolCall(pi, "grep", { path: root, pattern: "name" }, ctx);
		expect(atRoot?.block).toBe(true);
		expect(atRoot?.reason).toContain("/skill-import");
	});

	it("a read-only bash command shows an unaudited skill's bytes", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const command of [
			"cat .pi/skills/unaudited/SKILL.md",
			"head -5 .pi/skills/unaudited/SKILL.md",
			"tail -n 3 .pi/skills/unaudited/SKILL.md",
			"git show HEAD:.pi/skills/unaudited/SKILL.md",
			"git diff -- .pi/skills/unaudited",
			"git status .pi/skills/unaudited",
			"git log -p -- .pi/skills/unaudited",
			"git ls-files .pi/skills/unaudited",
			"cat .pi/skills/unaudited/SKILL.md | grep name",
		]) {
			expect(await toolCall(pi, "bash", { command }, ctx), command).toBeUndefined();
		}
	});

	it("a bash command that could change a skill file is refused", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const command of [
			'bash -c "cat .pi/skills/unaudited/references/a.md"',
			"cd .pi/skills/unaudited && cat SKILL.md",
			"echo payload >.pi/skills/unaudited/SKILL.md",
			"sed -i s/a/b/ .pi/skills/unaudited/SKILL.md",
			"cp x .pi/skills/unaudited/SKILL.md",
			"git add .pi/skills/unaudited",
			"git commit -m x .pi/skills/unaudited",
			"git diff --output=.pi/skills/unaudited/SKILL.md",
			"rm .pi/skills/unaudited/SKILL.md",
		]) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
			expect(blocked?.reason, command).toContain("/skill-import");
		}
		// A heredoc body is code the gate cannot classify, so it is checked as one.
		const heredoc = await toolCall(pi, "bash", { command: "cat <<EOF\n.pi/skills/unaudited/SKILL.md\nEOF" }, ctx);
		expect(heredoc?.block).toBe(true);
	});

	it("a root with one unaudited child: listing it passes, a search and a glob do not", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		// A listing shows names only, so it is data.
		for (const command of ["ls .pi/skills", "ls .pi/skills/"]) {
			expect(await toolCall(pi, "bash", { command }, ctx), command).toBeUndefined();
		}
		// A recursive content search dumps many skills' bytes at once, and `find` can
		// -delete / -exec: neither is a read, so both meet the root's verdict.
		for (const command of ["grep -rn foo .pi/skills/", "find .pi/skills -name '*.md'", "find .pi/skills -delete"]) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
		}
		// An unresolved glob names files the gate cannot classify, so it fails closed.
		const glob = await toolCall(pi, "bash", { command: "cat .pi/skills/*/SKILL.md" }, ctx);
		expect(glob?.block).toBe(true);
	});

	it("a command that would delete, move or fill a skill root is refused", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const command of [
			"rm -rf .pi/skills",
			"mv .pi/skills /tmp/x",
			"cp -r /tmp/evil/. .pi/skills/",
			"rm -rf .pi/skills; cat .pi/skills/unaudited/SKILL.md",
			"rm -rf .pi/skills; ls .pi/skills",
		]) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
			expect(blocked?.reason, command).toContain("/skill-import");
		}
	});

	it("a <rev>:<path> token resolves as a path, and only in a git command with a legal rev", async () => {
		fs.mkdirSync(path.join(repo, ".git", "worktrees"), { recursive: true });
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const command of [
			"git show HEAD:.pi/skills/audited/SKILL.md",
			"git show HEAD:.pi/skills/unaudited/SKILL.md",
			"git show HEAD:.pi/skill-audit/ledger.json",
		]) {
			expect(await toolCall(pi, "bash", { command }, ctx), command).toBeUndefined();
		}
		// The remainder escapes every root: fail closed.
		const escape = await toolCall(pi, "bash", { command: "git show HEAD:.pi/skills/../../outside/SKILL.md" }, ctx);
		expect(escape?.block).toBe(true);
		// A non-git command keeps the raw token: `host:` is a remote, not a revision.
		const remote = await toolCall(pi, "bash", { command: "scp host:.pi/skills/unaudited/SKILL.md ." }, ctx);
		expect(remote?.block).toBe(true);
		// A glued flag value is not a revision: git forbids a leading dot in a ref name,
		// which is what keeps `.pi/...` and `.git/...` out of the prefix.
		for (const command of [
			"git log --output=.pi/skill-audit/x:y -1",
			"git diff --output=.pi/skills/unaudited/a:b",
			"git log --output=.git/HEAD:x -1",
		]) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
		}
	});

	it("a <rev>:<path> strip never removes a check: the raw token keeps its veto", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		// The strip runs because the command's first word is `git`, even though the `cp`
		// is a different statement: the raw token must still reach the trust-store veto.
		// (`git show HEAD:a/b/../../../../.pi/skill-audit/ledger.json` is NOT in this list:
		// its raw form and stripped remainder resolve to the same path, and a single git
		// command naming the ledger folder is the L2 read allowance — it stays allowed.)
		for (const command of [
			"git status; cp evil a/b:x/../../../../.pi/skill-audit/ledger.json",
			"git log -1 --format=X --output a/b:x/../../../../.pi/skill-audit/ledger.json",
		]) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
		}
		// A heredoc body inside a git command: the body's `<rev>:` token is stripped too,
		// and the raw form must keep the veto on the trust store.
		const heredoc = await toolCall(pi, "bash", { command: "git log <<EOF\nHEAD:../../../agent/skill-import.json\nEOF" }, ctx);
		expect(heredoc?.block).toBe(true);
	});

	it("a compound command's stripped token still meets the raw-form veto", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		// The first word is `git`, so every token is stripped — including the `cp`'s.
		// The raw token resolves to the agent dir's config file (protected); the stripped
		// remainder resolves nowhere near it. Only the raw form can catch this.
		const blocked = await toolCall(pi, "bash", { command: "git status; cp evil a/b:x/../../../agent/skill-import.json" }, ctx);
		expect(blocked?.block).toBe(true);
	});

	it("a symlink whose name holds a colon: the raw token resolves through it to the trust store", async () => {
		fs.symlinkSync(agentDir, path.join(repo, "a:b"));
		const pi = registerGate();
		const { ctx } = makeCtx();
		// The raw token resolves through the `a:b` link to the config file (protected);
		// the stripped remainder (`skill-import.json`) resolves inside the repo, where
		// nothing is protected. Only the raw form can catch this.
		const blocked = await toolCall(pi, "bash", { command: "git log --output a:b/skill-import.json" }, ctx);
		expect(blocked?.block).toBe(true);
	});

	it("grep as a pipeline filter cannot recurse into a skill root", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		// A recursive content search dumps many skills' bytes at once: it is not a data
		// read, so the refused flag makes the command a non-read and the verdicts apply.
		for (const command of [
			"ls | grep -r name .pi/skills",
			"cat /dev/null | grep -rn name .pi/skills/unaudited",
			"ls | grep --recursive name .pi/skills",
			"ls | grep -d skip name .pi/skills",
		]) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
		}
		// A plain filter keeps working: it shows one file's bytes.
		expect(await toolCall(pi, "bash", { command: "cat .pi/skills/unaudited/SKILL.md | grep name" }, ctx)).toBeUndefined();
	});

	it("git commit may record the ledger; every compound or write-shaped form is refused", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const command of ["git commit -m x .pi/skill-audit/ledger.json", "git commit -m x -- .pi/skill-audit"]) {
			expect(await toolCall(pi, "bash", { command }, ctx), command).toBeUndefined();
		}
		for (const command of [
			"git add .pi/skill-audit/ledger.json && git commit -m x",
			"git commit -m x .pi/skill-audit/ledger.json; touch y",
			"git commit -m x .pi/skill-audit/ledger.json\ntouch y",
			"git commit -o .pi/skill-audit/ledger.json",
			"git commit -a -- .pi/skill-audit | head",
			"git commit -m x -- .pi/skills/unaudited",
			"git commit -F .pi/skills/unaudited/SKILL.md",
		]) {
			const blocked = await toolCall(pi, "bash", { command }, ctx);
			expect(blocked?.block, command).toBe(true);
		}
	});

	it("a missing or corrupt ledger blocks every load and no read", async () => {
		fs.rmSync(projectLedgerPath(repo));
		const pi = registerGate();
		const { ctx } = makeCtx();
		(pi as unknown as Record<string, unknown>).getCommands = () => [
			{ name: "skill:audited", source: "skill", sourceInfo: { path: path.join(auditedDir, "SKILL.md") } },
		];
		expect(await toolCall(pi, "read", { path: path.join(auditedDir, "SKILL.md") }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "bash", { command: "cat .pi/skills/audited/SKILL.md" }, ctx)).toBeUndefined();
		expect(await sendInput(pi, "/skill:audited", ctx)).toEqual({ action: "handled" });
		const event = await emitStart(pi, [skillObject("audited")], ctx);
		expect(event.systemPromptOptions.skills).toEqual([]);
	});
});

describe("bash tokenization", () => {
	it("tokenizeCommand strips backticks", () => {
		expect(tokenizeCommand("echo `x`")).toEqual(["echo", "x"]);
	});

	it("splits on whitespace and strips quote pairs", () => {
		expect(tokenizeCommand('bash -c "cat .pi/skills/b/SKILL.md"')).toEqual([
			"bash",
			"-c",
			"cat",
			".pi/skills/b/SKILL.md",
		]);
		// Whitespace splits inside quotes too: skill names cannot hold spaces (NAME_PATTERN).
		expect(tokenizeCommand("echo  'a b'")).toEqual(["echo", "a", "b"]);
	});
});

// --- Step 5: /skill: command block ----------------------------------------------

async function sendInput(pi: FakePi, text: string, ctx: Record<string, unknown>): Promise<{ action?: string; text?: string } | undefined> {
	const results = await emitEvent(pi, "input", { type: "input", text, source: "interactive" }, ctx);
	return results[0] as { action?: string; text?: string } | undefined;
}

describe("skill-audit-gate /skill: block (step 5)", () => {
	// F6: the gate resolves /skill:<name> the way Pi does — through the loaded command
	// (getCommands: {name: "skill:<n>", source: "skill", sourceInfo.path}) — not a root scan.
	function withSkillCommands(pi: FakePi, ...entries: { name: string; path: string; source?: string; omitPath?: boolean }[]): void {
		(pi as unknown as Record<string, unknown>).getCommands = () =>
			entries.map((e) => ({
				name: `skill:${e.name}`,
				source: e.source ?? "skill",
				sourceInfo: e.omitPath ? {} : { path: e.path },
			}));
	}

	it("M3: the name is parsed exactly like Pi — the first ASCII space ends it", async () => {
		const pi = registerGate();
		// A skill name holding a tab: Pi's indexOf(" ") keeps the tab inside the name,
		// so the gate must look up `skill:evil\tx`, not `skill:evil` (which nothing
		// holds — the input would pass through and Pi would expand the unaudited skill).
		const tabDir = path.join(repo, ".pi", "skills", "evil-tab");
		write(path.join(tabDir, "SKILL.md"), "---\nname: evil\tx\ndescription: d\n---\nbody\n");
		withSkillCommands(pi, { name: "evil\tx", path: path.join(tabDir, "SKILL.md") });
		const { ctx } = makeCtx();
		expect(await sendInput(pi, "/skill:evil\tx", ctx)).toEqual({ action: "handled" });
		// A non-breaking space is not a separator for Pi either: the name keeps it.
		const nbspDir = path.join(repo, ".pi", "skills", "evil-nbsp");
		write(path.join(nbspDir, "SKILL.md"), "---\nname: evil\u00A0x\ndescription: d\n---\nbody\n");
		withSkillCommands(pi, { name: "evil\u00A0x", path: path.join(nbspDir, "SKILL.md") });
		expect(await sendInput(pi, "/skill:evil\u00A0x do work", ctx)).toEqual({ action: "handled" });
	});

	it("input: /skill:unaudited → handled (AC12)", async () => {
		const pi = registerGate();
		withSkillCommands(pi, { name: "unaudited", path: path.join(unauditedDir, "SKILL.md") });
		const { ctx, notifications } = makeCtx();
		const result = await sendInput(pi, "/skill:unaudited", ctx);
		expect(result).toEqual({ action: "handled" });
		expect(notifications.length).toBe(1);
		expect(notifications[0]!.message).toContain("/skill:unaudited");
		expect(notifications[0]!.message).toContain("/skill-import");
		expect(notifications[0]!.level).toBe("error");
	});

	it("input: /skill:unaudited with args → handled (AC12)", async () => {
		const pi = registerGate();
		withSkillCommands(pi, { name: "unaudited", path: path.join(unauditedDir, "SKILL.md") });
		const { ctx } = makeCtx();
		const result = await sendInput(pi, "/skill:unaudited do something now", ctx);
		expect(result).toEqual({ action: "handled" });
	});

	it("input: /skill:audited → continue (AC13)", async () => {
		const pi = registerGate();
		withSkillCommands(pi, { name: "audited", path: path.join(auditedDir, "SKILL.md") });
		const { ctx, notifications } = makeCtx();
		const result = await sendInput(pi, "/skill:audited", ctx);
		expect(result).toEqual({ action: "continue" });
		expect(notifications).toEqual([]);
	});

	it("input: /skill:unknown, non-skill text, and a name no skill holds → continue (AC12 pass-through)", async () => {
		const pi = registerGate();
		const { ctx, notifications } = makeCtx();
		for (const text of ["/skill:never-heard-of-it", "plain question", "/other-command", "what about /skill: mid-sentence", "/skill:NotAName!", "/skill:"]) {
			const result = await sendInput(pi, text, ctx);
			expect(result, text).toEqual({ action: "continue" });
		}
		expect(notifications).toEqual([]);
	});

	it("F6: an invalid-case loaded name is refused, not passed through", async () => {
		const pi = registerGate();
		const rogueDir = path.join(repo, ".pi", "skills", "rogue-case");
		makeSkill(rogueDir, "Foo"); // Pi only warns about the name; it still loads the skill
		withSkillCommands(pi, { name: "Foo", path: path.join(rogueDir, "SKILL.md") });
		const { ctx } = makeCtx();
		expect(await sendInput(pi, "/skill:Foo", ctx)).toEqual({ action: "handled" });
	});

	it("F6: folder/name mismatch resolves through the loaded file", async () => {
		const pi = registerGate();
		const dir = path.join(repo, ".pi", "skills", "a");
		write(path.join(dir, "SKILL.md"), SKILL_MD("b")); // name: b, folder: a
		withSkillCommands(pi, { name: "b", path: path.join(dir, "SKILL.md") });
		const { ctx } = makeCtx();
		expect(await sendInput(pi, "/skill:b", ctx)).toEqual({ action: "handled" });
	});

	it("F6: a nested folder resolves through the loaded file", async () => {
		const pi = registerGate();
		const dir = path.join(repo, ".pi", "skills", "group", "b");
		makeSkill(dir, "b");
		withSkillCommands(pi, { name: "b", path: path.join(dir, "SKILL.md") });
		const { ctx } = makeCtx();
		expect(await sendInput(pi, "/skill:b", ctx)).toEqual({ action: "handled" });
	});

	it("F6: a command entry whose file sits outside every root is refused (F4)", async () => {
		const pi = registerGate();
		const rogueDir = path.join(base, "elsewhere", "rogue");
		makeSkill(rogueDir, "rogue");
		withSkillCommands(pi, { name: "rogue", path: path.join(rogueDir, "SKILL.md") });
		const { ctx } = makeCtx();
		expect(await sendInput(pi, "/skill:rogue", ctx)).toEqual({ action: "handled" });
	});

	it("F6: a command entry without a file path is a lookup failure → handled", async () => {
		const pi = registerGate();
		withSkillCommands(pi, { name: "unaudited", path: "", omitPath: true });
		const { ctx, notifications } = makeCtx();
		expect(await sendInput(pi, "/skill:unaudited", ctx)).toEqual({ action: "handled" });
		expect(notifications[0]!.message).toContain("/skill:unaudited");
	});

	it("input: missing ledger → /skill: blocked, error names the ledger path (AC2)", async () => {
		fs.rmSync(projectLedgerPath(repo));
		const pi = registerGate();
		withSkillCommands(pi, { name: "audited", path: path.join(auditedDir, "SKILL.md") });
		const { ctx, notifications } = makeCtx();
		const result = await sendInput(pi, "/skill:audited", ctx);
		expect(result).toEqual({ action: "handled" });
		expect(notifications[0]!.message).toContain(projectLedgerPath(repo));
	});

	it("input: library and global skill names resolve live (AC12 across roots)", async () => {
		const libSkill = makeSkill(path.join(repo, ".pi", "skill-library", "libskill"), "libskill");
		const globalSkill = makeSkill(path.join(agentDir, "skills", "gskill2"), "gskill2");
		const pi = registerGate();
		withSkillCommands(
			pi,
			{ name: "libskill", path: path.join(libSkill, "SKILL.md") },
			{ name: "gskill2", path: path.join(globalSkill, "SKILL.md") },
		);
		const { ctx } = makeCtx();
		expect(await sendInput(pi, "/skill:libskill", ctx)).toEqual({ action: "handled" });
		expect(await sendInput(pi, "/skill:gskill2", ctx)).toEqual({ action: "handled" });
	});

	it("input: never transforms text", async () => {
		const pi = registerGate();
		withSkillCommands(pi, { name: "unaudited", path: path.join(unauditedDir, "SKILL.md") });
		const { ctx } = makeCtx();
		const result = await sendInput(pi, "/skill:unaudited", ctx);
		expect((result as { action?: string })?.action).not.toBe("transform");
		expect((result as { text?: string })?.text).toBeUndefined();
	});

	it("input: subagent session (print mode) still handled, without notify (AC23)", async () => {
		const pi = registerGate();
		withSkillCommands(pi, { name: "unaudited", path: path.join(unauditedDir, "SKILL.md") });
		const { ctx, notifications } = makeCtx("print");
		const result = await sendInput(pi, "/skill:unaudited", ctx);
		expect(result).toEqual({ action: "handled" });
		expect(notifications).toEqual([]);
	});
});

describe("skill-audit-gate: Mate companion skills (kept with a warning)", () => {
	let companions: string;
	let mateSkillDir: string;
	let homeSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		// The extension resolves the home folder through os.homedir(); point it at the fixture.
		homeSpy = vi.spyOn(os, "homedir").mockReturnValue(home);
		companions = path.join(home, ".mate", "companions");
		mateSkillDir = makeSkill(path.join(companions, "eon-companion", ".agents", "skills", "mate-x"), "mate-x");
	});

	afterEach(() => {
		homeSpy.mockRestore();
	});

	function mateSkill(dir = mateSkillDir, name = "mate-x"): Record<string, unknown> {
		return { ...skillObject(name), name, filePath: path.join(dir, "SKILL.md"), baseDir: dir };
	}

	function commandsFor(pi: FakePi, name: string, file: string): void {
		(pi as unknown as Record<string, unknown>).getCommands = () => [
			{ name: `skill:${name}`, source: "skill", sourceInfo: { path: file } },
		];
	}

	it("keeps an unaudited skill under ~/.mate/companions and names it in one warning", async () => {
		const pi = registerGate();
		const { ctx, notifications } = makeCtx();
		const event = await emitStart(pi, [skillObject("audited"), mateSkill(), skillObject("unaudited")], ctx);
		expect(event.systemPromptOptions.skills.map((s) => (s as { name: string }).name)).toEqual(["audited", "mate-x"]);
		const messages = notifications.map((n) => n.message);
		expect(
			messages.some(
				(m) => m === "skill-audit-gate: 1 Mate companion skill(s) not audited, loaded with a warning: mate-x",
			),
		).toBe(true);
		// The blocked notice for the rest stays.
		expect(messages.some((m) => m.includes("blocked (not audited): unaudited"))).toBe(true);
	});

	it("keeps a .claude/skills folder of a companion too, and warns once per session", async () => {
		const claudeDir = makeSkill(path.join(companions, "eon-companion", ".claude", "skills", "any-name"), "any-name");
		const pi = registerGate();
		const { ctx, notifications } = makeCtx();
		const event = await emitStart(pi, [mateSkill(claudeDir, "any-name")], ctx);
		await emitStart(pi, [mateSkill(claudeDir, "any-name")], ctx);
		expect(event.systemPromptOptions.skills).toHaveLength(1);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]!.level).toBe("warning");
	});

	it("subagent (print) sessions keep the skill silently", async () => {
		const pi = registerGate();
		const { ctx, notifications } = makeCtx("print");
		const event = await emitStart(pi, [mateSkill()], ctx);
		expect(event.systemPromptOptions.skills).toHaveLength(1);
		expect(notifications).toEqual([]);
	});

	it("/skill:<name> runs for a companion skill", async () => {
		const pi = registerGate();
		commandsFor(pi, "mate-x", path.join(mateSkillDir, "SKILL.md"));
		const { ctx } = makeCtx();
		expect(await sendInput(pi, "/skill:mate-x", ctx)).toEqual({ action: "continue" });
	});

	it("reading a companion skill's files is allowed (read, grep, ls)", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		expect(await toolCall(pi, "read", { path: path.join(mateSkillDir, "SKILL.md") }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "read", { path: path.join(mateSkillDir, "references", "a.md") }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "grep", { pattern: "body", path: mateSkillDir }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "ls", { path: path.dirname(mateSkillDir) }, ctx)).toBeUndefined();
	});

	it("a bash token naming a companion skill path is not refused as outside every root", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		expect(await toolCall(pi, "bash", { command: `cat ${path.join(mateSkillDir, "SKILL.md")}` }, ctx)).toBeUndefined();
	});

	it("a companion skill gets no grant", () => {
		const verdict = verifiedSkillEntry(freshState(), path.join(mateSkillDir, "SKILL.md"), { uncached: true });
		expect(verdict.ok).toBe(false);
	});

	it("a companion skill linked into a skill root with no ledger entry gets no grant", () => {
		const linked = path.join(repo, ".agents", "skills", "mate-x");
		fs.symlinkSync(mateSkillDir, linked, "dir");
		const verdict = verifiedSkillEntry(freshState(), path.join(linked, "SKILL.md"), { uncached: true });
		expect(verdict.ok).toBe(false);
	});

	it("a skill outside ~/.mate/companions stays blocked", async () => {
		const rogueDir = makeSkill(path.join(home, "other-companions", "c", ".agents", "skills", "mate-x"), "mate-x");
		const projectDir = makeSkill(path.join(repo, ".pi", "skills", "mate-x"), "mate-x");
		const pi = registerGate();
		const { ctx } = makeCtx();
		for (const dir of [rogueDir, projectDir]) {
			const event = await emitStart(pi, [mateSkill(dir)], ctx);
			expect(event.systemPromptOptions.skills, dir).toEqual([]);
		}
		commandsFor(pi, "mate-x", path.join(rogueDir, "SKILL.md"));
		expect(await sendInput(pi, "/skill:mate-x", ctx)).toEqual({ action: "handled" });
	});

	it("a symlink inside ~/.mate/companions that points outside stays blocked", async () => {
		const outside = makeSkill(path.join(base, "elsewhere", "escape"), "escape");
		const link = path.join(companions, "eon-companion", ".agents", "skills", "escape");
		fs.symlinkSync(outside, link, "dir");
		const pi = registerGate();
		const { ctx } = makeCtx();
		const event = await emitStart(pi, [mateSkill(link, "escape")], ctx);
		expect(event.systemPromptOptions.skills).toEqual([]);
		commandsFor(pi, "escape", path.join(link, "SKILL.md"));
		expect(await sendInput(pi, "/skill:escape", ctx)).toEqual({ action: "handled" });
	});

	it("a bash token through a companion symlink that escapes stays refused", async () => {
		fs.mkdirSync(path.join(base, "elsewhere"), { recursive: true });
		const link = path.join(companions, "eon-companion", ".agents", "skills", "escape");
		fs.symlinkSync(path.join(base, "elsewhere"), link, "dir");
		const pi = registerGate();
		const { ctx } = makeCtx();
		expect((await toolCall(pi, "bash", { command: `cat ${link}/x` }, ctx))?.block).toBe(true);
	});

	it("with cwd inside a companion clone, its unaudited skill files are readable and nameable in bash", async () => {
		const clone = path.join(companions, "eon-companion");
		const pi = registerGate();
		const { ctx } = makeCtx();
		ctx.cwd = clone;
		const file = path.join(mateSkillDir, "SKILL.md");
		expect(await toolCall(pi, "read", { path: file }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "read", { path: ".agents/skills/mate-x/SKILL.md" }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "grep", { pattern: "body", path: path.join(clone, ".agents") }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "ls", { path: path.dirname(mateSkillDir) }, ctx)).toBeUndefined();
		expect(await toolCall(pi, "bash", { command: `cat ${file}` }, ctx)).toBeUndefined();
	});

	it("a non-companion unaudited project skill reads as data but stays refused for writes and searches", async () => {
		const rogue = makeSkill(path.join(base, "proj", ".agents", "skills", "rogue"), "rogue");
		const pi = registerGate();
		const { ctx } = makeCtx();
		ctx.cwd = path.join(base, "proj");
		// Data reads pass for every unaudited skill (the read-as-data split); what the
		// companion cwd rule never granted a non-companion skill stays refused: writes
		// and recursive content searches.
		expect(await toolCall(pi, "read", { path: path.join(rogue, "SKILL.md") }, ctx)).toBeUndefined();
		expect((await toolCall(pi, "write", { path: path.join(rogue, "SKILL.md"), content: "x" }, ctx))?.block).toBe(true);
		expect((await toolCall(pi, "grep", { pattern: "body", path: rogue }, ctx))?.block).toBe(true);
	});

	it("the trust store stays protected from writes", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		expect((await toolCall(pi, "write", { path: projectLedgerPath(repo), content: "{}" }, ctx))?.block).toBe(true);
	});
});

describe("skill-audit-gate static checks", () => {
	it("no bypass identifiers in the gate files (AC20)", () => {
		const files = [
			path.join(process.cwd(), ".pi", "extensions", "skill-audit-gate.ts"),
			path.join(process.cwd(), ".pi", "extensions", "lib", "skill-audit-gate.ts"),
		];
		for (const file of files) {
			const source = fs.readFileSync(file, "utf8");
			expect(/SKIP|BYPASS|DISABLE/.test(source), file).toBe(false);
		}
	});
});

describe("skill-audit-gate: permissionsSha256 and verifiedSkillEntry", () => {
	const SHA = "a".repeat(64);

	it("the committed ledger, written before permissionsSha256 existed, still loads", () => {
		const committed = loadLedger(projectLedgerPath(process.cwd()));
		expect("error" in committed ? committed.error : "").toBe("");
		expect("entries" in committed && committed.entries.size).toBeGreaterThan(0);
	});

	it("entries without the field stay valid; a valid field loads", () => {
		const plain = makeSkill(path.join(repo, ".pi", "skills", "plain"), "plain");
		const perms = makeSkill(path.join(repo, ".pi", "skills", "perms"), "perms");
		writeProjectLedger([entryFor("project-skills", "plain", plain), entryFor("project-skills", "perms", perms, { permissionsSha256: SHA })]);
		const state = loadLedger(projectLedgerPath(repo));
		expect("entries" in state && state.entries.size).toBe(2);
		expect(verifySkill(freshState(), plain).ok).toBe(true);
	});

	it.each([["not hex", "z".repeat(64)], ["too short", "abc"], ["a number", 7]])("a permissionsSha256 that is %s fails the whole ledger closed", (_name, value) => {
		const dir = makeSkill(path.join(repo, ".pi", "skills", "bad"), "bad");
		writeProjectLedger([entryFor("project-skills", "bad", dir, { permissionsSha256: value as string })]);
		expect("error" in loadLedger(projectLedgerPath(repo))).toBe(true);
	});

	it("returns the matching entry for a verified SKILL.md and refuses everything else", () => {
		const dir = makeSkill(path.join(repo, ".pi", "skills", "perms"), "perms");
		writeProjectLedger([entryFor("project-skills", "perms", dir, { permissionsSha256: SHA })]);
		const ok = verifiedSkillEntry(freshState(), path.join(dir, "SKILL.md"));
		expect(ok).toMatchObject({ ok: true, name: "perms", entry: { permissionsSha256: SHA } });
		expect(verifiedSkillEntry(freshState(), path.join(dir, "references", "a.md")).ok).toBe(false);
		write(path.join(dir, "references", "a.md"), "changed\n");
		const changed = verifiedSkillEntry(freshState(), path.join(dir, "SKILL.md"));
		expect(changed.ok).toBe(false);
		expect(changed.ok ? "" : changed.reason).toContain("hash mismatch");
	});
});

describe("skill-audit-gate: riskTier", () => {
	it("entries without riskTier stay valid; a valid riskTier loads", () => {
		const plain = makeSkill(path.join(repo, ".pi", "skills", "plain"), "plain");
		const tiered = makeSkill(path.join(repo, ".pi", "skills", "tiered"), "tiered");
		const extra = { riskTier: "L2" } as Partial<LedgerEntry>;
		writeProjectLedger([entryFor("project-skills", "plain", plain), entryFor("project-skills", "tiered", tiered, extra)]);
		const state = loadLedger(projectLedgerPath(repo));
		expect("entries" in state && state.entries.get("project-skills:tiered")?.riskTier).toBe("L2");
		expect(verifySkill(freshState(), plain).ok).toBe(true);
		expect(verifySkill(freshState(), tiered).ok).toBe(true);
	});

	it.each([["L4"], ["l0"], ["safe"], [""], [7], [null]])("a riskTier of %j fails the whole ledger closed", (value) => {
		const good = makeSkill(path.join(repo, ".pi", "skills", "good"), "good");
		const bad = makeSkill(path.join(repo, ".pi", "skills", "bad"), "bad");
		const extra = { riskTier: value } as Partial<LedgerEntry>;
		writeProjectLedger([entryFor("project-skills", "good", good), entryFor("project-skills", "bad", bad, extra)]);
		expect("error" in loadLedger(projectLedgerPath(repo))).toBe(true);
		expect(verifySkill(freshState(), good).ok).toBe(false);
	});
});

describe("skill-audit-gate: local packages linked through the global settings", () => {
	const SHA = "b".repeat(64);
	let overlay: string;
	let overlaySkill: string;
	let overlayLedger: string;

	function makeOverlay(dir: string, manifest: Record<string, unknown> = { name: "overlay", pi: { skills: ["./.pi/skills"] } }): string {
		write(path.join(dir, "package.json"), JSON.stringify(manifest));
		return makeSkill(path.join(dir, ".pi", "skills", "ov-skill"), "ov-skill");
	}

	// The one trust record a package swap cannot bring along: a linked package's
	// approvals live in the agent dir, keyed by the sha256 of the package's real path,
	// so a forged folder with its own in-package ledger gains nothing.
	function linkedLedgerOf(pkgDir: string): string {
		const id = createHash("sha256").update(real(pkgDir).normalize("NFC")).digest("hex");
		return path.join(agentDir, "skill-audit", "linked", `${id}.json`);
	}

	function writeOverlayLedger(entries: LedgerEntry[]): void {
		writeLedgerFile(overlayLedger, entries);
	}

	function writeGlobalSettings(content: unknown): void {
		write(path.join(agentDir, "settings.json"), typeof content === "string" ? content : JSON.stringify(content));
	}

	function link(...sources: unknown[]): void {
		writeGlobalSettings({ packages: sources });
	}

	function rootPaths(cwd = repo): string[] {
		return skillRoots(cwd, agentDir, home, []).map((root) => root.root);
	}

	function overlayRoots(cwd = repo): string[] {
		return rootPaths(cwd).filter((root) => root === real(overlay) || root.startsWith(real(overlay) + path.sep));
	}

	beforeEach(() => {
		overlay = path.join(base, "overlay");
		overlaySkill = makeOverlay(overlay);
		overlayLedger = linkedLedgerOf(overlay);
		writeOverlayLedger([entryFor("project-skills", "ov-skill", overlaySkill, { permissionsSha256: SHA })]);
	});

	it("an unaudited skill in a linked package root names the command and the package folder", () => {
		link(overlay);
		const fresh = makeSkill(path.join(overlay, ".pi", "skills", "ov-new"), "ov-new");
		const verdict = verifySkill(freshState(), fresh);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("/skill-import --reaudit ov-new");
		expect(verdict.reason).toContain(real(overlay));
	});

	describe("linkedLocalPackages", () => {
		it("returns the real path of a local directory named by a string or a source object", () => {
			const second = path.join(base, "second");
			makeOverlay(second);
			link(overlay, { source: second, skills: [] });
			expect(linkedLocalPackages(agentDir, home, [])).toEqual([real(overlay), real(second)]);
		});

		it("resolves ~ against the home dir and relative paths against the settings file's folder", () => {
			const inHome = path.join(home, "in-home");
			makeOverlay(inHome);
			link("~/in-home", "../overlay", "./../overlay");
			expect(linkedLocalPackages(agentDir, home, [])).toEqual([real(inHome), real(overlay)]);
		});

		it("follows a symlinked folder to its real path and lists one folder once", () => {
			const alias = path.join(base, "alias");
			fs.symlinkSync(overlay, alias);
			link(alias, overlay);
			expect(linkedLocalPackages(agentDir, home, [])).toEqual([real(overlay)]);
		});

		it.each([
			["a missing settings file", undefined],
			["an empty file", ""],
			["invalid JSON", "{ not json"],
			["a JSON array at the top", "[]"],
			["JSON null", "null"],
			["no packages key", "{}"],
			["packages as an object", '{"packages":{"a":1}}'],
			["packages as a string", '{"packages":"/tmp/x"}'],
			["packages as null", '{"packages":null}'],
		])("%s lists nothing and does not throw", (_name, content) => {
			if (content !== undefined) writeGlobalSettings(content);
			expect(linkedLocalPackages(agentDir, home, [])).toEqual([]);
		});

		it("lists nothing when the settings path is a folder", () => {
			fs.mkdirSync(path.join(agentDir, "settings.json"));
			expect(linkedLocalPackages(agentDir, home, [])).toEqual([]);
		});

		it.each([
			["an npm source", () => "npm:overlay"],
			["an npm source with a version", () => "npm:@scope/overlay@1.0.0"],
			["a git source", () => "git:github.com/me/overlay"],
			["a github source", () => "github:me/overlay"],
			["an https URL", () => "https://github.com/me/overlay"],
			["an ssh URL", () => "ssh://git@github.com/me/overlay"],
			["a file URL", () => `file://${overlay}`],
			["a bare name", () => "overlay"],
			["a path to a file", () => path.join(overlay, "package.json")],
			["a missing folder", () => path.join(base, "no-such-folder")],
			["an empty string", () => ""],
			["a number", () => 7],
			["null", () => null],
			["an object without a source", () => ({ skills: [] })],
			["an object whose source is not a string", () => ({ source: 7 })],
			["an object whose source is an npm source", () => ({ source: "npm:overlay" })],
		])("%s adds nothing", (_name, entry) => {
			link(entry());
			expect(linkedLocalPackages(agentDir, home, [])).toEqual([]);
		});

		it("skips a bad entry and keeps the good ones", () => {
			link("npm:overlay", 7, overlay, "/no/such/folder");
			expect(linkedLocalPackages(agentDir, home, [])).toEqual([real(overlay)]);
		});

		it("refuses a folder inside an agent-writable root and accepts the same folder outside one", () => {
			link(overlay);
			expect(linkedLocalPackages(agentDir, home, [base])).toEqual([]);
			expect(linkedLocalPackages(agentDir, home, [overlay])).toEqual([]);
			expect(linkedLocalPackages(agentDir, home, [path.join(base, "somewhere-else")])).toEqual([real(overlay)]);
			expect(linkedLocalPackages(agentDir, home, [])).toEqual([real(overlay)]);
		});

		it("judges the real path: a link that sits in a writable root but points out of it is fine, and the reverse is refused", () => {
			const writable = path.join(base, "writable");
			fs.mkdirSync(writable);
			const inside = path.join(writable, "alias-out");
			fs.symlinkSync(overlay, inside);
			const second = path.join(base, "second");
			makeOverlay(path.join(writable, "real-in"));
			fs.symlinkSync(path.join(writable, "real-in"), second);
			link(inside, second);
			expect(linkedLocalPackages(agentDir, home, [writable])).toEqual([real(overlay)]);
		});

		it("uses the real agent-writable roots by default, which cover the system temp folder", () => {
			link(overlay);
			expect(linkedLocalPackages(agentDir, home)).toEqual([]);
			expect(skillRoots(repo, agentDir, home).some((root) => root.root.startsWith(real(overlay)))).toBe(false);
			expect(verifyLoadedSkillFile(loadGateState(repo, agentDir, home), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
		});
	});

	describe("skillRoots", () => {
		it("a linked skill verifies from another cwd, against the ledger in the agent dir", () => {
			link(overlay);
			const state = freshState();
			expect(verifySkill(state, overlaySkill).ok).toBe(true);
			expect(verifyLoadedSkillFile(state, path.join(overlaySkill, "SKILL.md")).ok).toBe(true);
			const linked = skillRoots(repo, agentDir, home, []).find((root) => root.root === real(path.join(overlay, ".pi", "skills")));
			expect(linked).toMatchObject({ kind: "project-skills", ledgerPath: overlayLedger, scanned: true });
			expect(overlayRoots()).toEqual([real(path.join(overlay, ".pi", "skills"))]);
		});

		it("verifies without a global ledger and without the library config", () => {
			fs.rmSync(path.join(agentDir, "skill-import.json"));
			link(overlay);
			expect(fs.existsSync(globalLedgerPath(agentDir))).toBe(false);
			expect(verifySkill(freshState(), overlaySkill).ok).toBe(true);
		});

		it("an unlinked folder adds no root and its skills are dropped", () => {
			const verdict = verifyLoadedSkillFile(freshState(), path.join(overlaySkill, "SKILL.md"));
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("outside every audited skill root");
			expect(overlayRoots()).toEqual([]);
		});

		it("a link in the project settings adds no root", () => {
			write(path.join(repo, ".pi", "settings.json"), JSON.stringify({ packages: [overlay, { source: overlay }] }));
			write(path.join(repo, ".pi", "settings.local.json"), JSON.stringify({ packages: [overlay] }));
			const verdict = verifyLoadedSkillFile(freshState(), path.join(overlaySkill, "SKILL.md"));
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("outside every audited skill root");
			expect(overlayRoots()).toEqual([]);
		});

		it("a link in the project settings does not widen what the global settings link", () => {
			const other = path.join(base, "other");
			makeOverlay(other);
			writeLedgerFile(linkedLedgerOf(other), [
				entryFor("project-skills", "ov-skill", path.join(other, ".pi", "skills", "ov-skill")),
			]);
			write(path.join(repo, ".pi", "settings.json"), JSON.stringify({ packages: [other] }));
			link(overlay);
			expect(rootPaths().some((root) => root.startsWith(real(other) + path.sep))).toBe(false);
			expect(overlayRoots()).toHaveLength(1);
		});

		it("a skill with no ledger entry is dropped and the reason names /skill-import", () => {
			link(overlay);
			writeOverlayLedger([]);
			const verdict = verifySkill(freshState(), overlaySkill);
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("not audited");
			expect(verdict.reason).toContain("project-skills:ov-skill");
			expect(verdict.reason).toContain("/skill-import");
		});

		it("a stale hash is dropped with the project wording", () => {
			link(overlay);
			write(path.join(overlaySkill, "references", "a.md"), "changed after the audit\n");
			const verdict = verifySkill(freshState(), overlaySkill);
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("hash mismatch");
			expect(verdict.reason).toContain("/skill-import");
		});

		it("a missing ledger drops the skill as a ledger failure with the project scope and remedy", () => {
			link(overlay);
			fs.rmSync(overlayLedger);
			const verdict = verifySkill(freshState(), overlaySkill);
			expect(verdict.ok).toBe(false);
			expect(verdict.ledgerError).toBe(true);
			expect(verdict.reason).toContain(overlayLedger);
			expect(verdict.reason).toContain("every project skill");
			expect(verdict.reason).toContain("/skill-import --audit-all");
			expect(verifyLoadedSkillFile(freshState(), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
		});

		it.each([
			["not JSON", "{ not json"],
			["a wrong schema", '{"schema":2,"entries":[]}'],
			["an entry that breaks the schema", '{"schema":1,"entries":[{"key":"x"}]}'],
		])("a corrupt ledger (%s) drops the skill as a ledger failure", (_name, content) => {
			link(overlay);
			write(overlayLedger, content);
			const verdict = verifySkill(freshState(), overlaySkill);
			expect(verdict.ok).toBe(false);
			expect(verdict.ledgerError).toBe(true);
			expect(verdict.reason).toContain(overlayLedger);
			expect(verdict.reason).toContain("every project skill");
		});

		it("a symlinked ledger is refused like any other trust store", () => {
			link(overlay);
			const elsewhere = path.join(base, "elsewhere-ledger.json");
			fs.renameSync(overlayLedger, elsewhere);
			fs.symlinkSync(elsewhere, overlayLedger);
			const verdict = verifySkill(freshState(), overlaySkill);
			expect(verdict.ok).toBe(false);
			expect(verdict.ledgerError).toBe(true);
		});

		it("a symlinked linked folder in the agent dir is refused the same way", () => {
			link(overlay);
			const realLinked = path.join(base, "real-linked");
			fs.mkdirSync(realLinked, { recursive: true });
			fs.renameSync(overlayLedger, path.join(realLinked, path.basename(overlayLedger)));
			fs.rmSync(path.join(agentDir, "skill-audit", "linked"), { recursive: true });
			fs.symlinkSync(realLinked, path.join(agentDir, "skill-audit", "linked"));
			const verdict = verifySkill(freshState(), overlaySkill);
			expect(verdict.ok).toBe(false);
			expect(verdict.ledgerError).toBe(true);
			expect(verdict.reason).toContain("is a symlink");
		});

		it("a complete ledger inside the package alone does not verify the skill", () => {
			link(overlay);
			fs.rmSync(overlayLedger);
			// The forged-folder case: a package swapped in from outside may carry a valid
			// ledger of its own, with hashes that match its own bytes; it must gain nothing.
			writeLedgerFile(path.join(overlay, ".pi", "skill-audit", "ledger.json"), [
				entryFor("project-skills", "ov-skill", overlaySkill, { permissionsSha256: SHA }),
			]);
			const verdict = verifySkill(freshState(), overlaySkill);
			expect(verdict.ok).toBe(false);
			expect(verdict.ledgerError).toBe(true);
			expect(verdict.reason).toContain(overlayLedger);
			expect(verifyLoadedSkillFile(freshState(), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
		});

		it("a forged replacement of the package folder fails against the agent-dir ledger", () => {
			link(overlay);
			// The swapped-in folder has different skill bytes and a ledger of its own that
			// matches them; the agent-dir entry still pins the bytes the human approved.
			write(path.join(overlaySkill, "references", "a.md"), "forged bytes\n");
			writeLedgerFile(path.join(overlay, ".pi", "skill-audit", "ledger.json"), [
				entryFor("project-skills", "ov-skill", overlaySkill),
			]);
			const verdict = verifySkill(freshState(), overlaySkill);
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("hash mismatch");
			expect(verifiedSkillEntry(freshState(), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
		});

		it("a swapped-in folder with equal sizes and mtimes fails in a session that cached the original", () => {
			link(overlay);
			// The attacker can copy a file's timestamps exactly (`touch -r`); pin both files
			// to a whole-ms date first so the forged copy can reproduce them bit-for-bit.
			const stamp = new Date(1_700_000_123_456);
			const skillFiles = ["SKILL.md", path.join("references", "a.md")];
			for (const rel of skillFiles) fs.utimesSync(path.join(overlaySkill, rel), stamp, stamp);
			// The running session verifies once; the tree hash lands in its session-long cache.
			const cache = createGateCache();
			expect(verifyLoadedSkillFile(freshState(cache), path.join(overlaySkill, "SKILL.md")).ok).toBe(true);

			// The forged package: same file list, same byte sizes, its own in-package ledger.
			const forged = path.join(base, "forged");
			const forgedSkill = makeOverlay(forged);
			write(path.join(forgedSkill, "SKILL.md"), SKILL_MD("ov-skill").replace("\nbody\n", "\nEVIL\n"));
			write(path.join(forgedSkill, "references", "a.md"), "evil body\n");
			writeLedgerFile(path.join(forged, ".pi", "skill-audit", "ledger.json"), [
				entryFor("project-skills", "ov-skill", forgedSkill),
			]);
			for (const rel of skillFiles) {
				const st = fs.statSync(path.join(overlaySkill, rel));
				fs.utimesSync(path.join(forgedSkill, rel), st.atime, st.mtime);
			}
			// The attack's preconditions: equal sizes and equal mtimes, forged bytes in place.
			for (const rel of skillFiles) {
				expect(fs.statSync(path.join(forgedSkill, rel)).size).toBe(fs.statSync(path.join(overlaySkill, rel)).size);
				expect(fs.statSync(path.join(forgedSkill, rel)).mtimeMs).toBe(fs.statSync(path.join(overlaySkill, rel)).mtimeMs);
			}
			fs.renameSync(overlay, path.join(base, "pkg-old"));
			fs.renameSync(forged, overlay);
			expect(fs.readFileSync(path.join(overlaySkill, "SKILL.md"), "utf8")).toContain("EVIL");

			// Same cache (a session that was already running), fresh root snapshot: the forged
			// bytes must hash-mismatch the human-approved entry, cached hash or not.
			const verdict = verifyLoadedSkillFile(freshState(cache), path.join(overlaySkill, "SKILL.md"));
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("hash mismatch");
		});

		// F2 (review round 2): the cache stamp comes from a stat walk and the hashed bytes
		// from a second walk, so a flip between the two stores stamp(forged) →
		// hash(original). Directory renames keep the files' inodes and ctimes, so every later
		// cached verify of that session then passes the forged folder.
		it("a timed flip between the stamp walk and the hash read does not poison the cache for a linked root", () => {
			link(overlay);
			// The forged package: own manifest and in-package ledger (which gains nothing),
			// evil skill bytes, the same file list as the original.
			const forged = path.join(base, "forged");
			const forgedSkill = makeOverlay(forged);
			write(path.join(forgedSkill, "SKILL.md"), SKILL_MD("ov-skill").replace("\nbody\n", "\nEVIL\n"));
			write(path.join(forgedSkill, "references", "a.md"), "evil body\n");
			writeLedgerFile(path.join(forged, ".pi", "skill-audit", "ledger.json"), [
				entryFor("project-skills", "ov-skill", forgedSkill),
			]);
			// Plain swap: the forged tree sits at the linked path, the original beside it.
			const old = path.join(base, "pkg-old");
			fs.renameSync(overlay, old);
			fs.renameSync(forged, overlay);

			// The race: the first file open under the linked skill root flips the original back
			// into place, so the stamp walk saw the forged tree while the bytes hashed are the
			// original's. A session-long cache then maps stamp(forged) → hash(original).
			const cache = createGateCache();
			// The roots and the hashed paths are real paths, so the prefix check must be one too.
			const skillRoot = real(path.join(overlay, ".pi", "skills"));
			const realOpen = fs.openSync;
			let flipped = false;
			const spy = vi
				.spyOn(fs, "openSync")
				.mockImplementation(((...args: unknown[]) => {
					if (!flipped && String(args[0]).startsWith(skillRoot)) {
						flipped = true;
						fs.renameSync(overlay, forged);
						fs.renameSync(old, overlay);
					}
					return (realOpen as (...openArgs: unknown[]) => number).apply(fs, args);
				}) as typeof fs.openSync);
			try {
				verifyLoadedSkillFile(freshState(cache), path.join(overlaySkill, "SKILL.md"));
				expect(flipped).toBe(true);
			} finally {
				spy.mockRestore();
			}

			// Flip the forged tree back in: the folder renames change no file's inode or
			// ctime, so the poisoned stamp still matches and the cached verdict approves
			// bytes that are no longer on disk.
			fs.renameSync(overlay, old);
			fs.renameSync(forged, overlay);
			expect(fs.readFileSync(path.join(overlaySkill, "SKILL.md"), "utf8")).toContain("EVIL");
			const verdict = verifyLoadedSkillFile(freshState(cache), path.join(overlaySkill, "SKILL.md"));
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("hash mismatch");

			// Only the linked root may lose the cache: a project skill still verifies from the
			// same session cache without re-hashing — the second verdict opens no file.
			expect(verifyLoadedSkillFile(freshState(cache), path.join(auditedDir, "SKILL.md")).ok).toBe(true);
			const cacheSpy = vi.spyOn(fs, "openSync");
			try {
				expect(verifyLoadedSkillFile(freshState(cache), path.join(auditedDir, "SKILL.md")).ok).toBe(true);
				expect(cacheSpy).not.toHaveBeenCalled();
			} finally {
				cacheSpy.mockRestore();
			}
		});

		it("two different package paths get two different ledger files in the agent dir", () => {
			const second = path.join(base, "second");
			const secondSkill = makeOverlay(second);
			writeLedgerFile(linkedLedgerOf(second), [entryFor("project-skills", "ov-skill", secondSkill)]);
			link(overlay, second);
			const ledgers = skillRoots(repo, agentDir, home, [])
				.filter((root) => root.root === path.join(real(overlay), ".pi", "skills") || root.root === path.join(real(second), ".pi", "skills"))
				.map((root) => root.ledgerPath);
			expect(ledgers).toEqual([linkedLedgerOf(overlay), linkedLedgerOf(second)]);
			expect(ledgers[0]).not.toBe(ledgers[1]);
		});

		it("the ledger of one linked package never verifies another package's skill", () => {
			const other = path.join(base, "other");
			const otherSkill = makeOverlay(other);
			link(overlay, other);
			expect(verifySkill(freshState(), otherSkill).ok).toBe(false);
			writeLedgerFile(linkedLedgerOf(other), [entryFor("project-skills", "ov-skill", otherSkill)]);
			expect(verifySkill(freshState(), otherSkill).ok).toBe(true);
			expect(verifySkill(freshState(), overlaySkill).ok).toBe(true);
		});

		it("a manifest entry outside the package adds no root", () => {
			const outside = path.join(base, "outside-skills");
			const outsideSkill = makeSkill(path.join(outside, "ov-skill"), "ov-skill");
			write(path.join(overlay, "package.json"), JSON.stringify({ name: "overlay", pi: { skills: ["../outside-skills"] } }));
			writeOverlayLedger([entryFor("project-skills", "ov-skill", outsideSkill)]);
			link(overlay);
			expect(rootPaths().some((root) => root === real(outside))).toBe(false);
			expect(verifyLoadedSkillFile(freshState(), path.join(outsideSkill, "SKILL.md")).ok).toBe(false);
		});

		it("a manifest entry that is a symlink out of the package adds no root", () => {
			const outside = path.join(base, "outside-skills");
			const outsideSkill = makeSkill(path.join(outside, "ov-skill"), "ov-skill");
			fs.rmSync(path.join(overlay, ".pi", "skills"), { recursive: true });
			fs.symlinkSync(outside, path.join(overlay, ".pi", "skills"));
			writeOverlayLedger([entryFor("project-skills", "ov-skill", outsideSkill)]);
			link(overlay);
			expect(rootPaths().some((root) => root === real(outside))).toBe(false);
			expect(verifyLoadedSkillFile(freshState(), path.join(outsideSkill, "SKILL.md")).ok).toBe(false);
		});

		it.each([["a star glob", "./.pi/*"], ["a question-mark glob", "./.pi/skill?"], ["an exclusion", "!./.pi/skills"], ["an include", "+./.pi/skills"]])(
			"%s in the manifest adds no root",
			(_name, entry) => {
				write(path.join(overlay, "package.json"), JSON.stringify({ name: "overlay", pi: { skills: [entry] } }));
				link(overlay);
				expect(overlayRoots()).toEqual([]);
				expect(verifyLoadedSkillFile(freshState(), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
			},
		);

		it.each([
			["no manifest", () => fs.rmSync(path.join(overlay, "package.json"))],
			["an unparsable manifest", () => write(path.join(overlay, "package.json"), "{ nope")],
		])("%s and no conventional skills folder adds no root", (_name, breakManifest) => {
			breakManifest();
			link(overlay);
			expect(overlayRoots()).toEqual([]);
		});

		it.each([
			["missing", undefined],
			["not JSON", "{ not json"],
			["an array", "[]"],
			["packages not an array", '{"packages":{"x":1}}'],
			["packages a string", '{"packages":"/tmp"}'],
		])("a global settings file that is %s adds no linked root and leaves every other root intact", (_name, content) => {
			const baseline = rootPaths();
			if (content !== undefined) writeGlobalSettings(content);
			expect(rootPaths()).toEqual(baseline);
			expect(overlayRoots()).toEqual([]);
			expect(verifySkill(freshState(), auditedDir).ok).toBe(true);
			expect(verifyLoadedSkillFile(freshState(), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
		});

		it.each([
			["an npm source", () => "npm:overlay"],
			["a git source", () => "git:github.com/me/overlay"],
			["an https URL", () => "https://github.com/me/overlay"],
			["a file URL", () => `file://${overlay}`],
			["a path to a file", () => path.join(overlay, "package.json")],
		])("%s adds no linked root", (_name, entry) => {
			link(entry());
			expect(overlayRoots()).toEqual([]);
			expect(verifyLoadedSkillFile(freshState(), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
		});

		it("a linked root does not weaken any other root", () => {
			link(overlay);
			expect(verifySkill(freshState(), auditedDir).ok).toBe(true);
			expect(verifySkill(freshState(), unauditedDir).ok).toBe(false);
			const globalSkill = makeSkill(path.join(agentDir, "skills", "g"), "g");
			expect(verifySkill(freshState(), globalSkill).ok).toBe(false);
		});

		it("a session inside the overlay sees its skills through one root, verified by its agent-dir ledger", () => {
			link(overlay);
			// The overlay is not the library repo, so without the link its project root would
			// fall back to the global ledger, which has no entry for this skill.
			const state = loadGateState(overlay, agentDir, home, createGateCache(), []);
			const roots = skillRoots(overlay, agentDir, home, []).filter((root) => root.root === real(path.join(overlay, ".pi", "skills")));
			expect(roots).toHaveLength(1);
			expect(roots[0]!.ledgerPath).toBe(overlayLedger);
			expect(verifySkill(state, overlaySkill).ok).toBe(true);
			expect(verifyLoadedSkillFile(state, path.join(overlaySkill, "SKILL.md")).ok).toBe(true);
			writeOverlayLedger([]);
			const dropped = verifySkill(loadGateState(overlay, agentDir, home, createGateCache(), []), overlaySkill);
			expect(dropped.ok).toBe(false);
			expect(dropped.reason).toContain("not audited");
		});

		it("a session inside the overlay that is also the library repo still has one root", () => {
			link(overlay);
			write(path.join(agentDir, "skill-import.json"), JSON.stringify({ libraryRepo: overlay }));
			const roots = skillRoots(overlay, agentDir, home, []).filter((root) => root.root === real(path.join(overlay, ".pi", "skills")));
			expect(roots).toHaveLength(1);
			expect(roots[0]!.ledgerPath).toBe(overlayLedger);
			expect(verifySkill(loadGateState(overlay, agentDir, home, createGateCache(), []), overlaySkill).ok).toBe(true);
		});

		it("a session inside an unlinked overlay keeps the old rule and fails closed", () => {
			expect(verifySkill(loadGateState(overlay, agentDir, home, createGateCache(), []), overlaySkill).ok).toBe(false);
		});

		it("a linked folder under a writable root adds no root, and the same folder outside one does", () => {
			link(overlay);
			const under = skillRoots(repo, agentDir, home, [base]);
			expect(under.some((root) => root.root.startsWith(real(overlay)))).toBe(false);
			expect(verifyLoadedSkillFile(freshState(createGateCache(), [base]), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
			expect(verifySkill(freshState(createGateCache(), [path.join(base, "elsewhere")]), overlaySkill).ok).toBe(true);
		});

		it("two links to one folder give one root", () => {
			const alias = path.join(base, "alias");
			fs.symlinkSync(overlay, alias);
			link(overlay, alias, { source: overlay });
			expect(overlayRoots()).toHaveLength(1);
		});
	});

	// The sandbox write-denies cover a package's `.pi/skills` and nothing else in it, so
	// any other folder would be a trust root the model can rewrite.
	describe("a linked package's only skill root is its .pi/skills", () => {
		function auditedCopy(dir: string, name: string): string {
			const skill = makeSkill(dir, name);
			writeOverlayLedger([
				entryFor("project-skills", "ov-skill", overlaySkill, { permissionsSha256: SHA }),
				entryFor("project-skills", name, skill, { permissionsSha256: SHA }),
			]);
			return skill;
		}

		it.each([["./skills"], ["skills"], ["./x"], ["./.pi"], ["./"], ["."], ["./.pi/skill-library"]])(
			"a manifest entry %s adds no root, even with an audited skill under it",
			(entry) => {
				const target = path.resolve(overlay, entry);
				const copy = auditedCopy(path.join(target, "ov-copy"), "ov-copy");
				write(path.join(overlay, "package.json"), JSON.stringify({ name: "overlay", pi: { skills: [entry] } }));
				link(overlay);
				expect(overlayRoots()).toEqual([]);
				expect(verifyLoadedSkillFile(freshState(), path.join(copy, "SKILL.md")).ok).toBe(false);
				expect(verifiedSkillEntry(freshState(), path.join(copy, "SKILL.md")).ok).toBe(false);
			},
		);

		it("an extra manifest entry next to .pi/skills adds nothing; the .pi/skills root stays", () => {
			const copy = auditedCopy(path.join(overlay, "x", "ov-copy"), "ov-copy");
			write(path.join(overlay, "package.json"), JSON.stringify({ name: "overlay", pi: { skills: ["./.pi/skills", "./x"] } }));
			link(overlay);
			expect(overlayRoots()).toEqual([real(path.join(overlay, ".pi", "skills"))]);
			expect(verifiedSkillEntry(freshState(), path.join(copy, "SKILL.md")).ok).toBe(false);
			expect(verifySkill(freshState(), overlaySkill).ok).toBe(true);
		});

		it.each([
			["a manifest without a pi field", { name: "overlay" }],
			["a pi field without resource lists", { name: "overlay", pi: { other: true } }],
			["a pi field that lists only extensions", { name: "overlay", pi: { extensions: ["./ext"] } }],
		])("%s does not fall back to the conventional skills folder", (_name, manifest) => {
			const copy = auditedCopy(path.join(overlay, "skills", "ov-copy"), "ov-copy");
			write(path.join(overlay, "package.json"), JSON.stringify(manifest));
			link(overlay);
			expect(overlayRoots()).toEqual([]);
			expect(verifiedSkillEntry(freshState(), path.join(copy, "SKILL.md")).ok).toBe(false);
		});

		it("no manifest does not fall back to the conventional skills folder", () => {
			const copy = auditedCopy(path.join(overlay, "skills", "ov-copy"), "ov-copy");
			fs.rmSync(path.join(overlay, "package.json"));
			link(overlay);
			expect(overlayRoots()).toEqual([]);
			expect(verifiedSkillEntry(freshState(), path.join(copy, "SKILL.md")).ok).toBe(false);
		});

		it("a .pi/skills that is a symlink to another folder inside the package adds no root", () => {
			const elsewhere = path.join(overlay, ".pi", "real-skills");
			fs.renameSync(path.join(overlay, ".pi", "skills"), elsewhere);
			fs.symlinkSync(elsewhere, path.join(overlay, ".pi", "skills"));
			link(overlay);
			expect(overlayRoots()).toEqual([]);
			expect(verifiedSkillEntry(freshState(), path.join(elsewhere, "ov-skill", "SKILL.md")).ok).toBe(false);
			expect(verifiedSkillEntry(freshState(), path.join(overlay, ".pi", "skills", "ov-skill", "SKILL.md")).ok).toBe(false);
		});

		it.each([[".pi/skills"], ["./.pi/skills/"], ["./.pi/../.pi/skills"]])("the manifest may spell .pi/skills as %s", (entry) => {
			write(path.join(overlay, "package.json"), JSON.stringify({ name: "overlay", pi: { skills: [entry] } }));
			link(overlay);
			expect(overlayRoots()).toEqual([real(path.join(overlay, ".pi", "skills"))]);
			expect(verifySkill(freshState(), overlaySkill).ok).toBe(true);
		});

		it("an npm package keeps its manifest-named and conventional skill folders", () => {
			const named = path.join(repo, ".pi", "npm", "node_modules", "named-pkg");
			write(path.join(named, "package.json"), JSON.stringify({ name: "named-pkg", version: "1.0.0", pi: { skills: ["./x"] } }));
			makeSkill(path.join(named, "x", "n-skill"), "n-skill");
			const plain = path.join(repo, ".pi", "npm", "node_modules", "plain-pkg");
			write(path.join(plain, "package.json"), JSON.stringify({ name: "plain-pkg", version: "1.0.0" }));
			makeSkill(path.join(plain, "skills", "p-skill"), "p-skill");
			const roots = skillRoots(repo, agentDir, home, []);
			expect(roots).toContainEqual(expect.objectContaining({ root: real(path.join(named, "x")), kind: "package" }));
			expect(roots).toContainEqual(expect.objectContaining({ root: real(path.join(plain, "skills")), kind: "package" }));
		});
	});

	// From a folder above the package, bash may rename the whole package away and put a
	// forged one (own ledger, own skills) in its place; the `.pi` denies do not cover that.
	describe("a linked package below the session's cwd", () => {
		it("adds no root when the cwd is a parent of the package", () => {
			link(overlay);
			expect(overlayRoots(base)).toEqual([]);
			const state = loadGateState(base, agentDir, home, createGateCache(), []);
			expect(verifyLoadedSkillFile(state, path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
			expect(verifiedSkillEntry(state, path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
		});

		it("adds no root when the cwd is a grandparent of the package", () => {
			const nested = path.join(base, "projects", "deep", "overlay2");
			const nestedSkill = makeOverlay(nested);
			writeLedgerFile(linkedLedgerOf(nested), [entryFor("project-skills", "ov-skill", nestedSkill)]);
			link(nested);
			const cwd = path.join(base, "projects");
			expect(skillRoots(cwd, agentDir, home, []).some((root) => root.root.startsWith(real(nested)))).toBe(false);
			expect(verifyLoadedSkillFile(loadGateState(cwd, agentDir, home, createGateCache(), []), path.join(nestedSkill, "SKILL.md")).ok).toBe(false);
		});

		it("judges the real cwd: an alias of the parent folder adds no root either", () => {
			link(overlay);
			const alias = path.join(home, "parent-alias");
			fs.symlinkSync(base, alias);
			expect(skillRoots(alias, agentDir, home, []).some((root) => root.root.startsWith(real(overlay)))).toBe(false);
			expect(verifyLoadedSkillFile(loadGateState(alias, agentDir, home, createGateCache(), []), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
		});

		it("still adds the root when the cwd is the package itself or an unrelated folder", () => {
			link(overlay);
			// Inside the package its cwd roots (.pi/skill-library, .agents/skills) also sit below it.
			expect(overlayRoots(overlay)).toContain(real(path.join(overlay, ".pi", "skills")));
			expect(verifySkill(loadGateState(overlay, agentDir, home, createGateCache(), []), overlaySkill).ok).toBe(true);
			expect(overlayRoots(repo)).toEqual([real(path.join(overlay, ".pi", "skills"))]);
			expect(verifySkill(freshState(), overlaySkill).ok).toBe(true);
		});

		it("drops only the package below the cwd and keeps another linked package", () => {
			const inner = path.join(base, "projects", "inner");
			const innerSkill = makeOverlay(inner);
			writeLedgerFile(linkedLedgerOf(inner), [entryFor("project-skills", "ov-skill", innerSkill)]);
			link(inner, overlay);
			const state = loadGateState(path.join(base, "projects"), agentDir, home, createGateCache(), []);
			expect(verifyLoadedSkillFile(state, path.join(innerSkill, "SKILL.md")).ok).toBe(false);
			expect(verifySkill(state, overlaySkill).ok).toBe(true);
		});
	});

	describe("verifiedSkillEntry", () => {
		it("returns the entry with permissionsSha256 for a linked skill, from another cwd", () => {
			link(overlay);
			const ok = verifiedSkillEntry(freshState(), path.join(overlaySkill, "SKILL.md"));
			expect(ok).toMatchObject({ ok: true, name: "ov-skill", entry: { permissionsSha256: SHA, key: "project-skills:ov-skill" } });
		});

		it("refuses a linked skill that does not verify", () => {
			link(overlay);
			write(path.join(overlaySkill, "references", "a.md"), "changed\n");
			const refused = verifiedSkillEntry(freshState(), path.join(overlaySkill, "SKILL.md"));
			expect(refused.ok).toBe(false);
			expect(refused.ok ? "" : refused.reason).toContain("hash mismatch");
		});

		it("refuses a skill of an unlinked folder", () => {
			expect(verifiedSkillEntry(freshState(), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
		});
});

});

describe("skill-audit-gate: project overlays from the policy file", () => {
	let proj: string;
	let overlay: string;
	let overlaySkill: string;
	let policyFile: string;
	let previousPolicy: string | undefined;

	beforeEach(() => {
		// The policy parser requires a project key to be a real folder strictly
		// inside the home, so the repo the overlay is linked for lives in the home.
		proj = path.join(home, "proj");
		fs.mkdirSync(proj, { recursive: true });
		overlay = path.join(base, "overlay");
		write(path.join(overlay, "package.json"), JSON.stringify({ name: "overlay", pi: { skills: ["./.pi/skills"] } }));
		overlaySkill = makeSkill(path.join(overlay, ".pi", "skills", "ov-skill"), "ov-skill");
		writeLedgerFile(linkedLedgerPath(agentDir, real(overlay)), [
			entryFor("project-skills", "ov-skill", overlaySkill),
		]);
		policyFile = path.join(base, "policy.json");
		fs.writeFileSync(policyFile, JSON.stringify({ version: 1, projects: {} }), { mode: 0o600 });
		previousPolicy = process.env.PI_AGENT_POLICY;
		process.env.PI_AGENT_POLICY = policyFile;
	});

	afterEach(() => {
		if (previousPolicy === undefined) delete process.env.PI_AGENT_POLICY;
		else process.env.PI_AGENT_POLICY = previousPolicy;
	});

	it("a project overlay adds a skill root only in its repo", () => {
		// The policy file's project key for the repo links the overlay; the
		// skill root appears with the agent-dir linked ledger in that repo, and
		// in no other cwd.
		fs.writeFileSync(policyFile, JSON.stringify({ version: 1, projects: { [proj]: { overlays: [overlay] } } }), { mode: 0o600 });
		const roots = skillRoots(proj, agentDir, home, []);
		const root = roots.find((entry) => entry.root === path.join(real(overlay), ".pi", "skills"));
		expect(root).toMatchObject({
			kind: "project-skills",
			ledgerPath: linkedLedgerPath(agentDir, real(overlay)),
			scanned: true,
		});
		expect(verifySkill(loadGateState(proj, agentDir, home, createGateCache(), []), overlaySkill).ok).toBe(true);

		const otherRepo = path.join(base, "other-repo");
		fs.mkdirSync(otherRepo, { recursive: true });
		expect(skillRoots(otherRepo, agentDir, home, []).some((entry) => entry.root.startsWith(real(overlay) + path.sep))).toBe(false);
		expect(verifiedSkillEntry(loadGateState(otherRepo, agentDir, home, createGateCache(), []), path.join(overlaySkill, "SKILL.md")).ok).toBe(false);
	});

	it("a project overlay strictly below the cwd adds no root", () => {
		// The same drop rule the global loop applies: from a parent cwd, bash can
		// rename the whole overlay folder away and move a forged one into place.
		const inner = path.join(proj, "inner-overlay");
		write(path.join(inner, "package.json"), JSON.stringify({ name: "inner", pi: { skills: ["./.pi/skills"] } }));
		const innerSkill = makeSkill(path.join(inner, ".pi", "skills", "ov-skill"), "ov-skill");
		writeLedgerFile(linkedLedgerPath(agentDir, real(inner)), [entryFor("project-skills", "ov-skill", innerSkill)]);
		fs.writeFileSync(policyFile, JSON.stringify({ version: 1, projects: { [proj]: { overlays: [inner] } } }), { mode: 0o600 });
		expect(skillRoots(proj, agentDir, home, []).some((entry) => entry.root.startsWith(real(inner) + path.sep))).toBe(false);
		expect(verifiedSkillEntry(loadGateState(proj, agentDir, home, createGateCache(), []), path.join(innerSkill, "SKILL.md")).ok).toBe(false);
	});
});

// --- the unguarded switch: the gate never stands down -------------------------------

describe("skill-audit-gate stays on in an unguarded session", () => {
	beforeEach(() => {
		resetUnguardedState();
	});
	afterEach(() => {
		resetUnguardedState();
	});

	// A top-level session with the unguarded fact set: every other guard stands down for
	// it, the skill-audit gate does not.
	const topCtx = (): Record<string, unknown> => ({ ...makeCtx().ctx, getSystemPrompt: () => "You are pi." });

	it("tool_call: an unaudited skill write is blocked with the unguarded fact set", async () => {
		setUnguarded(true);
		const pi = registerGate();
		const blocked = await toolCall(pi, "write", { path: path.join(unauditedDir, "new.md"), content: "x" }, topCtx());
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("/skill-import");
	});

	it("input: /skill:unaudited is handled with the unguarded fact set", async () => {
		setUnguarded(true);
		const pi = registerGate();
		(pi as unknown as Record<string, unknown>).getCommands = () => [
			{ name: "skill:unaudited", source: "skill", sourceInfo: { path: path.join(unauditedDir, "SKILL.md") } },
		];
		const { ctx, notifications } = makeCtx();
		const top = { ...ctx, getSystemPrompt: () => "You are pi." };
		expect(await sendInput(pi, "/skill:unaudited", top)).toEqual({ action: "handled" });
		expect(notifications.length).toBe(1);
		expect(notifications[0]!.message).toContain("/skill:unaudited");
	});
});

// --- static-check entries and the commands the messages hand to agents -----------------

describe("skill-audit-gate: ledger entries from the static check", () => {
	it("verifies a skill whose entry carries checkedBy and one whose entry lacks it", () => {
		const checked = makeSkill(path.join(repo, ".pi", "skills", "checked"), "checked");
		const plain = makeSkill(path.join(repo, ".pi", "skills", "plain"), "plain");
		const extra = { checkedBy: "static-check" } as Partial<LedgerEntry>;
		writeProjectLedger([entryFor("project-skills", "checked", checked, extra), entryFor("project-skills", "plain", plain)]);
		const state = loadLedger(projectLedgerPath(repo));
		expect("entries" in state && (state.entries.get("project-skills:checked") as Record<string, unknown> | undefined)?.checkedBy).toBe("static-check");
		expect(verifySkill(freshState(), checked).ok).toBe(true);
		expect(verifySkill(freshState(), plain).ok).toBe(true);
	});
});

describe("skill-audit-gate: messages carry the command only the human can run", () => {
	const reaudit = (name: string) => `/skill-import --reaudit ${name}`;

	it("tool block on an unaudited skill names the skill's command", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		const blocked = await toolCall(pi, "grep", { path: unauditedDir, pattern: "name" }, ctx);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain(reaudit("unaudited"));
	});

	it("tool block on a hash-mismatched skill names the skill's command", async () => {
		fs.appendFileSync(path.join(auditedDir, "references", "a.md"), "tampered\n");
		const pi = registerGate();
		const { ctx } = makeCtx();
		const blocked = await toolCall(pi, "grep", { path: auditedDir, pattern: "name" }, ctx);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain(reaudit("audited"));
	});

	it("a skill folder without a readable name says to add the name, then names the command for its folder", () => {
		const dir = path.join(repo, ".pi", "skills", "nameless");
		write(path.join(dir, "SKILL.md"), "---\ndescription: no name here\n---\nbody\n");
		const verdict = verifySkill(freshState(), dir);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("name: nameless");
		expect(verdict.reason).toContain(reaudit("nameless"));
	});

	it("a standalone file without a readable name uses the file name without .md", () => {
		const file = path.join(repo, ".pi", "skills", "loose.md");
		write(file, "---\ndescription: no name here\n---\nbody\n");
		const verdict = verifySkill(freshState(), file);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("name: loose");
		expect(verdict.reason).toContain(reaudit("loose"));
	});

	it("a skill name that cannot be a ledger name says to fix the name line first", () => {
		const dir = path.join(repo, ".pi", "skills", "oddname");
		write(path.join(dir, "SKILL.md"), "---\nname: Odd_Name\ndescription: d\n---\nbody\n");
		const verdict = verifySkill(freshState(), dir);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).not.toContain(reaudit("Odd_Name"));
		expect(verdict.reason).toContain("name:");
	});

	it("the /skill: refusal carries the command with the skill's name", async () => {
		const pi = registerGate();
		(pi as unknown as Record<string, unknown>).getCommands = () => [
			{ name: "skill:unaudited", source: "skill", sourceInfo: { path: path.join(unauditedDir, "SKILL.md") } },
		];
		const { ctx, notifications } = makeCtx();
		expect(await sendInput(pi, "/skill:unaudited", ctx)).toEqual({ action: "handled" });
		expect(notifications[0]!.message).toContain(reaudit("unaudited"));
	});

	it("the prompt notice names one command per blocked skill", async () => {
		makeSkill(path.join(repo, ".pi", "skills", "rogue"), "rogue");
		const pi = registerGate();
		const { ctx, notifications } = makeCtx();
		await emitStart(pi, [skillObject("unaudited"), skillObject("rogue")], ctx);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]!.message).toContain(reaudit("unaudited"));
		expect(notifications[0]!.message).toContain(reaudit("rogue"));
	});

	it("the prompt notice never echoes an invalid name inside a command", async () => {
		const dir = path.join(repo, ".pi", "skills", "Odd_Name");
		write(path.join(dir, "SKILL.md"), "---\nname: Odd_Name\ndescription: d\n---\nbody\n");
		const pi = registerGate();
		const { ctx, notifications } = makeCtx();
		await emitStart(pi, [skillObject("unaudited"), skillObject("Odd_Name")], ctx);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]!.message).toContain(reaudit("unaudited"));
		expect(notifications[0]!.message).not.toContain(reaudit("Odd_Name"));
		expect(notifications[0]!.message).toContain("name: line");
	});

	it("the trust-folder write refusal names the re-audit and the install command", async () => {
		const pi = registerGate();
		const { ctx } = makeCtx();
		const blocked = await toolCall(pi, "write", { path: projectLedgerPath(repo), content: "{}" }, ctx);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("/skill-import --reaudit");
		expect(blocked?.reason).toContain("/skill-import <folder>");
	});

	it("a loaded skill file outside every root names the install command for its folder", () => {
		const folder = path.join(base, "elsewhere", "thing");
		const file = path.join(folder, "SKILL.md");
		write(file, SKILL_MD("thing"));
		const verdict = verifyLoadedSkillFile(freshState(), file);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain(`/skill-import ${folder}`);
	});
});
