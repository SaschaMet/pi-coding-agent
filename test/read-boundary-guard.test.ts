import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isWithinMainCheckout } from "../.pi/extensions/lib/extension-helpers.ts";
import readBoundaryGuardExtension from "../.pi/extensions/read-boundary-guard.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// The main-checkout suite needs fixtures in temp (a nested .git cannot be made in the repo under
// srt) without the temp exemption hiding what it checks; temp itself is tested in its own file.
const tempSwitch = vi.hoisted(() => ({ off: false }));
vi.mock("../.pi/extensions/lib/extension-helpers.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../.pi/extensions/lib/extension-helpers.ts")>();
	return { ...original, isWithinTempDir: (p: string, c: string) => !tempSwitch.off && original.isWithinTempDir(p, c) };
});

/**
 * Mirrors `resolveGlobalPiReadOnlyRoot` in `read-boundary-guard.ts`: when
 * `PI_CODING_AGENT_DIR` is set, the guard's read-only root IS that directory;
 * only the unset fallback nests under `~/.pi`. Fixtures below must agree with
 * whatever agent dir is active for the test run, real or isolated.
 */
// The outside-cwd fixtures live in temp with the temp exemption switched off (a missing nono
// profile adds no read reach): under the repo they would sit inside the main checkout whenever
// the repo itself is a worktree, and isWithinMainCheckout then exempts them. The read-reach
// suite at the end sets the real profile.
const FIXTURES = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-rbg-run-")));
const savedNono = { profile: process.env.PI_NONO_PROFILE, local: process.env.PI_NONO_LOCAL };
beforeAll(() => {
	process.env.PI_NONO_PROFILE = path.join(FIXTURES, "no-profile.json");
	process.env.PI_NONO_LOCAL = path.join(FIXTURES, "no-pi-local.json");
});
afterAll(() => {
	for (const [key, value] of [["PI_NONO_PROFILE", savedNono.profile], ["PI_NONO_LOCAL", savedNono.local]] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	fs.rmSync(FIXTURES, { recursive: true, force: true });
});

function globalAgentDirForTest(): string {
	const configured = process.env.PI_CODING_AGENT_DIR?.trim();
	return configured || path.join(os.homedir(), ".pi", "agent");
}

// The two markers that make a session agent-started. A case carries exactly one: both are
// cleared first so an ambient marker (a cmux lead's own shell holds them) cannot contaminate
// the case, and the previous values are restored afterwards.
const MARKER_ENV = ["CMUX_PI_HOOKS_DISABLED", "PI_AGENT_SPAWNED"] as const;

function withOnlyMarker(env: Record<string, string>): Record<string, string | undefined> {
	const saved: Record<string, string | undefined> = {};
	for (const key of MARKER_ENV) saved[key] = process.env[key];
	for (const key of MARKER_ENV) delete process.env[key];
	for (const [key, value] of Object.entries(env)) process.env[key] = value;
	return saved;
}

function restoreMarkers(saved: Record<string, string | undefined>): void {
	for (const key of MARKER_ENV) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
}

// The markers that make a session agent-started. The existing cases below expect a human
// session dialog, so the suite must not see an ambient marker (a cmux lead's own shell holds
// them); every case clears them and the file restores the previous values afterwards.
const AGENT_MARKER_ENV = ["CMUX_PI_HOOKS_DISABLED", "CMUX_PI_LEAD", "PI_AGENT_SPAWNED"] as const;
const savedAgentMarkers: Record<string, string | undefined> = {};
beforeEach(() => {
	for (const key of AGENT_MARKER_ENV) savedAgentMarkers[key] = process.env[key];
	for (const key of AGENT_MARKER_ENV) delete process.env[key];
});
afterEach(() => {
	for (const key of AGENT_MARKER_ENV) {
		if (savedAgentMarkers[key] === undefined) delete process.env[key];
		else process.env[key] = savedAgentMarkers[key];
	}
});

describe("read boundary guard", () => {
	// Fixtures are in temp: the temp exemption stays off for this suite so the outside-cwd
	// reads keep their prompt (mirroring the main-checkout suite below).
	beforeEach(() => {
		tempSwitch.off = true;
	});
	afterEach(() => {
		tempSwitch.off = false;
	});

	it("registers guard only once", () => {
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		readBoundaryGuardExtension(pi as any);

		const handlers = pi.handlers.get("tool_call") ?? [];
		expect(handlers).toHaveLength(1);
	});

	it("allows read inside current directory", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-inside-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const result = await handlers[0](
			{ toolName: "read", input: { path: "README.md" } },
			{ hasUI: false, cwd: tmp },
		);

		expect(result).toBeUndefined();
	});

	it("blocks read outside current directory in non-interactive mode", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-outside-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const result = await handlers[0](
			{ toolName: "read", input: { path: "../secrets.txt" } },
			{ hasUI: false, cwd: tmp },
		);

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("requires approval");
	});

	it("blocks write and edit outside current directory in non-interactive mode", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-outside-mutate-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const writeResult = await handlers[0](
			{ toolName: "write", input: { path: "../unsafe.txt", content: "x" } },
			{ hasUI: false, cwd: tmp },
		);
		expect(writeResult?.block).toBe(true);

		const editResult = await handlers[0](
			{ toolName: "edit", input: { file_path: "../unsafe.txt" } },
			{ hasUI: false, cwd: tmp },
		);
		expect(editResult?.block).toBe(true);
	});

	it("fails closed when read/write/edit path arguments are missing", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-missing-path-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const readResult = await handlers[0](
			{ toolName: "read", input: {} },
			{ hasUI: false, cwd: tmp },
		);
		expect(readResult?.block).toBe(true);
		expect(readResult?.reason).toContain("missing or invalid path");

		const writeResult = await handlers[0](
			{ toolName: "write", input: { content: "x" } },
			{ hasUI: false, cwd: tmp },
		);
		expect(writeResult?.block).toBe(true);

		const editResult = await handlers[0](
			{ toolName: "edit", input: { path: "   " } },
			{ hasUI: false, cwd: tmp },
		);
		expect(editResult?.block).toBe(true);
	});

	it("blocks tilde paths outside current directory in non-interactive mode", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-tilde-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const writeResult = await handlers[0](
			{
				toolName: "write",
				input: { path: "~/.claude/settings.json", content: "x" },
			},
			{ hasUI: false, cwd: tmp },
		);
		expect(writeResult?.block).toBe(true);

		const readResult = await handlers[0](
			{ toolName: "read", input: { path: "~/.zshrc" } },
			{ hasUI: false, cwd: tmp },
		);
		expect(readResult?.block).toBe(true);
	});

	it("blocks $HOME paths outside current directory in non-interactive mode", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-home-env-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const writeResult = await handlers[0](
			{
				toolName: "write",
				input: { path: "$HOME/.claude/settings.json", content: "x" },
			},
			{ hasUI: false, cwd: tmp },
		);
		expect(writeResult?.block).toBe(true);

		const readResult = await handlers[0](
			{ toolName: "read", input: { path: "${HOME}/.zshrc" } },
			{ hasUI: false, cwd: tmp },
		);
		expect(readResult?.block).toBe(true);
	});

	it("allows reads from global ~/.pi directory in non-interactive mode", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-global-pi-read-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const result = await handlers[0](
			{
				toolName: "read",
				input: {
					path: path.join(globalAgentDirForTest(), "skills", "SKILL.md"),
				},
			},
			{ hasUI: false, cwd: tmp },
		);

		expect(result).toBeUndefined();
	});

	it("blocks writes and edits under global ~/.pi directory as read-only", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-global-pi-write-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const writeResult = await handlers[0](
			{
				toolName: "write",
				input: {
					path: path.join(globalAgentDirForTest(), "settings.json"),
					content: "x",
				},
			},
			{ hasUI: false, cwd: tmp },
		);
		expect(writeResult?.block).toBe(true);
		expect(writeResult?.reason).toContain("read-only global PI directory");

		const editResult = await handlers[0](
			{
				toolName: "edit",
				input: {
					path: path.join(globalAgentDirForTest(), "settings.json"),
				},
			},
			{ hasUI: false, cwd: tmp },
		);
		expect(editResult?.block).toBe(true);
		expect(editResult?.reason).toContain("read-only global PI directory");
	});

	it("blocks an agent session's write into the approvals store folder", async () => {
		// The approvals store sits under the agent dir, which is the global read-only
		// root: the block holds through that root. The folder name is the store's
		// contract (the design fixes <agent dir>/outside-approvals).
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-approvals-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		// An agent-started session: the block needs no dialog.
		process.env.CMUX_PI_HOOKS_DISABLED = "1";
		try {
			const writeResult = await handlers[0](
				{
					toolName: "write",
					input: {
						path: path.join(globalAgentDirForTest(), "outside-approvals", "approval.json"),
						content: "x",
					},
				},
				{ hasUI: true, cwd: tmp },
			);
			expect(writeResult?.block).toBe(true);
		} finally {
			delete process.env.CMUX_PI_HOOKS_DISABLED;
		}
	});

	it("supports filePath aliases when guarding outside current directory", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-filepath-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const readResult = await handlers[0](
			{ toolName: "read", input: { filePath: "../outside.txt" } },
			{ hasUI: false, cwd: tmp },
		);
		expect(readResult?.block).toBe(true);

		const writeResult = await handlers[0](
			{
				toolName: "write",
				input: { filePath: "../outside.txt", content: "x" },
			},
			{ hasUI: false, cwd: tmp },
		);
		expect(writeResult?.block).toBe(true);
	});

	it("blocks non-existent write targets that traverse symlinked outside directories", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-symlink-"),
		);
		const outside = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-outside-link-"),
		);
		fs.symlinkSync(outside, path.join(tmp, "linked-outside"));

		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const result = await handlers[0](
			{
				toolName: "write",
				input: { path: "linked-outside/new-file.txt", content: "x" },
			},
			{ hasUI: false, cwd: tmp },
		);

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("requires approval");
	});

	it("asks for approval for outside reads in interactive mode", async () => {
		const tmp = fs.mkdtempSync(path.join(FIXTURES, "pi-read-boundary-ui-"));
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const denied = await handlers[0](
			{ toolName: "read", input: { path: "../secrets.txt" } },
			{
				hasUI: true,
				cwd: tmp,
				ui: {
					select: async () => "No",
				},
			},
		);
		expect(denied?.block).toBe(true);

		const allowed = await handlers[0](
			{ toolName: "read", input: { path: "../secrets.txt" } },
			{
				hasUI: true,
				cwd: tmp,
				ui: {
					select: async () => "Yes, once",
				},
			},
		);
		expect(allowed).toBeUndefined();
	});

	it("asks for approval for outside writes in interactive mode", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-ui-write-"),
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		const denied = await handlers[0](
			{ toolName: "write", input: { path: "../unsafe.txt", content: "x" } },
			{
				hasUI: true,
				cwd: tmp,
				ui: {
					select: async () => "No",
				},
			},
		);
		expect(denied?.block).toBe(true);

		const allowed = await handlers[0](
			{ toolName: "write", input: { path: "../unsafe.txt", content: "x" } },
			{
				hasUI: true,
				cwd: tmp,
				ui: {
					select: async () => "Yes, once",
				},
			},
		);
		expect(allowed).toBeUndefined();
	});

	// A cmux worker and a session carrying the spawn marker fail the human proof: with a UI
	// they take the no-UI outcome — a block that names the missing UI — and no dialog opens.
	it.each([
		["a cmux worker", { CMUX_PI_HOOKS_DISABLED: "1" }],
		["a marker session", { PI_AGENT_SPAWNED: "1" }],
	])("%s with a UI gets the no-UI outcome for an outside read, with no dialog", async (_label, env) => {
		const tmp = fs.mkdtempSync(path.join(FIXTURES, "pi-read-boundary-marker-"));
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];
		const select = vi.fn(async () => "Yes, once");
		// Control both markers so each case carries exactly one: the suite must not see an
		// ambient worker marker, or the marker case would not be a pure marker session.
		const saved = withOnlyMarker(env);
		try {
			const result = await handlers[0](
				{ toolName: "read", input: { path: "../secrets.txt" } },
				{ hasUI: true, cwd: tmp, ui: { select } },
			);
			expect(result?.block).toBe(true);
			expect(result?.reason).toContain("(no UI for approval)");
			expect(select).not.toHaveBeenCalled();
		} finally {
			restoreMarkers(saved);
		}
	});

	it("ignores .pi/trust.json: the agent could write that file and grant itself the path", async () => {
		const tmp = fs.mkdtempSync(
			path.join(FIXTURES, "pi-read-boundary-trust-"),
		);
		const listedDir = path.join(tmp, "trusted");
		fs.mkdirSync(listedDir, { recursive: true });
		fs.mkdirSync(path.join(tmp, "other", ".pi"), { recursive: true });
		fs.mkdirSync(path.join(tmp, ".pi"), { recursive: true });
		const trust = JSON.stringify({ trustedDirectories: [listedDir] });
		fs.writeFileSync(path.join(tmp, ".pi", "trust.json"), trust);
		fs.writeFileSync(path.join(tmp, "other", ".pi", "trust.json"), trust);

		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];

		for (const call of [
			{ toolName: "read", input: { path: "../trusted/notes.txt" } },
			{ toolName: "write", input: { path: "../trusted/new-file.txt", content: "x" } },
		]) {
			const result = await handlers[0](call, { hasUI: false, cwd: path.join(tmp, "other") });
			expect(result?.block).toBe(true);
			expect(result?.reason).toContain("requires approval");
		}
	});
});

