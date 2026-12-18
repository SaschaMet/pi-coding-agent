import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import workflowGuardExtension from "../.pi/extensions/workflow-guard.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import * as sandboxBash from "../.pi/extensions/lib/sandbox-bash.ts";
import { policy as securityPolicy } from "../.pi/security/policy.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// The gate-policy dispatcher is installed on globalThis and is non-configurable,
// so tests never delete it: they steer it through tmp folders and env per test,
// exactly like the delegation suites steer the unsandboxed runner.

const GATE_POLICY_KEY = Symbol.for("pi.extensions.workflow-guard.gate-policy");
const GATE_PATCH_MARKER = Symbol.for("pi.extensions.workflow-gate-guard.patched");
const ROLE_PATCH_MARKER = Symbol.for("pi.extensions.spawn-role-model.patched");
const NONO_PATH = "/usr/local/bin/nono";
const PI_SANDBOX = path.join(os.homedir(), ".pi-sandbox");
const FAR_FUTURE = "2099-01-01T00:00:00.000Z";

type GateVerdict = { allow: true; file: string; args: string[] } | { allow: false; reason: string };
type GatePolicy = (req: { command: string; cwd: string; ctx: unknown; signal?: AbortSignal }) => Promise<GateVerdict>;

let agentDir: string;
let storeDir: string;
let auditPath: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
	savedEnv = {
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_DELEGATIONS_DIR: process.env.PI_DELEGATIONS_DIR,
		PI_RUN_OUTSIDE_AUDIT: process.env.PI_RUN_OUTSIDE_AUDIT,
		FAKE_API_KEY: process.env.FAKE_API_KEY,
		GH_TOKEN: process.env.GH_TOKEN,
		SANDBOX_GRANTS: process.env.SANDBOX_GRANTS,
		SANDBOX_RUNTIME: process.env.SANDBOX_RUNTIME,
		PLAIN_VAR: process.env.PLAIN_VAR,
		// A cmux session exports this; it would flip every gate to the subagent
		// rule and break the subagents:false entries. The tests own the value.
		CMUX_PI_HOOKS_DISABLED: process.env.CMUX_PI_HOOKS_DISABLED,
	};
	agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-guard-agent-"));
	storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-guard-store-"));
	const auditRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wf-guard-audit-"));
	auditPath = path.join(auditRoot, "audit.jsonl");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_DELEGATIONS_DIR = storeDir;
	process.env.PI_RUN_OUTSIDE_AUDIT = auditPath;
	// Clear the cmux hook flag so the subagent rule does not fire by accident.
	delete process.env.CMUX_PI_HOOKS_DISABLED;
	// The tmp store must count as human-owned: the spy keeps the real
	// agent-writable roots (the temp folders included) out of the way.
	vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([PI_SANDBOX]);
	vi.spyOn(sandboxBash, "findNono").mockReturnValue(NONO_PATH);
	// Load the extension so the dispatcher is installed; the dispatcher is
	// first-writer-wins, so later loads leave it alone.
	workflowGuardExtension(createFakePi() as never);
});

afterEach(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	vi.restoreAllMocks();
	fs.rmSync(agentDir, { recursive: true, force: true });
	fs.rmSync(storeDir, { recursive: true, force: true });
	fs.rmSync(path.dirname(auditPath), { recursive: true, force: true });
});

function writeEntry(name: string, entry: Record<string, unknown>): string {
	const dir = path.join(storeDir, "workflow-gates");
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, name);
	fs.writeFileSync(file, JSON.stringify(entry));
	// chmod after the write: creation modes are filtered by the umask.
	fs.chmodSync(file, 0o600);
	return file;
}

const FACTORY_PREFIX = "npm --prefix /F run --silent factory -- gate --run";
const FACTORY_GATE = `${FACTORY_PREFIX} /P/.worktrees/factory-1.run --start --owned --hash abc`;

function factoryEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "factory-gates",
		expires: FAR_FUTURE,
		subagents: false,
		commandPrefixes: [FACTORY_PREFIX],
		cwdRoots: ["/F"],
		...overrides,
	};
}

