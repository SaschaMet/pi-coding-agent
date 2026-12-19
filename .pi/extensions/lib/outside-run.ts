import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { auditFile } from "./delegations.ts";
import { AGENT_SPAWNED_ENV } from "./subagent-tag.ts";

// The shared host-run helpers: one copy of the process handling that both
// run_outside_sandbox and land_pr use. Moved out of the run_outside_sandbox
// extension unchanged; the spawn call is the only thing runOutside and runArgv
// differ in.

// A `*` matches any run of characters; matching is case-insensitive so the OS's own
// spelling of a variable name cannot smuggle a secret through. The strings equal the
// nono profile's deny_vars: the unsandboxed child must hide at least what sandboxed
// bash hides.
export const SECRET_ENV_PATTERNS = ["*TOKEN*", "*SECRET*", "*PASSWORD*", "*PASSWD*", "*API_KEY*", "*_KEY", "*CREDENTIAL*", "*AUTH*"];

// The pipe cap kills runaway output; the tail cap keeps the model-facing text small.
export const STREAM_CAP_BYTES = 16 * 1024 * 1024;
export const STREAM_TAIL_BYTES = 64 * 1024;

export type RunResult = {
	exitCode: number | null;
	timedOut: boolean;
	stdout: string;
	stderr: string;
	truncated: boolean;
	error?: string;
};

export type AuditLine = {
	v: 1;
	phase: "attempt" | "result" | "refusal" | "dry-run" | "grant";
	at: string;
	command: string;
	cwd: string;
	reason: string;
	decision: "dialog" | "delegation" | "skill" | "agent-approval" | "refusal" | "grant" | "land" | "declined";
	step?: string;
	delegationId?: string;
	skill?: string;
	approvalId?: string;
	approver?: string;
	worker?: string;
	exitCode?: number | null;
	timedOut?: boolean;
};

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function secretEnvRegex(pattern: string): RegExp {
	const source = escapeRegExp(pattern).replace(/\\\*/g, ".*");
	return new RegExp(`^${source}$`, "i");
}

// The child runs outside every sandbox, so it must not inherit the markers that
// identify the sandbox session or any variable whose name looks like a secret.
export function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const secretPatterns = SECRET_ENV_PATTERNS.map(secretEnvRegex);
	const next: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (name === "SANDBOX_RUNTIME" || name === "SANDBOX_GRANTS") continue;
		if (secretPatterns.some((pattern) => pattern.test(name))) continue;
		next[name] = value;
	}
	// Every child runs outside the sandbox, so it carries the marker that fails the human proof.
	next[AGENT_SPAWNED_ENV] = "1";
	return next;
}

export function appendAudit(line: AuditLine): void {
	fs.mkdirSync(path.dirname(auditFile()), { recursive: true, mode: 0o700 });
	fs.appendFileSync(auditFile(), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

// `label` names the truncation marker of the runner that produced the text; the
// default keeps runOutside's wording, which the existing tests pin.
function tailOf(chunks: readonly Buffer[], totalBytes: number, stream: "stdout" | "stderr", label = "run_outside_sandbox"): { text: string; cut: boolean } {
	const all = Buffer.concat(chunks);
	if (totalBytes <= STREAM_TAIL_BYTES) return { text: all.toString("utf8"), cut: false };
	const tail = all.subarray(Math.max(0, all.length - STREAM_TAIL_BYTES));
	const earlier = Math.max(0, totalBytes - tail.length);
	return {
		text: `[${label}: ${earlier} earlier bytes of ${stream} truncated]\n${tail.toString("utf8")}`,
		cut: true,
	};
}

// The child leads its own process group, so a timeout or abort kills the whole tree
// (bash's own children included), not just the shell that spawned them. The spawn call
// is the only difference between the two runners — a shell string versus an argument
// list — so the group kill, the caps and the scrubbed environment live here once.
function spawnRun(
	file: string,
	args: string[],
	cwd: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	env: NodeJS.ProcessEnv,
	label = "run_outside_sandbox",
): Promise<RunResult> {
	return new Promise<RunResult>((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn(file, args, {
				cwd,
				env: scrubEnv(env),
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			resolve({ exitCode: null, timedOut: false, stdout: "", stderr: "", truncated: false, error: errorMessage(error) });
			return;
		}

		let timedOut = false;
		let aborted = false;
		let overCap = false;
		let spawnError: string | undefined;
		let exitCode: number | null | undefined;
		let exited = false;
		let outClosed = true;
		let errClosed = true;
		let settled = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const outChunks: Buffer[] = [];
		const errChunks: Buffer[] = [];
		let outBytes = 0;
		let errBytes = 0;

		const killGroup = (): void => {
			try {
				process.kill(-child.pid!, "SIGTERM");
			} catch {
				child.kill("SIGTERM");
			}
			// The group gets one second to end on its own before the hard kill.
			killTimer = setTimeout(() => {
				try {
					process.kill(-child.pid!, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			}, 1000);
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killGroup();
		}, timeoutMs);

		const onAbort = (): void => {
			aborted = true;
			killGroup();
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		const settle = (): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (killTimer !== undefined) clearTimeout(killTimer);
			signal?.removeEventListener("abort", onAbort);
			const out = tailOf(outChunks, outBytes, "stdout", label);
			const err = tailOf(errChunks, errBytes, "stderr", label);
			resolve({
				exitCode: timedOut || aborted || spawnError !== undefined ? null : (exitCode ?? null),
				timedOut,
				stdout: out.text,
				stderr: err.text,
				truncated: out.cut || err.cut,
				error: overCap ? "output exceeded the 16 MiB stream cap (process group killed)" : spawnError,
			});
		};

		const maybeSettle = (): void => {
			if (spawnError !== undefined) {
				settle();
				return;
			}
			if (exited && outClosed && errClosed) settle();
		};

		child.on("error", (error) => {
			spawnError = errorMessage(error);
			maybeSettle();
		});
		child.on("exit", (code) => {
			exited = true;
			exitCode = code;
			maybeSettle();
		});
		if (child.stdout !== null) {
			outClosed = false;
			child.stdout.on("data", (chunk: Buffer) => {
				outBytes += chunk.length;
				if (outBytes <= STREAM_CAP_BYTES) outChunks.push(chunk);
				else if (!overCap) {
					overCap = true;
					killGroup();
				}
			});
			child.stdout.on("close", () => {
				outClosed = true;
				maybeSettle();
			});
		}
		if (child.stderr !== null) {
			errClosed = false;
			child.stderr.on("data", (chunk: Buffer) => {
				errBytes += chunk.length;
				if (errBytes <= STREAM_CAP_BYTES) errChunks.push(chunk);
				else if (!overCap) {
					overCap = true;
					killGroup();
				}
			});
			child.stderr.on("close", () => {
				errClosed = true;
				maybeSettle();
			});
		}
	});
}

// Runs a shell string; the timeout is in seconds.
export function runOutside(
	command: string,
	cwd: string,
	timeoutSeconds: number,
	signal: AbortSignal | undefined,
	env: NodeJS.ProcessEnv = process.env,
): Promise<RunResult> {
	return spawnRun("/bin/bash", ["-c", command], cwd, timeoutSeconds * 1000, signal, env);
}

// Runs a binary with an argument list and no shell; the timeout is in milliseconds.
export function runArgv(
	binary: string,
	args: string[],
	cwd: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	env: NodeJS.ProcessEnv = process.env,
): Promise<RunResult> {
	return spawnRun(binary, args, cwd, timeoutMs, signal, env, "runArgv");
}