import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import securityGuardExtension from "../.pi/extensions/security-guard.ts";
import { isScanBlocked, scanText } from "../.pi/security/guard-core.ts";
import { policy } from "../.pi/security/policy.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";
import { fakeSecrets, promptCases, toolCases, type ToolCase } from "./fixtures/security/cases.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(REPO_ROOT, ".pi/security/guard-cli.ts");

const CLAUDE_TOOL_NAMES: Record<string, string> = {
	read: "Read",
	write: "Write",
	edit: "Edit",
	grep: "Grep",
	find: "Glob",
	ls: "LS",
	bash: "Bash",
	powershell: "PowerShell",
};

function toClaudeInput(testCase: ToolCase): Record<string, unknown> {
	if (!["read", "write", "edit"].includes(testCase.tool) || !("path" in testCase.input)) return testCase.input;
	const { path: filePath, ...rest } = testCase.input;
	return { ...rest, file_path: filePath };
}

// A pi session started before this change still exports PI_SECURITY_GUARD=1, but the hook must
// judge a bridged call itself whenever no per-call record exists, so the marker never reaches a
// hook child.
function hookEnv(): NodeJS.ProcessEnv {
	const { PI_SECURITY_GUARD: _superseded, ...env } = process.env;
	return env;
}

function runCli(payload: unknown, cli = CLI) {
	return spawnSync(process.execPath, [cli], {
		input: JSON.stringify(payload),
		env: hookEnv(),
		encoding: "utf8",
		timeout: 20_000,
	});
}

interface CliResult {
	status: number | null;
	stderr: string;
}

// Same spawn as runCli, but async, so several hook CLIs can run at once. Never rejects: a spawn
// error resolves with status null, which every case reads as a failure ("exit null").
function runCliAsync(payload: unknown): Promise<CliResult> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [CLI], { env: hookEnv(), timeout: 20_000 });
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.stdout.resume();
		child.stdin.on("error", () => undefined);
		child.stdin.end(JSON.stringify(payload));
		child.on("error", (error) => resolve({ status: null, stderr: `${stderr}${error.message}` }));
		child.on("close", (status) => resolve({ status, stderr }));
	});
}

// The table cases spawn ~870 hook CLIs. One at a time that took a minute; a pool of 8 runs them
// at once. Each case still gets its own CLI run and asserts on it; only the waiting overlaps.
const CLI_POOL_SIZE = 8;
// A case waits for its queued run, and a filtered (-t) late case waits behind most of the queue:
// the waits get a minute, not vitest's 5 s, so a loaded machine cannot fail a correct case.
const QUEUE_WAIT_MS = 60_000;

function createPool(size: number) {
	let active = 0;
	const queue: Array<() => void> = [];
	const next = (): void => {
		if (active >= size) return;
		const start = queue.shift();
		if (!start) return;
		active++;
		start();
	};
	return <T>(task: () => Promise<T>): Promise<T> =>
		new Promise<T>((resolve) => {
			queue.push(() => {
				// A task that rejects still frees its slot and settles its case (as a failure).
				void task()
					.then(resolve, (error: unknown) => resolve({ status: null, stderr: String(error) } as T))
					.finally(() => {
						active--;
						next();
					});
			});
			next();
		});
}

// Per-call guard records: pi's guard writes one record per bridged call it judged, and the
// Claude Code hook consumes that record instead of re-denying the same call.
function recordDir(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	if (!agentDir) throw new Error("PI_CODING_AGENT_DIR is not set (the vitest setup isolates it per file).");
	return path.join(agentDir, "state", "guard-judged");
}

function recordPath(id: string): string {
	return path.join(recordDir(), id);
}

function writeRecord(id: string, tool: string): void {
	fs.mkdirSync(recordDir(), { recursive: true });
	fs.writeFileSync(recordPath(id), JSON.stringify({ tool }), "utf8");
}

function readRecord(id: string): unknown {
	return JSON.parse(fs.readFileSync(recordPath(id), "utf8"));
}

// "Nothing was written anywhere" needs every file under <agentDir>/state, not only the record dir.
function listStateFiles(): string[] {
	const files: string[] = [];
	const walk = (dir: string): void => {
		if (!fs.existsSync(dir)) return;
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else files.push(full);
		}
	};
	walk(path.dirname(recordDir()));
	return files;
}

let repos: Record<"main" | "feature", string>;
let scratch: string;
const adapterRuns = new Map<ToolCase, Promise<CliResult>>();
const promptRuns = new Map<(typeof promptCases)[number], Promise<CliResult>>();
const bridgedRuns = new Map<ToolCase, Promise<CliResult>>();