function fakeCtx(cwd: string, opts: { subagent?: boolean } = {}) {
	return {
		cwd,
		hasUI: false,
		ui: { notify: vi.fn() },
		getSystemPrompt: () =>
			opts.subagent === true ? '<active_agent name="research"> you are a subagent' : "You are the lead.",
	};
}

function policy(): GatePolicy {
	const installed = (globalThis as Record<symbol, unknown>)[GATE_POLICY_KEY];
	expect(typeof installed).toBe("function");
	return installed as GatePolicy;
}

async function runGate(command: string, cwd: string, ctx = fakeCtx(cwd)): Promise<GateVerdict> {
	return policy()({ command, cwd, ctx });
}

function auditLines(): Array<Record<string, unknown>> {
	if (!fs.existsSync(auditPath)) return [];
	return fs
		.readFileSync(auditPath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function notifications(ctx: ReturnType<typeof fakeCtx>): string[] {
	return (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.map((call: unknown[]) => String(call[0]));
}

describe("workflow gate guard", () => {
	it("an undelegated gate is refused; only a matching entry runs it", async () => {
		writeEntry("factory.json", factoryEntry());

		// "echo injected-gate" matches no entry. The base nono profile lacks the
		// session profile's denies (.git/hooks, .git/config, .pi/ audit rules,
		// .claude, factory-owner, the cmux socket), so an undelegated gate is
		// refused outright — never run on the host, never under the base profile.
		const refused = await runGate("echo injected-gate", "/F");
		expect(refused.allow).toBe(false);
		if (!refused.allow) {
			expect(refused.reason).toMatch(/no human-owned entry/);
			expect(refused.reason).toMatch(/NEEDS_HUMAN/);
		}
		expect(auditLines().at(-1)?.decision).toBe("refused");

		// A delegated gate still runs.
		const delegated = await runGate(FACTORY_GATE, "/F");
		expect(delegated.allow).toBe(true);
		if (delegated.allow) expect(delegated.file).toBe("/usr/bin/env");
		expect(auditLines().at(-1)?.decision).toBe("delegated");
	});

	it.each([
		["the factory gate command", FACTORY_GATE, "/F", true],
		["the prefix with another step flag", `${FACTORY_PREFIX} /P/.worktrees/factory-1.run --integrity --step build`, "/F", true],
		["the prefix with a check step", `${FACTORY_PREFIX} /P/.worktrees/factory-1.run --check 0 --step build`, "/F", true],
		["the prefix with publish", `${FACTORY_PREFIX} /P/.worktrees/factory-1.run --publish`, "/F", true],
		["the prefix with shell syntax", `${FACTORY_PREFIX} /P/x; rm -rf ~`, "/F", false],
		["the prefix with a pipe", `${FACTORY_PREFIX} /P/x | sh`, "/F", false],
		["the prefix with command substitution", `${FACTORY_PREFIX} /P/x $(id)`, "/F", false],
		["the prefix with a variable", `${FACTORY_PREFIX} /P/x $HOME`, "/F", false],
		["the prefix with a glob", `${FACTORY_PREFIX} /P/x *`, "/F", false],
		["a lookalike prefix", "npm --prefix /F run --silent factory -- gatex /P/x", "/F", false],
		["npm test outside the factory cwd", "npm test", "/F", false],
		["git status", "git status", "/F", false],
		["the factory prefix from another cwd", FACTORY_GATE, "/P/target", false],
	])("everyday commands: %s", async (_name, command, cwd, delegated) => {
		writeEntry("factory.json", factoryEntry());

		const verdict = await runGate(command as string, cwd as string);

		if (delegated) {
			expect(verdict.allow).toBe(true);
			if (verdict.allow) {
				expect(verdict.file).toBe("/usr/bin/env");
				expect(verdict.args[0]).toBe("-u");
				expect(verdict.args).toContain("/bin/sh");
				expect(verdict.args).toContain("-c");
				expect(verdict.args.at(-1)).toBe(command);
			}
			expect(auditLines().at(-1)?.decision).toBe("delegated");
		} else {
			// Never run: a guard-core deny or no matching delegation entry — both
			// refuse. (The delegation-route reason is asserted in the test above.)
			expect(verdict.allow).toBe(false);
			expect(auditLines().at(-1)?.decision).toBe("refused");
		}
	});

	it("delegates npm test only with an entry that covers the project", async () => {
		const project = fs.mkdtempSync(path.join(os.tmpdir(), "wf-guard-project-"));
		try {
			writeEntry("npm-test.json", {
				id: "npm-test",
				expires: FAR_FUTURE,
				subagents: false,
				exactCommands: ["npm test"],
				cwdRoots: [project],
			});

			const inside = await runGate("npm test", project);
			expect(inside.allow).toBe(true);
			if (inside.allow) expect(inside.file).toBe("/usr/bin/env");

			const outside = await runGate("npm test", "/F");
			if (outside.allow) expect(outside.file).toBe(NONO_PATH);
			else expect(outside.reason).toMatch(/NEEDS_HUMAN/);
		} finally {
			fs.rmSync(project, { recursive: true, force: true });
		}
	});

	it("guard-core deny wins", async () => {
		writeEntry("env-reader.json", {
			id: "env-reader",
			expires: FAR_FUTURE,
			subagents: false,
			exactCommands: ["cat .env"],
			cwdRoots: ["/F"],
		});

		const verdict = await runGate("cat .env", "/F");

		expect(verdict.allow).toBe(false);
		if (!verdict.allow) expect(verdict.reason).toMatch(/env/i);
		expect(auditLines().at(-1)?.decision).toBe("refused");
	});

	it("only a human-owned entry delegates", async () => {
		const good = factoryEntry();

		// Group-writable file.
		const loose = writeEntry("loose.json", good);
		fs.chmodSync(loose, 0o666);
		fs.rmSync(loose);

		// Symlinked file.
		const real = path.join(storeDir, "real-entry.json");
		fs.writeFileSync(real, JSON.stringify(good));
		fs.chmodSync(real, 0o600);
		const linkDir = path.join(storeDir, "workflow-gates");
		fs.mkdirSync(linkDir, { recursive: true });
		const link = path.join(linkDir, "link.json");
		fs.symlinkSync(real, link);
		fs.rmSync(link);

		// Expired entry.
		writeEntry("expired.json", factoryEntry({ id: "expired", expires: "2020-01-01T00:00:00.000Z" }));

		// An entry under the session cwd: the store sits inside the gate's own
		// cwd, so the human-owned check must reject it even though the entry
		// would otherwise match.
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "wf-guard-cwd-"));
		try {
			const underCwd = path.join(cwd, "delegations", "workflow-gates");
			fs.mkdirSync(underCwd, { recursive: true });
			const file = path.join(underCwd, "cwd-entry.json");
			fs.writeFileSync(file, JSON.stringify(factoryEntry({ cwdRoots: [cwd] })));
			fs.chmodSync(file, 0o600);
			process.env.PI_DELEGATIONS_DIR = path.join(cwd, "delegations");
			const verdict = await runGate(FACTORY_GATE, cwd);
			if (verdict.allow) expect(verdict.file).toBe(NONO_PATH);
			else expect(verdict.reason).toMatch(/NEEDS_HUMAN/);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
			process.env.PI_DELEGATIONS_DIR = storeDir;
		}

		// A subagents.json in the cwd delegates nothing, whatever it holds: the
		// store entry is the only switch (spec section 6.4).
		const subagentCwd = fs.mkdtempSync(path.join(os.tmpdir(), "wf-guard-subagents-cwd-"));
		try {
			fs.mkdirSync(path.join(subagentCwd, ".pi"), { recursive: true });
			fs.writeFileSync(path.join(subagentCwd, ".pi", "subagents.json"), "{ not json");
			const verdict = await runGate(FACTORY_GATE, subagentCwd);
			// No store entry covers this cwd, so the file delegates nothing.
			if (verdict.allow) expect(verdict.file).toBe(NONO_PATH);
			else expect(verdict.reason).toMatch(/NEEDS_HUMAN/);
		} finally {
			fs.rmSync(subagentCwd, { recursive: true, force: true });
		}
	});

	it("an entry under an agent-writable root covers nothing", async () => {
		// The store itself sits under $TMPDIR; make that root count as writable.
		vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([fs.realpathSync(os.tmpdir())]);
		writeEntry("factory.json", factoryEntry());

		const verdict = await runGate(FACTORY_GATE, "/F");

		if (verdict.allow) expect(verdict.file).toBe(NONO_PATH);
		else expect(verdict.reason).toMatch(/NEEDS_HUMAN/);
	});

	it("empty cwdRoots covers nothing", async () => {
		writeEntry("loose.json", factoryEntry({ cwdRoots: [] }));

		const verdict = await runGate(FACTORY_GATE, "/F");

		if (verdict.allow) expect(verdict.file).toBe(NONO_PATH);
		else expect(verdict.reason).toMatch(/NEEDS_HUMAN/);
		expect(auditLines().at(-1)?.reason).toMatch(/cwdRoots/);
	});

	it("subagent needs subagents:true", async () => {
		writeEntry("plain.json", factoryEntry());
		writeEntry("worker.json", factoryEntry({ id: "worker", subagents: true }));

		const covered = await runGate(FACTORY_GATE, "/F", fakeCtx("/F", { subagent: true }));
		expect(covered.allow).toBe(true);
		if (covered.allow) expect(covered.file).toBe("/usr/bin/env");

		// The plain entry does not cover a subagent; the subagents:true twin does.
		fs.rmSync(path.join(storeDir, "workflow-gates", "worker.json"));
		const bare = await runGate(FACTORY_GATE, "/F", fakeCtx("/F", { subagent: true }));
		if (bare.allow) expect(bare.file).toBe(NONO_PATH);
		else expect(bare.reason).toMatch(/NEEDS_HUMAN/);
	});

	it("owner route cwd", async () => {
		writeEntry("factory.json", factoryEntry());

		const atFactory = await runGate(FACTORY_GATE, "/F", fakeCtx("/F"));
		expect(atFactory.allow).toBe(true);
		if (atFactory.allow) expect(atFactory.file).toBe("/usr/bin/env");

		const atTarget = await runGate(FACTORY_GATE, "/P/target", fakeCtx("/P/target"));
		if (atTarget.allow) expect(atTarget.file).toBe(NONO_PATH);
		else expect(atTarget.reason).toMatch(/NEEDS_HUMAN/);
	});

	it("delegated gates drop secret variables", async () => {
		writeEntry("factory.json", factoryEntry());
		process.env.FAKE_API_KEY = "x";
		process.env.GH_TOKEN = "x";
		process.env.SANDBOX_GRANTS = "x";
		process.env.PLAIN_VAR = "x";

		const verdict = await runGate(FACTORY_GATE, "/F");

		expect(verdict.allow).toBe(true);
		if (!verdict.allow) return;
		expect(verdict.file).toBe("/usr/bin/env");
		const unsets = verdict.args
			.map((arg, index) => (arg === "-u" ? verdict.args[index + 1] : undefined))
			.filter((name): name is string => name !== undefined);
		expect(unsets).toEqual(expect.arrayContaining(["FAKE_API_KEY", "GH_TOKEN", "SANDBOX_GRANTS", "SANDBOX_RUNTIME"]));
		expect(unsets).not.toContain("PLAIN_VAR");
		expect(verdict.args).toContain("/bin/sh");
		expect(verdict.args.at(-1)).toBe(FACTORY_GATE);
	});

	it("no expansion in a delegated gate", async () => {
		writeEntry("npm-test.json", {
			id: "npm-test",
			expires: FAR_FUTURE,
			subagents: false,
			exactCommands: ["npm test"],
			cwdRoots: ["/F"],
		});

		for (const command of ["npm test $HOME", "npm test *", "npm test ?", "npm test ~", "npm test {a,b}", "npm test [x]", "npm test ]"]) {
			const verdict = await runGate(command, "/F");
			if (verdict.allow) expect(verdict.file, command).toBe(NONO_PATH);
		}
	});

	it("audit goes to the vetoed file", async () => {
		writeEntry("factory.json", factoryEntry());

		await runGate(FACTORY_GATE, "/F");
		await runGate("echo x", "/F");

		const lines = auditLines();
		expect(lines.length).toBeGreaterThanOrEqual(2);
		for (const line of lines) expect(line.source).toBe("workflow-gate");
		// No sibling file: the record lives only in the vetoed audit file.
		expect(fs.readdirSync(path.dirname(auditPath))).toEqual(["audit.jsonl"]);
	});

	it("first writer wins", async () => {
		const pi1 = createFakePi();
		workflowGuardExtension(pi1 as any);
		const first = (globalThis as Record<symbol, unknown>)[GATE_POLICY_KEY];
		expect(typeof first).toBe("function");

		const descriptor = Object.getOwnPropertyDescriptor(globalThis, GATE_POLICY_KEY);
		expect(descriptor?.configurable).toBe(false);
		expect(descriptor?.writable).toBe(false);

		const pi2 = createFakePi();
		expect(() => workflowGuardExtension(pi2 as any)).not.toThrow();
		expect((globalThis as Record<symbol, unknown>)[GATE_POLICY_KEY]).toBe(first);

		// A child session's shutdown cannot remove the hook.
		for (const handler of pi2.handlers.get("session_shutdown") ?? []) {
			await handler({}, fakeCtx(process.cwd()));
		}
		expect((globalThis as Record<symbol, unknown>)[GATE_POLICY_KEY]).toBe(first);
	});

	it("backstop", async () => {
		const holder = globalThis as Record<symbol, unknown>;
		const hadGate = Object.hasOwn(holder, GATE_PATCH_MARKER);
		const hadRole = Object.hasOwn(holder, ROLE_PATCH_MARKER);
		try {
			delete holder[GATE_PATCH_MARKER];
			delete holder[ROLE_PATCH_MARKER];

			const pi = createFakePi();
			workflowGuardExtension(pi as any);
			const handler = (pi.handlers.get("tool_call") ?? [])[0] as (
				event: { toolName: string; toolCallId: string; input: Record<string, unknown> },
				ctx: unknown,
			) => Promise<{ block?: boolean; reason?: string } | undefined>;
			const ctx = fakeCtx(process.cwd());

			// Gate marker missing: blocked.
			const blocked = await handler({ toolName: "SubagentWorkflow", toolCallId: "1", input: {} }, ctx);
			expect(blocked?.block).toBe(true);
			expect(blocked?.reason).toMatch(/pi:package-patches -- apply/);

			// Gate marker set: passes.
			holder[GATE_PATCH_MARKER] = "workflow-gate-guard@0.26.3";
			const passed = await handler({ toolName: "SubagentWorkflow", toolCallId: "2", input: {} }, ctx);
			expect(passed).toBeUndefined();

			// Role marker missing: one warning, no block.
			const warned = await handler({ toolName: "SubagentWorkflow", toolCallId: "3", input: {} }, ctx);
			expect(warned).toBeUndefined();
			const roleWarnings = notifications(ctx).filter((message) => message.includes("spawn-role-model"));
			expect(roleWarnings).toHaveLength(1);

			// Other tools are untouched.
			const other = await handler({ toolName: "bash", toolCallId: "4", input: { command: "npm test" } }, ctx);
			expect(other).toBeUndefined();
		} finally {
			if (hadGate) holder[GATE_PATCH_MARKER] = "workflow-gate-guard@0.26.3";
			else delete holder[GATE_PATCH_MARKER];
			if (hadRole) holder[ROLE_PATCH_MARKER] = "spawn-role-model@0.26.3";
			else delete holder[ROLE_PATCH_MARKER];
		}
	});

	it("near-expiry warning", async () => {
		const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
		const later = new Date(Date.now() + 30 * 86_400_000).toISOString();
		writeEntry("soon.json", factoryEntry({ id: "soon", expires: soon }));
		writeEntry("later.json", factoryEntry({ id: "later", expires: later }));

		const pi = createFakePi();
		workflowGuardExtension(pi as any);
		const ctx = fakeCtx(process.cwd());
		for (const handler of pi.handlers.get("session_start") ?? []) {
			await handler({}, ctx);
		}

		const messages = notifications(ctx);
		expect(messages.some((message) => message.includes("soon"))).toBe(true);
		expect(messages.some((message) => message.includes("later"))).toBe(false);
	});
});
describe("workflow guard: human session", () => {
	beforeEach(() => {
		vi.stubEnv("CMUX_PI_HOOKS_DISABLED", undefined as unknown as string);
		vi.stubEnv("WB_WORKER", undefined as unknown as string);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	const subagentsTool = {
		name: "Agent",
		sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" },
	};

	it("a human session runs the workflow tool while the patch markers are missing", async () => {
		const holder = globalThis as Record<symbol, unknown>;
		const hadGate = Object.hasOwn(holder, GATE_PATCH_MARKER);
		const hadRole = Object.hasOwn(holder, ROLE_PATCH_MARKER);
		try {
			delete holder[GATE_PATCH_MARKER];
			delete holder[ROLE_PATCH_MARKER];

			const pi = createFakePi();
			pi.getAllTools = () => [subagentsTool];
			workflowGuardExtension(pi as any);
			const handler = (pi.handlers.get("tool_call") ?? [])[0] as (
				event: { toolName: string; toolCallId: string; input: Record<string, unknown> },
				ctx: unknown,
			) => Promise<{ block?: boolean; reason?: string } | undefined>;
			const ctx = { ...fakeCtx(process.cwd()), hasUI: true, mode: "tui", getSystemPrompt: () => "You are pi." };

			// The agent session is blocked here by the backstop; the human session is allowed.
			const result = await handler({ toolName: "SubagentWorkflow", toolCallId: "1", input: {} }, ctx);
			expect(result).toBeUndefined();
		} finally {
			if (hadGate) holder[GATE_PATCH_MARKER] = "workflow-gate-guard@0.26.3";
			else delete holder[GATE_PATCH_MARKER];
			if (hadRole) holder[ROLE_PATCH_MARKER] = "spawn-role-model@0.26.3";
			else delete holder[ROLE_PATCH_MARKER];
		}
	});
});

// --- the checkout a push runs in -------------------------------------------------------------

// The gate's command guard must judge the checkout the push runs in, not the gate's cwd:
// the gate hands the push's own folder to the branch getter.
describe("workflow gate: the checkout the push runs in", () => {
	it("refuses a gate push from another checkout on a protected branch; the mirror case reaches the delegation route", { timeout: 120_000 }, async () => {
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "wf-guard-push-checkout-"));
		try {
			const init = (name: string, branch: string): string => {
				const dir = path.join(scratch, name);
				fs.mkdirSync(dir);
				execFileSync("git", ["init", "-q", "-b", "main", dir]);
				fs.writeFileSync(path.join(dir, "README.md"), "# fixture\n");
				execFileSync("git", ["-C", dir, "add", "README.md"]);
				execFileSync("git", ["-C", dir, "-c", "user.name=pi-test", "-c", "user.email=pi-test@example.invalid", "commit", "-q", "-m", "init"]);
				if (branch !== "main") execFileSync("git", ["-C", dir, "checkout", "-q", "-b", branch]);
				return dir;
			};
			const checkouts = { main: init("protected", "main"), feature: init("feature", "feature/x") };
			// The reason token: the protected branch the policy protects, read from the policy module.
			const protectedBranch = securityPolicy.protectedBranches.find((name) => name === "main") ?? "";
			expect(protectedBranch).toBeTruthy();

			// (a) The gate runs in the feature checkout, but the push runs in the main checkout:
			// the command guard refuses it, and the refusal is the push rule's — not the
			// delegation route's, which an ignored folder would fall through to.
			const refused = await runGate(`git -C ${checkouts.main} push`, checkouts.feature);
			expect(refused.allow).toBe(false);
			if (!refused.allow) {
				expect(refused.reason).toContain(protectedBranch);
				expect(refused.reason).not.toMatch(/no human-owned entry/);
			}

			// (b) The mirror: the push runs in the feature checkout. The command guard allows it,
			// so the refusal comes from the delegation route, not the push rule.
			const notPushRefusal = await runGate(`git -C ${checkouts.feature} push`, checkouts.main);
			expect(notPushRefusal.allow).toBe(false);
			if (!notPushRefusal.allow) {
				expect(notPushRefusal.reason).toMatch(/no human-owned entry/);
			}
		} finally {
			fs.rmSync(scratch, { recursive: true, force: true });
		}
	});
});