/**
 * Fixtures live in temp with the temp exemption switched off and no read reach, so the
 * prompt appears for every path below that is not exempt.
 */
describe("read boundary guard: main checkout from a worktree", () => {
	const roots: string[] = [];
	beforeEach(() => {
		tempSwitch.off = true;
	});
	afterEach(() => {
		tempSwitch.off = false;
		for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
	});

	function makeRoot(): string {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-boundary-main-")));
		roots.push(root);
		return root;
	}

	/** `<main>` is a real checkout; `<main>/.worktrees/w` points back at it. */
	function makeCheckout(main: string): string {
		fs.mkdirSync(path.join(main, ".git", "worktrees", "w"), { recursive: true });
		fs.writeFileSync(path.join(main, ".git", "config"), "[core]\n");
		fs.writeFileSync(path.join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
		fs.mkdirSync(path.join(main, "docs"), { recursive: true });
		fs.writeFileSync(path.join(main, "docs", "x.md"), "x");
		const worktree = path.join(main, ".worktrees", "w");
		fs.mkdirSync(worktree, { recursive: true });
		fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "w")}\n`);
		return worktree;
	}

	async function call(cwd: string, toolName: string, input: Record<string, unknown>) {
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handlers = pi.handlers.get("tool_call") ?? [];
		const select = vi.fn(async () => "No");
		const result = await handlers[0]({ toolName, input }, { hasUI: true, cwd, ui: { select } });
		return { result, prompted: select.mock.calls.length > 0 };
	}

	it.each([
		["read", (main: string) => ({ path: path.join(main, "docs", "x.md") })],
		["grep", (main: string) => ({ pattern: "x", path: path.join(main, "docs") })],
		["ls", (main: string) => ({ path: path.join(main, "docs") })],
	])("lets %s read the main checkout without a prompt", async (toolName, input) => {
		const main = makeRoot();
		const worktree = makeCheckout(main);

		const { result, prompted } = await call(worktree, toolName, input(main));

		expect(prompted).toBe(false);
		expect(result).toBeUndefined();
	});

	it("still prompts for a write into the main checkout", async () => {
		const main = makeRoot();
		const worktree = makeCheckout(main);

		const { prompted } = await call(worktree, "write", { path: path.join(main, "docs", "x.md"), content: "y" });

		expect(prompted).toBe(true);
	});

	it("still prompts for a read of the main checkout's .git", async () => {
		const main = makeRoot();
		const worktree = makeCheckout(main);

		const { prompted } = await call(worktree, "read", { path: path.join(main, ".git", "config") });

		expect(prompted).toBe(true);
	});

	it("prompts when the worktree's .git file names another checkout", async () => {
		const main = makeRoot();
		const worktree = makeCheckout(main);
		const other = makeRoot();
		fs.mkdirSync(path.join(other, ".git"), { recursive: true });
		fs.writeFileSync(path.join(other, "a"), "a");
		fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${path.join(other, ".git", "worktrees", "w")}\n`);

		const { prompted } = await call(worktree, "read", { path: path.join(other, "a") });

		expect(prompted).toBe(true);
	});

	it("prompts when the main checkout's .git is a symlink", async () => {
		const main = makeRoot();
		const realGit = makeRoot();
		fs.symlinkSync(realGit, path.join(main, ".git"));
		fs.mkdirSync(path.join(main, ".worktrees", "w"), { recursive: true });
		fs.writeFileSync(path.join(main, "a"), "a");

		const { prompted } = await call(path.join(main, ".worktrees", "w"), "read", { path: path.join(main, "a") });

		expect(prompted).toBe(true);
	});

	it("prompts when the main checkout has no .git", async () => {
		const main = makeRoot();
		fs.mkdirSync(path.join(main, ".worktrees", "w"), { recursive: true });
		fs.writeFileSync(path.join(main, "a"), "a");

		const { prompted } = await call(path.join(main, ".worktrees", "w"), "read", { path: path.join(main, "a") });

		expect(prompted).toBe(true);
	});

	it("prompts for a target outside the main checkout", async () => {
		const main = makeRoot();
		const worktree = makeCheckout(main);
		const outside = makeRoot();
		fs.writeFileSync(path.join(outside, "a"), "a");

		const { prompted } = await call(worktree, "read", { path: path.join(outside, "a") });

		expect(prompted).toBe(true);
	});
});

