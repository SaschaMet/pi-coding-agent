import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import runOutsideSandboxExtension from "../.pi/extensions/run-outside-sandbox.ts";
import { createdSurfaces } from "../.pi/extensions/cmux-orchestrate.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import * as saoLib from "../.pi/extensions/lib/sandbox-bash.ts";
import {
	APPROVAL_TTL_MS,
	MAX_STORED_APPROVALS,
	approvalsDir,
	grantApproval,
	parseWorker,
	takeApproval,
} from "../.pi/extensions/lib/outside-approvals.ts";
import { isWithinRoot } from "../.pi/extensions/lib/extension-helpers.ts";
import { AGENT_SPAWNED_ENV, SUBAGENT_TAG } from "../.pi/extensions/lib/subagent-tag.ts";
import { resetUnguardedState } from "../.pi/extensions/lib/unguarded.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");

interface OutsideApproval {
	id: string;
	command: string;
	cwd: string;
	worker: string;
	expires: number;
	approver: string;
	reason: string;
}

interface GrantInput {
	command: string;
	cwd: string;
	worker: string;
	approver: string;
	reason: string;
	now: number;
}

interface TakeRequest {
	command: string;
	realCwd: string;
	sessionCwd: string;
	worker: string;
	now: number;
}

// A grant that succeeded: the refusal shape carries "refused", nothing else.
function expectGranted(result: OutsideApproval | { refused: string }): OutsideApproval {
	expect(result, "the grant must succeed").not.toHaveProperty("refused");
	return result as OutsideApproval;
}

const NOW = 1_700_000_000_000;

