import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSubagentContext } from "../.pi/extensions/lib/delegations.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import { systemTempRoots } from "../.pi/extensions/lib/extension-helpers.ts";
import * as rolesLib from "../.pi/extensions/lib/model-roles.ts";
import { leadEvidence } from "../.pi/extensions/lib/sandbox-bash.ts";
import {
	GUARD_EXTENSIONS,
	MAX_ROLE_PROMPT_BYTES,
	readRoleSystemPrompt,
	rolePromptDecision,
	rolePromptProblem,
	roleSafetyBlock,
} from "../.pi/extensions/lib/role-system-prompt.ts";

// The reader and the decision take an injected context (home, agentDir, tempRoots):
// fixtures live in os.tmpdir(), so the default temp roots would reject every fixture.
// One case keeps the default temp roots to prove that rejection.
interface PromptCtx {
	home: string;
	agentDir: string;
	tempRoots: readonly string[];
}

let tmpDirs: string[] = [];

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-role-prompt-"));
	tmpDirs.push(dir);
	return dir;
}

// The real ~/.pi/agent and the real local roles file must never leak into a test:
// every in-process load sees fixture paths, restored afterwards.
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "PI_MODEL_ROLES_LOCAL", "CMUX_PI_HOOKS_DISABLED", "CMUX_PI_ROLE", "WB_WORKER", "ORCA_TERMINAL_HANDLE"] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
	savedEnv = {};
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	process.env.PI_MODEL_ROLES_LOCAL = path.join(tmpDir(), "absent.local.json");
	// The fixtures live in os.tmpdir(), under the real temp roots: without the spy the
	// agent-writable-root rejection would refuse every fixture. Each case that needs
	// writable roots spies the namespace itself.
	vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([]);
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	vi.restoreAllMocks();
	for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
	tmpDirs = [];
});

/** A project root with `.pi/agents/r/` and a home dir, both fresh and empty. */
function fixtureRoot(): { root: string; proj: string; agentsDir: string; home: string } {
	const root = tmpDir();
	const proj = path.join(root, "proj");
	const agentsDir = path.join(proj, ".pi", "agents", "r");
	fs.mkdirSync(agentsDir, { recursive: true });
	const home = path.join(root, "home");
	fs.mkdirSync(home, { recursive: true });
	return { root, proj, agentsDir, home };
}

/** A context whose temp roots are empty: fixtures live in os.tmpdir(). */
function ctxFor(home: string, proj: string, tempRoots: readonly string[] = []): PromptCtx {
	return { home, agentDir: path.join(proj, ".pi", "agent"), tempRoots };
}

function writePrompt(file: string, text = "ROLE TEXT\n", mode = 0o600): void {
	fs.writeFileSync(file, text);
	fs.chmodSync(file, mode);
}

/** The reader must never throw to callers: every problem comes back as { problem }. */
function readNoThrow(value: string, ctx: PromptCtx): { file?: string; text?: string; problem?: string } {
	let result: { file?: string; text?: string; problem?: string };
	expect(() => {
		result = readRoleSystemPrompt(value, ctx);
	}).not.toThrow();
	return result!;
}