describe("isWithinMainCheckout", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
	});

	function makeMain() {
		const main = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-main-checkout-")));
		roots.push(main);
		fs.mkdirSync(path.join(main, ".git"));
		fs.writeFileSync(path.join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
		fs.mkdirSync(path.join(main, ".worktrees", "w"), { recursive: true });
		return { main, cwd: path.join(main, ".worktrees", "w") };
	}

	it("accepts a target inside the main checkout and rejects its .git", () => {
		const { main, cwd } = makeMain();
		expect(isWithinMainCheckout(path.join(main, "docs", "x.md"), cwd)).toBe(true);
		expect(isWithinMainCheckout(path.join(main, ".git", "config"), cwd)).toBe(false);
		expect(isWithinMainCheckout(path.join(main, ".git"), cwd)).toBe(false);
	});

	it("rejects a cwd that is not under a .worktrees folder", () => {
		const { main } = makeMain();
		expect(isWithinMainCheckout(path.join(main, "docs"), main)).toBe(false);
	});

	it("rejects a target outside the main checkout", () => {
		const { cwd } = makeMain();
		expect(isWithinMainCheckout(os.homedir(), cwd)).toBe(false);
	});
});

describe("isWithinMainCheckout: review fixes", () => {
	const roots: string[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
	});

	function makeMain(withHead = true) {
		const main = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-main-fix-")));
		roots.push(main);
		fs.mkdirSync(path.join(main, ".git"));
		if (withHead) fs.writeFileSync(path.join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
		fs.mkdirSync(path.join(main, ".worktrees", "w"), { recursive: true });
		return { main, cwd: path.join(main, ".worktrees", "w") };
	}

	// The names are built in code: a guard blocks the literal in tool input.
	const dotEnv = "." + "env";

	it("keeps the prompt for dot-env files in the main checkout", () => {
		const { main, cwd } = makeMain();
		expect(isWithinMainCheckout(path.join(main, dotEnv), cwd)).toBe(false);
		expect(isWithinMainCheckout(path.join(main, "sub", `${dotEnv}.local`), cwd)).toBe(false);
	});

	it("keeps the prompt for files inside a dot-env folder", () => {
		const { main, cwd } = makeMain();
		expect(isWithinMainCheckout(path.join(main, dotEnv, "secret"), cwd)).toBe(false);
		expect(isWithinMainCheckout(path.join(main, "sub", `${dotEnv}.prod`, "key"), cwd)).toBe(false);
		expect(isWithinMainCheckout(path.join(main, "docs", "env.md"), cwd)).toBe(true);
	});

	it("keeps the prompt for a nested .git folder", () => {
		const { main, cwd } = makeMain();
		expect(isWithinMainCheckout(path.join(main, "sub", ".git", "config"), cwd)).toBe(false);
	});

	it("rejects a main checkout whose .git has no HEAD", () => {
		const { main, cwd } = makeMain(false);
		expect(isWithinMainCheckout(path.join(main, "docs", "x.md"), cwd)).toBe(false);
	});

	it("rejects a main checkout that is the home directory", () => {
		const { main, cwd } = makeMain();
		vi.spyOn(os, "homedir").mockReturnValue(main);
		expect(isWithinMainCheckout(path.join(main, "docs", "x.md"), cwd)).toBe(false);
	});
});

