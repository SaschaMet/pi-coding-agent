import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import sandboxBashExtension from "../.pi/extensions/sandbox-bash.ts";
import { SUBAGENT_TAG } from "../.pi/extensions/lib/subagent-tag.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";
import { git, main, makeMainRepo, makeRepo, policyFixture, removeScratch, run, scratch, type PolicyFixture } from "./helpers/git-worktree-tool.ts";

// The session's own repo is the helper's scratch repo (`main`); the second project is `b`.
// Both are real git repos, so every lookup, branch rule and pointer check runs for real.
describe("git_worktree repo: library", () => {
	let a: string;
	let b: string;

	beforeEach(() => {
		makeMainRepo();
		a = main;
		b = path.join(scratch, "b");
		makeRepo(b);
	});

	afterEach(() => {
		removeScratch();
	});

	// AC1, AC4: a repo that is not the main checkout of a reachable project is refused with
	// code repo-not-reachable and creates nothing under b.
	const notAMainCheckout: Array<[string, () => { repo: string; roots: readonly string[] }]> = [
		["listed without reachable", () => ({ repo: b, roots: [] })],
		["a relative path", () => ({ repo: "b", roots: [fs.realpathSync(b)] })],
		["a subfolder of b", () => {
			fs.mkdirSync(path.join(b, "sub"));
			return { repo: path.join(b, "sub"), roots: [fs.realpathSync(b)] };
		}],
	];

	for (const [name, build] of notAMainCheckout) {
		it(`refuses a repo that is ${name}`, () => {
			const { repo, roots } = build();
			const target = path.join(b, ".worktrees", "x");
			const result = run({ action: "add", path: target, branch: "handsoff/t/x", base: "HEAD", repo }, a, { reachableRoots: roots });
			expect(result.ok).toBe(false);
			expect(result.code).toBe("repo-not-reachable");
			expect(fs.existsSync(target)).toBe(false);
			expect(fs.existsSync(path.join(b, ".worktrees"))).toBe(false);
		});
	}

	// AC3: a worktree of the listed project is not its main checkout.
	it("refuses a repo that is a worktree of the project", () => {
		const wt = path.join(b, ".worktrees", "seed");
		git(b, "worktree", "add", "-q", "-b", "seed-branch", wt, "HEAD");
		const before = git(b, "worktree", "list");
		const result = run({ action: "add", path: path.join(b, ".worktrees", "x"), branch: "handsoff/t/x", base: "HEAD", repo: wt }, a, { reachableRoots: [fs.realpathSync(b)] });
		expect(result.ok).toBe(false);
		expect(result.code).toBe("repo-not-reachable");
		expect(git(b, "worktree", "list")).toBe(before);
	});

	// AC2: with b reachable, the worktree lands under b and is keyed on b's history.
	it("adds a worktree under the named reachable project", () => {
		fs.writeFileSync(path.join(b, "second.txt"), "two\n");
		git(b, "add", "second.txt");
		git(b, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "second");
		const bHead = git(b, "rev-parse", "HEAD");
		expect(bHead).not.toBe(git(a, "rev-parse", "HEAD"));

		const target = path.join(b, ".worktrees", "x");
		const result = run({ action: "add", path: target, branch: "handsoff/t/x", base: "main", repo: b }, a, { reachableRoots: [fs.realpathSync(b)] });
		expect(result.refused).toBeUndefined();
		expect(result.ok).toBe(true);
		expect(git(b, "worktree", "list")).toContain(target);
		expect(git(b, "branch", "--list", "--format=%(refname:short)").split("\n")).toContain("handsoff/t/x");
		// The new tree sits on b's commit, which a does not have: the lookups ran in b.
		expect(git(target, "rev-parse", "HEAD")).toBe(bHead);
	});

	// AC7: the path is resolved inside the named project, so a path outside its .worktrees is refused.
	it("refuses a path outside the project's .worktrees folder", () => {
		const outside = path.join(b, "plain");
		const result = run({ action: "add", path: outside, branch: "handsoff/t/x", base: "HEAD", repo: b }, a, { reachableRoots: [fs.realpathSync(b)] });
		expect(result.ok).toBe(false);
		expect(result.refused?.length).toBeGreaterThan(0);
		expect(result.code).toBeUndefined();
		expect(fs.existsSync(outside)).toBe(false);
	});

	// AC8: with repo b the owners are b's main checkout only, so a tree registered under a is untouched.
	it("refuses to remove a tree registered under another repository", () => {
		const aTree = path.join(a, ".worktrees", "atree");
		expect(run({ action: "add", path: aTree, branch: "handsoff/t/atree", base: "HEAD" }, a).ok).toBe(true);
		const result = run({ action: "remove", path: aTree, repo: b }, a, { reachableRoots: [fs.realpathSync(b)] });
		expect(result.ok).toBe(false);
		expect(result.refused?.length).toBeGreaterThan(0);
		expect(result.code).toBeUndefined();
		expect(fs.existsSync(aTree)).toBe(true);
		expect(git(a, "worktree", "list")).toContain(aTree);
	});

	// AC9: the session's own main checkout is accepted when it is reachable; scope is unchanged.
	it("adds under the session's own reachable main checkout", () => {
		const aWt = path.join(a, ".worktrees", "swt");
		expect(run({ action: "add", path: aWt, branch: "handsoff/t/swt", base: "HEAD" }, a).ok).toBe(true);
		const target = path.join(a, ".worktrees", "another");
		const result = run({ action: "add", path: target, branch: "handsoff/t/another", base: "HEAD", repo: a }, aWt, { reachableRoots: [fs.realpathSync(a)] });
		expect(result.refused).toBeUndefined();
		expect(result.ok).toBe(true);
		expect(fs.existsSync(target)).toBe(true);
	});

	// AC10: the self-remove check keeps using the session folder, so a session inside the tree
	// being removed is refused even though the project is reachable.
	it("refuses to remove the worktree the session runs in", () => {
		const tree = path.join(a, ".worktrees", "victim");
		expect(run({ action: "add", path: tree, branch: "handsoff/t/victim", base: "HEAD" }, a).ok).toBe(true);
		const result = run({ action: "remove", path: tree, repo: a }, tree, { reachableRoots: [fs.realpathSync(a)] });
		expect(result.ok).toBe(false);
		expect(result.refused?.length).toBeGreaterThan(0);
		expect(result.code).toBeUndefined();
		expect(fs.existsSync(tree)).toBe(true);
	});
});