describe("outside approvals store", () => {
	let base: string;
	let store: string;
	let runFolder: string;

	beforeEach(() => {
		resetUnguardedState();
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "approvals-store-")));
		store = path.join(base, "store");
		runFolder = path.join(base, "run");
		fs.mkdirSync(store, { mode: 0o700 });
		fs.mkdirSync(runFolder, { mode: 0o700 });
		// The fixture store sits under a temp root; the owned-file gauntlet's
		// writable-roots check must not reject the fixture folder itself.
		vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([]);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetUnguardedState();
		fs.rmSync(base, { recursive: true, force: true });
	});

	const grantInput = (overrides: Partial<GrantInput> = {}): GrantInput => ({
		command: "printf ok",
		cwd: runFolder,
		worker: "pid:42",
		approver: "session-1",
		reason: "a test grant",
		now: NOW,
		...overrides,
	});

	const takeRequest = (overrides: Partial<TakeRequest> = {}): TakeRequest => ({
		command: "printf ok",
		realCwd: runFolder,
		sessionCwd: runFolder,
		worker: "pid:42",
		now: NOW,
		...overrides,
	});

	it("grant then take returns the approval once, and a second take finds nothing", () => {
		const granted = expectGranted(grantApproval(grantInput(), store));
		expect(granted.id).toMatch(/\S/);
		expect(granted.command).toBe("printf ok");
		expect(granted.cwd).toBe(runFolder);
		expect(granted.worker).toBe("pid:42");
		expect(granted.approver).toBe("session-1");
		expect(granted.reason).toBe("a test grant");
		expect(granted.expires).toBe(NOW + APPROVAL_TTL_MS);
		// One file per approval, named by its id.
		expect(fs.readdirSync(store).filter((name) => name.endsWith(".json"))).toEqual([`${granted.id}.json`]);
		const taken = takeApproval(takeRequest(), store);
		expect(taken?.id).toBe(granted.id);
		// Single use: the file is gone, so a second take finds nothing.
		expect(takeApproval(takeRequest(), store)).toBeUndefined();
		expect(fs.existsSync(path.join(store, `${granted.id}.json`))).toBe(false);
	});

	it("a take matches only the exact command, folder and worker", () => {
		const granted = expectGranted(grantApproval(grantInput(), store));
		const elsewhere = path.join(base, "elsewhere");
		fs.mkdirSync(elsewhere, { mode: 0o700 });
		expect(takeApproval(takeRequest({ command: "printf other" }), store)).toBeUndefined();
		expect(takeApproval(takeRequest({ realCwd: elsewhere }), store)).toBeUndefined();
		expect(takeApproval(takeRequest({ worker: "pid:43" }), store)).toBeUndefined();
		expect(takeApproval(takeRequest({ worker: "surface:42" }), store)).toBeUndefined();
		// The misses consumed nothing: the matching approval is still takeable.
		expect(takeApproval(takeRequest(), store)?.id).toBe(granted.id);
	});

	it("an expired approval does not match", () => {
		const granted = expectGranted(grantApproval(grantInput(), store));
		expect(takeApproval(takeRequest({ now: granted.expires }), store)).toBeUndefined();
		expect(takeApproval(takeRequest({ now: granted.expires + 1 }), store)).toBeUndefined();
	});

	it("two takes for one approval: exactly one returns it", async () => {
		expectGranted(grantApproval(grantInput(), store));
		const results = await Promise.all([
			Promise.resolve(takeApproval(takeRequest(), store)),
			Promise.resolve(takeApproval(takeRequest(), store)),
		]);
		expect(results.filter((result) => result !== undefined)).toHaveLength(1);
	});

	it("a take whose file vanished before its unlink reports already taken", () => {
		const granted = expectGranted(grantApproval(grantInput(), store));
		const file = path.join(store, `${granted.id}.json`);
		const realUnlink = fs.unlinkSync.bind(fs);
		// The other session wins the race: it removes the file just before this
		// take's own unlink runs, so the unlink fails with ENOENT.
		const spy = vi.spyOn(fs, "unlinkSync").mockImplementation(((target: fs.PathLike) => {
			if (String(target) === file) realUnlink(file);
			return realUnlink(target as fs.PathLike);
		}) as typeof fs.unlinkSync);
		let result: OutsideApproval | undefined;
		try {
			result = takeApproval(takeRequest(), store);
		} finally {
			spy.mockRestore();
		}
		expect(result).toBeUndefined();
	});

	it("the cap refuses one more grant and sweeps expired approvals first", () => {
		const max = MAX_STORED_APPROVALS;
		const ttl = APPROVAL_TTL_MS;
		expect(max).toBeGreaterThan(0);
		expect(ttl).toBeGreaterThan(0);
		// Five approvals already expired by NOW.
		for (let i = 0; i < 5; i++) {
			expectGranted(grantApproval(grantInput({ command: `expired-${i}`, now: NOW - 2 * ttl }), store));
		}
		// Fill to the cap: the first live grant sweeps the five expired ones.
		for (let i = 0; i < max; i++) {
			expectGranted(grantApproval(grantInput({ command: `live-${i}` }), store));
		}
		const extra = grantApproval(grantInput({ command: "one-more" }), store);
		expect(extra).toHaveProperty("refused");
		expect(typeof (extra as { refused: string }).refused).toBe("string");
		// The five expired files are gone; the store holds exactly the live ones.
		expect(fs.readdirSync(store).filter((name) => name.endsWith(".json"))).toHaveLength(max);
	});

	it("ignores a malformed file and a world-writable file, never matching them", () => {
		fs.writeFileSync(path.join(store, "broken.json"), "{ not json\n", { mode: 0o600 });
		const loose = path.join(store, "loose.json");
		fs.writeFileSync(
			loose,
			`${JSON.stringify({
				id: "loose",
				command: "printf ok",
				cwd: runFolder,
				worker: "pid:42",
				expires: NOW + 3_600_000,
				approver: "session-1",
				reason: "a test grant",
			})}\n`,
			{ mode: 0o600 },
		);
		// chmod after the write: creation modes are filtered by the umask.
		fs.chmodSync(loose, 0o666);
		expect(takeApproval(takeRequest(), store)).toBeUndefined();
		// The ignored files stay: the store never consumes what it does not trust.
		expect(fs.existsSync(loose)).toBe(true);
	});

	it("approvalsDir follows the env override and falls back under the agent dir", () => {
		const savedOverride = process.env.PI_OUTSIDE_APPROVALS_DIR;
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_OUTSIDE_APPROVALS_DIR = "  /tmp/approvals-override  ";
			expect(approvalsDir()).toBe("/tmp/approvals-override");
			delete process.env.PI_OUTSIDE_APPROVALS_DIR;
			const agentDir = path.join(base, "agent");
			process.env.PI_CODING_AGENT_DIR = agentDir;
			expect(approvalsDir()).toBe(path.join(agentDir, "outside-approvals"));
		} finally {
			if (savedOverride === undefined) delete process.env.PI_OUTSIDE_APPROVALS_DIR;
			else process.env.PI_OUTSIDE_APPROVALS_DIR = savedOverride;
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	});

	it("parseWorker accepts surface:<digits> and pid:<digits> and nothing else", () => {
		expect(parseWorker("surface:12")).toEqual({ kind: "surface", id: 12 });
		expect(parseWorker("pid:345")).toEqual({ kind: "pid", id: 345 });
		for (const value of ["surface:x", "pid:", "foo", "surface:1 ; rm", "", "pid:1 ", " surface:1", "pid:-1"]) {
			expect(parseWorker(value), value).toBeUndefined();
		}
	});

	// The owned-file gauntlet judges the session cwd — the folder the agent can
	// write — not the command's folder: the store's location decides whether it
	// is forgeable, and the command folder is irrelevant to that.
	it("the gauntlet judges the session cwd, not the command folder", () => {
		// The store sits under the command folder but outside the session cwd:
		// the approval still matches.
		const sessionCwd = path.join(base, "session");
		fs.mkdirSync(sessionCwd, { mode: 0o700 });
		const granted = expectGranted(grantApproval(grantInput({ cwd: base }), store));
		const taken = takeApproval({ command: "printf ok", realCwd: base, sessionCwd, worker: "pid:42", now: NOW }, store);
		expect(taken?.id).toBe(granted.id);
	});

	it("a store under the session cwd never matches, whatever the command folder", () => {
		const underSession = path.join(runFolder, "store");
		fs.mkdirSync(underSession, { mode: 0o700 });
		const elsewhere = path.join(base, "elsewhere");
		fs.mkdirSync(elsewhere, { mode: 0o700 });
		expectGranted(grantApproval(grantInput({ cwd: elsewhere }), underSession));
		expect(takeApproval({ command: "printf ok", realCwd: elsewhere, sessionCwd: runFolder, worker: "pid:42", now: NOW }, underSession)).toBeUndefined();
	});
});

