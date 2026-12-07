// Shared plumbing for the command-guard checkers (gh, ssh, glab, docker). bin/guard starts one of them
// inside that tool's nono command sandbox; this module holds what all of them do the same way: find the
// caller's stdio, tell the launcher a verdict was reached (fd 6), refuse, and run the real tool.
// Each checker keeps its policy wiring and its child environment. Every error refuses (fail closed).
// Imports only node built-ins: the tool sandboxes read nothing outside agent bin/ and security/.
// NOTE: this is the command-guard plumbing, not the Claude Code hook or the policy engine.
import { spawnSync, type SpawnSyncOptions, type StdioOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REFUSED = 126;

/**
 * Where the caller's stdio is. The launcher moves it to fd 3-5 (node aborts at start-up when it cannot
 * stat fd 0-2) and says so; started any other way, it is still fd 0-2. This is the one fd table: the
 * Guard's per-fd view is this same object.
 */
export function callerStdio(env: NodeJS.ProcessEnv): { stdio: StdioOptions; inFd: number; outFd: number; errFd: number } {
	return env.PI_GUARD_STDIO_MOVED === "1" ? { stdio: [3, 4, 5], inFd: 3, outFd: 4, errFd: 5 } : { stdio: "inherit", inFd: 0, outFd: 1, errFd: 2 };
}

/** The real home from the user database; $HOME is the caller's to set. */
export function allowlistHome(): string {
	return os.userInfo().homedir;
}

/** Imported by tests, the CLI must not run; started by node, it must, even when realpath fails. */
export function isEntryPoint(argv1: string | undefined, self: string): boolean {
	if (!argv1) return false;
	try {
		return fs.realpathSync(argv1) === fs.realpathSync(self);
	} catch {
		return path.basename(argv1) === path.basename(self);
	}
}

/** The tool's own arguments: node's argv without node, the script, and the launcher's `--`. */
export function toolArgs(argv: string[] = process.argv): string[] {
	const args = argv.slice(2);
	if (args[0] === "--") args.shift();
	return args;
}

/** Only the caller variables `keep` matches; the checker sets everything else itself. */
export function keptEnv(source: NodeJS.ProcessEnv, keep: RegExp): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(source)) if (keep.test(name)) env[name] = value;
	return env;
}

/** A signal that ended the real tool ends the checker the same way; otherwise its exit code passes through. */
export function exitWith(code: number | null, signal: NodeJS.Signals | null): number {
	if (signal) {
		process.kill(process.pid, signal);
		return 128;
	}
	return code ?? 1;
}

export interface Guard {
	/** The caller's stdio for the real tool, plus each fd alone for a tool started with a pipe. */
	readonly caller: { stdio: StdioOptions; inFd: number; outFd: number; errFd: number };
	markDecided(): void;
	refuse(reason: string): number;
	/** Reports the verdict, then runs the real tool on the caller's stdio; returns the code to exit with. */
	run(bin: string, argv: string[], options?: Omit<SpawnSyncOptions, "stdio">): number;
}

export function createGuard(tool: string, env: NodeJS.ProcessEnv = process.env): Guard {
	const caller = callerStdio(env);
	const moved = caller.stdio !== "inherit";
	let decided = false;
	// node's exit code is the verdict's only after this line; fd 6 closes right after, so the real tool
	// never holds the launcher's pipe open.
	const markDecided = (): void => {
		if (decided || !moved) return;
		decided = true;
		try {
			fs.writeSync(6, "decided\n");
			fs.closeSync(6);
		} catch {
			// No fd 6: the launcher then reports a crash and refuses, which is the safe side.
		}
	};
	const refuse = (reason: string): number => {
		markDecided();
		fs.writeSync(caller.errFd, `${tool} refused: ${reason}\n`);
		return REFUSED;
	};
	return {
		caller,
		markDecided,
		refuse,
		run(bin, argv, options = {}) {
			markDecided();
			const run = spawnSync(bin, argv, { ...options, stdio: caller.stdio });
			if (run.error) return refuse(`could not start ${tool}: ${run.error.message}`);
			return exitWith(run.status, run.signal);
		},
	};
}

/** Runs `start` and exits with its code; any throw or rejection (a missing policy module too) refuses. */
function runMain(guard: Guard, start: () => number | Promise<number>): void {
	Promise.resolve()
		.then(start)
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error: unknown) => {
			process.exitCode = guard.refuse(`checker failed: ${error instanceof Error ? error.message : String(error)}`);
		});
}

/** runMain, but only when node started `moduleUrl`'s file; a test that imports it gets the exports alone. */
export function runIfEntry(guard: Guard, moduleUrl: string, start: () => number | Promise<number>): void {
	if (isEntryPoint(process.argv[1], fileURLToPath(moduleUrl))) runMain(guard, start);
}