describe("readRoleSystemPrompt accepts a safe file", () => {
	it("returns the text and the real path for a mode-600 file", () => {
		const f = fixtureRoot();
		const file = path.join(f.agentsDir, "SYSTEM.md");
		writePrompt(file, "Answer every message with PROBE-OK.\n");
		const result = readNoThrow(file, ctxFor(f.home, f.proj));
		expect(result.problem).toBeUndefined();
		expect(result.text).toBe("Answer every message with PROBE-OK.\n");
		expect(result.file).toBe(fs.realpathSync(file));
	});

	it("accepts mode 644 as well as 600", () => {
		const f = fixtureRoot();
		const file = path.join(f.agentsDir, "SYSTEM.md");
		writePrompt(file, "text\n", 0o644);
		const result = readNoThrow(file, ctxFor(f.home, f.proj));
		expect(result.problem).toBeUndefined();
		expect(result.text).toBe("text\n");
	});

	it("expands ~/ against the injected home", () => {
		const f = fixtureRoot();
		const agentsDir = path.join(f.home, ".pi", "agents", "r");
		fs.mkdirSync(agentsDir, { recursive: true });
		const file = path.join(agentsDir, "SYSTEM.md");
		writePrompt(file, "home text\n");
		const result = readNoThrow("~/.pi/agents/r/SYSTEM.md", ctxFor(f.home, f.proj));
		expect(result.problem).toBeUndefined();
		expect(result.text).toBe("home text\n");
		expect(result.file).toBe(fs.realpathSync(file));
	});

	it("accepts a file at exactly the size cap", () => {
		expect(MAX_ROLE_PROMPT_BYTES).toBe(64 * 1024);
		const f = fixtureRoot();
		const file = path.join(f.agentsDir, "SYSTEM.md");
		writePrompt(file, "a".repeat(MAX_ROLE_PROMPT_BYTES));
		const result = readNoThrow(file, ctxFor(f.home, f.proj));
		expect(result.problem).toBeUndefined();
		expect(result.text).toHaveLength(MAX_ROLE_PROMPT_BYTES);
	});
});

describe("readRoleSystemPrompt rejects an unsafe file", () => {
	it("returns a problem, never throws, for each unsafe file", () => {
		const cases: [string, (f: ReturnType<typeof fixtureRoot>) => { value: string; ctx?: PromptCtx }, RegExp][] = [
			[
				"missing file",
				(f) => ({ value: path.join(f.agentsDir, "SYSTEM.md") }),
				/missing|not found|ENOENT|does not exist|unreadable/i,
			],
			[
				"symlink as the last component",
				(f) => {
					const target = path.join(f.proj, "target.md");
					writePrompt(target, "elsewhere\n");
					const file = path.join(f.agentsDir, "SYSTEM.md");
					fs.symlinkSync(target, file);
					return { value: file };
				},
				/symlink/i,
			],
			[
				"symlinked parent whose real path leaves the agents entry",
				(f) => {
					const outside = path.join(f.root, "outside");
					fs.mkdirSync(outside, { recursive: true });
					writePrompt(path.join(outside, "SYSTEM.md"), "escaped\n");
					fs.symlinkSync(outside, path.join(f.proj, ".pi", "agents", "escape"));
					return { value: path.join(f.proj, ".pi", "agents", "escape", "SYSTEM.md") };
				},
				/agents|protected/i,
			],
			[
				"directory",
				(f) => {
					const file = path.join(f.agentsDir, "SYSTEM.md");
					fs.mkdirSync(file);
					return { value: file };
				},
				/regular file|directory|not a regular/i,
			],
			[
				"FIFO",
				(f) => {
					const file = path.join(f.agentsDir, "SYSTEM.md");
					// node has no mkfifoSync; the mkfifo binary creates the FIFO
					execFileSync("mkfifo", [file]);
					return { value: file };
				},
				/fifo|pipe|regular file|not a regular/i,
			],
			[
				"foreign owner",
				(f) => {
					const file = path.join(f.agentsDir, "SYSTEM.md");
					writePrompt(file, "text\n");
					const realUid = process.getuid?.() ?? 0;
					vi.spyOn(process, "getuid").mockReturnValue(realUid + 1);
					return { value: file };
				},
				/uid|owner/i,
			],
			[
				"group-writable mode 664",
				(f) => {
					const file = path.join(f.agentsDir, "SYSTEM.md");
					writePrompt(file, "text\n", 0o664);
					return { value: file };
				},
				/mode|writable/i,
			],
			[
				"other-writable mode 646",
				(f) => {
					const file = path.join(f.agentsDir, "SYSTEM.md");
					writePrompt(file, "text\n", 0o646);
					return { value: file };
				},
				/mode|writable/i,
			],
			[
				"two hard links",
				(f) => {
					const file = path.join(f.agentsDir, "SYSTEM.md");
					writePrompt(file, "text\n");
					fs.linkSync(file, path.join(f.agentsDir, "SYSTEM.hard.md"));
					return { value: file };
				},
				/link|nlink/i,
			],
			[
				"more than 64 KiB",
				(f) => {
					const file = path.join(f.agentsDir, "SYSTEM.md");
					writePrompt(file, "a".repeat(MAX_ROLE_PROMPT_BYTES + 1));
					return { value: file };
				},
				/size|too large|bytes|64/i,
			],
			[
				"whitespace only",
				(f) => {
					const file = path.join(f.agentsDir, "SYSTEM.md");
					writePrompt(file, "   \n\t \n");
					return { value: file };
				},
				/empty|blank/i,
			],
			[
				"NUL byte",
				(f) => {
					const file = path.join(f.agentsDir, "SYSTEM.md");
					writePrompt(file, "ok\u0000text\n");
					return { value: file };
				},
				/NUL|null/i,
			],
			[
				"path outside any agents entry",
				(f) => {
					const file = path.join(f.proj, "docs", "SYSTEM.md");
					fs.mkdirSync(path.dirname(file), { recursive: true });
					writePrompt(file, "text\n");
					return { value: file };
				},
				/agents|protected/i,
			],
			[
				"path under a temp root",
				(f) => {
					const file = path.join(f.agentsDir, "SYSTEM.md");
					writePrompt(file, "text\n");
					// the default temp roots reject every fixture in os.tmpdir()
					return { value: file, ctx: ctxFor(f.home, f.proj, systemTempRoots()) };
				},
				/temp/i,
			],
		];
		for (const [label, make, reason] of cases) {
			const f = fixtureRoot();
			const { value, ctx } = make(f);
			const result = readNoThrow(value, ctx ?? ctxFor(f.home, f.proj));
			expect(typeof result.problem, label).toBe("string");
			expect(result.problem!.length, label).toBeGreaterThan(0);
			expect(result.text, label).toBeUndefined();
			expect(result.problem, label).toMatch(reason);
			// the foreign-owner case mocks getuid; every later case must see the real
			// uid, and the writable-roots spy must survive the reset
			vi.restoreAllMocks();
			vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([]);
		}
	});
});

