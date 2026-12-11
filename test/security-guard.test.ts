import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import securityGuardExtension from "../.pi/extensions/security-guard.ts";
import { canonicalToolName, checkPolicy, evaluateToolCall } from "../.pi/security/guard-core.ts";
import * as guardCore from "../.pi/security/guard-core.ts";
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