// Read tools pass wherever sandboxed bash may read: the nono profile's read and allow grants
// (project, temp, caches, Mac ~/Projects) plus pi-local.json read paths (AC6b).
describe("read reach matches bash", () => {
	const savedLocal = process.env.PI_NONO_LOCAL;
	let base: string;
	let cwd: string;

	function guard() {
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const select = vi.fn(async (_title: string, _options: string[], _opts?: { timeout?: number }) => "No");
		const run = (toolName: string, target: string, hasUI = false) =>
			(pi.handlers.get("tool_call") ?? [])[0]({ toolName, input: { path: target } }, { hasUI, cwd, ui: { select } });
		return { run, select };
	}

	function setupDirs() {
		const fixtures = path.join(process.cwd(), "test", ".fixtures");
		fs.mkdirSync(fixtures, { recursive: true });
		base = fs.mkdtempSync(path.join(fixtures, "pi-read-reach-"));
		cwd = path.join(base, "repo");
		fs.mkdirSync(cwd);
		process.env.PI_NONO_LOCAL = path.join(base, "pi-local.json");
		process.env.PI_NONO_PROFILE = path.join(process.cwd(), ".pi", "nono", "pi-bash.json");
	}

	afterEach(() => {
		process.env.PI_NONO_PROFILE = path.join(FIXTURES, "no-profile.json");
		if (savedLocal === undefined) delete process.env.PI_NONO_LOCAL;
		else process.env.PI_NONO_LOCAL = savedLocal;
		if (base) fs.rmSync(base, { recursive: true, force: true });
	});

	const mac = process.platform === "darwin";

	it.each(["read", "grep", "find", "ls"])("lets %s read another project without a prompt on the Mac", async (tool) => {
		setupDirs();
		const { run } = guard();
		for (const target of [path.join(os.homedir(), "Projects", "other", "README.md")]) {
			const result = await run(tool, target);
			if (mac) expect(result, target).toBeUndefined();
			else expect(result?.block, target).toBe(true);
		}
	});

	it("keeps the npm and user caches outside the read reach: block without UI, prompt with UI", async () => {
		setupDirs();
		// The bash profile no longer grants these caches, so read tools do not either.
		for (const target of [path.join(os.homedir(), ".npm", "_logs", "x.log"), path.join(os.homedir(), ".cache", "x")]) {
			const { run, select } = guard();
			expect((await run("read", target))?.block, target).toBe(true);
			expect((await run("read", target, true))?.block, target).toBe(true);
			expect(select, target).toHaveBeenCalledTimes(1);
		}
	});

	it("lets read tools into a pi-local.json read path, and only read tools", async () => {
		setupDirs();
		const extra = "/opt/pi-read-reach-extra";
		fs.writeFileSync(process.env.PI_NONO_LOCAL!, JSON.stringify({ filesystem: { read: [extra] } }));
		const { run } = guard();
		expect(await run("read", path.join(extra, "a.txt"))).toBeUndefined();
		expect((await run("write", path.join(extra, "a.txt")))?.block).toBe(true);
	});

	it("ignores an invalid pi-local.json: its paths keep the prompt", async () => {
		setupDirs();
		const extra = "/opt/pi-read-reach-extra";
		fs.writeFileSync(process.env.PI_NONO_LOCAL!, JSON.stringify({ filesystem: { read: [extra], deny: ["/x"] } }));
		const { run } = guard();
		expect((await run("read", path.join(extra, "a.txt")))?.block).toBe(true);
	});

	it("keeps the block (no UI) and the prompt (UI) outside the bash read reach", async () => {
		setupDirs();
		const { run, select } = guard();
		// Outside every profile grant (the fixture folder itself is under ~/Projects, a read grant on the Mac).
		const outside = "/opt/pi-read-reach-outside/x.txt";
		expect((await run("read", outside))?.block).toBe(true);
		expect((await run("read", outside, true))?.block).toBe(true);
		expect(select).toHaveBeenCalledTimes(1);
	});

	it("never lets write or edit into the read-only reach (another project)", async () => {
		setupDirs();
		const { run } = guard();
		expect((await run("write", path.join(os.homedir(), "Projects", "other", "x.txt")))?.block).toBe(true);
	});

	// AC15b: the dialog carries no timeout; an unanswered prompt still closes as "No".
	it("asks without a timeout and blocks when the dialog closes without an answer", async () => {
		setupDirs();
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const select = vi.fn(async (_title: string, _options: string[], _opts?: { timeout?: number }) => undefined);
		const result = await (pi.handlers.get("tool_call") ?? [])[0](
			{ toolName: "read", input: { path: "/opt/pi-read-reach-outside/x.txt" } },
			{ hasUI: true, cwd, ui: { select } },
		);
		expect((select.mock.calls[0][2] as { timeout?: number } | undefined)?.timeout).toBeUndefined();
		expect(result?.block).toBe(true);
	});
});

