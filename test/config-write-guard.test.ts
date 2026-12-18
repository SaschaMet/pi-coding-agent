import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import configWriteGuard from "../.pi/extensions/config-write-guard.ts";
import skillAuditGateExtension from "../.pi/extensions/skill-audit-gate.ts";
import * as approvalsModule from "../.pi/extensions/lib/outside-approvals.ts";
import {
	asExtensionAPI,
	createFakePi,
	createFakeUi,
	type FakePi,
} from "./helpers/fake-pi.ts";

// The approvals store module is imported statically now; the local shape keeps
// the test's optional-call style while the module is the real one.
interface ApprovalsModule {
	approvalsDir?: () => string;
}

function loadApprovals(): ApprovalsModule {
	return approvalsModule as unknown as ApprovalsModule;
}

// All fixtures live under os.tmpdir(): the sandbox denies creating .pi folders inside
// the repo itself. A .pi folder under the session's own cwd is still live config, the
// agent dir counts even under temp, and a .pi shape under temp outside the cwd is a
// staging copy the guard lets pass.
let base: string;
let cwd: string;
let agentDir: string;
let previousAgentDir: string | undefined;
let previousHooksDisabled: string | undefined;
let previousSpawnMarker: string | undefined;
let previousLeadMarker: string | undefined;

type Ctx = Record<string, unknown>;

function makeCtx(overrides: Ctx = {}): Ctx {
	return {
		cwd,
		hasUI: false,
		sessionManager: { getBranch: () => [] },
		...overrides,
	};
}

function guard() {
	const pi = createFakePi();
	configWriteGuard(asExtensionAPI(pi));
	return pi;
}

async function toolCall(
	pi: FakePi & Record<string, any>,
	toolName: string,
	input: Record<string, unknown>,
	ctx: Ctx = makeCtx(),
	event: Record<string, unknown> = {},
) {
	for (const handler of pi.handlers.get("tool_call") ?? []) {
		const result = await handler({ toolName, input, ...event }, ctx);
		if (result) return result;
	}
	return undefined;
}

async function sessionStart(pi: FakePi & Record<string, any>, ctx: Ctx) {
	for (const handler of pi.handlers.get("session_start") ?? []) {
		await handler({}, ctx);
	}
}

/**
 * A UI whose select answers from a queue; once the queue runs dry it answers
 * undefined, so a dialog the test did not plan for fails the call instead of
 * silently passing.
 */
function answeringUi(...answers: Array<string | undefined>) {
	const queue = [...answers];
	const select = vi.fn(async () => queue.shift());
	return { ...createFakeUi(), select };
}

function selectCalls(ui: { select: unknown }) {
	return (ui.select as unknown as { mock: { calls: unknown[][] } }).mock.calls;
}

const projectProtected = () => path.join(cwd, ".pi", "extensions", "a.ts");
const agentProtected = () => path.join(agentDir, "nono", "pi-bash.json");
// A .pi shape outside the temp roots, never created: the guard resolves the tail.
const otherRepoProtected = () =>
	path.join(os.homedir(), "cfg-write-guard-other-repo", ".pi", "settings.json");

beforeEach(() => {
	base = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-write-guard-"));
	cwd = path.join(base, "repo");
	agentDir = path.join(base, "agent");
	fs.mkdirSync(path.join(cwd, ".pi", "extensions"), { recursive: true });
	fs.writeFileSync(projectProtected(), "// ext\n");
	fs.mkdirSync(path.join(agentDir, "nono"), { recursive: true });
	fs.writeFileSync(agentProtected(), "{}\n");
	// The guard must key its agent-dir rule off the configured agent dir, never the
	// developer's real one.
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	// The guard reads the agent-started markers from the live env: the suite must not see an
	// ambient marker (a cmux lead's own shell holds them), or every fake session looks like
	// an agent-started one and never reaches a dialog.
	previousHooksDisabled = process.env.CMUX_PI_HOOKS_DISABLED;
	delete process.env.CMUX_PI_HOOKS_DISABLED;
	previousSpawnMarker = process.env.PI_AGENT_SPAWNED;
	delete process.env.PI_AGENT_SPAWNED;
	previousLeadMarker = process.env.CMUX_PI_LEAD;
	delete process.env.CMUX_PI_LEAD;
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	if (previousHooksDisabled === undefined) delete process.env.CMUX_PI_HOOKS_DISABLED;
	else process.env.CMUX_PI_HOOKS_DISABLED = previousHooksDisabled;
	if (previousSpawnMarker === undefined) delete process.env.PI_AGENT_SPAWNED;
	else process.env.PI_AGENT_SPAWNED = previousSpawnMarker;
	if (previousLeadMarker === undefined) delete process.env.CMUX_PI_LEAD;
	else process.env.CMUX_PI_LEAD = previousLeadMarker;
	fs.rmSync(base, { recursive: true, force: true });
});