function queuedRun<K>(runs: Map<K, Promise<CliResult>>, testCase: K): Promise<CliResult> {
	const run = runs.get(testCase);
	if (!run) throw new Error("no hook CLI run was queued for this case");
	return run;
}

beforeAll(() => {
	scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pi-security-parity-"));
	const init = (name: string, branch: string): string => {
		const dir = path.join(scratch, name);
		fs.mkdirSync(dir);
		execFileSync("git", ["init", "-q", "-b", branch, dir]);
		return dir;
	};
	repos = { main: init("main", "main"), feature: init("feature", "feature/x") };

	// Queued in the order the cases run, so each case usually finds its result ready. The table
	// payloads carry no tool_use_id, so these runs never read or consume a guard record, and the
	// scratch repos are only read (git symbolic-ref): the runs share no mutable state.
	const pool = createPool(CLI_POOL_SIZE);
	for (const testCase of toolCases) {
		adapterRuns.set(
			testCase,
			pool(() =>
				runCliAsync({
					hook_event_name: "PreToolUse",
					tool_name: CLAUDE_TOOL_NAMES[testCase.tool] ?? testCase.tool,
					tool_input: toClaudeInput(testCase),
					cwd: repos[testCase.branch ?? "feature"],
				}),
			),
		);
	}
	for (const testCase of promptCases) {
		promptRuns.set(
			testCase,
			pool(() => runCliAsync({ hook_event_name: "UserPromptSubmit", prompt: testCase.text, cwd: repos.feature })),
		);
	}
	for (const testCase of toolCases) {
		bridgedRuns.set(
			testCase,
			pool(() =>
				runCliAsync({
					hook_event_name: "PreToolUse",
					tool_name: `mcp__custom-tools__${testCase.tool}`,
					tool_input: testCase.input,
					cwd: repos[testCase.branch ?? "feature"],
				}),
			),
		);
	}
});

afterAll(async () => {
	// A filtered run (-t) skips cases whose CLI runs are still queued; let them end before the repos go.
	await Promise.all([...adapterRuns.values(), ...promptRuns.values(), ...bridgedRuns.values()]);
	fs.rmSync(scratch, { recursive: true, force: true });
}, QUEUE_WAIT_MS);

describe("PI and Claude adapters agree", () => {
	it.each(toolCases.map((c) => [c.name, c] as const))("%s", async (_name, testCase) => {
		const cwd = repos[testCase.branch ?? "feature"];
		const pi = createFakePi();
		securityGuardExtension(asExtensionAPI(pi));
		const [handler] = pi.handlers.get("tool_call") ?? [];
		const piResult = await handler({ toolName: testCase.tool, input: testCase.input }, { hasUI: false, cwd });
		const piDecision = piResult?.block ? "deny" : "allow";

		const cli = await queuedRun(adapterRuns, testCase);
		const cliDecision = cli.status === 2 ? "deny" : cli.status === 0 ? "allow" : `exit ${cli.status}`;

		expect(piDecision).toBe(testCase.expect);
		expect(cliDecision).toBe(testCase.expect);
		if (cliDecision === "deny") expect(cli.stderr.trim()).toBeTruthy();
	}, QUEUE_WAIT_MS);

	it.each(promptCases.map((c) => [c.name, c] as const))("prompt: %s", async (_name, testCase) => {
		const cli = await queuedRun(promptRuns, testCase);
		expect(cli.status).toBe(testCase.expect === "block" ? 2 : 0);
		if (testCase.pattern) expect(cli.stderr).toContain(testCase.pattern);
		for (const secret of Object.values(fakeSecrets)) expect(cli.stderr).not.toContain(secret);
	}, QUEUE_WAIT_MS);
});

// claude-bridge serves Pi's tools to Claude Code as mcp__custom-tools__<tool>, with Pi's own input keys.
describe("Claude hook CLI checks bridged tool names like the tools they serve", () => {
	it.each(toolCases.map((c) => [c.name, c] as const))("%s", async (_name, testCase) => {
		const cli = await queuedRun(bridgedRuns, testCase);
		const cliDecision = cli.status === 2 ? "deny" : cli.status === 0 ? "allow" : `exit ${cli.status}`;
		expect(cliDecision).toBe(testCase.expect);
		if (cliDecision === "deny") expect(cli.stderr.trim()).toBeTruthy();
	}, QUEUE_WAIT_MS);
});

