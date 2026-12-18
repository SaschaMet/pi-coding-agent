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

function runCli(payload: unknown, cli = CLI) {
	return spawnSync(process.execPath, [cli], {
		input: JSON.stringify(payload),
		env: process.env,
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
		const child = spawn(process.execPath, [CLI], { env: process.env, timeout: 20_000 });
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

function stateDir(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	if (!agentDir) throw new Error("PI_CODING_AGENT_DIR is not set (the vitest setup isolates it per file).");
	return path.join(agentDir, "state");
}

// "Nothing was written anywhere" needs every file under <agentDir>/state.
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
	walk(stateDir());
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
	// The scratch repos are only read (git symbolic-ref): the runs share no mutable state.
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

describe("Claude hook CLI judges every call it receives", () => {
	const DENIED_COMMAND = "git config core.hooksPath /tmp/x";
	const hookPayload = (toolName: string, toolUseId: string) => ({
		hook_event_name: "PreToolUse",
		tool_name: toolName,
		tool_input: { command: DENIED_COMMAND },
		cwd: repos.feature,
		tool_use_id: toolUseId,
	});

	afterEach(() => {
		fs.rmSync(stateDir(), { recursive: true, force: true });
	});

	it("denies a bridged name even when a leftover record exists, and leaves the record alone", { timeout: 120_000 }, () => {
		// A machine can still hold a record from an older version; nothing may read or consume it.
		const record = path.join(stateDir(), "guard-judged", "toolu_test_1");
		fs.mkdirSync(path.dirname(record), { recursive: true });
		fs.writeFileSync(record, JSON.stringify({ tool: "bash" }), "utf8");
		const cli = runCli(hookPayload("mcp__custom-tools__bash", "toolu_test_1"));
		expect(cli.status).toBe(2);
		expect(cli.stderr.trim()).toBeTruthy();
		expect(fs.existsSync(record)).toBe(true);
	});

	it("does not wait for a record before denying a bridged name", { timeout: 120_000 }, () => {
		const time = (toolName: string) => {
			const start = Date.now();
			const cli = runCli(hookPayload(toolName, "toolu_test_2"));
			return { status: cli.status, ms: Date.now() - start };
		};
		// The minimum of two runs per name drops scheduling noise; a record poll delays every run.
		const fastest = (toolName: string) => {
			const runs = [time(toolName), time(toolName)];
			for (const run of runs) expect(run.status).toBe(2);
			return Math.min(...runs.map((run) => run.ms));
		};
		const plainMs = fastest("Bash");
		const bridgedMs = fastest("mcp__custom-tools__bash");
		// Both names pay the same node startup; only a record poll would add a second or more.
		expect(bridgedMs - plainMs).toBeLessThan(1000);
	});
});

describe("pi's guard writes nothing for a bridge-model call", () => {
	afterEach(() => {
		fs.rmSync(stateDir(), { recursive: true, force: true });
	});

	function loadToolCallHandler() {
		const pi = createFakePi();
		securityGuardExtension(asExtensionAPI(pi));
		const [handler] = pi.handlers.get("tool_call") ?? [];
		if (!handler) throw new Error("security guard did not register a tool_call handler.");
		return handler;
	}

	it("blocks a denied bridged call and leaves no state file", async () => {
		const result = await loadToolCallHandler()(
			{ toolName: "bash", input: { command: "git config core.hooksPath /tmp/x" }, toolCallId: "toolu_ext_deny" },
			{ hasUI: false, cwd: repos.feature, model: { provider: "claude-bridge" } },
		);
		expect(result).toMatchObject({ block: true });
		expect(listStateFiles()).toEqual([]);
	});

	it("allows a safe bridged call and leaves no state file", async () => {
		const result = await loadToolCallHandler()(
			{ toolName: "read", input: { path: "README.md" }, toolCallId: "toolu_ext_allow" },
			{ hasUI: false, cwd: repos.feature, model: { provider: "claude-bridge" } },
		);
		expect(result).toBeUndefined();
		expect(listStateFiles()).toEqual([]);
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
			// The shipped word list is a committed file: it mirrors the commit scan and must only warn.
			return !text.includes("\0") && isScanBlocked(scanText(text, policy, "commit"));
		});
		expect(offenders).toEqual([]);
	});
});

// --- the checkout a push runs in -------------------------------------------------------------

// The protected-branch rule must judge the checkout the push runs in, not the session folder's:
// the hook CLI hands the push's own folder to the branch getter.
describe("Claude hook CLI: the checkout the push runs in", () => {
	it("refuses a push from another checkout on a protected branch and allows the mirror case", { timeout: 120_000 }, () => {
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pi-security-parity-push-checkout-"));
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
			const protectedBranch = policy.protectedBranches.find((name) => name === "main") ?? "";
			expect(protectedBranch).toBeTruthy();

			// (a) The session folder sits on a feature branch, but the push runs in the main checkout.
			const refused = runCli({
				hook_event_name: "PreToolUse",
				tool_name: "Bash",
				tool_input: { command: `git -C ${checkouts.main} push` },
				cwd: checkouts.feature,
			});
			expect(refused.status).toBe(2);
			expect(refused.stderr).toContain(protectedBranch);

			// (b) The mirror: the push runs in the feature checkout while the session folder is on main.
			const allowed = runCli({
				hook_event_name: "PreToolUse",
				tool_name: "Bash",
				tool_input: { command: `git -C ${checkouts.feature} push` },
				cwd: checkouts.main,
			});
			expect(allowed.status).toBe(0);
		} finally {
			fs.rmSync(scratch, { recursive: true, force: true });
		}
	});
});
