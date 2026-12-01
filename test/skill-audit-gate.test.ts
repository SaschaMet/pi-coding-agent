import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import skillAuditGateExtension from "../.pi/extensions/skill-audit-gate.ts";
import {
	auditExemption,
	classifyPath,
	createGateCache,
	globalLedgerPath,
	hashSkillFile,
	hashSkillFolder,
	isLedgerPath,
	loadGateState,
	loadLedger,
	projectLedgerPath,
	verifyPath,
	verifySkill,
	verifySkillByName,
	writeLedgerAtomic,
	type GateState,
	type LedgerEntry,
	type VerifyResult,
} from "../.pi/extensions/lib/skill-audit-gate.ts";
import { createFakePi, type FakePi } from "./helpers/fake-pi.ts";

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

function freshState(cache = createGateCache()): GateState {
	return loadGateState(repo, agentDir, home, cache);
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
	auditExemption().active = false;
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
	});

	it("classifyPath: root-level non-skill file is not gated (AC7)", () => {
		const agentsMd = path.join(repo, ".pi", "skill-library", "AGENTS.md");
		write(agentsMd, "# library index\n");
		const cls = classifyPath(repo, agentDir, agentsMd, home);
		expect(cls.kind).toBe("root-level-file");
		const state = freshState();
		expect(verifyPath(state, agentsMd).ok).toBe(true);
		expect(verifyPath(state, path.join(repo, ".pi", "skills")).ok).toBe(true);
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

	it("project roots fall back to the global ledger when the project has no .pi/skill-audit", () => {
		fs.rmSync(path.join(repo, ".pi", "skill-audit"), { recursive: true, force: true });
		writeGlobalLedger([entryFor("project-skills", "audited", auditedDir)]);
		expect(verifyPath(freshState(), path.join(auditedDir, "SKILL.md")).ok).toBe(true);
		fs.rmSync(globalLedgerPath(agentDir));
		const verdict = verifyPath(freshState(), path.join(auditedDir, "SKILL.md"));
		expect(verdict.ok).toBe(false);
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
		const globalBlocked = verifySkillByName(state, "byname");
		expect(globalBlocked.ok).toBe(false);
		expect(verifySkillByName(state, "audited").ok).toBe(true);
		expect(verifySkillByName(state, "does-not-exist-anywhere").ok).toBe(true);
		expect(verifySkillByName(state, "NotAName!").ok).toBe(true);
	});

	it("isLedgerPath: both ledger files are recognized (AC10)", () => {
		const state = freshState();
		expect(isLedgerPath(state, projectLedgerPath(repo))).toBe(true);
		expect(isLedgerPath(state, globalLedgerPath(agentDir))).toBe(true);
		expect(isLedgerPath(state, path.join(repo, ".pi", "skills", "audited", "SKILL.md"))).toBe(false);
	});
});

// --- Step 3: prompt filter ------------------------------------------------------

type Notification = { message: string; level?: string };

function registerGate(): FakePi & Record<string, unknown> {
	const pi = createFakePi();
	skillAuditGateExtension(pi as never);
	return pi;
}

function makeCtx(mode = "tui"): { ctx: Record<string, unknown>; notifications: Notification[] } {
	const notifications: Notification[] = [];
	return {
		ctx: {
			cwd: repo,
			hasUI: true,
			mode,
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