describe("Claude hook CLI defers pi's tools to pi's guard", () => {
	// A record left by one case would satisfy another, so every case starts from a clean record dir.
	afterEach(() => {
		fs.rmSync(recordDir(), { recursive: true, force: true });
	});

	const hookPayload = (toolName: string, toolUseId: string) => ({
		hook_event_name: "PreToolUse",
		tool_name: toolName,
		tool_input: { command: "git config core.hooksPath /tmp/x" },
		cwd: repos.feature,
		tool_use_id: toolUseId,
	});

	it("allows a bridged call whose record names the tool and consumes the record", { timeout: 120_000 }, () => {
		writeRecord("toolu_test_1", "bash");
		const cli = runCli(hookPayload("mcp__custom-tools__bash", "toolu_test_1"));
		expect(cli.status).toBe(0);
		// The record is single-use: one judged call earns exactly one skip.
		expect(fs.existsSync(recordPath("toolu_test_1"))).toBe(false);
	});

	it("checks a bridged call itself when no record appears", { timeout: 120_000 }, () => {
		const cli = runCli(hookPayload("mcp__custom-tools__bash", "toolu_test_2"));
		expect(cli.status).toBe(2);
		expect(cli.stderr.trim()).toBeTruthy();
	});

	it("checks a bridged call when the record names a different tool", { timeout: 120_000 }, () => {
		writeRecord("toolu_test_3", "read");
		const cli = runCli(hookPayload("mcp__custom-tools__bash", "toolu_test_3"));
		expect(cli.status).toBe(2);
	});

	it("checks a tool that is not served through the bridge", { timeout: 120_000 }, () => {
		writeRecord("toolu_test_4", "bash");
		const cli = runCli(hookPayload("Bash", "toolu_test_4"));
		expect(cli.status).toBe(2);
	});

	it("checks a bridged name from a server other than the bridge", { timeout: 120_000 }, () => {
		writeRecord("toolu_test_5", "bash");
		const cli = runCli(hookPayload("mcp__other__bash", "toolu_test_5"));
		expect(cli.status).toBe(2);
	});

	it("checks a same-length near-miss of the bridge prefix", { timeout: 120_000 }, () => {
		// A shorter non-bridge name is rejected by the record's tool comparison anyway
		// (slicing the prefix off a shorter name cannot yield the recorded tool), so
		// this name is the prefix's own length: only the exact prefix match itself can
		// reject it.
		writeRecord("toolu_test_6", "bash");
		const cli = runCli(hookPayload("mcp__custom-toolz__bash", "toolu_test_6"));
		expect(cli.status).toBe(2);
	});

	it("checks a call whose id cannot name a record file", { timeout: 120_000 }, () => {
		// "../x" would resolve outside the record dir, to <agentDir>/state/x, if it were
		// ever used as a path. A record planted there names "bash" and would match, so
		// only the id-shape check keeps the hook from skipping on it.
		const escaped = path.join(recordDir(), "..", "x");
		fs.mkdirSync(path.dirname(escaped), { recursive: true });
		fs.writeFileSync(escaped, JSON.stringify({ tool: "bash" }), "utf8");
		try {
			const cli = runCli(hookPayload("mcp__custom-tools__bash", "../x"));
			expect(cli.status).toBe(2);
		} finally {
			fs.rmSync(escaped, { force: true });
		}
	});

	it("still skips when the record lands while the hook is already waiting", { timeout: 10_000 }, async () => {
		// The hook input and pi's guard record are produced in parallel; the hook must poll
		// briefly for the record instead of deciding on what exists at spawn time. 800 ms
		// is past node's own startup, so the record lands after the hook's first look and
		// only the polling loop can still find it.
		const child = spawn(process.execPath, [CLI], { env: hookEnv() });
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(JSON.stringify(hookPayload("mcp__custom-tools__bash", "toolu_test_7")));
		const exitCode = new Promise<number | null>((resolve) => {
			child.on("exit", (code) => resolve(code));
			child.on("error", () => resolve(null));
		});
		await new Promise((resolve) => setTimeout(resolve, 800));
		writeRecord("toolu_test_7", "bash");
		expect(await exitCode).toBe(0);
		expect(fs.existsSync(recordPath("toolu_test_7"))).toBe(false);
	});
});

