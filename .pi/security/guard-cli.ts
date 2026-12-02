// Claude Code hook adapter for guard-core.ts, and the scan behind the global
// git pre-commit hook (`guard-cli.ts pre-commit`). Exit 2 is the only result
// Claude treats as a block on its own (JSON that fails schema validation lets
// the call through), so every deny and every error exits 2 with a reason on
// stderr. Installed as: /usr/bin/perl -e 'alarm shift; exec @ARGV' 25 node "$HOME/.pi/agent/security/guard-cli.ts" || exit 2
// (the alarm turns a check that outlasts Claude's hook timeout into a block).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as GuardCore from "./guard-core.ts";
import type * as PolicyModule from "./policy.ts";

const BLOCK = 2;
// claude-bridge serves pi's tools to its Claude Code child under this prefix, so a
// bridged call arrives at this hook as <prefix><pi tool name>.
const PI_BRIDGE_TOOL_PREFIX = "mcp__custom-tools__";
// Bounds memory before JSON.parse; the core caps every text it runs a regex on.
const MAX_STDIN_BYTES = 8 * 1024 * 1024;
const MAX_STAGED_BYTES = 5 * 1024 * 1024;
const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "npm-shrinkwrap.json", "bun.lock", "bun.lockb"];
// Pi's guard and this hook can race on the same bridged call: pi's judgment lands
// while the hook is already running, so the hook waits briefly instead of deciding
// immediately. The budget stays far under the 25 s alarm wrapper above.
const JUDGE_RECORD_POLL_MS = 50;
const JUDGE_RECORD_TIMEOUT_MS = 1500;
// Tool call ids become file names in the record dir. This shape allows only safe
// filename characters at a bounded length, and excludes pi's nested codemode ids
// (<parent>/<n>): those are not ids this hook ever sees, so they must never match
// a record and earn a skip of the check below.
const SAFE_TOOL_CALL_ID = /^[A-Za-z0-9_-]{1,200}$/;

type Core = typeof GuardCore;
type Policy = PolicyModule.Policy;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function fail(message: string): number {
	process.stderr.write(`${message}\n`);
	return BLOCK;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The same agent-dir override pi's own config honors, so this hook and pi's
// security-guard extension (the record writer) always resolve the same state dir,
// in production and in the isolated dirs the tests use.
function agentDir(): string {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!dir) return path.join(os.homedir(), ".pi", "agent");
	// pi expands a leading ~ itself; a raw "~/x" would resolve inside the cwd.
	return path.resolve(dir === "~" || dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(1)) : dir);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// Pi's security-guard extension records every bridged tool call it judged — allow
