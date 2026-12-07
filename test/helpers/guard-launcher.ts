import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Runs a copy of a guard launcher whose checker is `cliSource`, so a test controls how the checker ends
 * (crash, refusal, the real tool's exit code) and sees what the launcher makes of it.
 */
export function runLauncherWithCli(guardPath: string, tool: "gh" | "ssh" | "docker" | "glab", cliSource: string, args: string[]) {
	const agent = fs.mkdtempSync(path.join(os.tmpdir(), `${tool}-guard-fixture-`));
	try {
		fs.mkdirSync(path.join(agent, "bin"));
		fs.mkdirSync(path.join(agent, "security"));
		const launcher = path.join(agent, "bin", "guard");
		fs.copyFileSync(guardPath, launcher);
		fs.writeFileSync(path.join(agent, "security", `${tool}-guard-cli.ts`), cliSource);
		// One launcher serves every tool: the profile's fixed first argument names the checker to run.
		return spawnSync("/bin/bash", [launcher, tool, ...args], { encoding: "utf8", timeout: 20_000, env: { PATH: "", HOME: process.env.HOME ?? "" } });
	} finally {
		fs.rmSync(agent, { recursive: true, force: true });
	}
}

/** Checker stand-ins: two crashes before any verdict, and a verdict whose tool then exited 1. */
export const CRASHING_CLIS = {
	abort: "process.abort();\n",
	throws: 'throw new Error("boom");\n',
};
export const DECIDED_EXIT_1 = 'import fs from "node:fs";\nfs.writeSync(6, "decided\\n");\nfs.closeSync(6);\nprocess.exitCode = 1;\n';

/** A stand-in checker that reached a verdict and prints `text` on the caller's stdout (fd 4 once moved). */
export function decidedPrinting(text: string): string {
	return `import fs from "node:fs";\nfs.writeSync(6, "decided\\n");\nfs.closeSync(6);\nfs.writeSync(4, ${text} + "\\n");\n`;
}
