import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import securityGuardExtension from "../.pi/extensions/security-guard.ts";
import { canonicalToolName, evaluateToolCall } from "../.pi/security/guard-core.ts";
import { policy } from "../.pi/security/policy.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";
import { fakeSecrets, promptCases, scanCostCases, toolCases, type ToolCase } from "./fixtures/security/cases.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

type ToolCallHandler = (event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>;

type InputHandler = (event: unknown, ctx: unknown) => Promise<{ action: string } | undefined>;

function loadHandler<T>(extension: (pi: never) => void, event: "tool_call" | "input"): T {
	const pi = createFakePi();
	extension(asExtensionAPI(pi) as never);
	const handlers = pi.handlers.get(event) ?? [];
	expect(handlers).toHaveLength(1);
	return handlers[0] as T;
}

const loadToolCallHandler = (extension: (pi: never) => void) => loadHandler<ToolCallHandler>(extension, "tool_call");
const loadInputHandler = (extension: (pi: never) => void) => loadHandler<InputHandler>(extension, "input");

function copyExtensionWithoutPolicy(target: string): void {
	fs.cpSync(path.join(REPO_ROOT, ".pi/extensions/lib"), path.join(target, ".pi/extensions/lib"), { recursive: true });
	fs.copyFileSync(
		path.join(REPO_ROOT, ".pi/extensions/security-guard.ts"),
		path.join(target, ".pi/extensions/security-guard.ts"),
	);
	fs.mkdirSync(path.join(target, ".pi/security"));
	fs.copyFileSync(path.join(REPO_ROOT, ".pi/security/guard-core.ts"), path.join(target, ".pi/security/guard-core.ts"));
}

let repos: Record<"main" | "feature", string>;
let scratch: string;

beforeAll(() => {
	scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pi-security-guard-"));
	const init = (name: string, branch: string): string => {
		const dir = path.join(scratch, name);
		fs.mkdirSync(dir);
		execFileSync("git", ["init", "-q", "-b", branch, dir]);
		return dir;
	};
	repos = { main: init("main", "main"), feature: init("feature", "feature/x") };
});

afterAll(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

describe("security guard extension", () => {
	it("registers its tool_call handler once", () => {
		const pi = createFakePi();
		securityGuardExtension(asExtensionAPI(pi));
		securityGuardExtension(asExtensionAPI(pi));
		expect(pi.handlers.get("tool_call")).toHaveLength(1);
	});

	// The 1 MB rows run here only: both adapters share the core, and the default 5 s
	// test timeout fails any check that is no longer linear.
	it.each([...toolCases, ...scanCostCases].map((c) => [c.name, c] as const))("%s", async (_name, testCase: ToolCase) => {
		const handler = loadToolCallHandler(securityGuardExtension as never);
		const result = await handler(
			{ toolName: testCase.tool, input: testCase.input },
			{ hasUI: false, cwd: repos[testCase.branch ?? "feature"] },
		);
		if (testCase.expect === "deny") {
			expect(result?.block).toBe(true);
			expect(result?.reason).toBeTruthy();
		} else {
			expect(result?.block).not.toBe(true);
		}
	});

	// AC3 (read tool) and AC6b: Pi and Claude login files and ~/.secrets are credential paths.
	it("refuses Pi and Claude login files and ~/.secrets for the file tools", async () => {
		const handler = loadToolCallHandler(securityGuardExtension as never);
		const home = os.homedir();
		const ctx = { hasUI: false, cwd: repos.feature };
		for (const target of [
			"~/.pi/agent/auth.json",
			path.join(home, ".pi/agent/models.json"),
			"~/.claude/.credentials.json",
			"~/.secrets/env/app/production",
			path.join(home, ".secrets"),
		]) {
			for (const tool of ["read", "grep", "ls"]) {
				const result = await handler({ toolName: tool, input: { path: target, pattern: "x" } }, ctx);
				expect(result?.block, `${tool} ${target}`).toBe(true);
				expect(result?.reason, `${tool} ${target}`).toMatch(/Credential path/);
			}
		}
		// Neighbors stay readable.
		for (const target of ["~/.pi/agent/settings.json", "~/.claude/settings.json"]) {
			expect((await handler({ toolName: "read", input: { path: target } }, ctx))?.block, target).not.toBe(true);
		}
		expect(policy.credentialHomeDirs).toContain(".secrets");
	});

	// Only the gh and ssh command sandboxes may read these; no agent tool needs them, so no prompt is offered.
	it("refuses the gh token folder and the git write allowlist for the file tools", async () => {
		const handler = loadToolCallHandler(securityGuardExtension as never);
		const home = os.homedir();
		const ctx = { hasUI: false, cwd: repos.feature };
		for (const target of ["~/.config/gh/hosts.yml", path.join(home, ".config/gh")]) {
			for (const tool of ["read", "grep", "ls"]) {
				const result = await handler({ toolName: tool, input: { path: target, pattern: "x" } }, ctx);
				expect(result?.block, `${tool} ${target}`).toBe(true);
				expect(result?.reason, `${tool} ${target}`).toMatch(/Credential path/);
			}
		}
		for (const tool of ["write", "edit", "read"]) {
			const result = await handler({ toolName: tool, input: { path: "~/.config/nono/pi-git-write.json", content: "{}", oldText: "a", newText: "b" } }, ctx);
			expect(result?.block, tool).toBe(true);
			expect(result?.reason, tool).toMatch(/Credential path/);
		}
		// Neighbors stay reachable.
		for (const target of ["~/.config/ghostty/config", "~/.config/nono/pi-local.json"]) {
			expect((await handler({ toolName: "read", input: { path: target } }, ctx))?.block, target).not.toBe(true);
		}
	});

	// A per-repo gh config (direnv GH_CONFIG_DIR=<repo>/.gh) holds a token inside a project folder.
	it("refuses a .gh config folder anywhere, and leaves .github alone", async () => {
		const handler = loadToolCallHandler(securityGuardExtension as never);
		const ctx = { hasUI: false, cwd: repos.feature };
		for (const target of ["~/Projects/x/shopware/.gh/hosts.yml", path.join(repos.feature, ".gh", "config.yml")]) {
			const result = await handler({ toolName: "read", input: { path: target } }, ctx);
			expect(result?.block, target).toBe(true);
			expect(result?.reason, target).toMatch(/Credential path/);
		}
		const workflow = path.join(repos.feature, ".github", "workflows", "ci.yml");
		expect((await handler({ toolName: "read", input: { path: workflow } }, ctx))?.block).not.toBe(true);
	});

	it("blocks every tool call and drops every prompt when the policy cannot be loaded", async () => {
		const copy = path.join(scratch, "broken");
		copyExtensionWithoutPolicy(copy);
		const { default: brokenExtension } = await import(path.join(copy, ".pi/extensions/security-guard.ts"));
		const handler = loadToolCallHandler(brokenExtension);
		const result = await handler({ toolName: "read", input: { path: "README.md" } }, { hasUI: false, cwd: copy });
		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/failed to load/);
		expect(result?.reason).toMatch(/npm run pi:sync-global/);

		const ui = createFakeUi();
		const input = loadInputHandler(brokenExtension);
		const prompt = await input({ type: "input", text: "hello", source: "interactive" }, { hasUI: true, ui, cwd: copy });
		expect(prompt).toEqual({ action: "handled" });
		expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/failed to load/), "error");
	});
});

