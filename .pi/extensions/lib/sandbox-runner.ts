/**
 * Client for the persistent sandbox runner: one long-lived `nono run` per pi
 * session, with the runner child (sandbox-runner-child.mjs) inside it. Owns
 * the pipe and the process groups; knows frames and processes, nothing about
 * profiles or grants — sandbox-bash decides when a runner is valid.
 */
import { spawn } from "node:child_process";
import type { BashOperations } from "@earendil-works/pi-coding-agent";

export interface RunnerStart {
	nonoPath: string;
	profilePath: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	/** How long a stopped runner gets to exit on its own (so nono cleans up its runtime folder) before its group is SIGKILLed. Default 3000. */
	stopGraceMs?: number;
}

export interface Runner {
	/** Same contract as BashOperations.exec: resolves with the exit code, 128 + n for a signal.
	 *  Timeout, abort, and the exit frame kill the command's process group from outside (own stop-then-SIGKILL code). */
	exec: BashOperations["exec"];
	/** Stops the runner: kills every live command group, closes its stdin so the child exits and nono exits normally and
	 *  cleans up, and SIGKILLs the runner's nono group only if nono is still running after the grace period.
	 *  `now` does all of it synchronously (process exit, where no timer fires); it also finishes a grace period still pending. */
	kill(options?: { now?: boolean }): void;
	/** Resolves on the runner's ready frame; rejects when it dies, fails to spawn, or breaks the protocol first. */
	readonly ready: Promise<void>;
	readonly alive: boolean;
	/** Resolves once the nono process has exited (or never spawned). Never rejects. */
	readonly stopped: Promise<void>;
}

interface PendingCommand {
	id: number;
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	timeout?: number;
	gid?: number;
	timedOut: boolean;
	timeoutHandle?: NodeJS.Timeout;
	/** Rejects the command if the exit frame never follows a timeout/abort kill. */
	fallbackHandle?: NodeJS.Timeout;
	abortListener?: () => void;
	resolve: (result: { exitCode: number | null }) => void;
	reject: (error: Error) => void;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
// How long a killed command may take to send its exit frame before it is rejected anyway.
const KILL_FALLBACK_MS = 2_000;
// How long a stopped runner gets to exit by itself after stdin closed, before SIGKILL.
const DEFAULT_STOP_GRACE_MS = 3000;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}
	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
	}
	return timeoutMs;
}

/** Stop the whole group, then kill it: a stopped group cannot start new work in
 *  between. No single-PID fallback — the pid may since have been reused. */
function killGroup(gid: number): void {
	try { process.kill(-gid, "SIGSTOP"); } catch { /* group already gone */ }
	try { process.kill(-gid, "SIGKILL"); } catch { /* group already gone */ }
}

