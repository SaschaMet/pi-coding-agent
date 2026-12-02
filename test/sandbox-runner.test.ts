import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startRunner } from "../.pi/extensions/lib/sandbox-runner.ts";

const childSourcePath = path.resolve(import.meta.dirname, "../.pi/extensions/lib/sandbox-runner-child.mjs");

let scratch: string;
let runners: Array<ReturnType<typeof startRunner>>;
// Long-lived helper processes a test leaves behind on purpose get cleaned up here.
let leftoverPids: number[];

beforeEach(() => {
	scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-runner-")));
	runners = [];
	leftoverPids = [];
});

afterEach(() => {
	for (const runner of runners) {
		try {
			runner.kill();
		} catch {
			// A runner that already died may no longer accept kill().
		}
	}
	for (const pid of leftoverPids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
	fs.rmSync(scratch, { recursive: true, force: true });
});

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function shQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

// Stands in for nono: drops the sandbox arguments up to `--` and execs the node
// command line behind them. Env knobs add stdout noise around the runner's frames,
// the way a real nono can print before (or while) the runner runs.
function installFakeNono(): string {
	const nonoPath = path.join(scratch, "fake-nono");
	const lines = [
		"#!/bin/bash",
		'while [ "$1" != "--" ]; do shift; done',
		"shift",
		'if [ -n "$FAKE_NONO_PIDFILE" ]; then echo $$ > "$FAKE_NONO_PIDFILE"; fi',
		'if [ -n "$FAKE_NONO_EXIT_NOW" ]; then exit 70; fi',
		'if [ -n "$FAKE_NONO_PRE_FRAME" ]; then echo "$FAKE_NONO_PRE_FRAME"; fi',
		'if [ -n "$FAKE_NONO_PRE_NOISE" ]; then echo "$FAKE_NONO_PRE_NOISE"; echo "$FAKE_NONO_PRE_NOISE"; fi',
		'if [ -n "$FAKE_NONO_NOISE_TEXT" ]; then ( sleep "$FAKE_NONO_NOISE_DELAY" && echo "$FAKE_NONO_NOISE_TEXT" ) & fi',
		'exec "$@"',
	];
	fs.writeFileSync(nonoPath, `${lines.join("\n")}\n`, { mode: 0o755 });
	return nonoPath;
}

function startFakeRunner(env: NodeJS.ProcessEnv = {}, childSource?: string) {
	const nonoPath = installFakeNono();
	const profilePath = path.join(scratch, "profile.json");
	fs.writeFileSync(profilePath, "{}\n");
	const sessionCwd = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "session-")));
	const runnerPidFile = path.join(scratch, "runner.pid");
	const runner = startRunner(
		{
			nonoPath,
			profilePath,
			cwd: sessionCwd,
			env: {
				PATH: "/usr/bin:/bin",
				RUNNER_START_VAR: "from-start",
				FAKE_NONO_PIDFILE: runnerPidFile,
				...env,
			},
		},
		childSource ?? fs.readFileSync(childSourcePath, "utf8"),
	);
	runners.push(runner);
	return { runner, sessionCwd, runnerPidFile };
}

function collect() {
	const chunks: Buffer[] = [];
	let firstChunkAt: number | undefined;
	return {
		onData: (data: Buffer) => {
			chunks.push(data);
			firstChunkAt ??= Date.now();
		},
		firstChunkAt: () => firstChunkAt,
		chunkCount: () => chunks.length,
		text: () => Buffer.concat(chunks).toString("utf8"),
	};
}

async function captureError(attempt: Promise<unknown>): Promise<Error> {
	try {
		await attempt;
	} catch (err) {
		return err as Error;
	}
	throw new Error("expected the command to fail, but it succeeded");
}