describe("security guard prompt scan", () => {
	it.each(promptCases.map((c) => [c.name, c] as const))("%s", async (_name, testCase) => {
		const ui = createFakeUi();
		const handler = loadInputHandler(securityGuardExtension as never);
		const result = await handler(
			{ type: "input", text: testCase.text, source: "interactive" },
			{ hasUI: true, ui, cwd: repos.feature },
		);
		const notified = ui.notify.mock.calls.map(([message]) => String(message)).join("\n");
		if (testCase.expect === "block") {
			expect(result).toEqual({ action: "handled" });
			expect(notified).toContain(testCase.pattern);
			expect(notified).toContain(policy.rotateSentence);
		} else if (testCase.expect === "warn") {
			expect(result).toEqual({ action: "continue" });
			expect(notified).toContain(testCase.pattern);
		} else {
			expect(result).toEqual({ action: "continue" });
			expect(ui.notify).not.toHaveBeenCalled();
		}
		for (const secret of Object.values(fakeSecrets)) expect(notified).not.toContain(secret);
	});

	it("blocks a secret from an rpc prompt", async () => {
		const ui = createFakeUi();
		const handler = loadInputHandler(securityGuardExtension as never);
		const result = await handler({ type: "input", text: fakeSecrets.aws, source: "rpc" }, { hasUI: true, ui, cwd: repos.feature });
		expect(result).toEqual({ action: "handled" });
	});

	it("does not scan input from extensions", async () => {
		const ui = createFakeUi();
		const handler = loadInputHandler(securityGuardExtension as never);
		const result = await handler({ type: "input", text: fakeSecrets.aws, source: "extension" }, { hasUI: true, ui, cwd: repos.feature });
		expect(result).toEqual({ action: "continue" });
	});

	it("writes the pattern name to stderr when there is no UI", async () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const handler = loadInputHandler(securityGuardExtension as never);
		const result = await handler(
			{ type: "input", text: fakeSecrets.aws, source: "interactive" },
			{ hasUI: false, ui: createFakeUi(), cwd: repos.feature },
		);
		expect(result).toEqual({ action: "handled" });
		expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain("AWS access key ID");
	});

	it("drops the prompt when the scanner throws", async () => {
		const handler = loadInputHandler(securityGuardExtension as never);
		const event = {
			type: "input",
			source: "interactive",
			get text(): string {
				throw new Error("boom");
			},
		};
		const result = await handler(event, { hasUI: true, ui: createFakeUi(), cwd: repos.feature });
		expect(result).toEqual({ action: "handled" });
	});

	it("drops a prompt that is too large to scan", async () => {
		const handler = loadInputHandler(securityGuardExtension as never);
		const text = "a ".repeat(policy.maxScanChars);
		const result = await handler({ type: "input", text, source: "interactive" }, { hasUI: true, ui: createFakeUi(), cwd: repos.feature });
		expect(result).toEqual({ action: "handled" });
	});
});