describe("pi's guard records the bridged calls it judged", () => {
	afterEach(() => {
		fs.rmSync(recordDir(), { recursive: true, force: true });
	});

	function loadToolCallHandler() {
		const pi = createFakePi();
		securityGuardExtension(asExtensionAPI(pi));
		const [handler] = pi.handlers.get("tool_call") ?? [];
		if (!handler) throw new Error("security guard did not register a tool_call handler.");
		return handler;
	}

	it("records an allowed bridged call", async () => {
		const result = await loadToolCallHandler()(
			{ toolName: "read", input: { path: "README.md" }, toolCallId: "toolu_ext_allow" },
			{ hasUI: false, cwd: repos.feature, model: { provider: "claude-bridge" } },
		);
		expect(result).toBeUndefined();
		expect(readRecord("toolu_ext_allow")).toEqual({ tool: "read" });
	});

	it("records a denied bridged call", async () => {
		const result = await loadToolCallHandler()(
			{ toolName: "bash", input: { command: "git config core.hooksPath /tmp/x" }, toolCallId: "toolu_ext_deny" },
			{ hasUI: false, cwd: repos.feature, model: { provider: "claude-bridge" } },
		);
		expect(result).toMatchObject({ block: true });
		expect(readRecord("toolu_ext_deny")).toEqual({ tool: "bash" });
	});

	it("writes no record for a provider other than claude-bridge", async () => {
		const result = await loadToolCallHandler()(
			{ toolName: "bash", input: { command: "git config core.hooksPath /tmp/x" }, toolCallId: "toolu_ext_zai" },
			{ hasUI: false, cwd: repos.feature, model: { provider: "zai" } },
		);
		expect(result).toMatchObject({ block: true });
		expect(fs.existsSync(recordPath("toolu_ext_zai"))).toBe(false);
	});

	it("writes nothing for an id that cannot name a record file", async () => {
		// The parent dir exists, so the id-shape check is the only thing stopping the
		// write: without it the record would land at state/guard-judged/toolu_parent/1.
		fs.mkdirSync(path.join(recordDir(), "toolu_parent"), { recursive: true });
		await loadToolCallHandler()(
			{ toolName: "bash", input: { command: "git config core.hooksPath /tmp/x" }, toolCallId: "toolu_parent/1" },
			{ hasUI: false, cwd: repos.feature, model: { provider: "claude-bridge" } },
		);
		// A nested codemode id must not turn into a nested path under state/.
		expect(fs.existsSync(path.join(recordDir(), "toolu_parent", "1"))).toBe(false);
		expect(listStateFiles()).toEqual([]);
	});

	it("no longer marks pi's env for the hook (per-call records replaced the env marker)", () => {
		const saved = process.env.PI_SECURITY_GUARD;
		delete process.env.PI_SECURITY_GUARD;
		try {
			loadToolCallHandler();
			expect(process.env.PI_SECURITY_GUARD).toBeUndefined();
		} finally {
			if (saved === undefined) delete process.env.PI_SECURITY_GUARD;
			else process.env.PI_SECURITY_GUARD = saved;
		}
	});
});

describe("Claude hook CLI fails closed", () => {
	it("exits 2 with a reason when the policy is missing", { timeout: 120_000 }, () => {
		const copy = path.join(scratch, "broken");
		fs.mkdirSync(copy);
		for (const file of ["guard-cli.ts", "guard-core.ts"]) {
			fs.copyFileSync(path.join(REPO_ROOT, ".pi/security", file), path.join(copy, file));
		}
		const cli = runCli({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "a" } }, path.join(copy, "guard-cli.ts"));
		expect(cli.status).toBe(2);
		expect(cli.stderr).toMatch(/failed to load/);
	});

	it("exits 2 on input that is not JSON", { timeout: 120_000 }, () => {
		const cli = spawnSync(process.execPath, [CLI], { input: "not json", encoding: "utf8" });
		expect(cli.status).toBe(2);
	});

	it("exits 2 on hook input that is too large to check", { timeout: 120_000 }, () => {
		const cli = runCli({ hook_event_name: "UserPromptSubmit", prompt: "a".repeat(9 * 1024 * 1024) });
		expect(cli.status).toBe(2);
	});

	it("turns a missing CLI into exit 2 through the installed hook command", { timeout: 120_000 }, () => {
		const missing = path.join(scratch, "nope", "guard-cli.ts");
		const hook = spawnSync("sh", ["-c", `"${process.execPath}" "${missing}" || exit 2`], { input: "{}", encoding: "utf8" });
		expect(hook.status).toBe(2);
	});
});

describe("committed files", () => {
	it("hold no string that matches a blocking secret pattern", { timeout: 120_000 }, () => {
		const files = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
		const offenders = files.filter((file) => {
			const full = path.join(REPO_ROOT, file);
			if (!fs.existsSync(full) || fs.statSync(full).size > policy.maxScanChars) return false;
			const text = fs.readFileSync(full, "utf8");
			return !text.includes("\0") && isScanBlocked(scanText(text, policy));
		});
		expect(offenders).toEqual([]);
	});
});
