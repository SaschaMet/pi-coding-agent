import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { graphExists } from "../.pi/extensions/lib/graphify-first.ts";
import { add, git, graphBytes, main, makeMainRepo, removeScratch, run, scratch, seedGraph, tmpDir } from "./helpers/git-worktree-tool.ts";

beforeEach(() => {
	makeMainRepo();
});

afterEach(() => {
	removeScratch();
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