describe("security policy", () => {
	it("compiles every regex with JavaScript flags, not Python inline flags", () => {
		const sources = [
			...policy.secretPatterns,
			...policy.commandRules,
			{ source: policy.rmFlag },
			{ source: policy.rmDangerousTarget },
		];
		for (const entry of sources) {
			expect(entry.source).not.toMatch(/^\(\?[a-zA-Z]+\)/);
			expect(() => new RegExp(entry.source, (entry as { flags?: string }).flags)).not.toThrow();
		}
	});
});

describe("MCP tool names", () => {
	const decide = (tool: string, input: Record<string, unknown>) =>
		evaluateToolCall({ tool, input, cwd: repos.feature, home: os.homedir() }, policy).decision;

	it("reduces mcp__<server>__<tool> to the tool, in lower case", () => {
		expect(canonicalToolName("mcp__custom-tools__Bash")).toBe("bash");
		expect(canonicalToolName("Bash")).toBe("bash");
		expect(canonicalToolName("mcp__a__b__bash")).toBe("bash");
		expect(canonicalToolName("mcp__x")).toBe("mcp__x");
		expect(canonicalToolName("mcp__srv__")).toBe("mcp__srv__");
	});

	it("checks a bridged shell tool of any server as a shell", () => {
		expect(decide("mcp__custom-tools__bash", { command: "cat .env" })).toBe("deny");
		expect(decide("mcp__custom-tools__bash", { command: "cat ~/.ssh/id_rsa" })).toBe("deny");
		expect(decide("mcp__custom-tools__bash", { command: "git push --force origin x" })).toBe("deny");
		expect(decide("mcp__custom-tools__bash", { command: "ls" })).toBe("allow");
		expect(decide("mcp__custom-tools__powershell", { command: "Get-Content .env" })).toBe("deny");
		expect(decide("mcp__other-server__bash", { command: "cat .env" })).toBe("deny");
	});

	it("checks bridged glob and path inputs like the tools they serve", () => {
		expect(decide("mcp__custom-tools__grep", { pattern: "x", glob: ".env*" })).toBe("deny");
		expect(decide("mcp__custom-tools__read", { path: ".env" })).toBe("deny");
	});

	it("denies a shell call without a command string", () => {
		expect(decide("bash", {})).toBe("deny");
		expect(decide("mcp__custom-tools__bash", { command: ["cat", ".env"] })).toBe("deny");
	});
});