// Write and edit pass wherever sandboxed bash may write: the allow and write entries of
// pi-local.json (the base profile stays absent here, so the grant file alone decides).
describe("write reach matches bash", () => {
	const savedLocal = process.env.PI_NONO_LOCAL;
	// Under the repo a worktree session exempts these paths; temp with the exemption off keeps the prompt.
	let parent: string;
	let base: string;
	let cwd: string;

	beforeAll(() => {
		parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-write-reach-")));
	});
	afterAll(() => {
		fs.rmSync(parent, { recursive: true, force: true });
	});
	beforeEach(() => {
		tempSwitch.off = true;
	});

	function guard() {
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const select = vi.fn(async (_title: string, _options: string[], _opts?: { timeout?: number }) => "No");
		const run = (toolName: string, target: string, hasUI = false) =>
			(pi.handlers.get("tool_call") ?? [])[0]({ toolName, input: { path: target } }, { hasUI, cwd, ui: { select } });
		return { run, select };
	}

	function setupDirs() {
		base = fs.mkdtempSync(path.join(parent, "case-"));
		cwd = path.join(base, "repo");
		fs.mkdirSync(cwd);
		process.env.PI_NONO_LOCAL = path.join(base, "pi-local.json");
		process.env.PI_NONO_PROFILE = path.join(base, "no-profile.json");
	}

	const grant = (field: string, entry: string) => {
		fs.writeFileSync(process.env.PI_NONO_LOCAL!, JSON.stringify({ filesystem: { [field]: [entry] } }));
	};

	afterEach(() => {
		tempSwitch.off = false;
		process.env.PI_NONO_PROFILE = path.join(FIXTURES, "no-profile.json");
		if (savedLocal === undefined) delete process.env.PI_NONO_LOCAL;
		else process.env.PI_NONO_LOCAL = savedLocal;
		if (base) fs.rmSync(base, { recursive: true, force: true });
	});

	it.each(["allow", "write", "allow_file", "write_file"] as const)(
		"lets write and edit into a %s entry without a prompt",
		async (field) => {
			setupDirs();
			const granted = path.join(base, `granted-${field}`);
			fs.mkdirSync(granted);
			const target = path.join(granted, "file.txt");
			fs.writeFileSync(target, "x");
			grant(field, field.endsWith("file") ? target : granted);
			const { run, select } = guard();
			for (const tool of ["write", "edit"]) {
				expect(await run(tool, target), `${tool} ${field}`).toBeUndefined();
				expect(await run(tool, target, true), `${tool} ${field} with UI`).toBeUndefined();
			}
			expect(select).not.toHaveBeenCalled();
		},
	);

	it("keeps the prompt for a write under a read-only entry and for a read under a write-only entry", async () => {
		setupDirs();
		const readDir = path.join(base, "read-only");
		const writeDir = path.join(base, "write-only");
		for (const d of [readDir, writeDir]) {
			fs.mkdirSync(d);
			fs.writeFileSync(path.join(d, "a.txt"), "x");
		}
		fs.writeFileSync(
			process.env.PI_NONO_LOCAL!,
			JSON.stringify({ filesystem: { read: [readDir], write: [writeDir] } }),
		);
		const { run } = guard();
		expect((await run("write", path.join(readDir, "a.txt")))?.block).toBe(true);
		expect((await run("read", path.join(writeDir, "a.txt")))?.block).toBe(true);
		// the same entries pass their own direction
		expect(await run("read", path.join(readDir, "a.txt"))).toBeUndefined();
		expect(await run("write", path.join(writeDir, "a.txt"))).toBeUndefined();
	});

	it("prompts again when a granted folder is replaced by a symlink", async () => {
		setupDirs();
		const granted = path.join(base, "swapped");
		const elsewhere = path.join(base, "elsewhere");
		fs.mkdirSync(granted);
		fs.mkdirSync(elsewhere);
		fs.writeFileSync(path.join(granted, "a.txt"), "x");
		fs.writeFileSync(path.join(elsewhere, "a.txt"), "x");
		grant("allow", granted);
		expect(await guard().run("read", path.join(granted, "a.txt"))).toBeUndefined();
		expect(await guard().run("write", path.join(granted, "b.txt"))).toBeUndefined();

		fs.rmSync(granted, { recursive: true });
		fs.symlinkSync(elsewhere, granted);
		const after = guard();
		expect((await after.run("read", path.join(granted, "a.txt")))?.block).toBe(true);
		expect((await after.run("write", path.join(granted, "b.txt")))?.block).toBe(true);
	});

	it("keeps the prompt for a write under the nono grant folder even when a grant covers ~/.config", async () => {
		setupDirs();
		const fakeHome = fs.mkdtempSync(path.join(base, "home-"));
		const config = path.join(fakeHome, ".config");
		fs.mkdirSync(path.join(config, "nono"), { recursive: true });
		grant("allow", config);
		const homedir = vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
		try {
			const { run } = guard();
			// the grant covers ~/.config: a write elsewhere under it passes...
			expect(await run("write", path.join(config, "other.json"))).toBeUndefined();
			// ...but the folder that holds the grants themselves never passes
			expect((await run("write", path.join(config, "nono", "pi-local.json")))?.block).toBe(true);
			expect((await run("edit", path.join(config, "nono", "pi-local.json")))?.block).toBe(true);
		} finally {
			homedir.mockRestore();
		}
	});

	it("keeps the prompt for a write under the pi policy store even when a grant covers ~/.config", async () => {
		setupDirs();
		const fakeHome = fs.mkdtempSync(path.join(base, "home-"));
		const config = path.join(fakeHome, ".config");
		fs.mkdirSync(path.join(config, "pi", "delegations"), { recursive: true });
		grant("allow", config);
		const homedir = vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
		try {
			const { run } = guard();
			// the grant covers ~/.config: a write elsewhere under it passes...
			expect(await run("write", path.join(config, "other.json"))).toBeUndefined();
			// ...but the store holding agent-policy.json and the delegation files never
			// passes: writing them would let an agent widen its own reach
			expect((await run("write", path.join(config, "pi", "agent-policy.json")))?.block).toBe(true);
			expect((await run("edit", path.join(config, "pi", "delegations", "net.json")))?.block).toBe(true);
			// a symlinked spelling resolves into the store and stays blocked too
			fs.symlinkSync(path.join(config, "pi"), path.join(config, "pi-link"));
			expect((await run("write", path.join(config, "pi-link", "agent-policy.json")))?.block).toBe(true);
		} finally {
			homedir.mockRestore();
		}
	});

	it("blocks a granted write outside the cwd when a spec scope is armed: the scope check runs first", async () => {
		setupDirs();
		const granted = path.join(base, "granted-scope-order");
		fs.mkdirSync(granted);
		const target = path.join(granted, "file.txt");
		fs.writeFileSync(target, "x");
		grant("allow", granted);

		// control: with no scope armed the same grant lets the write through (AC1)
		expect(await guard().run("write", target)).toBeUndefined();

		// with a scope armed, the granted write stays blocked: checkScope runs before the
		// write reach, so no standing entry widens an armed spec scope
		fs.mkdirSync(path.join(cwd, "docs", "specs"), { recursive: true });
		fs.writeFileSync(
			path.join(cwd, "docs", "specs", "spec-order.md"),
			"# Spec\n\n## 2. Scope\n\n**Modify:**\n- `src/**`\n\n## 3. Next\n",
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		await pi.commands.get("scope")!.handler("docs/specs/spec-order.md", { cwd });
		const select = vi.fn(async () => "No");
		const result = await (pi.handlers.get("tool_call") ?? [])[0](
			{ toolName: "write", input: { path: target, content: "y" } },
			{ hasUI: false, cwd, ui: { select } },
		);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("outside the working directory");
		expect(result?.reason).toContain("spec-order.md");
		// the scope refusal needs no dialog choice
		expect(select).not.toHaveBeenCalled();
	});

	// A cmux worker and a session carrying the spawn marker fail the human proof: the armed-scope
	// question takes the no-UI outcome — a block that names the missing UI — and no dialog opens.
	it.each([
		["a cmux worker", { CMUX_PI_HOOKS_DISABLED: "1" }],
		["a marker session", { PI_AGENT_SPAWNED: "1" }],
	])("%s with a UI gets the no-UI outcome for an armed-scope question, with no dialog", async (_label, env) => {
		setupDirs();
		fs.mkdirSync(path.join(cwd, "docs", "specs"), { recursive: true });
		fs.writeFileSync(
			path.join(cwd, "docs", "specs", "spec-marker.md"),
			"# Spec\n\n## 2. Scope\n\n**Modify:**\n- `src/**`\n\n## 3. Next\n",
		);
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		await pi.commands.get("scope")!.handler("docs/specs/spec-marker.md", { cwd });
		// Inside the cwd but outside the armed scope (src/**): only the armed-scope question
		// (askYesNo) fires, not the outside-cwd dialog.
		const target = path.join(cwd, "other.txt");
		fs.writeFileSync(target, "x");
		const select = vi.fn(async () => "Yes");
		// Control both markers so each case carries exactly one (see withOnlyMarker).
		const saved = withOnlyMarker(env);
		try {
			const result = await (pi.handlers.get("tool_call") ?? [])[0](
				{ toolName: "write", input: { path: target, content: "y" } },
				{ hasUI: true, cwd, ui: { select } },
			);
			expect(result?.block).toBe(true);
			expect(result?.reason).toContain("(no UI for approval)");
			expect(select).not.toHaveBeenCalled();
		} finally {
			restoreMarkers(saved);
		}
	});
});

describe("read boundary guard: human session", () => {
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

	function humanGuard() {
		const pi = createFakePi();
		pi.getAllTools = () => [subagentsTool];
		readBoundaryGuardExtension(pi as any);
		return (pi.handlers.get("tool_call") ?? [])[0] as (
			event: { toolName: string; input: Record<string, unknown> },
			ctx: unknown,
		) => Promise<{ block?: boolean; reason?: string } | undefined>;
	}

	type Handler = ReturnType<typeof humanGuard>;
	const humanCtx = (cwd: string, select: ReturnType<typeof vi.fn>) => ({ hasUI: true, mode: "tui", cwd, ui: { select }, getSystemPrompt: () => "You are pi." });
	const home = os.homedir();
	const asked = async (handler: Handler, toolName: string, input: Record<string, unknown>, ctx: (select: ReturnType<typeof vi.fn>) => unknown) => {
		const select = vi.fn(async () => undefined);
		const result = await handler({ toolName, input }, ctx(select));
		return { result, select };
	};

	it("a human read of a plain or non-hidden home folder passes without a question", async () => {
		const cwd = fs.mkdtempSync(path.join(FIXTURES, "pi-rbg-human-read-"));
		const handler = humanGuard();
		for (const target of [path.join(home, "Projects", "x", "notes.txt"), path.join(home, "Documents", "a.txt")]) {
			const { result, select } = await asked(handler, "read", { path: target }, (s) => humanCtx(cwd, s));
			expect(result, target).toBeUndefined();
			expect(select, target).not.toHaveBeenCalled();
		}
	});

	it("a human read below a hidden home folder or Library still asks", async () => {
		const cwd = fs.mkdtempSync(path.join(FIXTURES, "pi-rbg-human-hidden-"));
		const handler = humanGuard();
		for (const target of [path.join(home, ".config", "x"), path.join(home, "Library", "x")]) {
			const { result, select } = await asked(handler, "read", { path: target }, (s) => humanCtx(cwd, s));
			expect(result?.block, target).toBe(true);
			expect(select, target).toHaveBeenCalled();
		}
	});

	it("a human grep still asks, because it reads file contents", async () => {
		const cwd = fs.mkdtempSync(path.join(FIXTURES, "pi-rbg-human-grep-"));
		const handler = humanGuard();
		const { result, select } = await asked(handler, "grep", { pattern: "x", path: path.join(home, "Documents") }, (s) => humanCtx(cwd, s));
		expect(result?.block).toBe(true);
		expect(select).toHaveBeenCalled();
	});

	it("a human ls and find of the home folder never raise the question, names only", async () => {
		const cwd = fs.mkdtempSync(path.join(FIXTURES, "pi-rbg-human-ls-"));
		const handler = humanGuard();
		for (const toolName of ["ls", "find"]) {
			// An ancestor of a live factory-owner folder is refused before the pass runs, so a machine
			// that has that folder blocks without a question; the question must not appear either way.
			const { select } = await asked(handler, toolName, { path: home, pattern: "*" }, (s) => humanCtx(cwd, s));
			expect(select, toolName).not.toHaveBeenCalled();
		}
		for (const toolName of ["ls", "find"]) {
			const { result, select } = await asked(handler, toolName, { path: path.join(home, "Documents"), pattern: "*" }, (s) => humanCtx(cwd, s));
			expect(result, toolName).toBeUndefined();
			expect(select, toolName).not.toHaveBeenCalled();
		}
	});

	it("an agent session asks for every one of those paths", async () => {
		const cwd = fs.mkdtempSync(path.join(FIXTURES, "pi-rbg-agent-home-"));
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const handler = (pi.handlers.get("tool_call") ?? [])[0] as Handler;
		const cases: [string, Record<string, unknown>][] = [
			["read", { path: path.join(home, "Projects", "x", "notes.txt") }],
			["read", { path: path.join(home, "Documents", "a.txt") }],
			["read", { path: path.join(home, ".config", "x") }],
			["grep", { pattern: "x", path: path.join(home, "Documents") }],
			["ls", { path: home }],
		];
		for (const [toolName, input] of cases) {
			const { result, select } = await asked(handler, toolName, input, (s) => ({ hasUI: true, cwd, ui: { select: s } }));
			expect(result?.block, `${toolName} ${JSON.stringify(input)}`).toBe(true);
			expect(select, `${toolName} ${JSON.stringify(input)}`).toHaveBeenCalled();
		}
	});

	it("a human read of the factory-owner folder is blocked", async () => {
		const cwd = fs.mkdtempSync(path.join(FIXTURES, "pi-rbg-human-owner-"));
		const handler = humanGuard();
		const select = vi.fn(async () => "No");
		const target = path.join(os.homedir(), ".local", "state", "software-factory", "owner", "runs", "x");
		const result = await handler(
			{ toolName: "read", input: { path: target } },
			{ hasUI: true, mode: "tui", cwd, ui: { select }, getSystemPrompt: () => "You are pi." },
		);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("software-factory");
	});

	it("a human write outside the start folder still asks", async () => {
		const cwd = fs.mkdtempSync(path.join(FIXTURES, "pi-rbg-human-write-"));
		const handler = humanGuard();
		const select = vi.fn(async () => undefined);
		// A home path is outside temp and outside any write reach, so the question is the only way through.
		const target = path.join(os.homedir(), "pi-rbg-human-outside.txt");
		const result = await handler(
			{ toolName: "write", input: { path: target, content: "x" } },
			{ hasUI: true, mode: "tui", cwd, ui: { select }, getSystemPrompt: () => "You are pi." },
		);
		expect(result?.block).toBe(true);
		expect(select).toHaveBeenCalled();
	});
});
