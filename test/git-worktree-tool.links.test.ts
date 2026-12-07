import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkGitPointers } from "../.pi/extensions/lib/git-worktree.ts";
import { add, git, main, makeMainRepo, removeScratch, run, scratch, seedSharedDirs, tmpDir } from "./helpers/git-worktree-tool.ts";

beforeEach(() => {
	makeMainRepo();
});

afterEach(() => {
	removeScratch();
});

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

	it("lets a typecheck inside the new worktree resolve imports through both links", { timeout: 120_000 }, () => {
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
