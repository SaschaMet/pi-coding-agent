import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REPO, T, scratch, setupWorktreeGcScratch, shimDir, teardownWorktreeGcScratch } from "./helpers/worktree-gc.ts";

const INSTALL = path.join(REPO, "scripts", "worktree-gc-install.sh");

beforeEach(() => {
	setupWorktreeGcScratch();
});
afterEach(() => {
	teardownWorktreeGcScratch();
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