describe("readRoleSystemPrompt rejects an agent-writable location", () => {
	/** A prompt file whose real path lands under a root the agent can write, reached through a symlinked parent. */
	function symlinkedInto(realDir: string, f: ReturnType<typeof fixtureRoot>): string {
		fs.mkdirSync(realDir, { recursive: true });
		writePrompt(path.join(realDir, "SYSTEM.md"), "swapped\n");
		fs.symlinkSync(realDir, path.join(f.proj, ".pi", "agents", "escape"));
		return path.join(f.proj, ".pi", "agents", "escape", "SYSTEM.md");
	}

	it("rejects a prompt whose real path lands under an agent-writable root", () => {
		const f = fixtureRoot();
		const sandbox = path.join(f.root, "sandbox");
		const value = symlinkedInto(path.join(sandbox, ".pi", "agents", "r"), f);
		vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([fs.realpathSync(sandbox)]);
		const result = readNoThrow(value, ctxFor(f.home, f.proj));
		expect(result.problem).toMatch(/writable/i);
		expect(result.text).toBeUndefined();
	});

	it("rejects a prompt whose real path lands under the cmux cache root", () => {
		const f = fixtureRoot();
		const value = symlinkedInto(path.join(f.home, "Library", "Caches", "cmux", ".pi", "agents", "r"), f);
		const result = readNoThrow(value, ctxFor(f.home, f.proj));
		expect(result.problem).toMatch(/writable/i);
		expect(result.text).toBeUndefined();
	});
});

describe("roleSafetyBlock", () => {
	it("is the fixed block with the five rules and the role name", () => {
		const block = roleSafetyBlock("copywriter");
		expect(block.startsWith("<role_safety>\n")).toBe(true);
		expect(block.trimEnd().endsWith("</role_safety>")).toBe(true);
		expect(block).toContain('"copywriter"');
		expect(block).toContain("Never read .env files");
		expect(block).toContain("destructive or outward-facing action");
		expect(block).toContain("Never spawn subagents or boot workers");
		expect(block).toContain("Tool guards and the sandbox are code");
		expect(block).toContain("Report results faithfully");
	});

	it("pattern-checks the role name", () => {
		for (const bad of ["Bad Name", "R", "", "a;b", "$(id)", "r".repeat(33)]) {
			expect(() => roleSafetyBlock(bad), JSON.stringify(bad)).toThrow();
		}
		expect(() => roleSafetyBlock("copy-edit")).not.toThrow();
	});
});

