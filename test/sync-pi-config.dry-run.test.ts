import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { copySystemMdToClaudeMd, main, syncManagedPiDirectory } from "../scripts/sync-pi-config.ts";
import { cleanupTmpRoots, listFiles, runSyncScript, setupRoots, tmpRoots, writeJson } from "./helpers/sync-pi-config.ts";

// Runs the sync CLI in-process instead of spawning tsx. main() is already imported, so the
// ~2 s tsx boot per case disappears. It mirrors the real CLI's contract: argv, cwd,
// PI_CODING_AGENT_DIR and homedir are set per call and restored after, console output is
// captured, and a thrown error becomes exit code 1 with the message on stderr (the real
// script's top-level catch does the same). Tests run serially within this isolated file, so
// the process-global swaps do not race.
async function runCli(
	cwd: string,
	home: string,
	agentDir: string,
	args: string[],
): Promise<{ status: number; stdout: string; stderr: string }> {
	const originalArgv = process.argv;
	const originalCwd = process.cwd();
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const originalHomeDir = os.homedir;
	const stdout: string[] = [];
	const stderr: string[] = [];
	const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
		stdout.push(parts.map(String).join(" "));
	});
	const errorSpy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
		stderr.push(parts.map(String).join(" "));
	});
	process.argv = ["node", "sync-pi-config.ts", ...args];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	os.homedir = () => home;
	process.chdir(cwd);
	let status = 0;
	try {
		await main();
	} catch (error) {
		status = 1;
		stderr.push(error instanceof Error ? error.message : String(error));
	} finally {
		process.argv = originalArgv;
		process.chdir(originalCwd);
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		os.homedir = originalHomeDir;
		logSpy.mockRestore();
		errorSpy.mockRestore();
	}
	return { status, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

describe("sync-pi-config", () => {
	// The dry-run cases below call the exported functions and main() in-process; only the
	// single CLI-wiring case spawns the script through tsx to prove it runs as a program.
	describe("dry run", () => {
		function treeSnapshot(root: string): string[] {
			if (!fs.existsSync(root)) return [];
			return listFiles(root)
				.map((rel) => {
					const hash = crypto
						.createHash("sha256")
						.update(fs.readFileSync(path.join(root, rel)))
						.digest("hex");
					return `${rel}:${hash}`;
				})
				.sort();
		}

		function dirSnapshot(root: string): string[] {
			if (!fs.existsSync(root)) return [];
			const dirs: string[] = [];
			const walk = (dir: string) => {
				for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
					if (!entry.isDirectory()) continue;
					const abs = path.join(dir, entry.name);
					dirs.push(path.relative(root, abs));
					walk(abs);
				}
			};
			walk(root);
			return dirs.sort();
		}

		// A fixture where push would: update SYSTEM.md, delete a global-only skill,
		// merge settings.json, and prune a managed local extension directory.
		function setupFixture(prefix: string) {
			const { localPiDir, globalAgentDir } = setupRoots(prefix);
			fs.writeFileSync(path.join(localPiDir, "SYSTEM.md"), "local\n");
			fs.writeFileSync(path.join(globalAgentDir, "SYSTEM.md"), "global\n");
			fs.mkdirSync(path.join(globalAgentDir, "skills", "only-global"), { recursive: true });
			fs.writeFileSync(path.join(globalAgentDir, "skills", "only-global", "SKILL.md"), "global only\n");
			writeJson(path.join(localPiDir, "settings.json"), { globalPackages: ["npm:a@1.0.0"] });
			writeJson(path.join(globalAgentDir, "settings.json"), { packages: ["npm:b@1.0.0"] });
			fs.mkdirSync(path.join(localPiDir, "extensions", "old-ext"), { recursive: true });
			fs.writeFileSync(path.join(localPiDir, "extensions", "old-ext", "index.ts"), "local ext\n");
			fs.mkdirSync(path.join(globalAgentDir, "extensions", "old-ext"), { recursive: true });
			fs.writeFileSync(path.join(globalAgentDir, "extensions", "old-ext", ".pi-managed"), "");
			fs.writeFileSync(path.join(globalAgentDir, "extensions", "old-ext", "index.ts"), "global ext\n");
			fs.writeFileSync(path.join(localPiDir, "local-only.md"), "local only\n");
			return { localPiDir, globalAgentDir };
		}

		function setupCliFixture(prefix: string) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
			tmpRoots.push(root);
			const cwd = path.join(root, "project");
			const piDir = path.join(cwd, ".pi");
			fs.mkdirSync(piDir, { recursive: true });
			fs.writeFileSync(path.join(piDir, "SYSTEM.md"), "local\n");
			const home = path.join(root, "home");
			const agentDir = path.join(root, "agent");
			fs.mkdirSync(home);
			fs.mkdirSync(agentDir);
			fs.writeFileSync(path.join(agentDir, "SYSTEM.md"), "global\n");
			fs.mkdirSync(path.join(agentDir, "skills", "only-global"), { recursive: true });
			fs.writeFileSync(path.join(agentDir, "skills", "only-global", "SKILL.md"), "x\n");
			return { cwd, home, agentDir };
		}

		// Cases that assert on file lists or written files call the exported functions
		// directly; they mock os.homedir, so they stay serial and clean up per case.
		describe("exported functions", () => {
			afterEach(() => {
				cleanupTmpRoots();
			});

			it("writes nothing: file hashes and folders are unchanged after a dry push", () => {
				const { localPiDir, globalAgentDir } = setupFixture("pi-sync-dry-nowrite-");
				const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-dry-nowrite-home-"));
				tmpRoots.push(home);
				const beforeLocal = treeSnapshot(localPiDir);
				const beforeGlobal = treeSnapshot(globalAgentDir);
				const beforeHome = treeSnapshot(home);
				const beforeLocalDirs = dirSnapshot(localPiDir);
				const beforeGlobalDirs = dirSnapshot(globalAgentDir);

				const originalHomeDir = os.homedir;
				os.homedir = () => home;
				let result;
				try {
					result = syncManagedPiDirectory("push", localPiDir, globalAgentDir, {
						dryRun: true,
					});
				} finally {
					os.homedir = originalHomeDir;
				}

				expect(treeSnapshot(localPiDir)).toEqual(beforeLocal);
				expect(treeSnapshot(globalAgentDir)).toEqual(beforeGlobal);
				expect(treeSnapshot(home)).toEqual(beforeHome);
				expect(dirSnapshot(localPiDir)).toEqual(beforeLocalDirs);
				expect(dirSnapshot(globalAgentDir)).toEqual(beforeGlobalDirs);
				// and it still reports what a real run would do
				expect(result.deleted).toEqual(["skills/only-global/SKILL.md"]);
				expect(result.directoriesRemoved).toEqual(["extensions/old-ext"]);
				expect(result.updated).toContain("SYSTEM.md");
				expect(result.updated).toContain("settings.json");
			});

			it("reports the same lists as a real run, for push and pull", () => {
				const pushA = setupFixture("pi-sync-dry-push-");
				const pushB = setupFixture("pi-sync-dry-push-real-");
				const pushDry = syncManagedPiDirectory("push", pushA.localPiDir, pushA.globalAgentDir, {
					dryRun: true,
				});
				const pushReal = syncManagedPiDirectory("push", pushB.localPiDir, pushB.globalAgentDir);
				expect({
					updated: pushDry.updated,
					deleted: pushDry.deleted,
					directoriesRemoved: pushDry.directoriesRemoved,
				}).toEqual({
					updated: pushReal.updated,
					deleted: pushReal.deleted,
					directoriesRemoved: pushReal.directoriesRemoved,
				});

				const pullA = setupFixture("pi-sync-dry-pull-");
				const pullB = setupFixture("pi-sync-dry-pull-real-");
				const pullDry = syncManagedPiDirectory("pull", pullA.localPiDir, pullA.globalAgentDir, {
					dryRun: true,
				});
				const pullReal = syncManagedPiDirectory("pull", pullB.localPiDir, pullB.globalAgentDir);
				expect({
					updated: pullDry.updated,
					deleted: pullDry.deleted,
					directoriesRemoved: pullDry.directoriesRemoved,
				}).toEqual({
					updated: pullReal.updated,
					deleted: pullReal.deleted,
					directoriesRemoved: pullReal.directoriesRemoved,
				});
				// the pruned local extension files are reported as a directory removal, not per-file deletes
				expect(pullDry.deleted).toContain("local-only.md");
				expect(pullDry.deleted).not.toContain("extensions/old-ext/index.ts");
				expect(pullDry.directoriesRemoved).toEqual(["extensions/old-ext"]);
			});

			it("copySystemMdToClaudeMd dry run reports a copy without writing", () => {
				const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-dry-claude-"));
				tmpRoots.push(root);
				fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
				fs.writeFileSync(path.join(root, ".pi", "SYSTEM.md"), "# Test\n");

				const originalHomeDir = os.homedir;
				os.homedir = () => root;
				try {
					expect(copySystemMdToClaudeMd(root, { dryRun: true })).toBe(true);
					expect(fs.existsSync(path.join(root, ".claude"))).toBe(false);
					expect(copySystemMdToClaudeMd(root)).toBe(true);
					expect(fs.readFileSync(path.join(root, ".claude", "CLAUDE.md"), "utf-8")).toBe("# Test\n");
					expect(copySystemMdToClaudeMd(root, { dryRun: true })).toBe(false);
				} finally {
					os.homedir = originalHomeDir;
				}
			});

			// A root can read a 0o000 file, so the unreadable case would test nothing there.
			it.skipIf(process.getuid?.() === 0)("copySystemMdToClaudeMd dry run reports an unreadable CLAUDE.md; a real push throws", () => {
				const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-dry-unreadable-"));
				tmpRoots.push(root);
				fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
				fs.writeFileSync(path.join(root, ".pi", "SYSTEM.md"), "# Test\n");
				fs.mkdirSync(path.join(root, ".claude"));
				const target = path.join(root, ".claude", "CLAUDE.md");
				fs.writeFileSync(target, "# Old\n");
				fs.chmodSync(target, 0o000);

				const originalHomeDir = os.homedir;
				os.homedir = () => root;
				const logs: string[] = [];
				const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
					logs.push(args.map(String).join(" "));
				});
				try {
					expect(copySystemMdToClaudeMd(root, { dryRun: true })).toBe("skipped");
					expect(logs.filter((line) => line.includes(target))).toHaveLength(1);
					expect(() => copySystemMdToClaudeMd(root, { dryRun: false })).toThrow();
				} finally {
					logSpy.mockRestore();
					os.homedir = originalHomeDir;
					fs.chmodSync(target, 0o644);
				}
			});
		});

		// Cases that test main() (banner, exit codes, usage, --allow-delete gating,
		// protected heading) call main() in-process through runCli. One case below stays a
		// real tsx spawn to prove the script runs as a program end to end. Each in-process
		// case builds its own setupCliFixture root and cleans up in afterAll.
		describe("cli", () => {
			afterAll(() => {
				cleanupTmpRoots();
			});

			// The single spawn test: proves tsx boots the script, parses real argv, runs
			// main(), and exits 0 with the banner while writing nothing.
			it("push --dry-run exits 0, prints the banner and lists, and writes nothing", { timeout: 120_000 }, () => {
				const { cwd, home, agentDir } = setupCliFixture("pi-sync-dry-cli-");
				const beforeAgent = treeSnapshot(agentDir);
				const beforeHome = treeSnapshot(home);

				const result = runSyncScript(cwd, home, agentDir, ["push", "--dry-run"]);

				expect(result.status).toBe(0);
				expect(result.stdout).toContain("DRY RUN: nothing written");
				expect(result.stdout).toContain("Would update files");
				expect(result.stdout).toContain("Would delete files");
				expect(result.stdout).toContain("skills/only-global/SKILL.md");
				expect(result.stdout).toContain("Would copy SYSTEM.md");
				expect(treeSnapshot(agentDir)).toEqual(beforeAgent);
				expect(treeSnapshot(home)).toEqual(beforeHome);
				expect(fs.existsSync(path.join(home, ".claude"))).toBe(false);
			});

			it.skipIf(process.getuid?.() === 0)("push --dry-run exits 0 with an unreadable CLAUDE.md and still prints the lists", async () => {
				const { cwd, home, agentDir } = setupCliFixture("pi-sync-dry-unreadable-cli-");
				fs.mkdirSync(path.join(home, ".claude"));
				const target = path.join(home, ".claude", "CLAUDE.md");
				fs.writeFileSync(target, "# Old\n");
				fs.chmodSync(target, 0o000);

				let result;
				try {
					result = await runCli(cwd, home, agentDir, ["push", "--dry-run"]);
				} finally {
					fs.chmodSync(target, 0o644);
				}

				expect(result.status).toBe(0);
				expect(result.stdout).toContain("Would update files");
				expect(result.stdout).toContain("Would delete files");
			});

			it("push --dry-run lists protected config changes before the summary", async () => {
				const { cwd, home, agentDir } = setupCliFixture("pi-sync-protected-cli-");
				fs.mkdirSync(path.join(cwd, ".pi", "extensions"), { recursive: true });
				fs.writeFileSync(path.join(cwd, ".pi", "extensions", "sample-guard.ts"), "// local\n");
				fs.mkdirSync(path.join(cwd, ".pi", "nono"), { recursive: true });
				fs.writeFileSync(path.join(cwd, ".pi", "nono", "pi-bash.json"), "{}\n");
				const beforeAgent = treeSnapshot(agentDir);
				const beforeHome = treeSnapshot(home);

				const result = await runCli(cwd, home, agentDir, ["push", "--dry-run"]);

				expect(result.status).toBe(0);
				expect(result.stdout).toContain(
					"Protected config changes (2) — review before they go live:",
				);
				expect(result.stdout).toContain("  - extensions/sample-guard.ts");
				expect(result.stdout).toContain("  - nono/pi-bash.json");
				// the heading must come before the plain change summary, not after it
				expect(result.stdout.indexOf("Protected config changes")).toBeLessThan(
					result.stdout.indexOf("Mode: push"),
				);
				expect(treeSnapshot(agentDir)).toEqual(beforeAgent);
				expect(treeSnapshot(home)).toEqual(beforeHome);
			});

			it("push --dry-run prints no protected heading when nothing protected changes", async () => {
				const { cwd, home, agentDir } = setupCliFixture("pi-sync-protected-none-");

				const result = await runCli(cwd, home, agentDir, ["push", "--dry-run"]);

				expect(result.status).toBe(0);
				expect(result.stdout).toContain("Would update files");
				expect(result.stdout).not.toContain("Protected config changes");
			});

			it("push with pending global deletes exits 1 and writes nothing until --allow-delete", async () => {
				const { cwd, home, agentDir } = setupCliFixture("pi-sync-dry-delete-");
				const beforeAgent = treeSnapshot(agentDir);
				const beforeHome = treeSnapshot(home);

				const blocked = await runCli(cwd, home, agentDir, ["push"]);

				expect(blocked.status).toBe(1);
				expect(blocked.stdout).toContain("skills/only-global/SKILL.md");
				expect(blocked.stderr).toContain("--allow-delete");
				expect(blocked.stderr).toContain("--dry-run");
				expect(treeSnapshot(agentDir)).toEqual(beforeAgent);
				expect(treeSnapshot(home)).toEqual(beforeHome);

				const allowed = await runCli(cwd, home, agentDir, ["push", "--allow-delete"]);
				expect(allowed.status).toBe(0);
				expect(fs.existsSync(path.join(agentDir, "skills", "only-global", "SKILL.md"))).toBe(false);
				expect(fs.readFileSync(path.join(agentDir, "SYSTEM.md"), "utf-8")).toBe("local\n");

				const usage = await runCli(cwd, home, agentDir, ["pull", "--allow-delete"]);
				expect(usage.status).toBe(1);
				expect(usage.stderr).toContain("Usage:");
			});

			// Only a prunable folder is pending: no global-only file, so the file-delete gate alone would let it through.
			function setupPruneOnlyCliFixture(prefix: string) {
				const fx = setupCliFixture(prefix);
				fs.rmSync(path.join(fx.agentDir, "skills"), { recursive: true });
				fs.mkdirSync(path.join(fx.cwd, ".pi", "extensions", "old-ext"), { recursive: true });
				fs.writeFileSync(path.join(fx.cwd, ".pi", "extensions", "old-ext", "index.ts"), "local ext\n");
				fs.mkdirSync(path.join(fx.agentDir, "extensions", "old-ext"), { recursive: true });
				fs.writeFileSync(path.join(fx.agentDir, "extensions", "old-ext", ".pi-managed"), "");
				return fx;
			}

			it("push --dry-run lists a folder to prune under Would delete and removes nothing", async () => {
				const { cwd, home, agentDir } = setupPruneOnlyCliFixture("pi-sync-prune-dry-");
				const folder = path.join(cwd, ".pi", "extensions", "old-ext");

				const result = await runCli(cwd, home, agentDir, ["push", "--dry-run"]);

				expect(result.status).toBe(0);
				expect(result.stdout).toMatch(/Would delete[^\n]*\n\s+- extensions\/old-ext/);
				expect(result.stdout).not.toContain("Would remove");
				expect(fs.existsSync(folder)).toBe(true);
			});

			it("push without --allow-delete stops before pruning a folder; --allow-delete prunes it", async () => {
				const { cwd, home, agentDir } = setupPruneOnlyCliFixture("pi-sync-prune-gate-");
				const folder = path.join(cwd, ".pi", "extensions", "old-ext");
				const beforeAgent = treeSnapshot(agentDir);

				const blocked = await runCli(cwd, home, agentDir, ["push"]);

				expect(blocked.status).toBe(1);
				expect(blocked.stdout).toContain("extensions/old-ext");
				expect(blocked.stderr).toContain("--allow-delete");
				expect(fs.existsSync(path.join(folder, "index.ts"))).toBe(true);
				expect(treeSnapshot(agentDir)).toEqual(beforeAgent);

				const allowed = await runCli(cwd, home, agentDir, ["push", "--allow-delete"]);
				expect(allowed.status).toBe(0);
				expect(fs.existsSync(folder)).toBe(false);
			});

			it("treats a global-only retired-*.ts extension like any other global-only file", async () => {
				const { cwd, home, agentDir } = setupCliFixture("pi-sync-retired-ext-");
				const retiredFile = path.join(agentDir, "extensions", "retired-agent-status.ts");
				fs.mkdirSync(path.dirname(retiredFile), { recursive: true });
				fs.writeFileSync(retiredFile, "// left over\n");

				const dry = await runCli(cwd, home, agentDir, ["push", "--dry-run"]);
				expect(dry.status).toBe(0);
				expect(dry.stdout).toMatch(/Would delete[^\n]*\n(?:\s+- [^\n]*\n)*\s+- extensions\/retired-agent-status\.ts/);
				expect(fs.existsSync(retiredFile)).toBe(true);

				const blocked = await runCli(cwd, home, agentDir, ["push"]);
				expect(blocked.status).toBe(1);
				expect(blocked.stderr).toContain("--allow-delete");
				expect(fs.existsSync(retiredFile)).toBe(true);

				const allowed = await runCli(cwd, home, agentDir, ["push", "--allow-delete"]);
				expect(allowed.status).toBe(0);
				expect(fs.existsSync(retiredFile)).toBe(false);
			});

			it("push --dry-run names no path inside a local package that only the global settings name", async () => {
				const { cwd, home, agentDir } = setupCliFixture("pi-sync-local-package-dry-");
				const overlay = path.join(path.dirname(cwd), "overlay-pkg");
				fs.mkdirSync(path.join(overlay, ".pi", "skills", "private-skill"), { recursive: true });
				fs.writeFileSync(path.join(overlay, "package.json"), "{}\n");
				fs.writeFileSync(path.join(overlay, ".pi", "skills", "private-skill", "SKILL.md"), "x\n");
				writeJson(path.join(cwd, ".pi", "settings.json"), { globalPackages: ["npm:pi-mcp-adapter@1.0.0"] });
				writeJson(path.join(agentDir, "settings.json"), { packages: [overlay] });
				const beforeAgent = treeSnapshot(agentDir);

				const result = await runCli(cwd, home, agentDir, ["push", "--dry-run"]);

				expect(result.status).toBe(0);
				expect(result.stdout).not.toContain("overlay-pkg");
				expect(result.stdout).not.toContain("private-skill");
				expect(treeSnapshot(agentDir)).toEqual(beforeAgent);
			});

			it("rejects unknown flags and --allow-delete on pull with the usage text", async () => {
				const { cwd, home, agentDir } = setupCliFixture("pi-sync-dry-usage-");

				const result = await runCli(cwd, home, agentDir, ["push", "--force"]);

				expect(result.status).toBe(1);
				expect(result.stderr).toContain("Usage: tsx scripts/sync-pi-config.ts <pull|push> [--dry-run] [--allow-delete]");
			});
		});
	});
});