describe("git_worktree repo: registration", () => {
	let policy: PolicyFixture;
	let b: string;
	let auditLog: string;
	let previousAudit: string | undefined;

	function loadTool(): { execute: (id: string, params: any, signal: undefined, onUpdate: undefined, ctx: any) => Promise<any> } {
		const fake = createFakePi();
		sandboxBashExtension(asExtensionAPI(fake));
		return fake.tools.get("git_worktree")!;
	}

	// A lead session: a readable prompt with no subagent tag. cwd is the fixture folder, so
	// the session folder and the named repo differ.
	const leadCtx = () => ({ cwd: policy.base, getSystemPrompt: () => "lead prompt" });
	const subCtx = () => ({ cwd: b, getSystemPrompt: () => `${SUBAGENT_TAG}worker"/>` });

	function auditLines(): Array<Record<string, any>> {
		if (!fs.existsSync(auditLog)) return [];
		return fs.readFileSync(auditLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	}

	beforeEach(() => {
		policy = policyFixture();
		b = path.join(policy.base, "b");
		makeRepo(b);
		auditLog = path.join(policy.base, "git-worktree.jsonl");
		previousAudit = process.env.PI_RUN_OUTSIDE_AUDIT;
		process.env.PI_RUN_OUTSIDE_AUDIT = path.join(policy.base, "run-outside.jsonl");
	});

	afterEach(() => {
		policy.restore();
		if (previousAudit === undefined) delete process.env.PI_RUN_OUTSIDE_AUDIT;
		else process.env.PI_RUN_OUTSIDE_AUDIT = previousAudit;
		try {
			fs.chmodSync(policy.base, 0o700);
		} catch {
			// The folder may already be gone.
		}
		fs.rmSync(policy.base, { recursive: true, force: true });
	});

	// AC12: one line per call, created then removed, each carrying the identity fields.
	it("writes a created line then a removed line for add and remove with repo", async () => {
		policy.write({ [fs.realpathSync(b)]: { reachable: true } });
		const tool = loadTool();
		const target = path.join(b, ".worktrees", "x");
		await tool.execute("t1", { action: "add", path: target, branch: "handsoff/t/x", base: "HEAD", repo: b }, undefined, undefined, leadCtx());
		await tool.execute("t2", { action: "remove", path: target, repo: b }, undefined, undefined, leadCtx());

		const lines = auditLines();
		expect(lines).toHaveLength(2);
		expect(lines[0].decision).toBe("created");
		expect(lines[1].decision).toBe("removed");
		expect(lines[0].action).toBe("add");
		expect(lines[1].action).toBe("remove");
		for (const line of lines) {
			expect(line.v).toBe(1);
			expect(typeof line.at).toBe("string");
			expect(Number.isNaN(Date.parse(line.at))).toBe(false);
			expect(["session", "cmux-worker"]).toContain(line.kind);
			expect(line.cwd).toBe(policy.base);
			expect(line.repo).toBe(b);
			expect(typeof line.path).toBe("string");
			expect(line.path.length).toBeGreaterThan(0);
		}
		expect(lines[0].branch).toBe("handsoff/t/x");
	});

	// AC13, AC1: a refused call writes one refused line with the code, never a success line,
	// and creates nothing — for an unlisted repo and for one listed without the field.
	const refusedRepoPolicies: Array<[string, () => void]> = [
		["an unlisted repo", () => policy.write({})],
		["a repo listed without reachable", () => policy.write({ [fs.realpathSync(b)]: {} })],
	];

	for (const [name, setup] of refusedRepoPolicies) {
		it(`writes one refused line for ${name} and creates nothing`, async () => {
			setup();
			const tool = loadTool();
			const target = path.join(b, ".worktrees", "x");
			await expect(tool.execute("t1", { action: "add", path: target, branch: "handsoff/t/x", base: "HEAD", repo: b }, undefined, undefined, leadCtx())).rejects.toThrow();

			const lines = auditLines();
			expect(lines).toHaveLength(1);
			expect(lines[0].decision).toBe("refused");
			expect(lines[0].code).toBe("repo-not-reachable");
			expect(lines.some((line) => line.decision === "created" || line.decision === "removed")).toBe(false);
			expect(fs.existsSync(path.join(b, ".worktrees"))).toBe(false);
		});
	}

	// AC14: when the audit folder cannot be written, the call is refused before git runs.
	it("refuses before git runs when the audit folder is not writable", async () => {
		policy.write({ [fs.realpathSync(b)]: { reachable: true } });
		const tool = loadTool();
		const target = path.join(b, ".worktrees", "x");
		fs.chmodSync(policy.base, 0o500);
		try {
			await expect(tool.execute("t1", { action: "add", path: target, branch: "handsoff/t/x", base: "HEAD", repo: b }, undefined, undefined, leadCtx())).rejects.toThrow();
			expect(fs.existsSync(target)).toBe(false);
			expect(fs.existsSync(auditLog)).toBe(false);
		} finally {
			fs.chmodSync(policy.base, 0o700);
		}
		// Control: the same call succeeds once the folder is writable again.
		await tool.execute("t2", { action: "add", path: target, branch: "handsoff/t/x", base: "HEAD", repo: b }, undefined, undefined, leadCtx());
		expect(fs.existsSync(target)).toBe(true);
	});

	// AC5, AC20: a missing or empty policy file lists nothing, so the call is refused.
	const noReachable: Array<[string, () => void]> = [
		["the policy file is missing", () => {
			process.env.PI_AGENT_POLICY = path.join(policy.base, "no-policy.json");
		}],
		["the policy file is empty", () => {
			fs.writeFileSync(policy.file, "", { mode: 0o600 });
			fs.chmodSync(policy.file, 0o600);
		}],
	];

	for (const [name, setup] of noReachable) {
		it(`refuses with repo when ${name}`, async () => {
			setup();
			const tool = loadTool();
			const target = path.join(b, ".worktrees", "x");
			await expect(tool.execute("t1", { action: "add", path: target, branch: "handsoff/t/x", base: "HEAD", repo: b }, undefined, undefined, leadCtx())).rejects.toThrow();
			expect(fs.existsSync(target)).toBe(false);
			expect(fs.existsSync(path.join(b, ".worktrees"))).toBe(false);
			// The fail-closed path wrote its line: refused, repo-not-reachable, nothing else.
			const lines = auditLines();
			expect(lines).toHaveLength(1);
			expect(lines[0].decision).toBe("refused");
			expect(lines[0].code).toBe("repo-not-reachable");
		});
	}

	// AC6: a subagent is refused with or without repo, exactly as today.
	const subagentCalls: Array<[string, () => Record<string, unknown>]> = [
		["without repo", () => ({ action: "add", path: path.join(b, ".worktrees", "x"), branch: "handsoff/t/x", base: "HEAD" })],
		["with repo", () => ({ action: "add", path: path.join(b, ".worktrees", "x"), branch: "handsoff/t/x", base: "HEAD", repo: b })],
	];

	for (const [name, build] of subagentCalls) {
		it(`refuses a subagent caller ${name}`, async () => {
			policy.write({ [fs.realpathSync(b)]: { reachable: true } });
			const tool = loadTool();
			await expect(tool.execute("t1", build(), undefined, undefined, subCtx())).rejects.toThrow();
			expect(fs.existsSync(path.join(b, ".worktrees"))).toBe(false);
		});
	}
});