import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO = process.cwd();
const GC = path.join(REPO, "scripts", "worktree-gc.sh");
const INSTALL = path.join(REPO, "scripts", "worktree-gc-install.sh");
const T = 20_000;

let scratch: string;

beforeEach(() => {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wtgc-")));
});
afterEach(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

const ID = ["-c", "user.email=t@example.com", "-c", "user.name=t"];

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", [...ID, ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
	});
}

function commit(cwd: string, file: string, content: string, date?: string): void {
	fs.writeFileSync(path.join(cwd, file), content);
	git(cwd, "add", file);
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } as NodeJS.ProcessEnv;
	if (date) {
		env.GIT_COMMITTER_DATE = date;
		env.GIT_AUTHOR_DATE = date;
	}
	execFileSync("git", [...ID, "commit", "-q", "-m", `add ${file}`], { cwd, env });
}

function makeRepo(root: string, name = "repo"): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	commit(dir, "a.txt", "a\n");
	return dir;
}

function addWorktree(repo: string, wtPath: string, branch = "feat"): string {
	git(repo, "worktree", "add", "-q", "-b", branch, wtPath);
	return fs.realpathSync(wtPath);
}

function run(args: string[], env: Record<string, string> = {}) {
	const clean = { ...process.env } as Record<string, string | undefined>;
	delete clean.WORKTREE_GC_DAYS;
	delete clean.WORKTREE_GC_ROOTS;
	const r = spawnSync("bash", [GC, ...args], {
		encoding: "utf8",
		timeout: 15_000,
		env: { ...clean, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", ...env } as NodeJS.ProcessEnv,
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("worktree-gc.sh", () => {
	it("dry run removes nothing; --apply removes the worktree and keeps the branch", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt1"));

		const dry = run(["--root", scratch, "--days", "0"]);
		expect(dry.code).toBe(0);
		expect(dry.out).toMatch(new RegExp(`would remove .*${wt}`));
		expect(dry.out).toMatch(/worktree-gc: 1 removed, 0 kept, 0 records pruned \(dry run\)/);
		expect(fs.existsSync(wt)).toBe(true);

		const applied = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(applied.code).toBe(0);
		expect(applied.out).toMatch(new RegExp(`^remove .*${wt}`, "m"));
		expect(applied.out).toMatch(/worktree-gc: 1 removed, 0 kept, 0 records pruned \(applied\)/);
		expect(fs.existsSync(wt)).toBe(false);
		expect(git(repo, "branch", "--list", "feat")).toContain("feat");
	});

	it("keeps a worktree with a dirty tracked file", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		fs.writeFileSync(path.join(wt, "a.txt"), "changed\n");
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(dirty|uncommitted)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
		expect(fs.readFileSync(path.join(wt, "a.txt"), "utf8")).toBe("changed\n");
	});

	it("keeps a worktree with an untracked file", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		fs.writeFileSync(path.join(wt, "new.txt"), "x\n");
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(dirty|uncommitted|untracked)`, "i"));
		expect(fs.existsSync(path.join(wt, "new.txt"))).toBe(true);
	});

	it("ignores ignored files when judging cleanliness", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.txt\n");
		git(repo, "add", ".gitignore");
		git(repo, "commit", "-q", "-m", "ignore");
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		fs.writeFileSync(path.join(wt, "ignored.txt"), "x\n");
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`^remove .*${wt}`, "m"));
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("keeps a locked worktree", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		git(repo, "worktree", "lock", wt);
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*locked`));
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("keeps a worktree with a rebase in progress", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const gitDir = git(wt, "rev-parse", "--absolute-git-dir").trim();
		fs.mkdirSync(path.join(gitDir, "rebase-merge"));
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(in progress|rebase)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("keeps commits that are neither merged nor on any remote branch", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		commit(wt, "b.txt", "b\n");
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(unmerged|remote)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
		expect(git(repo, "branch", "--list", "feat")).toContain("feat");
	});

	it("removes an unmerged worktree whose HEAD is on a remote-tracking branch", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const bare = path.join(scratch, "origin.git");
		git(scratch, "init", "-q", "--bare", bare);
		git(repo, "remote", "add", "origin", bare);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		commit(wt, "b.txt", "b\n");
		git(wt, "push", "-q", "origin", "feat");
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`^remove .*${wt}`, "m"));
		expect(fs.existsSync(wt)).toBe(false);
		expect(git(repo, "branch", "--list", "feat")).toContain("feat");
	});

	it("keeps a worktree that is not idle long enough", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const r = run(["--root", scratch, "--days", "36500", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(idle|days)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("uses the default of 14 days: old commit and old git-dir files count as idle, fresh ones do not", { timeout: T }, () => {
		const old = "2020-01-01T00:00:00Z";
		const repo = path.join(scratch, "repo");
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		commit(repo, "a.txt", "a\n", old);
		const wtOld = addWorktree(repo, path.join(scratch, "wt-old"), "old");
		const wtNew = addWorktree(repo, path.join(scratch, "wt-new"), "new");
		for (const wt of [wtOld]) {
			const gd = git(wt, "rev-parse", "--absolute-git-dir").trim();
			for (const f of ["HEAD", "index", path.join("logs", "HEAD")]) {
				const p = path.join(gd, f);
				if (fs.existsSync(p)) execFileSync("touch", ["-t", "202001010000", p]);
			}
		}
		const r = run(["--root", scratch, "--apply"]);
		expect(r.out).toMatch(new RegExp(`^remove .*${wtOld}`, "m"));
		expect(r.out).toMatch(new RegExp(`keep ${wtNew}: .*(idle|days)`, "i"));
		expect(fs.existsSync(wtOld)).toBe(false);
		expect(fs.existsSync(wtNew)).toBe(true);
	});

	it("lists a record whose folder is gone in a dry run and prunes it with --apply", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		fs.rmSync(wt, { recursive: true, force: true });
		const records = path.join(repo, ".git", "worktrees");

		const dry = run(["--root", scratch, "--days", "0"]);
		expect(dry.out).toMatch(/would prune/);
		expect(dry.out).toMatch(/worktree-gc: 0 removed, 0 kept, 1 records pruned \(dry run\)/);
		expect(fs.readdirSync(records).length).toBe(1);

		const applied = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(applied.out).toMatch(/^prune /m);
		expect(applied.out).toMatch(/1 records pruned \(applied\)/);
		expect(fs.existsSync(records) ? fs.readdirSync(records).length : 0).toBe(0);
	});

	it("never removes the main checkout", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.code).toBe(0);
		expect(r.out).not.toMatch(new RegExp(`remove .*${repo}`));
		expect(fs.existsSync(path.join(repo, ".git"))).toBe(true);
		expect(r.out).toMatch(/0 removed/);
	});

	it("does not scan a folder whose .git is a file as a repo", { timeout: T }, () => {
		const outside = path.join(scratch, "outside");
		fs.mkdirSync(outside);
		const repo = makeRepo(outside);
		const scanRoot = path.join(scratch, "scan");
		fs.mkdirSync(scanRoot);
		const linked = addWorktree(repo, path.join(scanRoot, "linked"));
		expect(fs.statSync(path.join(linked, ".git")).isFile()).toBe(true);

		const r = run(["--root", scanRoot, "--days", "0", "--apply"]);
		expect(r.code).toBe(0);
		expect(r.out).toMatch(/0 removed, 0 kept/);
		expect(r.out).not.toContain(linked);
		expect(fs.existsSync(linked)).toBe(true);
	});

	it("handles paths with spaces", { timeout: T }, () => {
		const repo = makeRepo(scratch, "my repo");
		const wt = addWorktree(repo, path.join(scratch, "wt with space"));
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain(wt);
		expect(r.out).toMatch(/1 removed/);
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("reports a broken repo and still processes the others, exit 0", { timeout: T }, () => {
		const bad = makeRepo(scratch, "a-bad");
		fs.writeFileSync(path.join(bad, ".git", "HEAD"), "garbage\n");
		const good = makeRepo(scratch, "b-good");
		const wt = addWorktree(good, path.join(scratch, "wt-good"));

		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.code).toBe(0);
		expect(r.out).toMatch(new RegExp(`(error|skip|failed).*${bad}|${bad}.*(error|skip|failed)`, "i"));
		expect(r.out).toMatch(new RegExp(`^remove .*${wt}`, "m"));
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("exits non-zero on a usage error or an unusable root", { timeout: T }, () => {
		expect(run(["--bogus"]).code).not.toBe(0);
		expect(run(["--days", "abc", "--root", scratch]).code).not.toBe(0);
		expect(run(["--root", path.join(scratch, "does-not-exist")]).code).not.toBe(0);
		const help = run(["--help"]);
		expect(help.code).toBe(0);
		expect(help.out).toMatch(/--apply/);
	});

	it("reads roots and days from the environment", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const r = run(["--apply"], { WORKTREE_GC_ROOTS: scratch, WORKTREE_GC_DAYS: "0" });
		expect(r.code).toBe(0);
		expect(fs.existsSync(wt)).toBe(false);
	});
});

