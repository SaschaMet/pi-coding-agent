import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import securityGuardExtension from "../.pi/extensions/security-guard.ts";
import { canonicalToolName, checkPolicy, evaluateToolCall } from "../.pi/security/guard-core.ts";
import * as guardCore from "../.pi/security/guard-core.ts";
import { policy } from "../.pi/security/policy.ts";
import { isHumanSession, sessionFacts } from "../.pi/extensions/lib/session-kind.ts";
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

	it("run_outside_sandbox: rm -rf ~ is denied and git status passes", () => {
		const cwd = repos.feature;
		const home = os.homedir();
		const denied = evaluateToolCall({ tool: "run_outside_sandbox", input: { command: "rm -rf ~" }, cwd, home }, policy);
		expect(denied.decision).toBe("deny");
		if (denied.decision === "deny") expect(denied.reason).not.toBe("");
		const allowed = evaluateToolCall({ tool: "run_outside_sandbox", input: { command: "git status" }, cwd, home }, policy);
		expect(allowed.decision).toBe("allow");
	});

	// A guard set that loses the tool regresses only in production, so the wiring is pinned here.
	it("wires run_outside_sandbox into the three guard files exactly once each", () => {
		for (const file of [
			".pi/extensions/skill-audit-gate.ts",
			".pi/security/guard-core.ts",
			".pi/extensions/tool-guards.ts",
		]) {
			const text = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
			expect(text.split("run_outside_sandbox").length - 1, file).toBe(1);
		}
		const protectedConfig = fs.readFileSync(path.join(REPO_ROOT, ".pi/extensions/lib/protected-config.ts"), "utf8");
		expect(protectedConfig.match(/export function protectedConfigEntry\(/g)).toHaveLength(1);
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

describe("git stash rules", () => {
	const decide = (command: string) =>
		evaluateToolCall({ tool: "bash", input: { command }, cwd: repos.feature, home: os.homedir() }, policy);
	const reasonOf = (command: string): string => {
		const verdict = decide(command);
		return verdict.decision === "deny" ? verdict.reason : "";
	};

	// Every shape that reaches git as a bare verb gets the same reason.
	const bareShapes = [
		"git stash pop",
		"git stash apply",
		"git stash drop",
		"git stash pop --index",
		"git stash drop -q",
		"git -C . stash pop",
		"sudo git stash pop",
		"bash -c 'git stash pop'",
		"git stash pop 2>&1",
		"git stash pop 2>/dev/null",
		"git stash pop >/dev/null",
		"git stash pop > /tmp/pop.log",
		"git stash 2>/dev/null pop",
		"git stash pop --conflict merge",
		"git stash pop ''",
	];

	it("names the fix when a bare verb is denied", () => {
		for (const command of bareShapes) {
			const reason = reasonOf(command);
			expect(reason, command).toMatch(/git stash list/);
			expect(reason, command).toMatch(/the ref you created/);
		}
		expect(reasonOf("git stash pop")).toMatch(/Bare 'git stash pop'/);
		expect(reasonOf("git stash apply")).toMatch(/Bare 'git stash apply'/);
		expect(reasonOf("git stash drop")).toMatch(/Bare 'git stash drop'/);
	});

	it("does not read a redirect as the stash ref", () => {
		for (const command of ["git stash drop 2>&1 | tail -5", "git stash apply < /dev/null"]) {
			expect(decide(command).decision, command).toBe("deny");
			expect(reasonOf(command), command).toMatch(/Bare 'git stash (drop|apply)'/);
		}
		// A named ref stays allowed next to a redirect.
		for (const command of [
			"git stash pop stash@{0} 2>&1",
			"git stash pop > /tmp/pop.log stash@{0}",
			"git stash pop 2>/dev/null stash@{0}",
		])
			expect(decide(command).decision, command).toBe("allow");
	});

	it("denies an option that may take the next word as its value", () => {
		const abbreviated = reasonOf("git stash pop --conf diff3");
		expect(abbreviated).toMatch(/--conf/);
		expect(abbreviated).toMatch(/git stash list/);
		expect(decide("git stash pop --conflict merge stash@{1}").decision).toBe("allow");
		expect(decide("git stash apply --conflict=diff3 stash@{0}").decision).toBe("allow");
	});

	it("denies the whole stack named without a number", () => {
		for (const command of ["git stash pop stash", "git stash drop refs/stash"]) {
			const reason = reasonOf(command);
			expect(reason, command).toMatch(/whole stash stack/);
			expect(reason, command).toMatch(/git stash list/);
		}
	});

	it("denies a verb built at run time", () => {
		const reason = reasonOf("git stash $VERB");
		expect(reason).toMatch(/built at run time/);
		expect(reason).toMatch(/git stash list/);
	});

	it("takes only a stash number or a commit id as the ref", () => {
		// A `#` comment is skipped now, so these two reach git as the bare verb.
		for (const command of ["git stash pop # note", "git stash pop #note"]) expect(reasonOf(command), command).toMatch(/^Bare 'git stash pop'/);
		for (const command of ["find . -execdir git stash pop \\;", "git stash pop 1", "git stash pop HEAD"]) {
			const reason = reasonOf(command);
			expect(reason, command).toMatch(/not a stash ref/);
			expect(reason, command).toMatch(/git stash list/);
		}
		for (const command of [
			"find . -execdir git stash pop stash@{1} \\;",
			"git stash pop stash@{0} # restore",
			"git stash pop stash@{1}>/dev/null",
			"git stash pop abc1234",
		])
			expect(decide(command).decision, command).toBe("allow");
	});

	it("names the rule's home and never suggests stash@{0}", () => {
		for (const command of [
			...bareShapes,
			"git stash clear",
			"git stash pop $STASH",
			"git stash pop stash",
			"git stash pop --conf diff3",
			"git stash pop # note",
			"git stash pop 1",
		]) {
			const reason = reasonOf(command);
			expect(reason, command).toContain(".pi/security/guard-core.ts");
			expect(reason, command).not.toMatch(/stash (pop|apply|drop) stash@\{0\}/);
		}
	});

	it("always denies clear, which has no ref form", () => {
		const clear = "git stash clear";
		expect(decide(clear).decision).toBe("deny");
		expect(reasonOf(clear)).toMatch(/drops every stash/);
		expect(reasonOf(clear)).toMatch(/git stash list/);
	});

	it("denies a ref built at run time", () => {
		const built = "git stash pop $STASH";
		expect(decide(built).decision).toBe("deny");
		expect(reasonOf(built)).toMatch(/built at run time/);
	});

	it("denies the failed-stash incident chain", () => {
		expect(decide("git stash 2>&1|tail -2 && git merge --ff-only origin/main ; git stash pop").decision).toBe("deny");
	});

	it("allows creating, listing, and naming a stash", () => {
		expect(decide("git stash pop stash@{0}").decision).toBe("allow");
		expect(decide("git stash").decision).toBe("allow");
	});

	it("keeps the policy self-check passing", () => {
		expect(() => checkPolicy(policy)).not.toThrow();
	});
});

describe("git program options", () => {
	const decide = (command: string, tool = "bash") =>
		evaluateToolCall({ tool, input: { command }, cwd: repos.feature, home: os.homedir() }, policy);
	const reasonOf = (command: string, tool = "bash"): string => {
		const verdict = decide(command, tool);
		return verdict.decision === "deny" ? verdict.reason : "";
	};

	// AC9: the reason names the key and the fix.
	it("names the program key and the rule's home", () => {
		const reason = reasonOf("git -c CORE.SSHCOMMAND=x fetch origin");
		expect(reason).toContain("core.sshcommand");
		expect(reason).toContain("Rule: security guard in .pi/security/guard-core.ts");
	});

	it("names --config-env and the key", () => {
		const reason = reasonOf("git --config-env core.sshCommand=PWD fetch origin");
		expect(reason).toContain("--config-env");
		expect(reason).toContain("core.sshcommand");
	});

	it("names --no-pager for a pager key", () => {
		expect(reasonOf("git -c core.pager=less log")).toContain("--no-pager");
	});

	it("names the helper-reset idiom", () => {
		expect(reasonOf("git -c credential.helper= fetch origin")).toContain("resets the helpers");
	});

	it("names alias.constructor without leaking a native function", () => {
		const reason = reasonOf("git -c alias.constructor=x status");
		expect(reason).toContain("alias.constructor");
		expect(reason).not.toContain("native code");
	});

	it("names a key the shell may rewrite", () => {
		expect(reasonOf('git -c "$KEY=x" fetch origin')).toContain("the shell may rewrite it");
	});

	it("names a word built by the shell at run time", () => {
		expect(reasonOf("git $K fetch origin")).toContain("built by the shell at run time");
	});

	it("names --exec-path", () => {
		expect(reasonOf("git --exec-path=/tmp/x fetch origin")).toContain("--exec-path");
	});

	// F10: the program reason shows first, before the force-push reason.
	it("shows the program reason before the force-push reason", () => {
		expect(reasonOf("git -c core.pager=x push --force origin main")).toContain("core.pager");
	});

	it("names the sanctioned editor route", () => {
		expect(reasonOf("git -c core.editor=vim commit")).toContain("GIT_EDITOR=true");
	});

	it("names the clone -c option", () => {
		expect(reasonOf("git clone -c core.sshCommand=x u")).toContain("git clone -c");
	});

	it("names an abbreviated fetch option", () => {
		expect(reasonOf("git fetch --upl=/tmp/x origin")).toContain("git fetch --upl");
	});

	it("names the custom merge strategy program", () => {
		const reason = reasonOf("git merge -s custom feature/x");
		expect(reason).toContain("git-merge-custom");
		expect(reason).toContain("ort");
	});

	it("names the env variable and the sanctioned route", () => {
		const reason = reasonOf("GIT_SSH_COMMAND=x git fetch origin");
		expect(reason).toContain("GIT_SSH_COMMAND");
		expect(reason).toContain("GIT_EDITOR");
	});

	it("denies an option value that hides a denied option after a --", () => {
		expect(reasonOf("git fetch -o -- --upload-pack=/tmp/x /tmp/repo")).toContain("--upload-pack");
		expect(reasonOf("git push --push-option -- --receive-pack=/tmp/x origin feature/x")).toContain("--receive-pack");
	});

	it("denies a quoted array expansion in the options region", () => {
		expect(reasonOf('git -C "$@" fetch origin')).toContain("array expansion");
	});

	it("denies a git invocation fed from another command's output", () => {
		expect(reasonOf("echo fetch origin | xargs git")).toContain("built at run time by xargs");
		expect(reasonOf(String.raw`find . -exec git`)).toContain("built at run time by find");
	});

	it("denies the += append form of a program env variable", () => {
		expect(reasonOf("GIT_SSH_COMMAND+=x git fetch origin")).toContain("GIT_SSH_COMMAND");
		expect(reasonOf("GIT_SSH_COMMAND+=x git fetch origin")).not.toContain("GIT_SSH_COMMAND+");
	});

	it("denies a bare git word in PowerShell", () => {
		expect(reasonOf("git ('-c','core.sshCommand=x') fetch origin", "powershell")).toContain("grouping expression");
	});

	it("keeps the GIT_CONFIG_GLOBAL message unchanged", () => {
		expect(reasonOf("GIT_CONFIG_GLOBAL=/dev/null git commit -m x")).toBe(
			"Hiding the global git config skips the security git hook. To search for it, drop the '='.",
		);
	});

	it("denies a program option through run_outside_sandbox", () => {
		const verdict = evaluateToolCall(
			{ tool: "run_outside_sandbox", input: { command: "git -c core.sshCommand=x fetch origin" }, cwd: repos.feature, home: os.homedir() },
			policy,
		);
		expect(verdict.decision).toBe("deny");
	});

	it("keeps the policy self-check passing", () => {
		expect(() => checkPolicy(policy)).not.toThrow();
	});
});

describe("shell splitter shapes", () => {
	const decide = (command: string, tool = "bash") =>
		evaluateToolCall({ tool, input: { command }, cwd: repos.feature, home: os.homedir() }, policy);
	const reasonOf = (command: string, tool = "bash"): string => {
		const verdict = decide(command, tool);
		return verdict.decision === "deny" ? verdict.reason : "";
	};

	it("names the fix when an unclosed quote hides text that mentions git", () => {
		const reason = reasonOf("git status 'unclosed\ngit push --force origin main");
		expect(reason).toMatch(/Unclosed ' quote at character \d+/);
		expect(reason).toMatch(/Close the quote/);
		expect(reason).toMatch(/guard-core\.ts/);
		// No command text is echoed back: only the quote character and its offset.
		expect(reason).not.toContain("force");
	});

	it("blocks more than 16 git words and says to split the command", () => {
		expect(reasonOf("git ".repeat(17) + "status")).toMatch(/names git more than 16 times.*Split it into separate commands/);
		expect(decide("git ".repeat(16) + "status").decision).toBe("allow");
	});

	it("blocks a PowerShell block comment and names line comments", () => {
		expect(reasonOf("<# note #> git status", "powershell")).toMatch(/# line comments/);
	});

	it("tells the user to remove --no-verify and -n", () => {
		expect(reasonOf("git commit --no-verify -m x")).toMatch(/Remove it and fix what the hook reports\.$/);
		expect(reasonOf("git commit -n -m x")).toMatch(/Remove -n and fix what the hook reports\.$/);
	});

	it("keeps a heredoc body with an apostrophe allowed", () => {
		expect(decide("cat > f <<'EOF'\nit's fine\nEOF").decision).toBe("allow");
	});

	it("denies the stash shapes behind a comment, a continuation and a second git word", () => {
		for (const command of ["# restore the user's changes\ngit stash pop", "git stash \\\npop", "git -C /long/path \\\n stash pop", "sudo -u git git stash pop"]) {
			expect(reasonOf(command), command).toMatch(/^Bare 'git stash pop'/);
		}
		// find's `\;` is a word after the verb, so this shape gets the not-a-stash-ref reason.
		expect(reasonOf(String.raw`find git -execdir git stash pop \;`)).toMatch(/not a stash ref/);
		expect(decide("git stash pop stash@{1} # note").decision).toBe("allow");
		expect(decide("git stash pop \\\nstash@{1}").decision).toBe("allow");
	});

	it("checks every git word, so an allowed push does not end the check", () => {
		expect(decide("sudo -u git git push origin feature/x git commit -n -m x").decision).toBe("deny");
	});

	it("policy probes cover the comment, continuation and second-git shapes", () => {
		expect(() => checkPolicy(policy)).not.toThrow();
	});

	it("no single-result findGit call remains", () => {
		const core = fs.readFileSync(path.join(REPO_ROOT, ".pi/security/guard-core.ts"), "utf8");
		expect(core).not.toMatch(/\bfindGit\(/);
	});

	it("fails closed on a # right after ) when that line holds a quote", () => {
		for (const command of ["(true)#'\ngit push --force origin main #'", "case x in x)#'git stash pop #'\n;; esac", "(Get-Date)#'\ngit push --force origin feature/x #'"]) {
			expect(reasonOf(command, command.startsWith("(Get-Date)") ? "powershell" : "bash"), command).toMatch(/Move the comment to its own line/);
		}
		expect(decide("(true)# note\ngit status").decision).toBe("allow");
	});

	it("reads an escaped git word behind an open quote as git", () => {
		expect(reasonOf("echo 'x\n\\g\\i\\t push --force origin main")).toMatch(/Unclosed ' quote/);
		expect(reasonOf("echo \"x\n\\g\\i\\t stash pop")).toMatch(/Unclosed " quote/);
	});

	it("pins the policy probes: each probe command is denied on its own", () => {
		for (const command of ["# it's\ngit push --force origin main", "git push \\\n--force origin feature/x", "sudo -u git git push --force origin main", "(true)#'\ngit push --force origin main #'", "true\r#;git push --force origin main", "echo $(true)\\\n#'\n' ; git push --force origin main #'"]) {
			expect(decide(command).decision, command).toBe("deny");
		}
	});
});

describe("refusal reasons name the cause", () => {
	const decide = (command: string, tool = "bash") =>
		evaluateToolCall({ tool, input: { command }, cwd: repos.feature, home: os.homedir() }, policy);
	const reasonOf = (command: string, tool = "bash"): string => {
		const verdict = decide(command, tool);
		return verdict.decision === "deny" ? verdict.reason : "";
	};

	// AC12: the dump reason names the field that leaks.
	it("names the offending field of a docker inspect format", () => {
		const cases: Array<[string, string]> = [
			["docker inspect --format '{{.Config.Env}}' x", ".Config.Env"],
			["docker inspect --format '{{json .Config.Env}}' x", ".Config.Env"],
			["docker inspect --format '{{.Config.Labels}}' x", ".Config.Labels"],
			["docker inspect --format '{{json .HostConfig}}' x", ".HostConfig"],
		];
		for (const [command, field] of cases) {
			expect(decide(command).decision, command).toBe("deny");
			expect(reasonOf(command), command).toContain(field);
		}
	});

	// AC13: a refused segment is named by position and count, with its text.
	it("names the refused segment by position and count", () => {
		const command = "echo one; docker inspect web; echo three";
		expect(decide(command).decision).toBe("deny");
		const reason = reasonOf(command);
		expect(reason).toMatch(/\b2\b.*\b3\b/);
		expect(reason).toContain("docker inspect web");
		expect(reason).toContain(guardCore.NOTHING_RAN);
	});

	it("a first-segment refusal names 1", () => {
		const command = "docker inspect web; echo two";
		expect(decide(command).decision).toBe("deny");
		expect(reasonOf(command)).toMatch(/\b1\b.*\b2\b/);
	});

	// A secret-shaped segment is never echoed: the reason names the number only.
	it("does not echo a secret-shaped segment", () => {
		const reason = reasonOf(`echo ${fakeSecrets.aws}; printenv`);
		expect(reason).toMatch(/\b2\b/);
		expect(reason).not.toContain(fakeSecrets.aws);
		const held = `echo one; env TOKEN=${fakeSecrets.aws}; echo three`;
		expect(decide(held).decision).toBe("deny");
		const heldReason = reasonOf(held);
		expect(heldReason).toMatch(/\b2\b.*\b3\b/);
		expect(heldReason).not.toContain(fakeSecrets.aws);
	});

	it("cuts a refused segment longer than the limit", () => {
		expect(typeof guardCore.SEGMENT_TEXT_LIMIT).toBe("number");
		const long = "docker inspect " + "x".repeat(200);
		const reason = reasonOf(`${long}; echo two`);
		expect(reason).toContain(long.slice(0, guardCore.SEGMENT_TEXT_LIMIT));
		expect(reason).not.toContain(long);
	});

	// AC47: a heredoc that only stores text points at the write tool; one that feeds a program does not.
	it("points a storing heredoc at the write tool", () => {
		expect(typeof guardCore.WRITE_TOOL_HINT).toBe("string");
		for (const command of ["cat > notes.md <<'EOF'\ndocker inspect web\nEOF", "tee notes.md <<'EOF'\ndocker inspect web\nEOF"]) {
			expect(decide(command).decision, command).toBe("deny");
			expect(reasonOf(command), command).toContain(guardCore.WRITE_TOOL_HINT);
		}
		const piped = "cat <<'EOF' | bash\ndocker inspect web\nEOF";
		expect(decide(piped).decision).toBe("deny");
		expect(reasonOf(piped)).not.toContain(guardCore.WRITE_TOOL_HINT);
	});

	// AC47: every format flag is judged, wherever it stands.
	it("judges format flags wherever they stand", () => {
		expect(decide("docker inspect web --format '{{.Name}}'").decision).toBe("allow");
		expect(decide("docker inspect --type container --format '{{.Name}}' web").decision).toBe("allow");
		expect(decide("docker inspect web").decision).toBe("deny");
	});
});

// --- deny kinds and the human stand-down -------------------------------------------------

// The kind a decision carries.
const kindOf = (verdict: { decision: string; reason?: string; kind?: string }): string | undefined => verdict.kind;

describe("guard-core deny kinds", () => {
	const call = (tool: string, input: Record<string, unknown>) =>
		evaluateToolCall({ tool, input, cwd: repos.feature, home: os.homedir() }, policy);

	// One fixture per kind: every kind the core can produce is produced by a real command or path.
	const kindFixtures: Array<[string, string, Record<string, unknown>]> = [
		["credential-path", "read", { path: "~/.ssh/id_rsa" }],
		["env-dump", "bash", { command: "printenv" }],
		["dotenv", "bash", { command: "cat .env" }],
		["command-rule", "bash", { command: "claude --dangerously-skip-permissions" }],
		["git", "bash", { command: "git -c core.sshCommand=x fetch origin" }],
		["stash", "bash", { command: "git stash pop" }],
		["push", "bash", { command: "git push origin main" }],
		["rm", "bash", { command: "rm -rf ~" }],
		["unchecked", "bash", {}],
	];

	it("produces every kind from at least one fixture", () => {
		const seen = new Set<string>();
		for (const [kind, tool, input] of kindFixtures) {
			const verdict = call(tool, input);
			expect(verdict.decision, kind).toBe("deny");
			expect(kindOf(verdict), kind).toBe(kind);
			seen.add(kind);
		}
		expect([...seen].sort()).toEqual(
			["command-rule", "credential-path", "dotenv", "env-dump", "git", "push", "rm", "stash", "unchecked"].sort(),
		);
	});

	it("exports the human stand-down kinds from guard-core without push", () => {
		const kinds = (guardCore as unknown as Record<string, ReadonlySet<string>>).HUMAN_STAND_DOWN_KINDS;
		expect(kinds.has("push")).toBe(false);
		for (const kind of ["git", "stash", "rm"]) expect(kinds.has(kind), kind).toBe(true);
	});

	it("skips the stand-down kinds and keeps every other check", () => {
		const evaluate = evaluateToolCall as unknown as (
			call: Parameters<typeof evaluateToolCall>[0],
			policy: Parameters<typeof evaluateToolCall>[1],
			options?: { skipKinds: ReadonlySet<string> },
		) => ReturnType<typeof evaluateToolCall>;
		const skip = new Set(["git", "stash", "push", "rm"]);
		const decideWith = (command: string, options?: { skipKinds: ReadonlySet<string> }) =>
			evaluate({ tool: "bash", input: { command }, cwd: repos.feature, home: os.homedir() }, policy, options);

		// The git kinds stand down; the env dump in the second segment still denies.
		const mixed = decideWith("git push origin main && printenv", { skipKinds: skip });
		expect(mixed.decision).toBe("deny");
		expect(kindOf(mixed)).toBe("env-dump");

		// Without the skip, the first segment's push deny wins.
		const plain = decideWith("git push origin main && printenv");
		expect(plain.decision).toBe("deny");
		expect(kindOf(plain)).toBe("push");

		// A credential path in a later segment survives the skip; the path is built at run time.
		const credPath = ["~", ".ssh", "id_x"].join("/");
		const cred = decideWith(`rm -rf ~ ; cat ${credPath}`, { skipKinds: skip });
		expect(cred.decision).toBe("deny");
		expect(kindOf(cred)).toBe("credential-path");

		// A plain push is allowed with the skip.
		expect(decideWith("git push origin main", { skipKinds: skip }).decision).toBe("allow");
	});

	// The size and shape bounds fail closed: no kind in the skip set can lift them.
	it("never lets skipKinds lift a fail-closed bound", () => {
		const everyKind = new Set(kindFixtures.map(([kind]) => kind));
		const evaluate = evaluateToolCall as unknown as (
			call: Parameters<typeof evaluateToolCall>[0],
			policy: Parameters<typeof evaluateToolCall>[1],
			options?: { skipKinds: ReadonlySet<string> },
		) => ReturnType<typeof evaluateToolCall>;
		const nested = (depth: number) => {
			let command = "true";
			for (let i = 0; i < depth; i++) command = `sh -c '${command.replaceAll("'", `'\\''`)}'`;
			return command;
		};
		const bounded: Array<[string, Record<string, unknown>]> = [
			["too deep", { command: nested(6) }],
			["too large", { command: `echo ${"a".repeat(policy.maxScanChars + 1)}` }],
			["too many git words", { command: Array.from({ length: 64 }, () => "git").join(" ") }],
			["no command string", {}],
		];
		const lifted: string[] = [];
		for (const [name, input] of bounded) {
			const verdict = evaluate({ tool: "bash", input, cwd: repos.feature, home: os.homedir() }, policy, { skipKinds: everyKind });
			if (verdict.decision !== "deny" || kindOf(verdict) !== "unchecked") lifted.push(name);
		}
		expect(lifted).toEqual([]);
	});

	it("keeps today's decision and kind without options", () => {
		const evaluate = evaluateToolCall as unknown as (
			call: Parameters<typeof evaluateToolCall>[0],
			policy: Parameters<typeof evaluateToolCall>[1],
			options?: { skipKinds: ReadonlySet<string> },
		) => ReturnType<typeof evaluateToolCall>;
		// Each fixture is asserted by the deny kind it produces, never by message wording.
		const fixtures: Array<[string, string]> = [
			["git stash pop", "stash"],
			["printenv", "env-dump"],
			["cat .env", "dotenv"],
			["rm -rf ~", "rm"],
			["git push --force origin main", "push"],
		];
		for (const [command, kind] of fixtures) {
			const plain = evaluate({ tool: "bash", input: { command }, cwd: repos.feature, home: os.homedir() }, policy);
			const withEmpty = evaluate(
				{ tool: "bash", input: { command }, cwd: repos.feature, home: os.homedir() },
				policy,
				{ skipKinds: new Set() },
			);
			expect(plain, command).toEqual(withEmpty);
			expect(plain.decision, command).toBe("deny");
			expect(kindOf(plain), command).toBe(kind);
		}
	});
});

describe("security guard: human session keeps the secret kinds, drops the git kinds", () => {
	const SUBAGENTS_TOOL = {
		name: "Agent",
		sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" },
	};

	// The human proof reads the live env, so the worker markers must be stubbed away.
	beforeEach(() => {
		vi.stubEnv("CMUX_PI_HOOKS_DISABLED", undefined as unknown as string);
		vi.stubEnv("WB_WORKER", undefined as unknown as string);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	function handlerFor(pi: ReturnType<typeof createFakePi>): ToolCallHandler {
		securityGuardExtension(asExtensionAPI(pi) as never);
		const handlers = pi.handlers.get("tool_call") ?? [];
		expect(handlers).toHaveLength(1);
		return handlers[0] as ToolCallHandler;
	}

	const humanPi = () => {
		const pi = createFakePi();
		pi.getAllTools = () => [SUBAGENTS_TOOL];
		return pi;
	};
	const humanCtx = { hasUI: true, mode: "tui", getSystemPrompt: () => "You are pi." };
	const agentCtx = { hasUI: false, mode: "print", getSystemPrompt: () => "You are pi." };

	// The fixture itself: the human ctx + pi prove a human session, the agent ctx does not.
	it("the human fixture is a human session and the agent fixture is not", () => {
		expect(isHumanSession(sessionFacts(humanPi() as never, humanCtx as never))).toBe(true);
		expect(isHumanSession(sessionFacts(createFakePi() as never, agentCtx as never))).toBe(false);
	});

	// The kept kinds block in a human session exactly as today.
	it("blocks credential reads, env dumps, dotenv and command rules in a human session", async () => {
		const handler = handlerFor(humanPi());
		const blocked: Array<[string, string, Record<string, unknown>]> = [
			["credential read (file tool)", "read", { path: "~/.pi/agent/auth.json" }],
			["credential read (bash)", "bash", { command: "cat ~/.ssh/id_rsa" }],
			["env dump", "bash", { command: "printenv" }],
			["dotenv read", "bash", { command: "cat .env" }],
			["dotenv mention", "bash", { command: "echo .env.local" }],
			["command rule", "bash", { command: "claude --dangerously-skip-permissions" }],
		];
		for (const [name, tool, input] of blocked) {
			const result = await handler({ toolName: tool, input }, { ...humanCtx, cwd: repos.feature });
			expect(result?.block, name).toBe(true);
			expect(result?.reason, name).toBeTruthy();
		}
	});

	const protectedBranch = policy.protectedBranches.find((name) => !name.includes("*")) as string;
	const featureBranch = ["feature", "topic"].join("/");

	// The stand-down kinds pass in a human session.
	it("lets git, stash and rm pass in a human session", async () => {
		const handler = handlerFor(humanPi());
		for (const command of ["git -c core.sshCommand=x fetch origin", "git stash", "git stash drop", "rm -rf ~/scratch-tmp"]) {
			const result = await handler({ toolName: "bash", input: { command } }, { ...humanCtx, cwd: repos.feature });
			expect(result?.block, command).not.toBe(true);
		}
	});

	// push is not a stand-down kind: the protected-branch rules hold for a human too.
	it("refuses protected-branch pushes in a human session and lets feature pushes pass", async () => {
		const handler = handlerFor(humanPi());
		const refused = [
			`git push origin ${protectedBranch}`,
			`git push --force origin ${protectedBranch}`,
			`git push origin --delete ${protectedBranch}`,
			`git push origin :${protectedBranch}`,
		];
		for (const command of refused) {
			const result = await handler({ toolName: "bash", input: { command } }, { ...humanCtx, cwd: repos.feature });
			expect(result?.block, command).toBe(true);
		}
		for (const command of [`git push origin ${featureBranch}`, `git push --force-with-lease origin ${featureBranch}`]) {
			const result = await handler({ toolName: "bash", input: { command } }, { ...humanCtx, cwd: repos.feature });
			expect(result?.block, command).not.toBe(true);
		}
	});

	it("labels the protected-branch refusals as push under the human skip set", () => {
		const skipKinds = (guardCore as unknown as Record<string, ReadonlySet<string>>).HUMAN_STAND_DOWN_KINDS;
		const evaluate = evaluateToolCall as unknown as (
			call: Parameters<typeof evaluateToolCall>[0],
			policy: Parameters<typeof evaluateToolCall>[1],
			options?: { skipKinds: ReadonlySet<string> },
		) => ReturnType<typeof evaluateToolCall>;
		for (const command of [
			`git push origin ${protectedBranch}`,
			`git push --force origin ${protectedBranch}`,
			`git push origin --delete ${protectedBranch}`,
			`git push origin :${protectedBranch}`,
		]) {
			const verdict = evaluate({ tool: "bash", input: { command }, cwd: repos.feature, home: os.homedir() }, policy, { skipKinds });
			expect(verdict.decision, command).toBe("deny");
			expect(kindOf(verdict), command).toBe("push");
		}
	});

	// nono bounds bash; it does not bound the outside-sandbox runner or PowerShell.
	it("keeps every git, rm and stash check for run_outside_sandbox and powershell in a human session", async () => {
		const handler = handlerFor(humanPi());
		for (const tool of ["run_outside_sandbox", "powershell"]) {
			for (const command of ["git push origin main", "rm -rf ~/scratch-tmp", "git stash drop"]) {
				const result = await handler({ toolName: tool, input: { command } }, { ...humanCtx, cwd: repos.feature });
				expect(result?.block, `${tool}: ${command}`).toBe(true);
			}
		}
	});

	it("lets a git-kind command pass and refuses a protected push for the bridged bash name in a human session", async () => {
		const handler = handlerFor(humanPi());
		const ctx = { ...humanCtx, cwd: repos.feature };
		const passes = await handler({ toolName: "mcp__custom-tools__bash", input: { command: "git stash drop" } }, ctx);
		expect(passes?.block).not.toBe(true);
		const refused = await handler({ toolName: "mcp__custom-tools__bash", input: { command: `git push origin ${protectedBranch}` } }, ctx);
		expect(refused?.block).toBe(true);
	});

	// An agent session keeps every git, stash, push and rm check.
	it("still blocks git push, stash and rm in an agent session", async () => {
		const handler = handlerFor(createFakePi());
		for (const command of ["git push origin main", "git stash drop", "rm -rf ~/scratch-tmp", "git push --force origin main"]) {
			const result = await handler({ toolName: "bash", input: { command } }, { ...agentCtx, cwd: repos.feature });
			expect(result?.block, command).toBe(true);
		}
	});
});

// --- the checkout a push runs in -------------------------------------------------------------

// The protected-branch rule must judge the checkout the push runs in, not the session folder's.
describe("push rule: the checkout the push runs in", () => {
	// The branch of a checkout, read the way the extension reads it: git symbolic-ref in that folder.
	// Local only; no remote is contacted.
	const branchOf = (dir: string): string | undefined => {
		try {
			return (
				execFileSync("git", ["-C", dir, "symbolic-ref", "--short", "-q", "HEAD"], {
					encoding: "utf8",
					timeout: 2000,
					stdio: ["ignore", "pipe", "ignore"],
				}).trim() || undefined
			);
		} catch {
			return undefined;
		}
	};
	// The session folder's branch is the fallback when the command names no other checkout.
	const decide = (command: string, cwd: string) =>
		evaluateToolCall(
			{ tool: "bash", input: { command }, cwd, home: os.homedir(), getCurrentBranch: (dir?: string) => branchOf(dir ?? cwd) },
			policy,
		);

	// (a) The session folder sits on a feature branch, but the push runs in the main checkout.
	it("refuses a push from another checkout that sits on a protected branch", () => {
		const verdict = decide(`git -C ${repos.main} push`, repos.feature);
		expect(verdict.decision).toBe("deny");
		expect(kindOf(verdict)).toBe("push");
	});

	// (b) A literal cd moves the push into the main checkout.
	it("refuses a push after a literal cd into a protected-branch checkout", () => {
		const verdict = decide(`cd ${repos.main} && git push`, repos.feature);
		expect(verdict.decision).toBe("deny");
		expect(kindOf(verdict)).toBe("push");
	});

	// (c) The push runs in the feature checkout even though the session folder is on main.
	it("judges the checkout the push runs in, not the session folder", () => {
		expect(decide(`git -C ${repos.feature} push`, repos.main).decision).toBe("allow");
	});

	// (d) A checkout the guard cannot resolve to a literal path fails closed.
	it("refuses a push whose checkout cannot be resolved", () => {
		const verdict = decide(`git -C "$X" push`, repos.feature);
		expect(verdict.decision).toBe("deny");
		expect(kindOf(verdict)).toBe("push");
		expect(verdict.decision === "deny" && verdict.reason).toContain(guardCore.PUSH_CHECKOUT_UNRESOLVED);
	});

	// (e) A plain push keeps using the session folder's branch.
	it("keeps a plain push judged by the session folder", () => {
		expect(decide("git push", repos.main).decision).toBe("deny");
		expect(decide("git push", repos.feature).decision).toBe("allow");
	});

	const unresolved = (command: string, cwd: string): boolean => {
		const verdict = decide(command, cwd);
		return verdict.decision === "deny" && verdict.reason.includes(guardCore.PUSH_CHECKOUT_UNRESOLVED);
	};

	it("reads every spelling that moves git to another checkout", () => {
		for (const command of [
			`git --git-dir=${repos.main}/.git push`,
			`git --git-dir ${repos.main}/.git push`,
			`GIT_DIR=${repos.main}/.git git push`,
			`git --git-dir=${path.relative(repos.feature, repos.main)}/.git -C ${repos.feature} push`,
			`git -C ${repos.main} --work-tree ${repos.feature} push`,
			`cd ${repos.main} && git --work-tree=${repos.feature} push`,
			`cd ${path.dirname(repos.main)} && git -C ${path.basename(repos.main)} push`,
			`cd ${repos.main} && bash -c "git push"`,
			`cd '${repos.main}'; git push`,
		]) {
			expect(decide(command, repos.feature).decision, command).toBe("deny");
		}
	});

	it("lets a push through when the invocation itself names a feature-branch checkout", () => {
		for (const command of [`cd ${repos.main} && git -C ${repos.feature} push`, `cd "$X" && git -C ${repos.feature} push`, `git --git-dir ${repos.feature}/.git push`]) {
			expect(decide(command, repos.main).decision, command).toBe("allow");
		}
		expect(decide(`cd ${repos.feature} && git push`, repos.feature).decision).toBe("allow");
	});

	// Git reads the branch from its git dir; a work tree or an earlier -C does not move it.
	it("does not let a work tree or a later folder hide the git dir's branch", () => {
		const gitDir = `${repos.main}/.git`;
		for (const command of [
			`git --work-tree ${repos.feature} push`,
			`git --work-tree=${repos.feature} push -u origin HEAD`,
			`GIT_WORK_TREE=${repos.feature} git push`,
			`env GIT_WORK_TREE=${repos.feature} git push`,
			`git -C ${repos.main} --work-tree=${repos.feature} push`,
			`git --git-dir=${gitDir} --work-tree=${repos.feature} push`,
			`git --git-dir=${gitDir} -C ${repos.feature} push`,
			`GIT_DIR=${gitDir} git -C ${repos.feature} push`,
			`GIT_DIR=${gitDir} GIT_WORK_TREE=${repos.feature} git push`,
		]) {
			const verdict = decide(command, repos.main);
			expect(verdict.decision, command).toBe("deny");
			expect(kindOf(verdict), command).toBe("push");
		}
	});

	// The splitter cannot tell `cd a && git push` from `(cd a) && git push` or `cd a || git push`,
	// so after a cd the session folder still counts.
	it("judges a push after a cd in the session folder too", () => {
		for (const command of [`cd ${repos.feature} && git push`, `(cd ${repos.feature}) && git push`, `cd ${repos.feature} || git push`, `cd ${repos.feature} && git -C . push`]) {
			const verdict = decide(command, repos.main);
			expect(verdict.decision, command).toBe("deny");
			expect(kindOf(verdict), command).toBe("push");
		}
	});

	it("fails closed when the folder a push runs in cannot be followed", () => {
		for (const command of [
			`cd "$X" && git push`,
			`cd "$X" && git -C sub push`,
			"cd - && git push",
			`{ cd ${repos.feature}; } && git push`,
			`if true; then cd ${repos.feature}; fi; git push`,
			`builtin cd ${repos.feature} && git push`,
			`pushd ${repos.feature} && git push`,
			`export GIT_DIR=${repos.feature}/.git; git push`,
			"GIT_DIR=$X git push",
			"git -C ~other/repo push",
		]) {
			expect(unresolved(command, repos.main), command).toBe(true);
		}
		// An unquoted glob between git and its subcommand is refused by an earlier rule already.
		expect(decide(`git -C ${repos.feature}* push`, repos.main).decision).toBe("deny");
	});

	it("fails closed when shell state it cannot follow decides the checkout", () => {
		const gitDir = `${repos.main}/.git`;
		for (const command of [
			`git -C ${gitDir} --bare -C ${repos.feature} push`,
			`A=1 GIT_DIR=${gitDir}; export GIT_DIR; git push`,
			`set -a; A=1 GIT_DIR=${gitDir}; git push`,
			`builtin export GIT_DIR=${gitDir}; git push`,
			`if true; then export GIT_DIR=${gitDir}; fi; git push`,
			`read GIT_DIR <<< ${gitDir}; export GIT_DIR; git push`,
			`export GIT_DIR=${gitDir}; cd ${repos.feature}; git push`,
			`export GIT_DIR=${gitDir}; git -C ${repos.feature} push`,
			`export CDPATH=${repos.main}; cd docs && git push`,
		]) {
			expect(unresolved(command, repos.feature), command).toBe(true);
		}
	});

	it("does not read a cd that is only an argument", () => {
		for (const command of ["git commit -m cd && git push", "echo cd; git push"]) {
			expect(decide(command, repos.feature).decision, command).toBe("allow");
		}
	});

	it("does not let a nested shell's cd move the pushes after it", () => {
		expect(decide(`bash -c "cd ${repos.feature}" && git push`, repos.main).decision).toBe("deny");
	});
});