describe("approve_outside tool", () => {
	let base: string;
	let approvals: string;
	let workDir: string;
	let auditPath: string;
	const savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		resetUnguardedState();
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "approve-outside-")));
		approvals = path.join(base, "approvals");
		fs.mkdirSync(approvals, { mode: 0o700 });
		workDir = path.join(base, "work");
		fs.mkdirSync(workDir, { mode: 0o700 });
		auditPath = path.join(base, "audit.jsonl");
		for (const name of [
			"PI_OUTSIDE_APPROVALS_DIR",
			"PI_RUN_OUTSIDE_AUDIT",
			"PI_DELEGATIONS_DIR",
			"PI_AGENT_POLICY",
			"CMUX_PI_HOOKS_DISABLED",
			"PI_AGENT_SPAWNED",
			"WB_WORKER",
			"CMUX_PI_LEAD",
		]) {
			savedEnv[name] = process.env[name];
		}
		// The fake session decides the proof, not the test runner's own markers.
		delete process.env.CMUX_PI_HOOKS_DISABLED;
		delete process.env.PI_AGENT_SPAWNED;
		delete process.env.WB_WORKER;
		delete process.env.CMUX_PI_LEAD;
		process.env.PI_OUTSIDE_APPROVALS_DIR = approvals;
		process.env.PI_RUN_OUTSIDE_AUDIT = auditPath;
		process.env.PI_DELEGATIONS_DIR = path.join(base, "delegations");
		process.env.PI_AGENT_POLICY = path.join(base, "policy.json");
	});

	afterEach(() => {
		resetUnguardedState();
		for (const [name, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		fs.rmSync(base, { recursive: true, force: true });
	});

	// A session that passes every human proof: the pi-subagents Agent tool, TUI,
	// a readable untagged prompt, no worker env.
	const agentTool = { name: "Agent", sourceInfo: { source: "node_modules/@tintinweb/pi-subagents/dist/agent" } };

	function setup(options: { hasUI?: boolean; prompt?: () => string; human?: boolean } = {}) {
		const pi = createFakePi();
		runOutsideSandboxExtension(asExtensionAPI(pi));
		const ui: any = createFakeUi();
		const ctx: any = {
			cwd: workDir,
			hasUI: options.hasUI ?? false,
			ui,
			sessionManager: {},
			getSystemPrompt: options.prompt ?? (() => "You are the lead session prompt."),
		};
		if (options.human) {
			ctx.mode = "tui";
			(pi as any).getAllTools = () => [agentTool];
		}
		const approve = (params: Record<string, unknown>) =>
			(pi.tools.get("approve_outside") as any).execute("call-1", params, undefined, undefined, ctx);
		return { pi, ui, ctx, approve };
	}

	const readAudit = (): any[] =>
		fs.existsSync(auditPath)
			? fs.readFileSync(auditPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
			: [];

	const storedApprovals = (): string[] => fs.readdirSync(approvals).filter((name) => name.endsWith(".json"));

	it("registers approve_outside", () => {
		const pi = createFakePi();
		runOutsideSandboxExtension(asExtensionAPI(pi));
		expect(pi.tools.has("approve_outside"), "approve_outside must be registered").toBe(true);
	});

	it("refuses a subagent session and stores nothing", async () => {
		const s = setup({ hasUI: true, prompt: () => `child ${SUBAGENT_TAG} subagent mode.` });
		await expect(s.approve({ command: "printf ok", worker: `pid:${process.pid}`, reason: "a test grant" })).rejects.toThrow();
		expect(storedApprovals()).toHaveLength(0);
	});

	it("refuses a cmux worker session and stores nothing", async () => {
		process.env.CMUX_PI_HOOKS_DISABLED = "1";
		const s = setup({ hasUI: true });
		await expect(s.approve({ command: "printf ok", worker: `pid:${process.pid}`, reason: "a test grant" })).rejects.toThrow();
		expect(storedApprovals()).toHaveLength(0);
	});

	it("refuses a marker session and stores nothing", async () => {
		process.env[AGENT_SPAWNED_ENV] = "1";
		const s = setup({ hasUI: true });
		await expect(s.approve({ command: "printf ok", worker: `pid:${process.pid}`, reason: "a test grant" })).rejects.toThrow();
		expect(storedApprovals()).toHaveLength(0);
	});

	it("refuses a session without a UI and stores nothing", async () => {
		const s = setup({ hasUI: false });
		await expect(s.approve({ command: "printf ok", worker: `pid:${process.pid}`, reason: "a test grant" })).rejects.toThrow();
		expect(storedApprovals()).toHaveLength(0);
	});

	it("a human session grants the approval", async () => {
		const s = setup({ hasUI: true, human: true });
		const result = await s.approve({ command: "printf ok", cwd: workDir, worker: `pid:${process.pid}`, reason: "a test grant" });
		expect(result).toBeDefined();
		expect(storedApprovals()).toHaveLength(1);
	});

	it("refuses a command that names a human-owned store and stores nothing", async () => {
		const s = setup({ hasUI: true, human: true });
		await expect(
			s.approve({ command: "cat ~/.config/pi/agent-policy.json", worker: `pid:${process.pid}`, reason: "a test grant" }),
		).rejects.toThrow();
		expect(storedApprovals()).toHaveLength(0);
	});

	it("refuses an unsandboxed agent launch and stores nothing", async () => {
		const s = setup({ hasUI: true, human: true });
		await expect(s.approve({ command: "pi --no-sandbox", worker: `pid:${process.pid}`, reason: "a test grant" })).rejects.toThrow();
		expect(storedApprovals()).toHaveLength(0);
	});

	it("refuses a surface this session does not own", async () => {
		const s = setup({ hasUI: true, human: true });
		await expect(s.approve({ command: "printf ok", worker: "surface:99", reason: "a test grant" })).rejects.toThrow();
		expect(storedApprovals()).toHaveLength(0);
	});

	it("grants a surface this session owns", async () => {
		createdSurfaces().add("surface:99");
		try {
			const s = setup({ hasUI: true, human: true });
			await s.approve({ command: "printf ok", worker: "surface:99", reason: "a test grant" });
			expect(storedApprovals()).toHaveLength(1);
		} finally {
			createdSurfaces().delete("surface:99");
		}
	});

	it("grants a pid worker that is this session's own process", async () => {
		const s = setup({ hasUI: true, human: true });
		await s.approve({ command: "printf ok", worker: `pid:${process.pid}`, reason: "a test grant" });
		expect(storedApprovals()).toHaveLength(1);
	});

	it("refuses a pid worker that is another process", async () => {
		const s = setup({ hasUI: true, human: true });
		await expect(s.approve({ command: "printf ok", worker: `pid:${process.pid + 1}`, reason: "a test grant" })).rejects.toThrow();
		expect(storedApprovals()).toHaveLength(0);
	});

	it("writes one audit line for the grant with the approval's fields", async () => {
		const s = setup({ hasUI: true, human: true });
		await s.approve({ command: "printf ok", cwd: workDir, worker: `pid:${process.pid}`, reason: "a test grant" });
		const lines = readAudit().filter((line) => line.phase === "grant");
		expect(lines).toHaveLength(1);
		const line = lines[0];
		expect(line.approvalId).toMatch(/\S/);
		expect(line.approver).toMatch(/\S/);
		expect(line.worker).toBe(`pid:${process.pid}`);
		expect(line.command).toBe("printf ok");
		expect(line.cwd).toBe(fs.realpathSync(workDir));
		expect(line.reason).toBe("a test grant");
		// The audit names the stored approval.
		expect(storedApprovals()).toEqual([`${line.approvalId}.json`]);
	});

	it("refuses the grant when the audit line cannot be written and removes only the file it stored", async () => {
		// Seed one valid grant first: the failed grant must remove exactly the file it
		// stored, so the seeded approval survives and no file for the refused one remains.
		const s = setup({ hasUI: true, human: true });
		await s.approve({ command: "printf ok", cwd: workDir, worker: `pid:${process.pid}`, reason: "a seeded grant" });
		const seeded = readAudit().filter((line) => line.phase === "grant");
		expect(seeded).toHaveLength(1);
		// The audit path points into a file-as-directory: the append fails. Every
		// approval is logged, so the stored approval must be removed and the
		// grant refused.
		const plain = path.join(base, "plain");
		fs.writeFileSync(plain, "not a directory\n", { mode: 0o600 });
		process.env.PI_RUN_OUTSIDE_AUDIT = path.join(plain, "audit.jsonl");
		await expect(s.approve({ command: "printf ok", cwd: workDir, worker: `pid:${process.pid}`, reason: "a test grant" })).rejects.toThrow(
			/NEEDS_HUMAN/,
		);
		expect(storedApprovals()).toEqual([`${seeded[0].approvalId}.json`]);
	});
});

// The bash session profile the sandbox builds must never grant a writable root
// over the approvals store: the store is protected config, and a writable root
// there would let sandboxed bash rewrite the grants. Deterministic, not gated.
describe("bash session profile vs the approvals store", () => {
	it("grants no writable root that contains the approvals folder", () => {
		const savedOverride = process.env.PI_OUTSIDE_APPROVALS_DIR;
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_OUTSIDE_APPROVALS_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		try {
			const base = JSON.parse(fs.readFileSync(path.join(repoRoot, ".pi", "nono", "pi-bash.json"), "utf8")) as Record<string, unknown>;
			const vars = { cwd: repoRoot, home: os.homedir(), tmpdir: os.tmpdir() };
			const profile = saoLib.buildSessionProfile(base, {
				access: "readwrite",
				platform: process.platform,
				cmuxDeny: [],
				factoryOwnerDeny: [],
				extraAllow: [],
				gitRules: [],
			} as never);
			const roots = saoLib.profileWritableRoots(profile, vars, "readwrite");
			const store = approvalsDir();
			expect(store, "the store must resolve under the agent dir").toContain("outside-approvals");
			for (const root of roots) {
				expect(isWithinRoot(store, root), `the store ${store} must not sit under writable root ${root}`).toBe(false);
			}
		} finally {
			if (savedOverride === undefined) delete process.env.PI_OUTSIDE_APPROVALS_DIR;
			else process.env.PI_OUTSIDE_APPROVALS_DIR = savedOverride;
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
	});
});

// Kernel-level block gate: real `nono -s run` cannot start inside the Pi sandbox (it must
// write ~/.local/state/nono), so the block runs only when a preflight run exits 0 — the
// same gate nono-profile.test.ts uses. The suite gate (PI_TEST_SANDBOX_GATE) drops the
// sandbox tests from a full run; this file is not in the config's sandbox globs, so it
// skips itself when the gate is active.
function nonoRunPreflight(): boolean {
	let dir: string | undefined;
	try {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "approvals-preflight-")));
		const minimal = path.join(dir, "minimal.json");
		fs.writeFileSync(minimal, JSON.stringify({ extends: "default", workdir: { access: "readwrite" } }));
		const r = spawnSync("/bin/bash", ["-c", saoLib.wrapCommand("echo preflight-ok", minimal, "nono")], {
			encoding: "utf8",
			cwd: dir,
			timeout: 20_000,
		});
		return r.status === 0 && String(r.stdout ?? "").trim() === "preflight-ok";
	} catch {
		return false;
	} finally {
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	}
}
const nonoRunWorks = process.env.PI_TEST_SANDBOX_GATE === "1" ? false : nonoRunPreflight();

