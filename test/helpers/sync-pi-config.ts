import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// One folder deeper than the test files this helper serves, so root-relative targets resolve
// to the repository root from either location.
export const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const TSX = path.join(REPO_ROOT, "node_modules/.bin/tsx");
const SYNC_SCRIPT = path.join(REPO_ROOT, "scripts/sync-pi-config.ts");

export function runSyncScript(
	cwd: string,
	home: string,
	agentDir: string,
	args: string[] = ["push"],
) {
	return spawnSync(TSX, [SYNC_SCRIPT, ...args], {
		cwd,
		env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir },
		encoding: "utf8",
		timeout: 120_000,
	});
}

export function listFiles(root: string): string[] {
	return fs
		.readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
}

export function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

// Vitest isolates test files, so each importing file gets its own instance of this list and
// cleans up only the roots its own tests created.
export const tmpRoots: string[] = [];

export function setupRoots(prefix: string): {
	localPiDir: string;
	globalAgentDir: string;
} {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tmpRoots.push(root);
	const localPiDir = path.join(root, "local", ".pi");
	const globalAgentDir = path.join(root, "global", "agent");
	fs.mkdirSync(localPiDir, { recursive: true });
	fs.mkdirSync(globalAgentDir, { recursive: true });
	return { localPiDir, globalAgentDir };
}

export function cleanupTmpRoots(): void {
	for (const root of tmpRoots) {
		fs.rmSync(root, { recursive: true, force: true });
	}
	tmpRoots.length = 0;
}