export function startRunner(start: RunnerStart, childSource: string): Runner {
	const child = spawn(
		start.nonoPath,
		[
			"-s",
			"run",
			"--profile",
			start.profilePath,
			"--allow-cwd",
			"--",
			process.execPath,
			"--input-type=module",
			"-e",
			childSource,
		],
		{ cwd: start.cwd, env: start.env, detached: true, stdio: ["pipe", "pipe", "pipe"] },
	);
	child.stdin?.on("error", () => { /* the runner died; its exit event settles the commands */ });
	// Drain stderr: a full stderr pipe would freeze the runner.
	child.stderr?.on("data", () => { });

	let alive = true;
	let ready = false;
	let warnedNoise = false;
	let nextId = 1;
	const pending = new Map<number, PendingCommand>();
	let lineBuffer = "";
	let markReady!: () => void;
	let failReady!: (error: Error) => void;
	const readyPromise = new Promise<void>((resolve, reject) => {
		markReady = resolve;
		failReady = reject;
	});
	// Nothing may crash when no caller ever awaits readiness (the runner can die unobserved).
	readyPromise.catch(() => { });

	const detach = (command: PendingCommand): void => {
		if (command.timeoutHandle !== undefined) clearTimeout(command.timeoutHandle);
		if (command.fallbackHandle !== undefined) clearTimeout(command.fallbackHandle);
		if (command.signal && command.abortListener) command.signal.removeEventListener("abort", command.abortListener);
	};

	const failAll = (message: string): void => {
		const commands = [...pending.values()];
		pending.clear();
		for (const command of commands) {
			detach(command);
			command.reject(new Error(message));
		}
	};

	const destroyStdin = (): void => {
		try { child.stdin?.destroy(); } catch { /* already closed */ }
	};

	// A crashed runner is detected by process exit, never by a missing answer.
	// Nothing the runner started may outlive it: its commands run in groups of their own.
	const onDeath = (): void => {
		if (!alive) return;
		alive = false;
		failReady(new Error("sandbox runner ended before it became ready"));
		if (child.pid !== undefined) killGroup(child.pid);
		for (const command of pending.values()) {
			if (command.gid !== undefined) killGroup(command.gid);
		}
		destroyStdin();
		failAll("lost sandbox runner: the sandbox process ended while the command was running");
	};

	let graceTimer: NodeJS.Timeout | undefined;
	let exited = false;
	let markStopped!: () => void;
	const stoppedPromise = new Promise<void>((resolve) => {
		markStopped = resolve;
	});
	// Once nono is gone its group id may be reused: the grace timer is cancelled and the group is never signalled again.
	const onProcessEnd = (): void => {
		exited = true;
		if (graceTimer !== undefined) {
			clearTimeout(graceTimer);
			graceTimer = undefined;
		}
		markStopped();
	};
	child.once("exit", onProcessEnd);
	child.once("error", onProcessEnd);
	const stopGraceMs = start.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
	const kill = (options?: { now?: boolean }): void => {
		if (!alive) {
			if (options?.now && !exited) {
				if (graceTimer !== undefined) {
					clearTimeout(graceTimer);
					graceTimer = undefined;
				}
				if (child.pid !== undefined) killGroup(child.pid);
			}
			return;
		}
		alive = false;
		failReady(new Error("sandbox runner was stopped before it became ready"));
		// Live command groups die at once. Closing stdin then makes the runner kill any group
		// whose started frame has not reached us yet and exit 0, so nono exits normally and
		// cleans up; the SIGKILL below is only the backstop.
		for (const command of pending.values()) {
			if (command.gid !== undefined) killGroup(command.gid);
		}
		destroyStdin();
		failAll("lost sandbox runner: it was stopped while the command was running");
		const runnerPid = child.pid;
		if (runnerPid === undefined || exited) return;
		if (options?.now) {
			killGroup(runnerPid);
			return;
		}
		graceTimer = setTimeout(() => {
			graceTimer = undefined;
			killGroup(runnerPid);
		}, stopGraceMs);
		graceTimer.unref();
	};

	child.once("exit", onDeath);
	child.once("error", onDeath);

	const writeFrame = (frame: unknown): void => {
		if (!alive) return;
		try {
			child.stdin?.write(`${JSON.stringify(frame)}\n`);
		} catch {
			// The pipe broke; the runner's exit event settles the commands.
		}
	};

	// A killed command whose exit frame never comes is dropped: a process that left
	// its group keeps the pipes busy, and its group id must not be signalled again.
	const armFallback = (command: PendingCommand): void => {
		if (command.fallbackHandle !== undefined) return;
		command.fallbackHandle = setTimeout(() => {
			if (pending.get(command.id) !== command) return;
			pending.delete(command.id);
			command.gid = undefined;
			detach(command);
			command.reject(new Error(command.timedOut ? `timeout:${command.timeout}` : "aborted"));
		}, KILL_FALLBACK_MS);
	};

	const onStarted = (id: number, pid: number): void => {
		const command = pending.get(id);
		if (!command) return;
		command.gid = pid;
		// A timeout or abort may have fired before the group id was known.
		if (command.timedOut || command.signal?.aborted) killGroup(pid);
	};

	const onDataFrame = (id: number, b64: string): void => {
		const command = pending.get(id);
		if (!command) return;
		command.onData(Buffer.from(b64, "base64"));
	};

	const onExitFrame = (id: number, code: number | null, signal: number | null): void => {
		const command = pending.get(id);
		if (!command) return;
		// Kill rule: at the exit frame nothing the command started may survive;
		// the group id is forgotten right after so a reused pid is never signalled.
		if (command.gid !== undefined) killGroup(command.gid);
		pending.delete(id);
		detach(command);
		const exitCode = code ?? (signal !== null ? 128 + signal : 1);
		if (command.timedOut) command.reject(new Error(`timeout:${command.timeout}`));
		else if (command.signal?.aborted) command.reject(new Error("aborted"));
		else command.resolve({ exitCode });
	};

	const protocolFailure = (detail: string): void => {
		// After ready the runner owns its stdout; anything else breaks the
		// contract and the runner can no longer be trusted.
		console.warn(`sandbox runner: protocol failure, killing the runner: ${detail}`);
		kill();
	};

	const unexpected = (line: string): void => {
		if (!ready) {
			// The sandbox itself may print to the runner's stdout before the
			// runner starts; drop such lines, and warn about them only once.
			if (warnedNoise) return;
			warnedNoise = true;
			console.warn(`sandbox runner: dropped non-frame stdout line before ready: ${line.slice(0, 200)}`);
			return;
		}
		protocolFailure(`non-frame stdout line after ready: ${line.slice(0, 200)}`);
	};

	const handleLine = (line: string): void => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			unexpected(trimmed);
			return;
		}
		if (typeof parsed !== "object" || parsed === null) {
			unexpected(trimmed);
			return;
		}
		const frame = parsed as Record<string, unknown>;
		if (!ready) {
			if (frame.type === "ready" && typeof frame.pid === "number") {
				ready = true;
				markReady();
				return;
			}
			// A frame before ready is a broken protocol; plain noise (the sandbox's own
			// output) is only dropped.
			if (frame.type === "started" || frame.type === "data" || frame.type === "exit") {
				protocolFailure(`frame before ready: ${trimmed.slice(0, 200)}`);
				return;
			}
			unexpected(trimmed);
			return;
		}
		switch (frame.type) {
			case "started":
				if (typeof frame.id === "number" && typeof frame.pid === "number") {
					onStarted(frame.id, frame.pid);
					return;
				}
				break;
			case "data":
				if (typeof frame.id === "number" && typeof frame.b64 === "string") {
					onDataFrame(frame.id, frame.b64);
					return;
				}
				break;
			case "exit":
				if (
					typeof frame.id === "number" &&
					(frame.code === null || typeof frame.code === "number") &&
					(frame.signal === null || typeof frame.signal === "number")
				) {
					onExitFrame(frame.id, frame.code as number | null, frame.signal as number | null);
					return;
				}
				break;
			default:
				break;
		}
		protocolFailure(`malformed frame after ready: ${trimmed.slice(0, 200)}`);
	};

	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		lineBuffer += chunk;
		for (;;) {
			const newline = lineBuffer.indexOf("\n");
			if (newline < 0) break;
			const line = lineBuffer.slice(0, newline);
			lineBuffer = lineBuffer.slice(newline + 1);
			handleLine(line);
		}
	});
	child.stdout?.once("end", () => {
		// A final line without its newline is still the runner's last word.
		if (lineBuffer) {
			const line = lineBuffer;
			lineBuffer = "";
			handleLine(line);
		}
	});

	const exec: BashOperations["exec"] = async (command, cwd, options) => {
		const timeoutMs = resolveTimeoutMs(options.timeout);
		if (options.signal?.aborted) throw new Error("aborted");
		if (!alive) throw new Error("sandbox runner is not running");
		const id = nextId++;
		let resolve!: (result: { exitCode: number | null }) => void;
		let reject!: (error: Error) => void;
		const run = new Promise<{ exitCode: number | null }>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		const entry: PendingCommand = {
			id,
			onData: options.onData,
			signal: options.signal,
			timeout: options.timeout,
			timedOut: false,
			resolve,
			reject,
		};
		pending.set(id, entry);
		if (timeoutMs !== undefined) {
			entry.timeoutHandle = setTimeout(() => {
				entry.timedOut = true;
				if (entry.gid !== undefined) killGroup(entry.gid);
				armFallback(entry);
			}, timeoutMs);
		}
		if (options.signal) {
			entry.abortListener = () => {
				if (entry.gid !== undefined) killGroup(entry.gid);
				armFallback(entry);
			};
			options.signal.addEventListener("abort", entry.abortListener, { once: true });
		}
		writeFrame({ type: "run", id, command, cwd, env: options.env ?? {} });
		return run;
	};

	return {
		exec,
		kill,
		get alive() {
			return alive;
		},
		get ready() {
			return readyPromise;
		},
		get stopped() {
			return stoppedPromise;
		},
	};
}
