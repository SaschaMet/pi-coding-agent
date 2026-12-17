import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
// Sessions load the package from the global agent dir's npm root; nothing installs
// <repo>/.pi/npm any more. The path is the real install root, not PI_CODING_AGENT_DIR:
// the vitest setup isolates that variable to an empty dir per test file, and these
// tests read installed package code only, never agent config, so the config isolation
// still holds.
export const SUBAGENTS_PKG = path.join(
	os.homedir(),
	".pi",
	"agent",
	"npm",
	"node_modules",
	"@tintinweb",
	"pi-subagents",
);
const PATCH_DIR = path.join(REPO_ROOT, ".pi/patches/@tintinweb/pi-subagents");
const ALL_PATCHES = ["prompt-forwarding", "spawn-role-model", "workflow-gate-guard"] as const;

export type SubagentPatchName = (typeof ALL_PATCHES)[number];

export interface PatchedSubagentsCopy {
	root: string;
	src: string;
	cleanup(): void;
}

/**
 * Builds a temp copy of the installed @tintinweb/pi-subagents package with the
 * worktree's patches applied and node_modules linked. Needed because the bash
 * sandbox denies writes to .pi/npm, and worktree edits to .pi/patches/ must be
 * tested against the worktree's own patches rather than the host's applied copy.
 */
export function createPatchedSubagentsCopy(patches: readonly SubagentPatchName[] = ALL_PATCHES): PatchedSubagentsCopy {
	// Name contains "pi-subagents" so extension source-path checks match as in a real install.
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-patched-"));
	try {
		fs.cpSync(path.join(SUBAGENTS_PKG, "src"), path.join(root, "src"), { recursive: true });
		fs.cpSync(path.join(SUBAGENTS_PKG, "package.json"), path.join(root, "package.json"));
		// The package's bare imports resolve from two trees: the repo's node_modules
		// (pi-coding-agent and friends) and the global npm root (the package's own
		// deps like ajv). Link the union so the copy resolves like the real package.
		const nodeModules = path.join(root, "node_modules");
		fs.mkdirSync(nodeModules);
		for (const source of [path.join(REPO_ROOT, "node_modules"), path.join(SUBAGENTS_PKG, "../..")]) {
			for (const entry of fs.readdirSync(source)) {
				const target = path.join(nodeModules, entry);
				if (!fs.existsSync(target)) fs.symlinkSync(path.join(source, entry), target);
			}
		}
		const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(root) };
		for (const name of patches) {
			const file = path.join(PATCH_DIR, `${name}.patch`);
			try {
				execFileSync("git", ["apply", file], { cwd: root, encoding: "utf8", env });
			} catch {
				// Already applied in the installed tree the copy came from.
				execFileSync("git", ["apply", "-R", "--check", file], { cwd: root, encoding: "utf8", env });
			}
		}
		return {
			root,
			src: path.join(root, "src"),
			cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
		};
	} catch (error) {
		fs.rmSync(root, { recursive: true, force: true });
		throw error;
	}
}