describe("config write guard extension", () => {
	it("registers one tool_call and one session_start handler, once per extension object", () => {
		const pi = guard();
		expect(pi.handlers.get("tool_call")?.length).toBe(1);
		expect(pi.handlers.get("session_start")?.length).toBe(1);

		configWriteGuard(asExtensionAPI(pi));
		expect(pi.handlers.get("tool_call")?.length).toBe(1);
	});

	it("lets non-protected file writes through without a dialog", async () => {
		const pi = guard();
		const ui = answeringUi("No");

		expect(
			await toolCall(pi, "write", { path: "src/x.ts" }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(
			await toolCall(pi, "edit", { path: path.join(base, "notes.md"), edits: [] }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		// A file directly inside .pi that is not a protected entry stays writable.
		expect(
			await toolCall(pi, "write", { path: ".pi/skills-notes.md" }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(ui.select).not.toHaveBeenCalled();
	});

	it("never blocks read-only or shell tools on protected paths", async () => {
		const pi = guard();
		const ui = answeringUi("No");

		expect(
			await toolCall(pi, "read", { path: projectProtected() }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(
			await toolCall(pi, "grep", { pattern: "x", path: path.join(cwd, ".pi") }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(
			await toolCall(pi, "bash", { command: "perl -pi -e s/a/a/ .pi/nono/pi-bash.json" }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(ui.select).not.toHaveBeenCalled();
	});

	it("asks before writing the project's protected config and blocks on No", async () => {
		const pi = guard();
		const ui = answeringUi("No");

		const result = await toolCall(pi, "write", { path: projectProtected() }, makeCtx({ hasUI: true, ui }));

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/^config-write-guard: /);
		expect(result?.reason).toContain("declined write");
		expect(result?.reason).toContain(".pi/extensions/a.ts");
		expect(result?.reason).not.toContain("NEEDS_HUMAN");
		expect(ui.select).toHaveBeenCalledTimes(1);
		const [prompt, options, opts] = selectCalls(ui)[0] as [string, string[], { timeout?: number }];
		expect(prompt).toContain("Allow write on protected config?");
		expect(prompt).toContain(".pi/extensions/a.ts");
		expect(options).toEqual(["Allow once", "Allow config edits for this session", "No"]);
		expect(opts?.timeout).toBeUndefined();
	});

	it("blocks with NEEDS_HUMAN when the dialog closes without an answer", async () => {
		const pi = guard();
		const ui = answeringUi(undefined);

		const result = await toolCall(
			pi,
			"edit",
			{ path: projectProtected(), edits: [{ oldText: "a", newText: "b" }] },
			makeCtx({ hasUI: true, ui }),
		);

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("no answer to the protected-config dialog");
		expect(result?.reason).toContain("NEEDS_HUMAN");
		expect(result?.reason).not.toContain("declined");
	});

	it("asks before writing the agent dir's protected config", async () => {
		const pi = guard();
		const ui = answeringUi("No");

		const result = await toolCall(pi, "write", { path: agentProtected() }, makeCtx({ hasUI: true, ui }));

		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("nono/pi-bash.json");
	});

	it("blocks an agent-started session's file tools on the approvals store with no dialog", async () => {
		const pi = guard();
		// An answer the test did not plan for would let the write through: the block
		// assertion then fails instead of a dialog going unnoticed.
		const ui = answeringUi("Allow once");
		const approvals = await loadApprovals();
		expect(typeof approvals.approvalsDir, "the store module must export approvalsDir").toBe("function");
		// The protection must hold for the real location: the env override stays unset,
		// so approvalsDir() resolves under the suite's agent dir.
		const savedOverride = process.env.PI_OUTSIDE_APPROVALS_DIR;
		delete process.env.PI_OUTSIDE_APPROVALS_DIR;
		const savedHooks = process.env.CMUX_PI_HOOKS_DISABLED;
		process.env.CMUX_PI_HOOKS_DISABLED = "1";
		try {
			const store = approvals.approvalsDir!();
			const target = path.join(store, "approval.json");
			fs.mkdirSync(store, { recursive: true, mode: 0o700 });
			fs.writeFileSync(target, "{}\n", { mode: 0o600 });
			const attempts: Array<[string, Record<string, unknown>]> = [
				["write", { path: target, content: "x" }],
				["edit", { path: target, edits: [{ oldText: "a", newText: "b" }] }],
				["ast_grep_replace", { pattern: "a", rewrite: "b", lang: "typescript", paths: [target], apply: true }],
				["lsp_navigation", { operation: "rename", path: target, newName: "renamed", apply: true }],
			];
			for (const [toolName, input] of attempts) {
				const result = await toolCall(pi, toolName, input, makeCtx({ hasUI: true, ui }));
				expect(result?.block, `${toolName} on the approvals store`).toBe(true);
				expect(result?.reason).toContain("NEEDS_HUMAN");
			}
			expect(ui.select).not.toHaveBeenCalled();
			// A file outside the store is not blocked by this rule.
			expect(await toolCall(pi, "write", { path: path.join(cwd, "notes.md"), content: "x" }, makeCtx({ hasUI: true, ui }))).toBeUndefined();
		} finally {
			if (savedOverride === undefined) delete process.env.PI_OUTSIDE_APPROVALS_DIR;
			else process.env.PI_OUTSIDE_APPROVALS_DIR = savedOverride;
			if (savedHooks === undefined) delete process.env.CMUX_PI_HOOKS_DISABLED;
			else process.env.CMUX_PI_HOOKS_DISABLED = savedHooks;
		}
	});

	it("asks before writing another repo's .pi config", async () => {
		const pi = guard();
		const ui = answeringUi("No");

		const result = await toolCall(pi, "write", { path: otherRepoProtected() }, makeCtx({ hasUI: true, ui }));

		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("other-repo/.pi/settings.json");
	});

	it("passes a .pi shape under a temp root outside the session cwd without a dialog", async () => {
		const pi = guard();
		// An empty answer queue: a dialog the test did not plan for would block the call.
		const ui = answeringUi();
		const staged = path.join(base, "stage", ".pi", "extensions", "x.ts");
		fs.mkdirSync(path.dirname(staged), { recursive: true });
		fs.writeFileSync(staged, "// staged\n");

		// A staging copy under the session's temp root, outside the cwd: not live config.
		expect(
			await toolCall(pi, "write", { path: staged }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		// The exact file passes an applied ast_grep_replace too: pinned to a plain file.
		expect(
			await toolCall(
				pi,
				"ast_grep_replace",
				{ pattern: "a", rewrite: "b", lang: "typescript", paths: [staged], apply: true },
				makeCtx({ hasUI: true, ui }),
			),
		).toBeUndefined();
		expect(ui.select).not.toHaveBeenCalled();
	});

	it("keeps the dialog for the cwd repo's .pi and blocks the agent dir under temp", async () => {
		const pi = guard();
		const ui = answeringUi("No");

		// The session cwd's own .pi is live config even though it sits under a temp root.
		const result = await toolCall(pi, "write", { path: projectProtected() }, makeCtx({ hasUI: true, ui }));
		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(result?.block).toBe(true);

		// The agent dir counts even under temp: without a UI it blocks outright.
		const blocked = await toolCall(pi, "write", { path: agentProtected() }, makeCtx({ hasUI: false, ui }));
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("NEEDS_HUMAN");
	});

	it("asks again after an allow-once", async () => {
		const pi = guard();
		const ui = answeringUi("Allow once", "Allow once");

		expect(
			await toolCall(pi, "write", { path: projectProtected() }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(
			await toolCall(pi, "write", { path: projectProtected() }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();

		expect(ui.select).toHaveBeenCalledTimes(2);
	});

	it("a session allow covers later protected writes under the session cwd only", async () => {
		const pi = guard();
		fs.mkdirSync(path.join(cwd, ".pi", "nono"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".pi", "nono", "pi-bash.json"), "{}\n");
		const session = { getBranch: () => [] };
		const ui = answeringUi("Allow config edits for this session", "No", "No");
		const ctx = makeCtx({ hasUI: true, ui, sessionManager: session });

		expect(
			await toolCall(pi, "write", { path: projectProtected() }, ctx),
		).toBeUndefined();
		// Inside the session cwd: covered by the allow, no second dialog.
		expect(
			await toolCall(pi, "write", { path: path.join(cwd, ".pi", "nono", "pi-bash.json") }, ctx),
		).toBeUndefined();
		expect(ui.select).toHaveBeenCalledTimes(1);

		// The agent dir is outside the session cwd: the allow does not reach it.
		expect(
			(await toolCall(pi, "write", { path: agentProtected() }, ctx))?.block,
		).toBe(true);
		expect(ui.select).toHaveBeenCalledTimes(2);

		// Another repo's .pi asks too.
		expect(
			(await toolCall(pi, "write", { path: otherRepoProtected() }, ctx))?.block,
		).toBe(true);
		expect(ui.select).toHaveBeenCalledTimes(3);
	});

	it("a session_start resets the session allow", async () => {
		const pi = guard();
		const session = { getBranch: () => [] };
		const ui = answeringUi("Allow config edits for this session", "No");
		const ctx = makeCtx({ hasUI: true, ui, sessionManager: session });

		expect(
			await toolCall(pi, "write", { path: projectProtected() }, ctx),
		).toBeUndefined();
		expect(
			await toolCall(pi, "write", { path: projectProtected() }, ctx),
		).toBeUndefined();
		expect(ui.select).toHaveBeenCalledTimes(1);

		await sessionStart(pi, ctx);

		expect(
			(await toolCall(pi, "write", { path: projectProtected() }, ctx))?.block,
		).toBe(true);
		expect(ui.select).toHaveBeenCalledTimes(2);
	});

	it("the session allow stays inside the cwd's own .pi even when the cwd is wider", async () => {
		const pi = guard();
		fs.mkdirSync(path.join(base, ".pi", "extensions"), { recursive: true });
		fs.writeFileSync(path.join(base, ".pi", "extensions", "a.ts"), "// ext\n");
		fs.mkdirSync(path.join(base, "repoA", ".pi"), { recursive: true });
		fs.writeFileSync(path.join(base, "repoA", ".pi", "settings.json"), "{}\n");
		const session = { getBranch: () => [] };
		const ui = answeringUi("Allow config edits for this session", "No", "No");
		const ctx = makeCtx({ cwd: base, hasUI: true, ui, sessionManager: session });

		// The allow is granted for the cwd's own .pi and covers later writes there.
		expect(
			await toolCall(pi, "write", { path: path.join(base, ".pi", "extensions", "a.ts") }, ctx),
		).toBeUndefined();
		expect(
			await toolCall(pi, "write", { path: path.join(base, ".pi", "extensions", "a.ts") }, ctx),
		).toBeUndefined();
		expect(ui.select).toHaveBeenCalledTimes(1);

		// It does not reach the agent dir, even though the agent dir sits under this cwd.
		expect(
			(await toolCall(pi, "write", { path: agentProtected() }, ctx))?.block,
		).toBe(true);
		// Nor another repo's .pi under the cwd.
		expect(
			(await toolCall(pi, "write", { path: path.join(base, "repoA", ".pi", "settings.json") }, ctx))?.block,
		).toBe(true);
		expect(ui.select).toHaveBeenCalledTimes(3);
	});

	it("the session allow never covers directory or workspace-scope hits", async () => {
		const pi = guard();
		const src = path.join(cwd, "src");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(src, "a.ts"), "// a\n");
		const session = { getBranch: () => [] };
		const ui = answeringUi("Allow config edits for this session", "No", "No");
		const ctx = makeCtx({ hasUI: true, ui, sessionManager: session });

		expect(
			await toolCall(pi, "write", { path: projectProtected() }, ctx),
		).toBeUndefined();

		// A directory target is unpinned: it always needs a fresh decision.
		expect(
			(await toolCall(
				pi,
				"ast_grep_replace",
				{ pattern: "a", rewrite: "b", lang: "typescript", paths: [src], apply: true },
				ctx,
			))?.block,
		).toBe(true);
		// The rename's workspace scope is unpinned the same way.
		expect(
			(await toolCall(
				pi,
				"lsp_navigation",
				{ operation: "rename", path: path.join(src, "a.ts"), newName: "b", apply: true },
				ctx,
			))?.block,
		).toBe(true);
		expect(ui.select).toHaveBeenCalledTimes(3);
	});

	it("blocks with NEEDS_HUMAN and no dialog when the session has no UI", async () => {
		const pi = guard();
		const ui = answeringUi("Allow once");

		const result = await toolCall(pi, "write", { path: projectProtected() }, makeCtx({ hasUI: false, ui }));

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("NEEDS_HUMAN");
		expect(result?.reason).toContain("protected config");
		expect(result?.reason).toContain(".pi/extensions/a.ts");
		expect(ui.select).not.toHaveBeenCalled();
	});

	it("blocks without a dialog even after a session allow when there is no UI", async () => {
		const pi = guard();
		const session = { getBranch: () => [] };
		const ui = answeringUi("Allow config edits for this session");

		expect(
			await toolCall(pi, "write", { path: projectProtected() }, makeCtx({ hasUI: true, ui, sessionManager: session })),
		).toBeUndefined();
		expect(ui.select).toHaveBeenCalledTimes(1);

		const result = await toolCall(
			pi,
			"write",
			{ path: projectProtected() },
			makeCtx({ hasUI: false, ui, sessionManager: session }),
		);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("NEEDS_HUMAN");
		expect(ui.select).toHaveBeenCalledTimes(1);
	});

	it("blocks a write or edit with no path argument (fail closed)", async () => {
		const pi = guard();
		const ui = answeringUi("Allow once");

		for (const input of [{}, { content: "x" }, { edits: [] }]) {
			const result = await toolCall(pi, "write", input, makeCtx({ hasUI: true, ui }));
			expect(result?.block).toBe(true);
			expect(result?.reason).toMatch(/^config-write-guard: /);
		}
		expect(
			(await toolCall(pi, "edit", { oldText: "a", newText: "b" }, makeCtx({ hasUI: true, ui })))?.block,
		).toBe(true);
		expect(ui.select).not.toHaveBeenCalled();
	});

	it("treats a symlink into protected config as protected", async () => {
		const pi = guard();
		fs.mkdirSync(path.join(cwd, ".pi", "nono"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".pi", "nono", "pi-bash.json"), "{}\n");
		fs.mkdirSync(path.join(cwd, "docs"), { recursive: true });
		fs.symlinkSync(path.join("..", ".pi", "nono"), path.join(cwd, "docs", "link"));

		const result = await toolCall(pi, "write", { path: path.join("docs", "link", "pi-bash.json") });

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("NEEDS_HUMAN");
		// The reason names the real target, not the symlink spelling.
		expect(result?.reason).toContain(".pi/nono/pi-bash.json");
		expect(result?.reason).not.toContain("docs");
	});

	it("guards ast_grep_replace only when it applies changes", async () => {
		const pi = guard();
		const ui = answeringUi("No");
		const input = {
			pattern: "var $X",
			rewrite: "let $X",
			lang: "typescript",
			paths: [projectProtected()],
			apply: true,
		};

		const result = await toolCall(pi, "ast_grep_replace", input, makeCtx({ hasUI: true, ui }));
		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(String(selectCalls(ui)[0][0])).toContain("Allow ast_grep_replace on protected config?");
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("declined ast_grep_replace");

		// A preview writes nothing, so it is not this guard's business.
		expect(
			await toolCall(pi, "ast_grep_replace", { ...input, apply: false }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(
			await toolCall(pi, "ast_grep_replace", { ...input, apply: undefined }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(ui.select).toHaveBeenCalledTimes(1);
	});

	it("treats a missing ast_grep_replace paths list as the session cwd", async () => {
		const pi = guard();
		const ui = answeringUi("No", "No");

		// The tool rewrites the cwd when paths are missing, and a directory target is
		// unpinned: the rewrite walks everything below it.
		const result = await toolCall(
			pi,
			"ast_grep_replace",
			{ pattern: "a", rewrite: "b", lang: "typescript", apply: true },
			makeCtx({ hasUI: true, ui }),
		);
		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(result?.block).toBe(true);

		// A cwd without a .pi folder still asks: any directory is walked recursively.
		const plain = path.join(base, "plain");
		fs.mkdirSync(plain, { recursive: true });
		const plainResult = await toolCall(
			pi,
			"ast_grep_replace",
			{ pattern: "a", rewrite: "b", lang: "typescript", apply: true },
			makeCtx({ cwd: plain, hasUI: true, ui }),
		);
		expect(ui.select).toHaveBeenCalledTimes(2);
		expect(plainResult?.block).toBe(true);
	});

	it("asks for every ast_grep_replace directory target, and passes plain files", async () => {
		const pi = guard();
		const ui = answeringUi("No", "No", "No");
		const input = { pattern: "a", rewrite: "b", lang: "typescript", apply: true };

		// The tool walks directories recursively, so any existing directory is a hit.
		expect(
			(await toolCall(pi, "ast_grep_replace", { ...input, paths: [cwd] }, makeCtx({ hasUI: true, ui })))?.block,
		).toBe(true);
		expect(
			(await toolCall(pi, "ast_grep_replace", { ...input, paths: [agentDir] }, makeCtx({ hasUI: true, ui })))?.block,
		).toBe(true);
		const src = path.join(cwd, "src");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(src, "x.ts"), "// x\n");
		expect(
			(await toolCall(pi, "ast_grep_replace", { ...input, paths: [src] }, makeCtx({ hasUI: true, ui })))?.block,
		).toBe(true);

		// An existing plain file that is not protected config is pinned and passes.
		expect(
			await toolCall(pi, "ast_grep_replace", { ...input, paths: [path.join(src, "x.ts")] }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(ui.select).toHaveBeenCalledTimes(3);
	});

	it("asks for ast_grep_replace targets that cannot be pinned to a safe file", async () => {
		const pi = guard();
		const ui = answeringUi("No");
		const input = { pattern: "a", rewrite: "b", lang: "typescript", apply: true };

		// Globs expand to many files: nothing about them is checkable.
		for (const entry of [".pi/ext*/*.ts", "**/*.ts"]) {
			const result = await toolCall(
				pi,
				"ast_grep_replace",
				{ ...input, paths: [entry] },
				makeCtx(),
			);
			expect(result?.block, entry).toBe(true);
			expect(result?.reason).toContain("NEEDS_HUMAN");
		}
		// The .pi folder itself is a directory target.
		expect(
			(await toolCall(pi, "ast_grep_replace", { ...input, paths: [".pi"] }, makeCtx()))?.block,
		).toBe(true);
		// A parent two levels above a .pi is walked through it.
		const parent = path.join(base, "parent");
		fs.mkdirSync(path.join(parent, "sub", ".pi", "extensions"), { recursive: true });
		expect(
			(await toolCall(pi, "ast_grep_replace", { ...input, paths: [parent] }, makeCtx()))?.block,
		).toBe(true);
		// A target that does not exist cannot be checked.
		expect(
			(await toolCall(pi, "ast_grep_replace", { ...input, paths: ["no/such/file.ts"] }, makeCtx()))?.block,
		).toBe(true);

		// An existing plain file outside protected config passes without a dialog.
		const src = path.join(cwd, "src");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(src, "x.ts"), "// x\n");
		expect(
			await toolCall(pi, "ast_grep_replace", { ...input, paths: [path.join(src, "x.ts")] }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(ui.select).not.toHaveBeenCalled();
	});

	it("guards an applied lsp_navigation rename, and nothing else", async () => {
		const pi = guard();
		const ui = answeringUi("No");
		const rename = { operation: "rename", path: projectProtected(), newName: "renamed", apply: true };

		const result = await toolCall(pi, "lsp_navigation", rename, makeCtx({ hasUI: true, ui }));
		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(String(selectCalls(ui)[0][0])).toContain("Allow lsp_navigation on protected config?");
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("declined lsp_navigation");

		// A preview and a non-mutating operation pass even on a protected path.
		expect(
			await toolCall(pi, "lsp_navigation", { ...rename, apply: false }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(
			await toolCall(pi, "lsp_navigation", { ...rename, operation: "references" }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		// An applied rename with no file to rename cannot be checked: fail closed.
		expect(
			(await toolCall(pi, "lsp_navigation", { operation: "rename", newName: "x", apply: true }, makeCtx({ hasUI: true, ui })))?.block,
		).toBe(true);
		expect(ui.select).toHaveBeenCalledTimes(1);
	});

	it("an applied rename also guards the session cwd it rewrites across", async () => {
		const pi = guard();

		// A symbol rename rewrites every referencing file in the workspace: the cwd holds
		// .pi, so even a rename of a plain file asks.
		const src = path.join(cwd, "src");
		fs.mkdirSync(src, { recursive: true });
		fs.writeFileSync(path.join(src, "a.ts"), "// a\n");
		expect(
			(await toolCall(
				pi,
				"lsp_navigation",
				{ operation: "rename", path: path.join(src, "a.ts"), newName: "b", apply: true },
				makeCtx(),
			))?.block,
		).toBe(true);

		// A cwd without .pi and away from the agent dir has nothing reachable.
		const plain = path.join(base, "plain");
		fs.mkdirSync(plain, { recursive: true });
		fs.writeFileSync(path.join(plain, "a.ts"), "// a\n");
		const ui = answeringUi("No");
		expect(
			await toolCall(
				pi,
				"lsp_navigation",
				{ operation: "rename", path: path.join(plain, "a.ts"), newName: "b", apply: true },
				makeCtx({ cwd: plain, hasUI: true, ui }),
			),
		).toBeUndefined();
		expect(ui.select).not.toHaveBeenCalled();

		// A cwd that contains the agent dir reaches live global config the same way.
		expect(
			(await toolCall(
				pi,
				"lsp_navigation",
				{ operation: "rename", path: path.join(base, "x.ts"), newName: "b", apply: true },
				makeCtx({ cwd: base }),
			))?.block,
		).toBe(true);
	});

	it("reads the file alias the lsp_navigation schema defines", async () => {
		const pi = guard();
		const ui = answeringUi("No");

		// `file` aliases `path`: a rename named through it is judged, not blocked as missing.
		const result = await toolCall(
			pi,
			"lsp_navigation",
			{ operation: "rename", file: projectProtected(), newName: "b", apply: true },
			makeCtx({ hasUI: true, ui }),
		);
		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("declined lsp_navigation");

		// The alias resolves like `path`: a plain file in a plain cwd passes.
		const plain = path.join(base, "plain");
		fs.mkdirSync(plain, { recursive: true });
		fs.writeFileSync(path.join(plain, "a.ts"), "// a\n");
		expect(
			await toolCall(
				pi,
				"lsp_navigation",
				{ operation: "rename", file: path.join(plain, "a.ts"), newName: "b", apply: true },
				makeCtx({ cwd: plain, hasUI: true, ui }),
			),
		).toBeUndefined();
	});

	it("guards an applied rename_file on either end of the move", async () => {
		const pi = guard();
		const ui = answeringUi("No", "No", "No");
		const input = { operation: "rename_file", apply: true };
		const plain = path.join(cwd, "src", "a.ts");
		fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
		fs.writeFileSync(plain, "// a\n");

		// The source end is protected config.
		expect(
			(await toolCall(pi, "lsp_navigation", { ...input, path: projectProtected(), newFilePath: plain }, makeCtx({ hasUI: true, ui })))?.block,
		).toBe(true);
		// The destination end is protected config.
		expect(
			(await toolCall(pi, "lsp_navigation", { ...input, path: plain, newFilePath: projectProtected() }, makeCtx({ hasUI: true, ui })))?.block,
		).toBe(true);
		// The file alias works here too.
		expect(
			(await toolCall(pi, "lsp_navigation", { ...input, file: projectProtected(), newFilePath: plain }, makeCtx({ hasUI: true, ui })))?.block,
		).toBe(true);
		// Two plain ends pass even though the cwd holds .pi: a file move touches no referencing files.
		expect(
			await toolCall(pi, "lsp_navigation", { ...input, path: plain, newFilePath: path.join(cwd, "src", "b.ts") }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		// A preview passes.
		expect(
			await toolCall(pi, "lsp_navigation", { ...input, apply: false, path: projectProtected(), newFilePath: plain }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		// No end named at all: cannot be checked, fail closed.
		expect(
			(await toolCall(pi, "lsp_navigation", { ...input }, makeCtx({ hasUI: true, ui })))?.block,
		).toBe(true);
		expect(ui.select).toHaveBeenCalledTimes(3);
	});

	it("treats an applied lsp_navigation executeCommand as an unchecked mutation", async () => {
		const pi = guard();
		const ui = answeringUi("No");

		// An advertised server command can edit anything and names no checkable target.
		const result = await toolCall(
			pi,
			"lsp_navigation",
			{ operation: "executeCommand", command: "organizeImports", apply: true },
			makeCtx({ hasUI: true, ui }),
		);
		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("declined lsp_navigation");

		// No UI: blocked outright.
		expect(
			(await toolCall(
				pi,
				"lsp_navigation",
				{ operation: "executeCommand", command: "organizeImports", apply: true },
				makeCtx(),
			))?.reason,
		).toContain("NEEDS_HUMAN");

		// A dry run passes, and codeAction only lists actions even with apply set.
		expect(
			await toolCall(pi, "lsp_navigation", { operation: "executeCommand", command: "organizeImports" }, makeCtx({ hasUI: true, ui })),
		).toBeUndefined();
		expect(
			await toolCall(
				pi,
				"lsp_navigation",
				{ operation: "codeAction", path: projectProtected(), line: 1, character: 1, apply: true },
				makeCtx({ hasUI: true, ui }),
			),
		).toBeUndefined();
		expect(ui.select).toHaveBeenCalledTimes(1);
	});

	it("treats a nested call (parentToolCallId) the same as a top-level one", async () => {
		const pi = guard();
		const ui = answeringUi("No");

		const result = await toolCall(
			pi,
			"write",
			{ path: projectProtected() },
			makeCtx({ hasUI: true, ui }),
			{ parentToolCallId: "tc-parent-1", toolCallId: "tc-parent-1/1" },
		);

		expect(ui.select).toHaveBeenCalledTimes(1);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("declined write");
	});

	it("blocks when the dialog itself throws (internal error, fail closed)", async () => {
		const pi = guard();
		const select = vi.fn(async () => {
			throw new Error("dialog boom");
		});
		const ui = { ...createFakeUi(), select };

		const result = await toolCall(pi, "write", { path: projectProtected() }, makeCtx({ hasUI: true, ui }));

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("internal error");
		expect(result?.reason).toContain("dialog boom");
	});
});

describe("config write guard: human session", () => {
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

	// The guard keeps checking protected config in a human session; it never stands down for one.
	function humanGuard(...extensions: Array<(pi: never) => void>) {
		const pi = createFakePi();
		pi.getAllTools = () => [subagentsTool];
		for (const extension of extensions) extension(asExtensionAPI(pi) as never);
		return pi;
	}

	const humanCtx = (ui: ReturnType<typeof answeringUi>) =>
		makeCtx({ hasUI: true, ui, mode: "tui", getSystemPrompt: () => "You are pi." });

	it("blocks a human write to a protected config path when the dialog is declined", async () => {
		const pi = humanGuard(configWriteGuard);
		const ui = answeringUi("No");
		const result = await toolCall(pi, "write", { path: projectProtected() }, humanCtx(ui));
		expect(result?.block).toBe(true);
		expect(ui.select).toHaveBeenCalledTimes(1);
	});

	it("blocks a human write to another protected config path when the dialog is unanswered", async () => {
		const pi = humanGuard(configWriteGuard);
		const ui = answeringUi(undefined);
		const result = await toolCall(pi, "write", { path: agentProtected() }, humanCtx(ui));
		expect(result?.block).toBe(true);
		expect(ui.select).toHaveBeenCalledTimes(1);
	});

	it("does not let a human write the skill-audit ledger through silently", async () => {
		// The ledger is protected by the skill-audit gate, not the protected-config list, so
		// both guards are registered: the write must be blocked by one of them.
		const pi = humanGuard(configWriteGuard, skillAuditGateExtension);
		const ui = answeringUi("No");
		const ledger = path.join(cwd, ".pi", "skill-audit", "ledger.json");
		const result = await toolCall(pi, "write", { path: ledger, content: "{}" }, humanCtx(ui));
		expect(result?.block).toBe(true);
	});
});

describe("config write guard with a marker session", () => {
	// A session carrying the spawn marker fails the human proof like a cmux worker: it never
	// reaches a dialog, and a write to protected config blocks with NEEDS_HUMAN.
	let previousSpawned: string | undefined;

	beforeEach(() => {
		previousSpawned = process.env.PI_AGENT_SPAWNED;
		process.env.PI_AGENT_SPAWNED = "1";
	});

	afterEach(() => {
		if (previousSpawned === undefined) delete process.env.PI_AGENT_SPAWNED;
		else process.env.PI_AGENT_SPAWNED = previousSpawned;
	});

	it("a marker session with a UI gets no dialog and blocks with NEEDS_HUMAN", async () => {
		const pi = guard();
		const ui = answeringUi("Allow once");

		const result = await toolCall(pi, "write", { path: projectProtected() }, makeCtx({ hasUI: true, ui }));

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("NEEDS_HUMAN");
		expect(ui.select).not.toHaveBeenCalled();
	});
});