// or deny — as <agent dir>/state/guard-judged/<tool call id> with content
// {"tool":"<pi tool name>"}. A matching record means pi already applied the same
// rules to this exact call, so this hook may skip its own check: pi's deny
// reaches the model as a tool error it can react to, while a deny here makes the
// bridge end the whole turn. Every failure mode returns false, which sends the
// caller back to its own check — the safe fallback. The record is consumed on a
// match so it can never skip a later call.
async function piJudged(id: string, toolName: string): Promise<boolean> {
	const recordPath = path.join(agentDir(), "state", "guard-judged", id);
	const deadline = Date.now() + JUDGE_RECORD_TIMEOUT_MS;
	for (;;) {
		if (fs.existsSync(recordPath)) {
			try {
				const record: unknown = JSON.parse(fs.readFileSync(recordPath, "utf8"));
				if (!isRecord(record) || record.tool !== toolName.slice(PI_BRIDGE_TOOL_PREFIX.length)) return false;
			} catch {
				// Unreadable or unparsable record: treat it as absent and check here.
				return false;
			}
			try {
				fs.unlinkSync(recordPath);
			} catch {
				// The writer's stale-record sweep removes it; the skip stands.
			}
			return true;
		}
		if (Date.now() >= deadline) return false;
		await sleep(JUDGE_RECORD_POLL_MS);
	}
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		size += chunk.length;
		if (size > MAX_STDIN_BYTES) throw new Error("hook input is too large to check");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function currentBranch(cwd: string): string | undefined {
	try {
		const out = execFileSync("git", ["-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"], {
			encoding: "utf8",
			timeout: 2000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return out || undefined;
	} catch {
		return undefined;
	}
}

async function claudeHook(payload: Record<string, unknown>, core: Core, policy: Policy): Promise<number> {
	const event = payload.hook_event_name;
	if (event === "PreToolUse") {
		if (typeof payload.tool_name !== "string") return fail("Security guard: hook input has no tool_name.");
		// Pi's guard judges the same call with the same rules and its verdict is the
		// one the model should see, so skip the duplicate check when pi left a record
		// for exactly this call. No record (timeout, tool mismatch, unreadable): check
		// here ourselves, as before.
		if (
			payload.tool_name.startsWith(PI_BRIDGE_TOOL_PREFIX) &&
			typeof payload.tool_use_id === "string" &&
			SAFE_TOOL_CALL_ID.test(payload.tool_use_id) &&
			(await piJudged(payload.tool_use_id, payload.tool_name))
		) {
			return 0;
		}
		const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
		const result = core.evaluateToolCall(
			{
				tool: payload.tool_name,
				input: isRecord(payload.tool_input) ? payload.tool_input : {},
				cwd,
				home: os.homedir(),
				getCurrentBranch: () => currentBranch(cwd),
			},
			policy,
		);
		return result.decision === "deny" ? fail(result.reason) : 0;
	}
	if (event === "UserPromptSubmit") {
		const scan = core.scanText(typeof payload.prompt === "string" ? payload.prompt : "", policy);
		if (core.isScanBlocked(scan)) return fail(core.scanBlockMessage(scan, policy));
		if (scan.warned.length) process.stderr.write(`${core.scanWarnMessage(scan)}\n`);
	}
	return 0;
}

function git(args: string[]): string {
	return execFileSync("git", args, { encoding: "utf8", maxBuffer: 4 * MAX_STAGED_BYTES });
}

function stagedAddedLines(): string[] {
	const diff = git([
		"diff",
		"--cached",
		"-U0",
		"--no-color",
		"--no-ext-diff",
		"--diff-filter=ACMR",
		"--",
		".",
		...LOCKFILES.map((name) => `:(exclude,glob)**/${name}`),
	]);
	const added: string[] = [];
	let inHunk = false;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) inHunk = false;
		else if (line.startsWith("@@")) inHunk = true;
		else if (inHunk && line.startsWith("+")) added.push(line.slice(1));
	}
	return added;
}

// The core caps each scanned text, so long diffs are scanned in line-aligned chunks.
function scanChunks(lines: string[], core: Core, policy: Policy): GuardCore.ScanResult {
	const total: GuardCore.ScanResult = { blocked: [], warned: [], tooLarge: false };
	const merge = (text: string) => {
		const scan = core.scanText(text, policy);
		total.tooLarge ||= scan.tooLarge;
		for (const name of scan.blocked) if (!total.blocked.includes(name)) total.blocked.push(name);
		for (const name of scan.warned) if (!total.warned.includes(name)) total.warned.push(name);
	};
	let chunk: string[] = [];
	let size = 0;
	for (const line of lines) {
		if (size + line.length + 1 > policy.maxScanChars && chunk.length) {
			merge(chunk.join("\n"));
			chunk = [];
			size = 0;
		}
		chunk.push(line);
		size += line.length + 1;
	}
	if (chunk.length) merge(chunk.join("\n"));
	return total;
}

function preCommit(core: Core, policy: Policy): number {
	const staged = git(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]).split("\0").filter(Boolean);
	const envFiles = staged.filter((file) => core.mentionsBlockedEnvFile(file, policy));
	if (envFiles.length) {
		return fail(`Commit blocked: .env files are staged (${envFiles.join(", ")}). Unstage them with git restore --staged.`);
	}

	const lines = stagedAddedLines();
	if (Buffer.byteLength(lines.join("\n")) > MAX_STAGED_BYTES) {
		return fail("Commit blocked: more than 5 MB of staged text to scan. Split the commit.");
	}
	const scan = scanChunks(lines, core, policy);
	if (core.isScanBlocked(scan)) return fail(`Commit blocked. ${core.scanBlockMessage(scan, policy)}`);
	if (scan.warned.length) process.stderr.write(`${core.scanWarnMessage(scan)}\n`);
	return 0;
}

async function main(): Promise<number> {
	let core: Core;
	let policy: Policy;
	try {
		const [coreModule, policyModule] = await Promise.all([
			import(new URL("./guard-core.ts", import.meta.url).href) as Promise<Core>,
			import(new URL("./policy.ts", import.meta.url).href) as Promise<typeof PolicyModule>,
		]);
		core = coreModule;
		policy = policyModule.policy;
	} catch (error) {
		return fail(`Security guard failed to load (${errorMessage(error)}). Run npm run pi:sync-global in pi-coding-agent.`);
	}

	if (process.argv[2] === "pre-commit") return preCommit(core, policy);

	let payload: unknown;
	try {
		payload = JSON.parse(await readStdin());
	} catch (error) {
		return fail(`Security guard: unreadable hook input (${errorMessage(error)}).`);
	}
	if (!isRecord(payload)) return fail("Security guard: hook input is not a JSON object.");
	return await claudeHook(payload, core, policy);
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		process.exitCode = fail(`Security guard error: ${errorMessage(error)}`);
	},
);