describe("rolePromptProblem", () => {
	it("is undefined for a role without systemPrompt", () => {
		const raw = {
			roles: {
				lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				implementation: { description: "Writes the code.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				research: { description: "Reads and reports.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
			},
		};
		const roles = rolesLib.validateModelRoles(raw, "f.json");
		expect(rolePromptProblem(roles, "lead")).toBeUndefined();
	});

	it("returns the file problem for a role whose prompt file is missing", () => {
		const dir = tmpDir();
		const raw = {
			roles: {
				lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				implementation: { description: "Writes the code.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				research: { description: "Reads and reports.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				r: {
					description: "Test role.",
					model: "claude-bridge/claude-sonnet-5-5",
					thinking: "medium",
					systemPrompt: path.join(dir, "absent", "SYSTEM.md"),
				},
			},
		};
		const roles = rolesLib.validateModelRoles(raw, "f.json");
		const problem = rolePromptProblem(roles, "r");
		expect(typeof problem).toBe("string");
		expect(problem!.length).toBeGreaterThan(0);
	});
});

describe("rolePromptDecision", () => {
	/** A fixture with a valid prompt file and a roles file that names role "r" and "plain". */
	function decisionFixture(opts: { promptFile?: boolean; rolesFile?: "valid" | "broken" } = {}) {
		const root = tmpDir();
		const proj = path.join(root, "proj");
		const agentsDir = path.join(proj, ".pi", "agents", "r");
		fs.mkdirSync(agentsDir, { recursive: true });
		const home = path.join(root, "home");
		fs.mkdirSync(home, { recursive: true });
		if (opts.promptFile !== false) writePrompt(path.join(agentsDir, "SYSTEM.md"), "ROLE TEXT\n");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		const roles: Record<string, unknown> = {
			lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
			review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
			implementation: { description: "Writes the code.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
			research: { description: "Reads and reports.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
			r: { description: "Test role.", model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" },
			plain: { description: "No prompt.", model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" },
		};
		if (opts.promptFile !== false) (roles.r as Record<string, unknown>).systemPrompt = path.join(agentsDir, "SYSTEM.md");
		const rolesFile = path.join(agentDir, "model-roles.json");
		if (opts.rolesFile === "broken") fs.writeFileSync(rolesFile, "{ not json");
		else fs.writeFileSync(rolesFile, JSON.stringify({ roles }));
		// the decision may read the paths from the injected env or from process.env
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const env: NodeJS.ProcessEnv = {
			PI_CODING_AGENT_DIR: agentDir,
			PI_MODEL_ROLES_LOCAL: path.join(root, "absent.local.json"),
		};
		const ctx: PromptCtx = { home, agentDir, tempRoots: [] };
		return {
			ctx,
			env: (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ...env, ...extra }),
		};
	}

	const SUBAGENT_BASE =
		'<active_agent name="r"/>\n\nYou are a pi coding agent sub-agent.\nYou have been invoked to handle a specific task autonomously.\n\n# Environment\nWorking directory: /work\nNot a git repository\nPlatform: darwin\n\nBODY TEXT';

	it("forces the role prompt for a subagent whose tag names a role with its own prompt", () => {
		const f = decisionFixture();
		const decision = rolePromptDecision({ basePrompt: SUBAGENT_BASE, role: "r", env: f.env(), cwd: "/work", ctx: f.ctx });
		expect(decision.kind).toBe("prompt");
		const text = (decision as { text: string }).text;
		// the tag stays line 1 and appears exactly once
		expect(text.startsWith('<active_agent name="r"/>')).toBe(true);
		expect(text.split('<active_agent name="').length - 1).toBe(1);
		expect(text).toContain("ROLE TEXT\n");
		expect(text).toContain(roleSafetyBlock("r"));
		expect(text).not.toContain("BODY TEXT");
	});

	it("rejects a prompt that holds the tag twice: an append-mode child is not the subagent path", () => {
		const f = decisionFixture();
		const base = `${SUBAGENT_BASE}\n\n<active_agent name="r"/>\nmore`;
		const decision = rolePromptDecision({ basePrompt: base, role: "r", env: f.env(), cwd: "/work", ctx: f.ctx });
		expect(decision.kind).toBe("none");
	});

	it("lowercases the tag name before the role lookup", () => {
		const f = decisionFixture();
		const base = SUBAGENT_BASE.replace('<active_agent name="r"/>', '<active_agent name="R"/>');
		const decision = rolePromptDecision({ basePrompt: base, role: "r", env: f.env(), cwd: "/work", ctx: f.ctx });
		expect(decision.kind).toBe("prompt");
		const text = (decision as { text: string }).text;
		expect(text.startsWith("<active_agent")).toBe(true);
		expect(text.split('<active_agent name="').length - 1).toBe(1);
	});

	it("forces the role prompt for a cmux worker without the subagent tag", () => {
		const f = decisionFixture();
		const decision = rolePromptDecision({
			basePrompt: "You are a helpful agent.",
			role: "r",
			env: f.env({ CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_ROLE: "r" }),
			cwd: "/work",
			ctx: f.ctx,
		});
		expect(decision.kind).toBe("prompt");
		const text = (decision as { text: string }).text;
		// no tag is added: the worker's classification stays as today
		expect(text).not.toContain("<active_agent");
		expect(text).toContain("ROLE TEXT\n");
		expect(text).toContain(roleSafetyBlock("r"));
	});

	it("leaves the cmux path alone without the worker marker, with a malformed role, or under a subagent tag", () => {
		const f = decisionFixture();
		// no worker marker
		expect(
			rolePromptDecision({ basePrompt: "You are a helpful agent.", role: "r", env: f.env({ CMUX_PI_ROLE: "r" }), cwd: "/work", ctx: f.ctx }).kind,
		).toBe("none");
		// malformed role value
		expect(
			rolePromptDecision({
				basePrompt: "You are a helpful agent.",
				role: "r",
				env: f.env({ CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_ROLE: "Bad Role" }),
				cwd: "/work",
				ctx: f.ctx,
			}).kind,
		).toBe("none");
		// a subagent tag inside a worker: the env path does not apply
		const tagged = '<active_agent name="plain"/>\n\nYou are a pi coding agent sub-agent.\n';
		expect(
			rolePromptDecision({
				basePrompt: tagged,
				role: "plain",
				env: f.env({ CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_ROLE: "r" }),
				cwd: "/work",
				ctx: f.ctx,
			}).kind,
		).toBe("none");
	});

	it("falls back to none without a tag and without the worker marker", () => {
		const f = decisionFixture();
		const decision = rolePromptDecision({ basePrompt: "You are a helpful agent.", role: "r", env: f.env(), cwd: "/work", ctx: f.ctx });
		expect(decision.kind).toBe("none");
	});

	it("falls back to none when the roles file cannot be read", () => {
		const f = decisionFixture({ rolesFile: "broken" });
		const decision = rolePromptDecision({ basePrompt: SUBAGENT_BASE, role: "r", env: f.env(), cwd: "/work", ctx: f.ctx });
		expect(decision.kind).toBe("none");
	});

	it("keeps the subagent classification of the forced prompt", () => {
		const f = decisionFixture();
		const decision = rolePromptDecision({ basePrompt: SUBAGENT_BASE, role: "r", env: f.env(), cwd: "/work", ctx: f.ctx });
		expect(decision.kind).toBe("prompt");
		const text = (decision as { text: string }).text;
		// the tag is line 1, so both classifiers still see a subagent
		expect(text.split("\n")[0]).toBe('<active_agent name="r"/>');
		expect(isSubagentContext({ getSystemPrompt: () => text })).toBe(true);
		const evidence = leadEvidence({
			env: {},
			hasUI: true,
			mode: "tui",
			tools: [{ name: "Agent", sourceInfo: { path: "/opt/pi-subagents/agent-tool.js" } }],
			systemPrompt: text,
		});
		expect(evidence.ok).toBe(false);
		expect(evidence.ok === false && evidence.missing).toMatch(/subagent/i);
	});
});

describe("GUARD_EXTENSIONS drift pin", () => {
	// A new guard extension must be added to GUARD_EXTENSIONS in
	// .pi/extensions/lib/role-system-prompt.ts, next to the existing entries: a role
	// definition may not strip any extension listed there. This test pins every
	// listed name to a real file under .pi/extensions/, so the list cannot name an
	// extension that does not exist (a renamed or deleted guard would otherwise
	// silently stop being protected).
	it("names only extensions that exist under .pi/extensions/", () => {
		const dir = path.resolve(import.meta.dirname, "../.pi/extensions");
		const present = new Set(fs.readdirSync(dir));
		expect(GUARD_EXTENSIONS.length).toBeGreaterThan(0);
		for (const name of GUARD_EXTENSIONS) {
			expect(present.has(`${name}.ts`), name).toBe(true);
		}
	});
});

describe("header drift against the installed pi-subagents", () => {
	const DIST = path.resolve(import.meta.dirname, "../.pi/npm/node_modules/@tintinweb/pi-subagents/dist/prompts.js");
	const installed = fs.existsSync(DIST);

	const BODY = "ROLE-BODY-MARKER-9f3k\nDo the task.";

	async function buildReplacePrompt(extras: Record<string, unknown>): Promise<string> {
		const mod = (await import(pathToFileURL(DIST).href)) as {
			buildAgentPrompt: (config: unknown, cwd: string, env: unknown, parent?: string, extras?: unknown) => string;
		};
		return mod.buildAgentPrompt(
			{ name: "r", promptMode: "replace", systemPrompt: BODY },
			"/work",
			{ isGitRepo: false, branch: "", platform: "darwin" },
			undefined,
			extras,
		);
	}

	const variants: [string, Record<string, unknown>][] = [
		["plain", {}],
		["with worktreeBase", { worktreeBase: "/main/checkout" }],
		["with workflowChild", { workflowChild: true }],
		["with worktreeBase and workflowChild", { worktreeBase: "/main/checkout", workflowChild: true }],
	];

	for (const [label, extras] of variants) {
		it.skipIf(!installed)(`the forced prompt keeps exactly the ${label} header and drops the body`, async () => {
			const root = tmpDir();
			const proj = path.join(root, "proj");
			const agentsDir = path.join(proj, ".pi", "agents", "r");
			fs.mkdirSync(agentsDir, { recursive: true });
			writePrompt(path.join(agentsDir, "SYSTEM.md"), "ROLE TEXT\n");
			const agentDir = path.join(root, "agent");
			fs.mkdirSync(agentDir, { recursive: true });
			const roles = {
				lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				implementation: { description: "Writes the code.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				research: { description: "Reads and reports.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
				r: {
					description: "Test role.",
					model: "claude-bridge/claude-sonnet-5-5",
					thinking: "medium",
					systemPrompt: path.join(agentsDir, "SYSTEM.md"),
				},
			};
			fs.writeFileSync(path.join(agentDir, "model-roles.json"), JSON.stringify({ roles }));
			process.env.PI_CODING_AGENT_DIR = agentDir;

			const out = await buildReplacePrompt(extras);
			// the header is exactly the text before the agent body
			const headerEnd = out.indexOf(`\n\n${BODY}`);
			expect(headerEnd).toBeGreaterThan(0);
			const header = out.slice(0, headerEnd);
			expect(header.startsWith('<active_agent name="r"/>')).toBe(true);

			const decision = rolePromptDecision({
				basePrompt: out,
				role: "r",
				env: { PI_CODING_AGENT_DIR: agentDir, PI_MODEL_ROLES_LOCAL: path.join(root, "absent.local.json") },
				cwd: "/work",
				ctx: { home: path.join(root, "home"), agentDir, tempRoots: [] },
			});
			// a header that does not parse gives refuse, so kind must be prompt
			expect(decision.kind).toBe("prompt");
			const text = (decision as { text: string }).text;
			expect(text.startsWith(header)).toBe(true);
			expect(text).not.toContain(BODY);
		});
	}
});