describe("worktree-gc-install.sh", () => {
	function env() {
		const la = path.join(scratch, "LaunchAgents");
		const bin = path.join(scratch, "bin");
		const log = path.join(scratch, "logs");
		return {
			la,
			bin,
			log,
			env: {
				...process.env,
				HOME: path.join(scratch, "home"),
				WORKTREE_GC_LAUNCHAGENTS_DIR: la,
				WORKTREE_GC_BIN_DIR: bin,
				WORKTREE_GC_LOG_DIR: log,
				WORKTREE_GC_ROOTS: "/some/root:/other root",
				WORKTREE_GC_DAYS: "21",
			} as NodeJS.ProcessEnv,
		};
	}
	const inst = (args: string[], e: NodeJS.ProcessEnv) =>
		spawnSync("bash", [INSTALL, ...args], { encoding: "utf8", env: e, timeout: 15_000 });

	it("--no-load writes an executable copy and a plist that runs the copy with --apply", { timeout: T }, () => {
		const { la, bin, env: e } = env();
		const r = inst(["--no-load"], e);
		expect(r.status).toBe(0);
		const copy = path.join(bin, "worktree-gc");
		expect(fs.statSync(copy).mode & 0o777).toBe(0o755);
		const plist = fs.readFileSync(path.join(la, "com.pi.worktree-gc.plist"), "utf8");
		expect(plist).toContain(copy);
		expect(plist).toContain("--apply");
		expect(plist).not.toContain(path.join(REPO, "scripts"));
		expect(plist).toContain("StartCalendarInterval");
		expect(plist).toContain("worktree-gc.log");
		expect(plist).toContain("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin");
		expect(plist).toContain("WORKTREE_GC_ROOTS");
		expect(plist).toContain("/some/root:/other root");
		expect(plist).toContain("WORKTREE_GC_DAYS");
		expect(plist).toContain("21");
	});

	it("--dry-run writes nothing", { timeout: T }, () => {
		const { la, bin, env: e } = env();
		const r = inst(["--dry-run", "--no-load"], e);
		expect(r.status).toBe(0);
		expect(fs.existsSync(path.join(bin, "worktree-gc"))).toBe(false);
		expect(fs.existsSync(path.join(la, "com.pi.worktree-gc.plist"))).toBe(false);
	});

	it("--uninstall removes the copy and the plist but keeps logs", { timeout: T }, () => {
		const { la, bin, log, env: e } = env();
		inst(["--no-load"], e);
		fs.mkdirSync(log, { recursive: true });
		fs.writeFileSync(path.join(log, "worktree-gc.log"), "x\n");
		const r = inst(["--uninstall", "--no-load"], e);
		expect(r.status).toBe(0);
		expect(fs.existsSync(path.join(bin, "worktree-gc"))).toBe(false);
		expect(fs.existsSync(path.join(la, "com.pi.worktree-gc.plist"))).toBe(false);
		expect(fs.existsSync(path.join(log, "worktree-gc.log"))).toBe(true);
	});

	it("rejects an unknown option", { timeout: T }, () => {
		expect(inst(["--nope"], env().env).status).not.toBe(0);
	});
});

