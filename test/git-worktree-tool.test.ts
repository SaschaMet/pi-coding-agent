import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import sandboxBashExtension from "../.pi/extensions/sandbox-bash.ts";
import { SAFE_GIT_ARGS, WORKTREE_BRANCH, checkGitPointers, runGitWorktree } from "../.pi/extensions/lib/git-worktree.ts";
import { graphExists } from "../.pi/extensions/lib/graphify-first.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

const realGit = execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim();

let scratch: string;
let main: string;

function git(cwd: string, ...args: string[]): string {
	return execFileSync(realGit, ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function branches(): string {
	return git(main, "branch", "--list", "--format=%(refname:short)");
}

function tmpDir(prefix: string): string {
	return fs.mkdtempSync(path.join(scratch, prefix));
}

function run(params: any, cwd: string = main, extra: { realGit?: string; env?: NodeJS.ProcessEnv } = {}) {
	return runGitWorktree(params, { cwd, realGit: extra.realGit ?? realGit, env: extra.env });
}

function add(target: string, branch: string, cwd: string = main) {
	return run({ action: "add", path: target, branch, base: "HEAD" }, cwd);
}

beforeEach(() => {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gwt-")));
	main = path.join(scratch, "main");
	fs.mkdirSync(main);
	git(main, "init", "-q", "-b", "main");
	git(main, "config", "user.email", "t@example.com");
	git(main, "config", "user.name", "t");
	fs.writeFileSync(path.join(main, "f.txt"), "x\n");
	git(main, "add", "f.txt");
	git(main, "commit", "-q", "-m", "init");
});

afterEach(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

describe("constants", () => {
	it("pins the safe git arguments", () => {
		expect(SAFE_GIT_ARGS).toEqual(["-c", "core.fsmonitor=false", "-c", "core.hooks" + "Path=/dev/null"]);
	});

	it("accepts only handsoff, hill-climb and factory branch names", () => {
		const accepted = ["handsoff/t/p", "hill-climb/r/r1-w1", "factory/7-add-greeting", "factory/t/p"];
		for (const branch of accepted) expect(WORKTREE_BRANCH.test(branch)).toBe(true);
		const refused = [
			"main",
			"feature/x",
			"handsoff",
			"handsoff/",
			"handsoff/../x",
			"factory",
			"factory/",
			"factory/../x",
		];
		for (const branch of refused) {
			expect(WORKTREE_BRANCH.test(branch)).toBe(false);
		}
	});
});

describe("runGitWorktree add", () => {
	it("creates a worktree and neutralizes planted config and hooks", () => {
		const marker1 = path.join(scratch, "marker1");
		const marker2 = path.join(scratch, "marker2");
		git(main, "config", "core.fsmonitor", `touch ${marker1}; false`);
		const hook = path.join(main, ".git", "hooks", "post-checkout");
		fs.mkdirSync(path.dirname(hook), { recursive: true });
		fs.writeFileSync(hook, `#!/bin/sh\ntouch ${marker2}\n`, { mode: 0o755 });

		const target = path.join(main, ".worktrees", "h", "p");
		const result = run({ action: "add", path: target, branch: "handsoff/t/p", base: "HEAD" });

		expect(result.refused).toBeUndefined();
		expect(result.ok).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(fs.existsSync(target)).toBe(true);
		expect(git(target, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", "HEAD"));
		expect(branches().split("\n")).toContain("handsoff/t/p");
		const pointer = fs.readFileSync(path.join(target, ".git"), "utf8");
		expect(pointer.startsWith("gitdir: ")).toBe(true);
		expect(pointer).toContain(path.join(main, ".git", "worktrees") + path.sep);
		expect(fs.existsSync(marker1)).toBe(false);
		expect(fs.existsSync(marker2)).toBe(false);
		expect(result.gitArgs!.slice(0, SAFE_GIT_ARGS.length)).toEqual(SAFE_GIT_ARGS);
		const dashdash = result.gitArgs!.indexOf("--");
		expect(dashdash).toBeGreaterThan(-1);
		expect(result.gitArgs!.indexOf(target)).toBeGreaterThan(dashdash);
	});

	it("nests worktrees under a lead worktree and removes them again", () => {
		const lead = path.join(main, ".worktrees", "h", "lead");
		expect(add(lead, "handsoff/t/lead").ok).toBe(true);

		const nested = path.join(lead, ".worktrees", "hill-climb-r", "r1-w1");
		const added = add(nested, "hill-climb/r/r1-w1", lead);
		expect(added.refused).toBeUndefined();
		expect(added.ok).toBe(true);
		expect(fs.existsSync(nested)).toBe(true);

		const removed = run({ action: "remove", path: nested }, lead);
		expect(removed.refused).toBeUndefined();
		expect(removed.ok).toBe(true);
		expect(fs.existsSync(nested)).toBe(false);
	});

	it("add refuses a target path over 230 chars before calling git", () => {
		const target = path.join(main, ".worktrees", "h", "a".repeat(200));
		expect(target.length).toBeGreaterThan(230);
		const before = branches();
		const result = add(target, "handsoff/t/long");
		expect(result.ok).toBe(false);
		expect(result.refused?.join(" ")).toContain(`${target.length} chars`);
		expect(result.refused?.join(" ")).toContain(".worktrees/<short-name>");
		expect(fs.existsSync(target)).toBe(false);
		expect(branches()).toBe(before);
	});

	describe("refusals", () => {
		const cases: Array<[string, () => any]> = [
			["path directly under the checkout", () => ({ path: path.join(main, "x"), branch: "handsoff/t/x" })],
			["path inside .git", () => ({ path: path.join(main, ".git", "x"), branch: "handsoff/t/x" })],
			["path outside the checkout", () => ({ path: path.join(scratch, "x"), branch: "handsoff/t/x" })],
			["path with a dot-dot segment", () => ({ path: `${main}/.worktrees/../x`, branch: "handsoff/t/x" })],
			["path with a NUL byte", () => ({ path: path.join(main, ".worktrees", "h", "a\0b"), branch: "handsoff/t/x" })],
			["branch main", () => ({ path: path.join(main, ".worktrees", "h", "x"), branch: "main" })],
			["branch feature/x", () => ({ path: path.join(main, ".worktrees", "h", "x"), branch: "feature/x" })],
			["branch ending in .lock", () => ({ path: path.join(main, ".worktrees", "h", "x"), branch: "handsoff/x.lock" })],
			["branch with double dots", () => ({ path: path.join(main, ".worktrees", "h", "x"), branch: "handsoff/a..b" })],
			["branch that looks like an option", () => ({ path: path.join(main, ".worktrees", "h", "x"), branch: "-b" })],
			["base that looks like an option", () => ({ path: path.join(main, ".worktrees", "h", "x"), branch: "handsoff/t/x", base: "-x" })],
			["base that is not a ref", () => ({ path: path.join(main, ".worktrees", "h", "x"), branch: "handsoff/t/x", base: "nope-not-a-ref" })],
			["missing branch", () => ({ path: path.join(main, ".worktrees", "h", "x") })],
		];

		for (const [name, build] of cases) {
			it(`refuses ${name}`, () => {
				const before = branches();
				const params = { action: "add", ...build() };
				const result = run(params);
				expect(result.ok).toBe(false);
				expect(result.refused?.length).toBeGreaterThan(0);
				expect(branches()).toBe(before);
				if (typeof params.path === "string" && !params.path.includes("\0")) {
					expect(fs.existsSync(path.join(main, ".worktrees", "h", "x"))).toBe(false);
				}
			});
		}

		it("refuses when .worktrees is a symlink", () => {
			const ext = tmpDir("ext-");
			fs.symlinkSync(ext, path.join(main, ".worktrees"));
			const before = branches();
			const result = add(path.join(main, ".worktrees", "h", "x"), "handsoff/t/x");
			expect(result.refused?.length).toBeGreaterThan(0);
			expect(fs.existsSync(path.join(ext, "h", "x"))).toBe(false);
			expect(branches()).toBe(before);
		});

		it("refuses when an intermediate folder is a symlink", () => {
			const ext = tmpDir("ext-");
			fs.mkdirSync(path.join(main, ".worktrees"));
			fs.symlinkSync(ext, path.join(main, ".worktrees", "h"));
			const before = branches();
			const result = add(path.join(main, ".worktrees", "h", "x"), "handsoff/t/x");
			expect(result.refused?.length).toBeGreaterThan(0);
			expect(fs.existsSync(path.join(ext, "x"))).toBe(false);
			expect(branches()).toBe(before);
		});

		it("refuses an existing target folder", () => {
			const target = path.join(main, ".worktrees", "h", "x");
			fs.mkdirSync(target, { recursive: true });
			const before = branches();
			const result = add(target, "handsoff/t/x");
			expect(result.refused?.length).toBeGreaterThan(0);
			expect(branches()).toBe(before);
		});

		it("refuses a branch that already exists", () => {
			git(main, "branch", "handsoff/t/dup");
			const target = path.join(main, ".worktrees", "h", "x");
			const result = add(target, "handsoff/t/dup");
			expect(result.refused?.length).toBeGreaterThan(0);
			expect(fs.existsSync(target)).toBe(false);
		});

		it("names all three branch prefixes in its refusal", () => {
			const result = add(path.join(main, ".worktrees", "h", "x"), "feature/x");
			expect(result.ok).toBe(false);
			const refusal = result.refused?.join(" ");
			expect(refusal).toContain("branch feature/x must match");
			for (const prefix of ["handsoff/<name>", "hill-climb/<name>", "factory/<name>"]) {
				expect(refusal).toContain(prefix);
			}
		});

		it("refuses a path inside a sibling worktree's .worktrees", () => {
			const other = path.join(main, ".worktrees", "h", "other");
			expect(add(other, "handsoff/t/other").ok).toBe(true);
			const target = path.join(other, ".worktrees", "x");
			const before = branches();
			const result = add(target, "handsoff/t/x");
			expect(result.refused?.length).toBeGreaterThan(0);
			expect(fs.existsSync(target)).toBe(false);
			expect(branches()).toBe(before);
		});

		it("refuses a relative git path", () => {
			const target = path.join(main, ".worktrees", "h", "x");
			const result = run({ action: "add", path: target, branch: "handsoff/t/x", base: "HEAD" }, main, { realGit: "git" });
			expect(result.refused?.length).toBeGreaterThan(0);
			expect(fs.existsSync(target)).toBe(false);
		});
	});
});

describe("runGitWorktree add, target moved by git's run", () => {
	// A wrapper that lets git finish, then swaps the new folder for a symlink to it, the way a
	// parallel process could redirect the checkout.
	it("refuses the result when the target no longer resolves to itself", () => {
		const bin = tmpDir("bin-");
		const wrapper = path.join(bin, "git");
		fs.writeFileSync(
			wrapper,
			`#!/bin/sh\n'${realGit}' "$@"\nrc=$?\nif [ "$rc" = 0 ] && [ "$5" = worktree ] && [ "$6" = add ]; then\n  for a in "$@"; do dir=$prev; prev=$a; done\n  mv "$dir" "$dir.real" && ln -s "$dir.real" "$dir"\nfi\nexit $rc\n`,
			{ mode: 0o755 },
		);
		const target = path.join(main, ".worktrees", "h", "p");
		const result = run({ action: "add", path: target, branch: "handsoff/t/p", base: "HEAD" }, main, { realGit: wrapper });
		expect(result.ok).toBe(false);
		expect(result.refused?.some((line) => /moved/.test(line))).toBe(true);
		expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
	});
});

describe("runGitWorktree remove", () => {
	it("refuses the main checkout", () => {
		const result = run({ action: "remove", path: main });
		expect(result.refused?.length).toBeGreaterThan(0);
		expect(fs.existsSync(main)).toBe(true);
	});

	it("refuses to remove its own tree", () => {
		const lead = path.join(main, ".worktrees", "h", "lead");
		expect(add(lead, "handsoff/t/lead").ok).toBe(true);
		const result = run({ action: "remove", path: lead }, lead);
		expect(result.refused?.length).toBeGreaterThan(0);
		expect(fs.existsSync(lead)).toBe(true);
	});

	it("refuses a plain folder that is not a registered worktree", () => {
		const plain = path.join(main, ".worktrees", "h", "plain");
		fs.mkdirSync(plain, { recursive: true });
		const result = run({ action: "remove", path: plain });
		expect(result.refused?.length).toBeGreaterThan(0);
		expect(fs.existsSync(plain)).toBe(true);
	});

	it("refuses a registered worktree outside the allowed roots", () => {
		const outside = path.join(scratch, "outside-wt");
		git(main, "worktree", "add", "-q", "-b", "outside-branch", outside, "HEAD");
		const result = run({ action: "remove", path: outside });
		expect(result.refused?.length).toBeGreaterThan(0);
		expect(fs.existsSync(outside)).toBe(true);
	});

	it("reports git's failure verbatim for a dirty worktree", () => {
		const target = path.join(main, ".worktrees", "h", "dirty");
		expect(add(target, "handsoff/t/dirty").ok).toBe(true);
		fs.writeFileSync(path.join(target, "untracked.txt"), "u\n");
		fs.writeFileSync(path.join(target, "f.txt"), "changed\n");

		const result = run({ action: "remove", path: target });
		expect(result.refused).toBeUndefined();
		expect(result.ok).toBe(false);
		expect(typeof result.exitCode).toBe("number");
		expect(result.exitCode).not.toBe(0);
		expect(typeof result.stderr).toBe("string");
		expect(result.stderr!.length).toBeGreaterThan(0);
		expect(result.stderr).toContain("contains modified or untracked files");
		expect(fs.existsSync(target)).toBe(true);
	});

	// git refuses the common case, a dirty worktree: the links must go back, or that worktree
	// can no longer run tests and typecheck, and nothing would say why.
	it("links the shared folders again when git refuses a dirty worktree, and names them", () => {
		seedSharedDirs();
		const target = path.join(main, ".worktrees", "h", "dirty");
		expect(add(target, "handsoff/t/dirty").ok).toBe(true);
		fs.writeFileSync(path.join(target, "f.txt"), "changed\n");

		const result = run({ action: "remove", path: target });
		expect(result.ok).toBe(false);
		expect(result.unlinked).toHaveLength(2);
		expect(result.relinked).toEqual([`relinked ${path.join(target, "node_modules")}`, `relinked ${path.join(target, ".pi", "npm")}`]);
		for (const name of ["node_modules", path.join(".pi", "npm")]) {
			expect(fs.lstatSync(path.join(target, name)).isSymbolicLink(), name).toBe(true);
			expect(fs.realpathSync(path.join(target, name)), name).toBe(fs.realpathSync(path.join(main, name)));
		}
	});

	it("says could not relink for a shared folder the main checkout lost, and relinks the other", () => {
		seedSharedDirs();
		const target = path.join(main, ".worktrees", "h", "gone");
		expect(add(target, "handsoff/t/gone").ok).toBe(true);
		fs.rmSync(path.join(main, "node_modules"), { recursive: true, force: true });
		fs.writeFileSync(path.join(target, "f.txt"), "changed\n");

		const result = run({ action: "remove", path: target });
		expect(result.ok).toBe(false);
		expect(result.relinked).toEqual([
			`could not relink ${path.join(target, "node_modules")}: ${path.join(main, "node_modules")} is missing or not a directory`,
			`relinked ${path.join(target, ".pi", "npm")}`,
		]);
		expect(fs.existsSync(path.join(target, "node_modules"))).toBe(false);
		expect(fs.lstatSync(path.join(target, ".pi", "npm")).isSymbolicLink()).toBe(true);
	});

	it("relinks nothing after a clean remove", () => {
		seedSharedDirs();
		const target = path.join(main, ".worktrees", "h", "clean");
		expect(add(target, "handsoff/t/clean").ok).toBe(true);
		const result = run({ action: "remove", path: target });
		expect(result.ok).toBe(true);
		expect(result.relinked).toEqual([]);
		expect(fs.existsSync(target)).toBe(false);
	});

	it("rejects unknown fields", () => {
		const target = path.join(main, ".worktrees", "h", "p");
		expect(add(target, "handsoff/t/p").ok).toBe(true);
		const result = run({ action: "remove", path: target, force: true });
		expect(result.refused?.length).toBeGreaterThan(0);
		expect(fs.existsSync(target)).toBe(true);
	});
});

function seedSharedDirs(which: string[] = ["node_modules", path.join(".pi", "npm")]): void {
	// The .pi/npm link needs its parent in the worktree, so the scratch repo tracks a placeholder there.
	fs.mkdirSync(path.join(main, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(main, ".pi", ".keep"), "");
	if (git(main, "ls-files", ".pi/.keep") === "") {
		git(main, "add", "-f", ".pi/.keep");
		git(main, "commit", "-q", "-m", "keep");
	}
	for (const name of which) {
		fs.mkdirSync(path.join(main, name), { recursive: true });
		fs.writeFileSync(path.join(main, name, "marker.txt"), `${name}\n`);
	}
}

const graphBytes = '{"nodes":[],"edges":[]}\n';

function seedGraph(): void {
	// graphify-out is ignored in the real repo, so the graph needs no gitignore or commit here.
	fs.mkdirSync(path.join(main, "graphify-out"));
	fs.writeFileSync(path.join(main, "graphify-out", "graph.json"), graphBytes);
}

describe("shared folder links", () => {
	const names = ["node_modules", path.join(".pi", "npm")];

	it("links node_modules and .pi/npm from the main checkout on add", () => {
		seedSharedDirs();
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		expect(result.refused).toBeUndefined();
		expect(result.ok).toBe(true);
		expect(result.linked).toHaveLength(2);
		for (const name of names) {
			const link = path.join(target, name);
			expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
			expect(fs.realpathSync(link)).toBe(fs.realpathSync(path.join(main, name)));
			expect(fs.readFileSync(path.join(link, "marker.txt"), "utf8")).toBe(`${name}\n`);
			expect(result.linked).toContain(link);
		}
	});

	it("still adds and names the skipped link when the main checkout lacks a folder", () => {
		seedSharedDirs(["node_modules"]);
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		expect(result.ok).toBe(true);
		expect(result.linked).toEqual([path.join(target, "node_modules")]);
		expect(result.skippedLinks).toHaveLength(1);
		expect(result.skippedLinks![0]).toContain(path.join(".pi", "npm"));
		expect(fs.existsSync(path.join(target, ".pi", "npm"))).toBe(false);
	});

	it("skips a link whose name already exists in the new worktree", () => {
		seedSharedDirs();
		// A tracked node_modules folder checks out with the worktree and must stay untouched.
		fs.rmSync(path.join(main, "node_modules"), { recursive: true });
		fs.mkdirSync(path.join(main, "node_modules"));
		fs.writeFileSync(path.join(main, "node_modules", "tracked.txt"), "t\n");
		git(main, "add", "-f", "node_modules/tracked.txt");
		git(main, "commit", "-q", "-m", "track");
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		expect(result.ok).toBe(true);
		expect(fs.lstatSync(path.join(target, "node_modules")).isSymbolicLink()).toBe(false);
		expect(result.skippedLinks).toEqual([`${path.join(target, "node_modules")}: already exists`]);
	});

	it("unlinks both links on remove so git accepts a clean remove", () => {
		seedSharedDirs();
		const target = path.join(main, ".worktrees", "h", "p");
		expect(add(target, "handsoff/t/p").ok).toBe(true);
		const result = run({ action: "remove", path: target });
		expect(result.refused).toBeUndefined();
		expect(result.ok).toBe(true);
		expect(result.unlinked).toHaveLength(2);
		expect(fs.existsSync(target)).toBe(false);
		// Removing a link never touches what it pointed at.
		expect(fs.existsSync(path.join(main, "node_modules", "marker.txt"))).toBe(true);
		expect(fs.existsSync(path.join(main, ".pi", "npm", "marker.txt"))).toBe(true);
	});

	it("unlinks a broken link on remove", () => {
		seedSharedDirs();
		const target = path.join(main, ".worktrees", "h", "p");
		expect(add(target, "handsoff/t/p").ok).toBe(true);
		fs.unlinkSync(path.join(target, "node_modules"));
		fs.symlinkSync(path.join(scratch, "gone"), path.join(target, "node_modules"), "dir");
		const result = run({ action: "remove", path: target });
		expect(result.ok).toBe(true);
		expect(fs.existsSync(target)).toBe(false);
	});

	it("never unlinks a real folder on remove", () => {
		fs.writeFileSync(path.join(main, ".gitignore"), "node_modules\n.pi/npm\n");
		git(main, "add", ".gitignore");
		git(main, "commit", "-q", "-m", "ignore");
		seedSharedDirs();
		const target = path.join(main, ".worktrees", "h", "p");
		expect(add(target, "handsoff/t/p").ok).toBe(true);
		fs.unlinkSync(path.join(target, "node_modules"));
		fs.mkdirSync(path.join(target, "node_modules"));
		fs.writeFileSync(path.join(target, "node_modules", "real.txt"), "r\n");
		const result = run({ action: "remove", path: target });
		expect(result.refused).toBeUndefined();
		expect(result.unlinked).toEqual([path.join(target, ".pi", "npm")]);
	});

	it("keeps a linked worktree out of the pointer pre-check problems", () => {
		seedSharedDirs();
		const target = path.join(main, ".worktrees", "h", "p");
		expect(add(target, "handsoff/t/p").ok).toBe(true);
		expect(checkGitPointers(main)).toEqual([]);
	});

	it("never links or unlinks through a .pi that is a symlink", () => {
		// A branch can track .pi as a symlink to any folder, and git checks that out into the worktree.
		const outside = tmpDir("outside-");
		for (const name of names) {
			fs.mkdirSync(path.join(main, name), { recursive: true });
			fs.writeFileSync(path.join(main, name, "marker.txt"), `${name}\n`);
		}
		const linkTarget = path.join(scratch, "pi-link-target.txt");
		fs.writeFileSync(linkTarget, outside);
		const blob = git(main, "hash-object", "-w", linkTarget);
		git(main, "update-index", "--add", "--cacheinfo", `120000,${blob},.pi`);
		git(main, "commit", "-q", "-m", "pi link");
		const target = path.join(main, ".worktrees", "h", "p");
		const added = add(target, "handsoff/t/p");
		expect(added.ok).toBe(true);
		expect(fs.lstatSync(path.join(target, ".pi")).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(path.join(outside, "npm"))).toBe(false);
		expect(added.skippedLinks?.some((line) => line.includes(path.join(".pi", "npm")))).toBe(true);

		fs.symlinkSync(path.join(scratch, "gone"), path.join(outside, "npm"), "dir");
		const removed = run({ action: "remove", path: target });
		expect(removed.ok).toBe(true);
		expect(fs.lstatSync(path.join(outside, "npm")).isSymbolicLink()).toBe(true);
	});

	it("still adds and removes when .pi is a file in the branch", () => {
		fs.mkdirSync(path.join(main, "node_modules"));
		fs.writeFileSync(path.join(main, ".pi"), "not a folder\n");
		git(main, "add", ".pi");
		git(main, "commit", "-q", "-m", "pi file");
		const target = path.join(main, ".worktrees", "h", "p");
		const added = add(target, "handsoff/t/p");
		expect(added.refused).toBeUndefined();
		expect(added.ok).toBe(true);
		expect(added.linked).toEqual([path.join(target, "node_modules")]);
		expect(run({ action: "remove", path: target }).ok).toBe(true);
	});

	it("lets a typecheck inside the new worktree resolve imports through both links", () => {
		seedSharedDirs();
		// The two import shapes the worktree tests use: a bare package name and a relative
		// path under .pi/npm, from a file one folder below the worktree root like the test files.
		for (const dir of [path.join(main, "node_modules", "fake-pkg"), path.join(main, ".pi", "npm", "node_modules", "fake-sub")]) {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "index.d.ts"), "export const value: number;\n");
			fs.writeFileSync(path.join(dir, "index.js"), "exports.value = 1;\n");
		}
		const target = path.join(main, ".worktrees", "h", "p");
		expect(add(target, "handsoff/t/p").ok).toBe(true);
		fs.mkdirSync(path.join(target, "test"));
		const probe = path.join("test", "probe.ts");
		fs.writeFileSync(
			path.join(target, probe),
			'import { value as throughNodeModules } from "fake-pkg";\nimport { value as throughPiNpm } from "../.pi/npm/node_modules/fake-sub/index.js";\nvoid throughNodeModules; void throughPiNpm;\n',
		);
		const tsc = path.join(path.dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
		const checked = spawnSync(
			process.execPath,
			[tsc, "--noEmit", "--strict", "--skipLibCheck", "--module", "nodenext", "--target", "es2022", probe],
			{ cwd: target, encoding: "utf8" },
		);
		expect(checked.status).toBe(0);
		expect(checked.stdout).not.toMatch(/TS2307/);
	});
});

describe("code graph copy", () => {
	it("copies the main checkout's graph into the new worktree", () => {
		seedGraph();
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		const copy = path.join(target, "graphify-out", "graph.json");
		expect(result.ok).toBe(true);
		expect(fs.existsSync(copy)).toBe(true);
		// A copy, never a link: a link back into the main checkout would be a write path out of the worktree.
		expect(fs.lstatSync(copy).isSymbolicLink()).toBe(false);
		expect(fs.lstatSync(copy).isFile()).toBe(true);
		expect(fs.readFileSync(copy, "utf8")).toBe(graphBytes);
		// The graphify-first guard arms only on a graph in its own working directory.
		expect(graphExists(target)).toBe(true);
		expect(result.copied).toEqual([copy]);
	});

	it("adds without a graph copy when the main checkout has no graph", () => {
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		expect(result.ok).toBe(true);
		expect(fs.existsSync(path.join(target, "graphify-out"))).toBe(false);
		expect(result.copied ?? []).toEqual([]);
		// A main checkout without a graph is the normal case, not a problem worth a line.
		expect(result.skippedLinks?.some((line) => line.includes("graphify-out"))).toBeFalsy();
	});

	it("skips the copy when the main checkout's graph is not a regular file", () => {
		// A link at the source could point anywhere, so the copy refuses it instead of following it.
		const real = path.join(scratch, "real-graph.json");
		fs.writeFileSync(real, graphBytes);
		fs.mkdirSync(path.join(main, "graphify-out"));
		fs.symlinkSync(real, path.join(main, "graphify-out", "graph.json"), "file");
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		const copy = path.join(target, "graphify-out", "graph.json");
		expect(result.ok).toBe(true);
		expect(fs.existsSync(copy)).toBe(false);
		expect(result.copied ?? []).toEqual([]);
		expect(result.skippedLinks?.some((line) => line.includes(copy) && line.includes("not a regular file"))).toBe(true);
	});

	it("skips the copy when the main checkout's graphify-out is a link to a folder", () => {
		// A folder link in the source path can name any folder the reader may not see, and a
		// path-based copy follows it, so the copy insists on a real folder in the main checkout.
		const elsewhere = tmpDir("outside-");
		fs.writeFileSync(path.join(elsewhere, "graph.json"), graphBytes);
		fs.symlinkSync(elsewhere, path.join(main, "graphify-out"), "dir");
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		const copy = path.join(target, "graphify-out", "graph.json");
		expect(result.ok).toBe(true);
		expect(fs.existsSync(copy)).toBe(false);
		expect(result.copied ?? []).toEqual([]);
		expect(
			result.skippedLinks?.some((line) => line.includes(path.join(main, "graphify-out")) && line.includes("not a real folder")),
		).toBe(true);
	});

	it("skips the copy when the main checkout's graph is a fifo", () => {
		// Opening a fifo for reading blocks forever, so the copy must refuse it before any open.
		fs.mkdirSync(path.join(main, "graphify-out"));
		const fifo = path.join(main, "graphify-out", "graph.json");
		execFileSync("mkfifo", [fifo]);
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		const copy = path.join(target, "graphify-out", "graph.json");
		expect(result.ok).toBe(true);
		expect(fs.existsSync(copy)).toBe(false);
		expect(result.copied ?? []).toEqual([]);
		expect(result.skippedLinks?.some((line) => line.includes("not a regular file"))).toBe(true);
	}, 20_000);

	it("turns a copy error into a skip line", (context) => {
		// root reads mode-000 files, so the permission failure would not happen for it.
		if (process.getuid?.() === 0) context.skip();
		seedGraph();
		const source = path.join(main, "graphify-out", "graph.json");
		fs.chmodSync(source, 0o000);
		try {
			const target = path.join(main, ".worktrees", "h", "p");
			const result = add(target, "handsoff/t/p");
			const copy = path.join(target, "graphify-out", "graph.json");
			expect(result.ok).toBe(true);
			expect(fs.existsSync(copy)).toBe(false);
			expect(result.copied ?? []).toEqual([]);
			expect(result.skippedLinks?.some((line) => line.includes(copy))).toBe(true);
		} finally {
			// The mode must go back before cleanup, or the scratch tree could not be removed.
			fs.chmodSync(source, 0o644);
		}
	});

	it("never writes through a graphify-out the branch tracks as a symlink", () => {
		const outside = tmpDir("outside-");
		const linkTarget = path.join(scratch, "graphify-out-link.txt");
		fs.writeFileSync(linkTarget, outside);
		const blob = git(main, "hash-object", "-w", linkTarget);
		git(main, "update-index", "--add", "--cacheinfo", `120000,${blob},graphify-out`);
		git(main, "commit", "-q", "-m", "graphify-out link");
		seedGraph();
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		const tracked = path.join(target, "graphify-out");
		expect(result.ok).toBe(true);
		// A branch can track graphify-out as a link to any folder; writing through it would
		// write outside the worktree, so the copy leaves it exactly as git checked it out.
		expect(fs.lstatSync(tracked).isSymbolicLink()).toBe(true);
		expect(fs.realpathSync(tracked)).toBe(fs.realpathSync(outside));
		expect(fs.existsSync(path.join(outside, "graph.json"))).toBe(false);
		expect(result.copied ?? []).toEqual([]);
		expect(result.skippedLinks?.some((line) => line.includes(tracked))).toBe(true);
	});

	it("never writes over a graphify-out the branch tracks as a file", () => {
		const file = path.join(scratch, "graphify-out-file.txt");
		fs.writeFileSync(file, "not a folder\n");
		const blob = git(main, "hash-object", "-w", file);
		git(main, "update-index", "--add", "--cacheinfo", `100644,${blob},graphify-out`);
		git(main, "commit", "-q", "-m", "graphify-out file");
		seedGraph();
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		const tracked = path.join(target, "graphify-out");
		expect(result.ok).toBe(true);
		expect(fs.lstatSync(tracked).isFile()).toBe(true);
		expect(fs.readFileSync(tracked, "utf8")).toBe("not a folder\n");
		expect(result.copied ?? []).toEqual([]);
		// "not a real folder" pins the real-folder check itself, not just any copy failure.
		expect(result.skippedLinks?.some((line) => line.includes(tracked) && line.includes("not a real folder"))).toBe(true);
	});

	it("leaves a graph the branch already tracks untouched", () => {
		const tracked = path.join(scratch, "tracked-graph.json");
		fs.writeFileSync(tracked, "branch graph\n");
		const blob = git(main, "hash-object", "-w", tracked);
		git(main, "update-index", "--add", "--cacheinfo", `100644,${blob},graphify-out/graph.json`);
		git(main, "commit", "-q", "-m", "tracked graph");
		// Main's graph differs from the tracked one, so an overwrite of the checked-out file would show.
		seedGraph();
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		const copy = path.join(target, "graphify-out", "graph.json");
		expect(result.ok).toBe(true);
		expect(fs.readFileSync(copy, "utf8")).toBe("branch graph\n");
		expect(result.copied ?? []).toEqual([]);
		expect(result.skippedLinks?.some((line) => line.includes(copy) && line.includes("already exists"))).toBe(true);
	});

	it("leaves a dangling graph link the branch tracks alone", () => {
		// A tracked link at the destination name points wherever git put it, so the copy must
		// refuse it without writing through it, even though the link's target does not exist.
		const outside = tmpDir("outside-");
		const missing = path.join(outside, "missing.json");
		const linkFile = path.join(scratch, "dangling-graph.txt");
		fs.writeFileSync(linkFile, missing);
		const blob = git(main, "hash-object", "-w", linkFile);
		git(main, "update-index", "--add", "--cacheinfo", `120000,${blob},graphify-out/graph.json`);
		git(main, "commit", "-q", "-m", "dangling graph link");
		seedGraph();
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		const copy = path.join(target, "graphify-out", "graph.json");
		expect(result.ok).toBe(true);
		expect(fs.lstatSync(copy).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(missing)).toBe(false);
		expect(result.copied ?? []).toEqual([]);
		expect(result.skippedLinks?.some((line) => line.includes(copy))).toBe(true);
	});

	it("removes a worktree that carries a graph copy without force", () => {
		// The real repo ignores graphify-out/*, so an ignored copy must not block a clean remove.
		fs.writeFileSync(path.join(main, ".gitignore"), "graphify-out/*\n");
		git(main, "add", ".gitignore");
		git(main, "commit", "-q", "-m", "ignore");
		seedGraph();
		const target = path.join(main, ".worktrees", "h", "p");
		expect(add(target, "handsoff/t/p").ok).toBe(true);
		expect(fs.existsSync(path.join(target, "graphify-out", "graph.json"))).toBe(true);
		const result = run({ action: "remove", "path": target });
		expect(result.ok).toBe(true);
		expect(fs.existsSync(target)).toBe(false);
		// The worktree's copy is disposable; the main checkout's graph never is.
		expect(fs.readFileSync(path.join(main, "graphify-out", "graph.json"), "utf8")).toBe(graphBytes);
	});
});

describe("pointer pre-check", () => {
	it("refuses an add when a bad pointer exists", () => {
		fs.writeFileSync(path.join(main, ".git", "commondir"), "../elsewhere\n");
		const target = path.join(main, ".worktrees", "h", "p");
		const result = add(target, "handsoff/t/p");
		expect(result.refused?.some((line) => line.startsWith("bad "))).toBe(true);
		expect(fs.existsSync(target)).toBe(false);
	});

	it("refuses a remove when a bad pointer exists", () => {
		const target = path.join(main, ".worktrees", "h", "p");
		expect(add(target, "handsoff/t/p").ok).toBe(true);
		fs.writeFileSync(path.join(main, ".git", "commondir"), "../elsewhere\n");
		const result = run({ action: "remove", path: target });
		expect(result.refused?.some((line) => line.startsWith("bad "))).toBe(true);
		expect(fs.existsSync(target)).toBe(true);
	});
});

describe("environment and invocation", () => {
	it("refuses when the main checkout cannot be determined", () => {
		const notRepo = tmpDir("norepo-");
		const result = add(path.join(notRepo, ".worktrees", "h", "p"), "handsoff/t/p", notRepo);
		expect(result.refused?.length).toBeGreaterThan(0);
	});

	it("never runs a branch name through a shell", () => {
		const marker = path.join(scratch, "shell-marker");
		const target = path.join(main, ".worktrees", "h", "x");
		const result = add(target, `handsoff/$(touch ${marker})`);
		expect(result.refused?.length).toBeGreaterThan(0);
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("handles paths with spaces and quotes", () => {
		const target = path.join(main, ".worktrees", "h", "it's a dir");
		const result = add(target, "handsoff/t/sq");
		expect(result.refused).toBeUndefined();
		expect(result.ok).toBe(true);
		expect(fs.existsSync(target)).toBe(true);
	});

	it("ignores hostile git environment variables and PATH entries", () => {
		const marker = path.join(scratch, "fake-git-marker");
		const bin = tmpDir("bin-");
		fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
		const env = {
			...process.env,
			GIT_DIR: "/nonexistent",
			GIT_WORK_TREE: "/nonexistent",
			PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
		};
		const target = path.join(main, ".worktrees", "h", "p");
		const result = run({ action: "add", path: target, branch: "handsoff/t/p", base: "HEAD" }, main, { env });
		expect(result.ok).toBe(true);
		expect(fs.existsSync(target)).toBe(true);
		expect(fs.existsSync(marker)).toBe(false);
	});
});

describe("extension registration", () => {
	it("registers a strict git_worktree tool", () => {
		const fake = createFakePi();
		sandboxBashExtension(asExtensionAPI(fake));
		const tool: any = fake.tools.get("git_worktree");
		expect(tool).toBeDefined();
		const schema = tool.parameters;
		expect(schema.additionalProperties).toBe(false);
		const action = schema.properties.action;
		const values: unknown[] = action.enum ?? (action.anyOf ?? action.oneOf ?? []).map((v: any) => v.const);
		expect([...values].sort()).toEqual(["add", "remove"]);
	});

	it("names the created and removed links in its result", async () => {
		seedSharedDirs();
		const fake = createFakePi();
		sandboxBashExtension(asExtensionAPI(fake));
		const tool: any = fake.tools.get("git_worktree");
		const target = path.join(main, ".worktrees", "h", "p");
		const added = await tool.execute("t1", { action: "add", path: target, branch: "handsoff/t/p", base: "HEAD" }, undefined, undefined, { cwd: main });
		expect(added.details.linked).toEqual([path.join(target, "node_modules"), path.join(target, ".pi", "npm")]);
		expect(added.content[0].text).toContain(`linked ${path.join(target, "node_modules")}\n`);
		expect(added.content[0].text).toContain(`linked ${path.join(target, ".pi", "npm")}\n`);

		const removed = await tool.execute("t2", { action: "remove", path: target }, undefined, undefined, { cwd: main });
		expect(removed.details.unlinked).toHaveLength(2);
		expect(removed.content[0].text).toContain(`unlinked ${path.join(target, ".pi", "npm")}\n`);
		expect(fs.existsSync(target)).toBe(false);
	});

	it("names the copied graph in its result", async () => {
		seedGraph();
		const fake = createFakePi();
		sandboxBashExtension(asExtensionAPI(fake));
		const tool: any = fake.tools.get("git_worktree");
		const target = path.join(main, ".worktrees", "h", "p");
		const added = await tool.execute("t1", { action: "add", path: target, branch: "handsoff/t/p", base: "HEAD" }, undefined, undefined, { cwd: main });
		const graphFile = path.join(target, "graphify-out", "graph.json");
		expect(added.details.copied).toEqual([graphFile]);
		expect(added.content[0].text).toContain(`copied ${graphFile}\n`);
	});

	it("names the relinked folders in its error when git refuses the remove", async () => {
		seedSharedDirs();
		const fake = createFakePi();
		sandboxBashExtension(asExtensionAPI(fake));
		const tool: any = fake.tools.get("git_worktree");
		const target = path.join(main, ".worktrees", "h", "dirty");
		await tool.execute("t1", { action: "add", path: target, branch: "handsoff/t/dirty", base: "HEAD" }, undefined, undefined, { cwd: main });
		fs.writeFileSync(path.join(target, "f.txt"), "changed\n");

		const error = await tool.execute("t2", { action: "remove", path: target }, undefined, undefined, { cwd: main }).then(
			() => undefined,
			(e: Error) => e as Error,
		);
		expect(error?.message).toMatch(/^git exited \d+/);
		for (const name of ["node_modules", path.join(".pi", "npm")]) {
			const link = path.join(target, name);
			expect(fs.lstatSync(link).isSymbolicLink(), name).toBe(true);
			expect(error?.message, name).toContain(`relinked ${link}`);
		}
	});
});
