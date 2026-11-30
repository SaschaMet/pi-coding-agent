import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A guard's command sandbox cannot read the caller's files, so it cannot fstat output the caller
// redirected to one. Seatbelt denying file-read-metadata on that one file reproduces this without nono.
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** False off macOS and inside another Seatbelt sandbox (Pi's bash), where sandbox-exec cannot apply. */
export function canSandboxExec(): boolean {
	if (process.platform !== "darwin") return false;
	return spawnSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { timeout: 10_000 }).status === 0;
}

/** Runs argv with stdout and stderr in one file that argv cannot stat; returns the exit code and the file. */
export function runWithUnstattableOutput(argv: string[], env: NodeJS.ProcessEnv): { status: number | null; output: string } {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guard-out-")));
	const file = path.join(dir, "out.txt");
	const fd = fs.openSync(file, "w");
	try {
		const policy = `(version 1)(allow default)(deny file-read-metadata (literal "${file}"))`;
		const res = spawnSync(SANDBOX_EXEC, ["-p", policy, ...argv], { stdio: ["ignore", fd, fd], timeout: 20_000, env });
		return { status: res.status, output: fs.readFileSync(file, "utf8") };
	} finally {
		fs.closeSync(fd);
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