function shimDir(files: Record<string, string>): string {
	const dir = path.join(scratch, "shims");
	fs.mkdirSync(dir, { recursive: true });
	for (const [name, body] of Object.entries(files)) {
		fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	}
	return dir;
}

function commitIgnore(repo: string, content: string): void {
	fs.writeFileSync(path.join(repo, ".gitignore"), content);
	git(repo, "add", ".gitignore");
	git(repo, "commit", "-q", "-m", "ignore");
}

describe("worktree-gc.sh: review round 3", () => {
	it("A1: keeps a clean worktree that holds another, dirty worktree in an ignored folder", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		commitIgnore(repo, ".worktrees/\nvendor/\n");
		const outer = addWorktree(repo, path.join(repo, ".worktrees", "w1"), "w1");
		git(outer, "worktree", "add", "-q", "-b", "w2", path.join(".worktrees", "w2"));
		const inner = path.join(outer, ".worktrees", "w2");
		fs.writeFileSync(path.join(inner, "a.txt"), "dirty\n");
		fs.writeFileSync(path.join(inner, "new.txt"), "x\n");

		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${outer}: contains another worktree`));
		expect(fs.existsSync(outer)).toBe(true);
		expect(fs.readFileSync(path.join(inner, "a.txt"), "utf8")).toBe("dirty\n");
		expect(fs.existsSync(path.join(inner, "new.txt"))).toBe(true);
	});

	it("A1: keeps a clean worktree that holds a nested repo in an ignored folder", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		commitIgnore(repo, "vendor/\n");
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const nested = path.join(wt, "vendor", "lib");
		fs.mkdirSync(nested, { recursive: true });
		git(nested, "init", "-q", "-b", "main");
		fs.writeFileSync(path.join(nested, "file"), "precious\n");

		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: contains a nested repo`));
		expect(fs.existsSync(wt)).toBe(true);
		expect(fs.readFileSync(path.join(nested, "file"), "utf8")).toBe("precious\n");
	});

	it("A3: keeps a detached worktree whose HEAD reflog reaches a commit no ref contains", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = path.join(scratch, "d1");
		git(repo, "worktree", "add", "-q", "--detach", wt);
		commit(wt, "orphan.txt", "o\n");
		const orphan = git(wt, "rev-parse", "HEAD").trim();
		git(wt, "checkout", "-q", "--detach", "main");

		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${fs.realpathSync(wt)}: .*(reflog|unreachable)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
		expect(git(wt, "cat-file", "-t", orphan).trim()).toBe("commit");
	});

	it("keeps a branch worktree whose HEAD reflog holds a commit made detached and left behind", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = path.join(scratch, "b1");
		git(repo, "worktree", "add", "-q", "-b", "b1", wt);
		git(wt, "checkout", "-q", "--detach");
		commit(wt, "excursion.txt", "e\n");
		const left = git(wt, "rev-parse", "HEAD").trim();
		git(wt, "checkout", "-q", "b1");

		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${fs.realpathSync(wt)}: .*reflog`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
		expect(git(wt, "log", "-g", "--format=%H", "HEAD")).toContain(left);
	});

	it("A3 guard: a detached worktree with nothing unreachable is still removed", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = path.join(scratch, "d2");
		git(repo, "worktree", "add", "-q", "--detach", wt);
		const real = fs.realpathSync(wt);
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`^remove .*${real}`, "m"));
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("A4: a check that crashes keeps that worktree and the run goes on with the others", { timeout: T }, () => {
		const a = makeRepo(scratch, "a-repo");
		const b = makeRepo(scratch, "b-repo");
		const wa = addWorktree(a, path.join(scratch, "wa"));
		const wb = addWorktree(b, path.join(scratch, "wb"));
		// `date` is only used by the idle check; garbage there makes the arithmetic fail.
		const shims = shimDir({ date: "echo notanumber" });
		const r = run(["--root", scratch, "--days", "0", "--apply"], { PATH: `${shims}:${process.env.PATH}` });
		expect(r.code).toBe(0);
		expect(r.out).toMatch(new RegExp(`keep ${wa}: check failed`));
		expect(r.out).toMatch(new RegExp(`keep ${wb}: check failed`));
		expect(r.out).toMatch(/2 kept/);
		expect(fs.existsSync(wa)).toBe(true);
		expect(fs.existsSync(wb)).toBe(true);
	});

	it("A4 guard: a worktree whose git dir HEAD is unreadable is kept, the others are processed", { timeout: T }, () => {
		const a = makeRepo(scratch, "a-repo");
		const b = makeRepo(scratch, "b-repo");
		const wa = addWorktree(a, path.join(scratch, "wa"));
		const wb = addWorktree(b, path.join(scratch, "wb"));
		const gd = git(wa, "rev-parse", "--absolute-git-dir").trim();
		fs.chmodSync(path.join(gd, "HEAD"), 0o000);
		try {
			const r = run(["--root", scratch, "--days", "0", "--apply"]);
			expect(r.code).toBe(0);
			expect(r.out).toMatch(new RegExp(`keep ${wa}:`));
			expect(fs.existsSync(wa)).toBe(true);
			expect(fs.existsSync(wb)).toBe(false);
		} finally {
			fs.chmodSync(path.join(gd, "HEAD"), 0o644);
		}
	});

	it("A5: a folder inside the repo whose .git file is gone is not taken for a worktree", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		commitIgnore(repo, ".worktrees/\n");
		const wt = addWorktree(repo, path.join(repo, ".worktrees", "w"), "w");
		fs.rmSync(path.join(wt, ".git"));
		const r = run(["--root", scratch, "--days", "0"]);
		expect(r.out).not.toMatch(new RegExp(`would remove ${wt}`));
		expect(r.out).toMatch(new RegExp(`keep ${wt}: not a worktree`));
	});

	it("A6: repo config cannot run a program (core.fsmonitor) in a dry run or an apply run", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const marker = path.join(scratch, "marker");
		const hook = path.join(scratch, "fsmon.sh");
		fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o755 });
		git(repo, "config", "core.fsmonitor", hook);

		run(["--root", scratch, "--days", "0"]);
		expect(fs.existsSync(marker)).toBe(false);
		run(["--root", scratch, "--days", "0", "--apply"]);
		expect(fs.existsSync(marker)).toBe(false);
		// the job still did its work, so the absence of the marker is not an early exit
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("A7: git without `worktree list -z` skips the repo with an error and keeps everything", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
		const shims = shimDir({
			git: `case " $* " in *" worktree "*" -z "*) echo "error: unknown switch z" >&2; exit 129;; esac\nexec '${realGit}' "$@"`,
		});
		const r = run(["--root", scratch, "--days", "0", "--apply"], { PATH: `${shims}:${process.env.PATH}` });
		expect(r.code).toBe(0);
		expect(r.out).toMatch(/error .*repo/);
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("A7: a worktree path with a newline is handled as one path", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt\nnewline"));
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(/1 removed/);
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("A8: a fresh record of a missing folder survives the default 14-day expiry, an old one is pruned", { timeout: T }, () => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		fs.rmSync(wt, { recursive: true, force: true });
		const records = path.join(repo, ".git", "worktrees");

		const dry = run(["--root", scratch]);
		expect(dry.out).not.toMatch(/would prune/);
		const applied = run(["--root", scratch, "--apply"]);
		expect(applied.out).not.toMatch(/^prune /m);
		expect(fs.readdirSync(records).length).toBe(1);

		const record = path.join(records, fs.readdirSync(records)[0]);
		for (const f of ["gitdir", "HEAD", "index"]) {
			if (fs.existsSync(path.join(record, f))) execFileSync("touch", ["-t", "202001010000", path.join(record, f)]);
		}
		execFileSync("touch", ["-t", "202001010000", record]);
		const old = run(["--root", scratch, "--apply"]);
		expect(old.out).toMatch(/^prune /m);
		expect(fs.existsSync(records) ? fs.readdirSync(records).length : 0).toBe(0);
	});

	it.each([
		["MERGE_HEAD", "file"],
		["CHERRY_PICK_HEAD", "file"],
		["REVERT_HEAD", "file"],
		["BISECT_LOG", "file"],
		["sequencer", "dir"],
	])("A9: keeps a worktree with %s in its git dir", { timeout: T }, (marker, kind) => {
		const repo = makeRepo(scratch);
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const gd = git(wt, "rev-parse", "--absolute-git-dir").trim();
		const head = git(wt, "rev-parse", "HEAD").trim();
		if (kind === "dir") fs.mkdirSync(path.join(gd, marker));
		else fs.writeFileSync(path.join(gd, marker), marker === "BISECT_LOG" ? "git bisect start\n" : `${head}\n`);
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*in progress`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("A10: handles a non-ASCII path with a space", { timeout: T }, () => {
		const repo = makeRepo(scratch, "Grüne Erde");
		const wt = addWorktree(repo, path.join(scratch, "Grüne Erde wt"));
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain(wt);
		expect(r.out).toMatch(/1 removed, 0 kept/);
		expect(fs.existsSync(wt)).toBe(false);
	});

	it("A10: keeps a worktree whose last commit is dated in the future", { timeout: T }, () => {
		const repo = path.join(scratch, "repo");
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		commit(repo, "a.txt", "a\n", "2099-01-01T00:00:00Z");
		const wt = addWorktree(repo, path.join(scratch, "wt"));
		const r = run(["--root", scratch, "--days", "0", "--apply"]);
		expect(r.out).toMatch(new RegExp(`keep ${wt}: .*(idle|days)`, "i"));
		expect(fs.existsSync(wt)).toBe(true);
	});

	it("A2: the doc lists what is deleted, the protections and the lock", { timeout: T }, () => {
		const doc = fs.readFileSync(path.join(REPO, "docs", "reference", "worktree-gc.md"), "utf8");
		expect(doc).toMatch(/^## What is deleted/m);
		expect(doc).toMatch(/node_modules/);
		expect(doc).toMatch(/local databases/);
		expect(doc).toMatch(/nested repo/i);
		expect(doc).toMatch(/nested worktree/i);
		expect(doc).toMatch(/detached/i);
		expect(doc).toMatch(/14\.days\.ago|14-day/);
		expect(doc).toMatch(/git worktree lock/);
	});
});