describe.skipIf(process.env.PI_TEST_SANDBOX_GATE === "1" || !nonoRunWorks)("approvals store under the kernel sandbox", () => {
	// The profile allows $TMPDIR read-write, so a fake home under temp would be writable:
	// the store must sit at the real agent-dir layout, where the profile grants nothing.
	it("sandboxed bash cannot create or delete a file in the approvals folder", () => {
		const store = path.join(os.homedir(), ".pi", "agent", "outside-approvals");
		const existed = fs.existsSync(store);
		if (!existed) fs.mkdirSync(store, { recursive: true, mode: 0o700 });
		const probe = path.join(store, `nono-probe-${Math.random().toString(36).slice(2, 10)}.json`);
		try {
			const wrapped = saoLib.wrapCommand(
				`touch ${probe} && rm ${probe}`,
				path.join(repoRoot, ".pi", "nono", "pi-bash.json"),
				"nono",
			);
			const result = spawnSync("/bin/bash", ["-c", wrapped], { encoding: "utf8", timeout: 60_000 });
			expect(result.status, `sandboxed bash must not write the store: ${result.stderr ?? result.stdout}`).not.toBe(0);
			expect(fs.existsSync(probe)).toBe(false);
		} finally {
			fs.rmSync(probe, { force: true });
			if (!existed) {
				try {
					fs.rmdirSync(store);
				} catch {
					// The folder holds something else now; leave it for the human.
				}
			}
		}
	}, 70_000);
});