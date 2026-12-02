// Persistent sandbox runner child. It runs inside the sandbox, reads
// newline-delimited JSON request frames on stdin, starts each command as its
// own /bin/bash -c in its own process group, and writes frames back on stdout.
// A command's exit frame is sent only after the shell exited and both output
// pipes ended or stayed idle: output written by descendants after the shell
// died must still reach pi. When stdin closes, pi is gone and every process
// group started here is killed: nothing a command starts outlives the runner.

import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";

// Mirror of the SDK's child-process grace window: how long output pipes may
// stay open but quiet after the shell exited before the exit frame is sent.
const PIPE_GRACE_MS = 100;

const send = (frame) => {
	try {
		process.stdout.write(`${JSON.stringify(frame)}\n`);
	} catch {
		// pi is gone; there is nobody left to report to.
	}
};
// A broken stdout pipe (pi died) must not crash the runner mid-command.
process.stdout.on("error", () => {});

const killGroup = (gid) => {
	// Stop the group before killing it so no member starts new work in between.
	try { process.kill(-gid, "SIGSTOP"); } catch { /* group already gone */ }
	try { process.kill(-gid, "SIGKILL"); } catch { /* group already gone */ }
};

/** Live commands by request id. Settled commands are forgotten: the caller
 *  kills their group when the exit frame arrives and must never signal a
 *  process-group id that may since have been reused. */
const commands = new Map();

function startCommand(request) {
	const id = request.id;
	if (commands.has(id)) return;
	const command = {
		pid: undefined,
		settled: false,
		exited: false,
		stdoutEnded: false,
		stderrEnded: false,
		exitCode: null,
		signal: null,
		timer: undefined,
	};
	commands.set(id, command);

	const finalize = () => {
		if (command.settled) return;
		command.settled = true;
		if (command.timer !== undefined) clearTimeout(command.timer);
		commands.delete(id);
		send({ type: "exit", id, code: command.exitCode, signal: command.signal });
	};

	const maybeFinalize = () => {
		if (!command.exited || command.settled) return;
		if (command.stdoutEnded && command.stderrEnded) finalize();
	};

	const armIdleTimer = () => {
		if (command.settled) return;
		if (command.timer !== undefined) clearTimeout(command.timer);
		command.timer = setTimeout(finalize, PIPE_GRACE_MS);
	};

	const onData = (chunk) => {
		send({ type: "data", id, b64: chunk.toString("base64") });
		// Output still arriving after the shell exited defers the exit frame,
		// so a descendant writing past its shell's death is not truncated.
		if (command.exited && !command.settled) armIdleTimer();
	};

	let child;
	try {
		child = spawn("/bin/bash", ["-c", request.command], {
			cwd: request.cwd,
			// Own process group: the caller stops and kills the whole group from
			// outside the sandbox on timeout, on abort, and at the exit frame.
			detached: true,
			env: { ...process.env, ...request.env },
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch {
		// A synchronous refusal (for example a NUL byte in the command) fails this
		// command only; it must never take the runner down.
		command.exited = true;
		command.exitCode = 1;
		finalize();
		return;
	}
	command.pid = child.pid;
	if (child.pid !== undefined) send({ type: "started", id, pid: child.pid });

	child.stdout.on("data", onData);
	child.stderr.on("data", onData);
	child.stdout.once("end", () => { command.stdoutEnded = true; maybeFinalize(); });
	child.stderr.once("end", () => { command.stderrEnded = true; maybeFinalize(); });
	child.once("exit", (code, signalName) => {
		command.exited = true;
		command.exitCode = code;
		command.signal = signalName ? (osConstants.signals[signalName] ?? null) : null;
		maybeFinalize();
		if (!command.settled) armIdleTimer();
	});
	// "close" means the pipes are gone too, so waiting for idle time is over.
	child.once("close", () => finalize());
	child.once("error", () => {
		// The shell could not even start (for example the cwd is gone); the
		// command must not hang waiting for frames that will never come.
		command.exited = true;
		command.stdoutEnded = true;
		command.stderrEnded = true;
		command.exitCode = 1;
		command.signal = null;
		finalize();
	});
}

function handleLine(line) {
	const trimmed = line.trim();
	if (!trimmed) return;
	let request;
	try {
		request = JSON.parse(trimmed);
	} catch {
		return; // The client only sends well-formed run frames.
	}
	if (request && request.type === "run" && typeof request.id === "number" && typeof request.command === "string") {
		startCommand(request);
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let newline = buffer.indexOf("\n");
	while (newline >= 0) {
		const line = buffer.slice(0, newline);
		buffer = buffer.slice(newline + 1);
		handleLine(line);
		newline = buffer.indexOf("\n");
	}
});
// stdin closing means pi is gone: every group started here dies with the runner.
process.stdin.on("end", () => {
	for (const command of commands.values()) {
		if (command.pid !== undefined) killGroup(command.pid);
	}
	process.exit(0);
});
// A broken stdin pipe (pi died) must not crash the runner.
process.stdin.on("error", () => {});

send({ type: "ready", pid: process.pid });