describe("worktree-gc-install.sh: review round 3", () => {
	function setup(extraShims: Record<string, string>) {
		const home = path.join(scratch, "home");
		fs.mkdirSync(home, { recursive: true });
		const shims = shimDir(extraShims);
		return {
			...process.env,
			PATH: `${shims}:${process.env.PATH}`,
			HOME: home,
			WORKTREE_GC_LAUNCHAGENTS_DIR: path.join(scratch, "LaunchAgents"),
			WORKTREE_GC_BIN_DIR: path.join(scratch, "bin with space"),
			WORKTREE_GC_LOG_DIR: path.join(scratch, "logs"),
		} as NodeJS.ProcessEnv;
	}

	it("A11: retries launchctl bootstrap once when it fails right after bootout", { timeout: T }, () => {
		const calls = path.join(scratch, "launchctl.calls");
		const env = setup({
			uname: "echo Darwin",
			launchctl: `echo "$1" >> '${calls}'\nif [ "$1" = bootstrap ] && [ "$(grep -c bootstrap '${calls}')" -lt 2 ]; then echo "Bootstrap failed: 5" >&2; exit 5; fi\nexit 0`,
		});
		const r = spawnSync("bash", [INSTALL], { encoding: "utf8", env, timeout: 15_000 });
		expect(r.status).toBe(0);
		const lines = fs.readFileSync(calls, "utf8").trim().split("\n");
		expect(lines.filter((l) => l === "bootstrap")).toHaveLength(2);
	});

	it("A11: gives up with an error when bootstrap fails twice", { timeout: T }, () => {
		const env = setup({
			uname: "echo Darwin",
			launchctl: `if [ "$1" = bootstrap ]; then exit 5; fi\nexit 0`,
		});
		const r = spawnSync("bash", [INSTALL], { encoding: "utf8", env, timeout: 15_000 });
		expect(r.status).not.toBe(0);
	});

	it("A11: the Linux cron line quotes the binary path", { timeout: T }, () => {
		const env = setup({ uname: "echo Linux" });
		const r = spawnSync("bash", [INSTALL], { encoding: "utf8", env, timeout: 15_000 });
		expect(r.status).toBe(0);
		expect(r.stdout).toContain(`'${path.join(scratch, "bin with space", "worktree-gc")}' --apply`);
	});
});