async function readPid(file: string): Promise<number> {
	const deadline = Date.now() + 5_000;
	for (;;) {
		try {
			const pid = Number.parseInt(fs.readFileSync(file, "utf8").trim(), 10);
			if (pid > 0) return pid;
		} catch {
			// The command has not written it yet.
		}
		if (Date.now() > deadline) throw new Error(`pid file never appeared: ${file}`);
		await pause(50);
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function expectGone(pid: number, withinMs: number): Promise<void> {
	const deadline = Date.now() + withinMs;
	while (pidAlive(pid)) {
		if (Date.now() > deadline) throw new Error(`process ${pid} still alive after ${withinMs} ms`);
		await pause(50);
	}
}

async function until(condition: () => boolean, withinMs: number, what: string): Promise<void> {
	const deadline = Date.now() + withinMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out after ${withinMs} ms waiting for ${what}`);
		await pause(50);
	}
}

describe("sandbox runner", () => {
	it("passes a plain exit code through", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const out = collect();
		const result = await runner.exec("printf bye; exit 3", sessionCwd, { onData: out.onData });
		expect(result.exitCode).toBe(3);
		expect(out.text()).toBe("bye");
	}, 10_000);

	it("reports a command killed by a signal as 128 plus the signal number", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const result = await runner.exec("kill -9 $$", sessionCwd, { onData: () => {} });
		expect(result.exitCode).toBe(137);
	}, 10_000);

	it("streams the first output chunk while the command is still running and merges both pipes in arrival order", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const out = collect();
		const attempt = runner.exec(
			"echo one; sleep 0.4; echo two >&2; sleep 0.4; echo three",
			sessionCwd,
			{ onData: out.onData },
		);
		const result = await attempt;
		expect(result.exitCode).toBe(0);
		// The command keeps running for ~0.8 s after its first line, so the first
		// chunk must have arrived while it was running, not in one batch at the end.
		const first = out.firstChunkAt();
		expect(first).toBeDefined();
		expect(Date.now() - (first ?? Date.now())).toBeGreaterThanOrEqual(500);
		expect(out.chunkCount()).toBeGreaterThanOrEqual(2);
		expect(out.text()).toBe("one\ntwo\nthree\n");
	}, 10_000);

	it("kills the whole command group on timeout, keeps the runner alive, and reports the timeout like the shell backend", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const cmdPidFile = path.join(scratch, "cmd.pid");
		const bgPidFile = path.join(scratch, "bg.pid");
		const attempt = runner.exec(
			`echo $$ > ${shQuote(cmdPidFile)}; sleep 30 & echo $! > ${shQuote(bgPidFile)}; sleep 30`,
			sessionCwd,
			{ onData: () => {}, timeout: 1 },
		);
		const cmdPid = await readPid(cmdPidFile);
		const bgPid = await readPid(bgPidFile);
		const err = await captureError(attempt);
		expect(err.message).toBe("timeout:1");
		await expectGone(cmdPid, 2_000);
		await expectGone(bgPid, 2_000);
		expect(runner.alive).toBe(true);
		const out = collect();
		const result = await runner.exec("echo recovered", sessionCwd, { onData: out.onData });
		expect(result.exitCode).toBe(0);
		expect(out.text()).toBe("recovered\n");
	}, 15_000);

	it("kills the whole command group on abort, keeps the runner alive, and reports the abort", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const cmdPidFile = path.join(scratch, "cmd.pid");
		const controller = new AbortController();
		const attempt = runner.exec(`echo $$ > ${shQuote(cmdPidFile)}; sleep 30`, sessionCwd, {
			onData: () => {},
			signal: controller.signal,
		});
		const cmdPid = await readPid(cmdPidFile);
		await pause(150);
		controller.abort();
		const err = await captureError(attempt);
		expect(err.message).toBe("aborted");
		await expectGone(cmdPid, 2_000);
		expect(runner.alive).toBe(true);
		const out = collect();
		const result = await runner.exec("echo after-abort", sessionCwd, { onData: out.onData });
		expect(result.exitCode).toBe(0);
		expect(out.text()).toBe("after-abort\n");
	}, 15_000);

	it("keeps two parallel commands' output and exit codes separate", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const first = collect();
		const second = collect();
		const [a, b] = await Promise.all([
			runner.exec("echo alpha-start; sleep 0.5; echo alpha-end", sessionCwd, { onData: first.onData }),
			runner.exec("echo beta-start; sleep 0.5; echo beta-end; exit 4", sessionCwd, { onData: second.onData }),
		]);
		expect(a.exitCode).toBe(0);
		expect(first.text()).toBe("alpha-start\nalpha-end\n");
		expect(b.exitCode).toBe(4);
		expect(second.text()).toBe("beta-start\nbeta-end\n");
	}, 10_000);

	it("runs each command in a fresh shell with no leaked cwd or exported variables", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const first = await runner.exec("cd /tmp; export LEAKED=leaked", sessionCwd, { onData: () => {} });
		expect(first.exitCode).toBe(0);
		const out = collect();
		const second = await runner.exec(`pwd -P; printf '%s\\n' "\${LEAKED:-unset}"`, sessionCwd, { onData: out.onData });
		expect(second.exitCode).toBe(0);
		expect(out.text()).toBe(`${sessionCwd}\nunset\n`);
	}, 10_000);

	it("honors the working directory of a single command", async () => {
		const { runner } = startFakeRunner();
		const otherCwd = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "other-")));
		const out = collect();
		const result = await runner.exec("pwd -P", otherCwd, { onData: out.onData });
		expect(result.exitCode).toBe(0);
		expect(out.text()).toBe(`${otherCwd}\n`);
	}, 10_000);

	it("applies the per-command env on top of the runner's start environment", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const out = collect();
		const result = await runner.exec(`printf '%s\\n' "$RUNNER_START_VAR/$OVERLAY_VAR"`, sessionCwd, {
			onData: out.onData,
			env: { OVERLAY_VAR: "from-overlay" },
		});
		expect(result.exitCode).toBe(0);
		expect(out.text()).toBe("from-start/from-overlay\n");
	}, 10_000);

	it("fails a running command with a message that names the lost sandbox runner when the runner dies", async () => {
		const { runner, sessionCwd, runnerPidFile } = startFakeRunner();
		const cmdPidFile = path.join(scratch, "cmd.pid");
		const attempt = runner.exec(`echo $$ > ${shQuote(cmdPidFile)}; sleep 30`, sessionCwd, { onData: () => {} });
		const runnerPid = await readPid(runnerPidFile);
		const cmdPid = await readPid(cmdPidFile);
		leftoverPids.push(cmdPid);
		process.kill(runnerPid, "SIGKILL");
		const err = await captureError(attempt);
		expect(err.message).toMatch(/sandbox runner/);
		await until(() => !runner.alive, 2_000, "the runner to be marked dead after its process died");
	}, 10_000);

	it("drops non-frame stdout lines before the ready frame with one warning and still starts", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { runner, sessionCwd } = startFakeRunner({ FAKE_NONO_PRE_NOISE: "noise before the runner starts" });
		const out = collect();
		const result = await runner.exec("echo started-anyway", sessionCwd, { onData: out.onData });
		expect(result.exitCode).toBe(0);
		expect(out.text()).toBe("started-anyway\n");
		expect(warn).toHaveBeenCalledTimes(1);
	}, 10_000);

	it("treats a non-frame stdout line after the ready frame as a protocol failure and kills the runner", async () => {
		const { runner, sessionCwd, runnerPidFile } = startFakeRunner({
			FAKE_NONO_NOISE_TEXT: "not a frame",
			FAKE_NONO_NOISE_DELAY: "0.5",
		});
		const runnerPid = await readPid(runnerPidFile);
		await until(() => !runner.alive, 3_000, "the runner to be killed after a non-frame line following ready");
		await expectGone(runnerPid, 2_000);
		const err = await captureError(runner.exec("echo never", sessionCwd, { onData: () => {} }));
		expect(err).toBeInstanceOf(Error);
	}, 10_000);

	it("kills background jobs the command started once the command finishes", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const bgPidFile = path.join(scratch, "bg.pid");
		const out = collect();
		const result = await runner.exec(`sleep 300 & echo $! > ${shQuote(bgPidFile)}; echo done`, sessionCwd, {
			onData: out.onData,
		});
		expect(result.exitCode).toBe(0);
		expect(out.text()).toBe("done\n");
		const bgPid = await readPid(bgPidFile);
		leftoverPids.push(bgPid);
		await expectGone(bgPid, 2_000);
	}, 10_000);

	it("kill() ends the runner, its running commands, and every process group it started", async () => {
		const { runner, sessionCwd, runnerPidFile } = startFakeRunner();
		const cmdPidFile = path.join(scratch, "cmd.pid");
		const bgPidFile = path.join(scratch, "bg.pid");
		const attempt = runner.exec(
			`echo $$ > ${shQuote(cmdPidFile)}; sleep 30 & echo $! > ${shQuote(bgPidFile)}; sleep 30`,
			sessionCwd,
			{ onData: () => {} },
		);
		const runnerPid = await readPid(runnerPidFile);
		const cmdPid = await readPid(cmdPidFile);
		const bgPid = await readPid(bgPidFile);
		runner.kill();
		const err = await captureError(attempt);
		expect(err).toBeInstanceOf(Error);
		expect(runner.alive).toBe(false);
		await expectGone(runnerPid, 2_000);
		await expectGone(cmdPid, 2_000);
		await expectGone(bgPid, 2_000);
	}, 15_000);
});

// A command that leaves its process group (own session) while it keeps writing to the
// command's output pipes: a group kill cannot reach it, and its output never goes idle.
function escapeCommand(escapedPidFile: string): string {
	const script = path.join(scratch, "escape.mjs");
	fs.writeFileSync(
		script,
		[
			'import { spawn } from "node:child_process";',
			'const child = spawn("/bin/bash", ["-c", `echo $$ > ${process.argv[2]}; while true; do echo x; sleep 0.01; done`], { detached: true, stdio: ["ignore", "inherit", "inherit"] });',
			"child.unref();",
			"",
		].join("\n"),
	);
	return `${shQuote(process.execPath)} ${shQuote(script)} ${shQuote(escapedPidFile)}; sleep 30`;
}

const settledWithin = (attempt: Promise<unknown>, ms: number) =>
	Promise.race([
		attempt.then(
			() => "resolved",
			(error: Error) => `rejected: ${error.message}`,
		),
		pause(ms).then(() => "still running"),
	]);

describe("runner failure handling", () => {
	it("kills a running command's process group when the runner dies on its own", async () => {
		const { runner, sessionCwd, runnerPidFile } = startFakeRunner();
		const cmdPidFile = path.join(scratch, "cmd.pid");
		const bgPidFile = path.join(scratch, "bg.pid");
		const attempt = runner.exec(
			`echo $$ > ${shQuote(cmdPidFile)}; sleep 30 & echo $! > ${shQuote(bgPidFile)}; sleep 30`,
			sessionCwd,
			{ onData: () => {} },
		);
		attempt.catch(() => undefined);
		const runnerPid = await readPid(runnerPidFile);
		const cmdPid = await readPid(cmdPidFile);
		const bgPid = await readPid(bgPidFile);
		leftoverPids.push(cmdPid, bgPid);
		// Give the started frame time to reach the client.
		await pause(300);
		process.kill(runnerPid, "SIGKILL");
		await captureError(attempt);
		await expectGone(cmdPid, 2_000);
		await expectGone(bgPid, 2_000);
	}, 15_000);

	it("rejects a timed-out command within seconds when a process that left its group keeps the pipes busy", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const escapedPidFile = path.join(scratch, "escaped.pid");
		const attempt = runner.exec(escapeCommand(escapedPidFile), sessionCwd, { onData: () => {}, timeout: 1 });
		attempt.catch(() => undefined);
		leftoverPids.push(await readPid(escapedPidFile));
		expect(await settledWithin(attempt, 6_000)).toBe("rejected: timeout:1");
	}, 15_000);

	it("rejects an aborted command within seconds when a process that left its group keeps the pipes busy", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const escapedPidFile = path.join(scratch, "escaped.pid");
		const controller = new AbortController();
		const attempt = runner.exec(escapeCommand(escapedPidFile), sessionCwd, { onData: () => {}, signal: controller.signal });
		attempt.catch(() => undefined);
		leftoverPids.push(await readPid(escapedPidFile));
		await pause(200);
		controller.abort();
		expect(await settledWithin(attempt, 6_000)).toBe("rejected: aborted");
	}, 15_000);

	it("reports exit code 1 for a command the runner cannot spawn and keeps running", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		const result = await runner.exec("echo before\0after", sessionCwd, { onData: () => {} });
		expect(result.exitCode).toBe(1);
		expect(runner.alive).toBe(true);
		const out = collect();
		const next = await runner.exec("echo still-here", sessionCwd, { onData: out.onData });
		expect(next.exitCode).toBe(0);
		expect(out.text()).toBe("still-here\n");
	}, 15_000);

	it("kill() also ends a command whose started frame has not reached the client yet", async () => {
		const original = fs.readFileSync(childSourcePath, "utf8");
		const sendLine = 'if (child.pid !== undefined) send({ type: "started", id, pid: child.pid });';
		expect(original).toContain(sendLine);
		const delayed = original.replace(sendLine, 'if (child.pid !== undefined) setTimeout(() => send({ type: "started", id, pid: child.pid }), 5000);');
		const { runner, sessionCwd } = startFakeRunner({}, delayed);
		const cmdPidFile = path.join(scratch, "cmd.pid");
		const attempt = runner.exec(`echo $$ > ${shQuote(cmdPidFile)}; sleep 30`, sessionCwd, { onData: () => {} });
		attempt.catch(() => undefined);
		const cmdPid = await readPid(cmdPidFile);
		leftoverPids.push(cmdPid);
		runner.kill();
		await captureError(attempt);
		await expectGone(cmdPid, 2_000);
	}, 15_000);
});

// Stands in for a nono that cleans up after itself: it creates a marker folder, runs the
// runner as a child (no exec), waits for it, and only a normal child exit lets it remove the
// marker. The sleep models nono's cleanup time, so a SIGKILL of the group in that window leaks.
function startMarkerRunner(childSource: string | undefined, stopGraceMs?: number) {
	const nonoPath = path.join(scratch, "marker-nono");
	const markerDir = path.join(scratch, "nono-runtime-marker");
	const exitFile = path.join(scratch, "nono.exit");
	const pidFile = path.join(scratch, "nono.pid");
	const lines = [
		"#!/bin/bash",
		'while [ "$1" != "--" ]; do shift; done',
		"shift",
		`echo $$ > ${shQuote(pidFile)}`,
		`mkdir -p ${shQuote(markerDir)}`,
		'"$@" <&0 &',
		"child=$!",
		'wait "$child"',
		"code=$?",
		"sleep 0.5",
		`echo $code > ${shQuote(exitFile)}`,
		`rm -rf ${shQuote(markerDir)}`,
		'exit "$code"',
	];
	fs.writeFileSync(nonoPath, `${lines.join("\n")}\n`, { mode: 0o755 });
	const profilePath = path.join(scratch, "profile.json");
	fs.writeFileSync(profilePath, "{}\n");
	const sessionCwd = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "session-")));
	const runner = startRunner(
		{
			nonoPath,
			profilePath,
			cwd: sessionCwd,
			env: { PATH: "/usr/bin:/bin" },
			...(stopGraceMs === undefined ? {} : { stopGraceMs }),
		},
		childSource ?? fs.readFileSync(childSourcePath, "utf8"),
	);
	runners.push(runner);
	return { runner, markerDir, exitFile, pidFile };
}

// A runner child that reports ready and then ignores a closed stdin: only a signal ends it.
const STDIN_IGNORING_CHILD = [
	'console.log(JSON.stringify({ type: "ready", pid: process.pid }));',
	'process.stdin.on("data", () => {});',
	"setInterval(() => {}, 1000);",
	"",
].join("\n");

describe("runner stop and nono cleanup", () => {
	it("lets nono exit normally after kill() on an idle runner, so it removes its runtime folder", async () => {
		const { runner, markerDir, exitFile } = startMarkerRunner(undefined);
		await runner.ready;
		expect(fs.existsSync(markerDir)).toBe(true);
		runner.kill();
		await until(() => fs.existsSync(exitFile), 2_500, "nono to exit on its own after the stop");
		expect(fs.readFileSync(exitFile, "utf8").trim()).toBe("0");
		await until(() => !fs.existsSync(markerDir), 1_000, "the runtime folder to be removed");
	}, 15_000);

	it("SIGKILLs a runner that ignores a closed stdin only after the grace period", async () => {
		const { runner, markerDir, exitFile, pidFile } = startMarkerRunner(STDIN_IGNORING_CHILD, 700);
		await runner.ready;
		const nonoPid = await readPid(pidFile);
		leftoverPids.push(nonoPid);
		runner.kill();
		await pause(300);
		expect(pidAlive(nonoPid)).toBe(true);
		await expectGone(nonoPid, 3_000);
		// Killed, not exited: nono never got to clean up.
		expect(fs.existsSync(exitFile)).toBe(false);
		expect(fs.existsSync(markerDir)).toBe(true);
	}, 15_000);

	it("kill({ now: true }) during the grace period kills the runner group at once", async () => {
		const { runner, pidFile } = startMarkerRunner(STDIN_IGNORING_CHILD, 5_000);
		await runner.ready;
		const nonoPid = await readPid(pidFile);
		leftoverPids.push(nonoPid);
		runner.kill();
		await pause(300);
		// Still inside the grace period: nothing has killed it yet.
		expect(pidAlive(nonoPid)).toBe(true);
		runner.kill({ now: true });
		await expectGone(nonoPid, 500);
	}, 15_000);
});

describe("runner readiness", () => {
	it("resolves once the runner started", async () => {
		const { runner, sessionCwd } = startFakeRunner();
		expect(runner.ready).toBeInstanceOf(Promise);
		await runner.ready;
		const out = collect();
		const result = await runner.exec("echo ready-then-run", sessionCwd, { onData: out.onData });
		expect(result.exitCode).toBe(0);
		expect(out.text()).toBe("ready-then-run\n");
	}, 10_000);

	it("rejects when the runner dies before it ever became ready", async () => {
		const { runner } = startFakeRunner({ FAKE_NONO_EXIT_NOW: "1" });
		expect(runner.ready).toBeInstanceOf(Promise);
		await expect(runner.ready).rejects.toThrow();
		expect(runner.alive).toBe(false);
	}, 10_000);

	it("rejects when the runner process cannot be spawned", async () => {
		const sessionCwd = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "session-")));
		const runner = startRunner(
			{
				nonoPath: path.join(scratch, "missing", "nono"),
				profilePath: path.join(scratch, "profile.json"),
				cwd: sessionCwd,
				env: { PATH: "/usr/bin:/bin" },
			},
			fs.readFileSync(childSourcePath, "utf8"),
		);
		runners.push(runner);
		expect(runner.ready).toBeInstanceOf(Promise);
		await expect(runner.ready).rejects.toThrow();
		expect(runner.alive).toBe(false);
	}, 10_000);

	it("rejects on a protocol failure before the runner became ready", async () => {
		const { runner } = startFakeRunner({ FAKE_NONO_PRE_FRAME: '{"type":"data","id":1,"b64":""}' });
		expect(runner.ready).toBeInstanceOf(Promise);
		await expect(runner.ready).rejects.toThrow();
		expect(runner.alive).toBe(false);
	}, 10_000);
});
