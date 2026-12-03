// ssh-guard: nono's exec intercept runs this (through .pi/bin/ssh-guard) inside the ssh command sandbox,
// the only place that can reach the SSH agent socket and read the ssh config. It lets through git fetch
// and push to github.com or a host listed under sshHosts (push only for repos the write allowlist names
// for that host), then runs /usr/bin/ssh; anything
// else prints `ssh refused: <reason>` and exits 126. Every error refuses (fail closed).
import { type StdioOptions, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import type * as Allowlist from "./git-write-allowlist.ts";
import type * as Policy from "./ssh-policy.ts";

const REFUSED = 126;
// Absolute path: a PATH lookup would hit nono's ssh shim and loop back here.
const REAL_SSH = "/usr/bin/ssh";
// ssh needs the agent socket, git's protocol version, and a basic environment; nothing else reaches it.
// HOME and PATH are set, not kept: a fake HOME would swap the allowlist the guard reads.
const KEEP_ENV = /^(USER|LOGNAME|LANG|LC_[A-Z_]+|TERM|TMPDIR|SSH_AUTH_SOCK|GIT_PROTOCOL)$/;

/**
 * Where the caller's stdio is. The launcher moves it to fd 3-5 (node aborts at start-up when it cannot
 * stat fd 0-2) and says so; started any other way, it is still fd 0-2.
 */
export function callerStdio(env: NodeJS.ProcessEnv): { stdio: StdioOptions; errFd: number } {
	return env.PI_GUARD_STDIO_MOVED === "1" ? { stdio: [3, 4, 5], errFd: 5 } : { stdio: "inherit", errFd: 2 };
}
const CALLER = callerStdio(process.env);

/** The real home from the user database; $HOME is the caller's to set. */
export function allowlistHome(): string {
	return os.userInfo().homedir;
}

export function childEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(source)) if (KEEP_ENV.test(name)) env[name] = value;
	return { ...env, HOME: allowlistHome(), PATH: "/usr/bin:/bin" };
}

let decided = false;
/**
 * Tells the launcher this checker reached a verdict, so node's exit code is the verdict's and not a crash.
 * fd 6 is closed right after, so the real tool never holds the launcher's pipe open.
 */
function markDecided(): void {
	if (decided || process.env.PI_GUARD_STDIO_MOVED !== "1") return;
	decided = true;
	try {
		fs.writeSync(6, "decided\n");
		fs.closeSync(6);
	} catch {
		// No fd 6: the launcher then reports a crash and refuses, which is the safe side.
	}
}

function refuse(reason: string): number {
	markDecided();
	fs.writeSync(CALLER.errFd, `ssh refused: ${reason}\n`);
	return REFUSED;
}

function main(policy: typeof Policy, allowlist: typeof Allowlist): number {
	const argv = process.argv.slice(2);
	if (argv[0] === "--") argv.shift();
	const call = policy.parseGitSshArgs(argv);
	if ("error" in call) return refuse(call.error);

	const env = childEnv(process.env);
	const probe = spawnSync(REAL_SSH, ["-G", "--", call.host], { env, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
	if (probe.error || probe.status !== 0) return refuse(`cannot resolve host ${call.host} (ssh -G failed)`);
	const login = { user: policy.userFromSshG(probe.stdout), port: policy.portFromSshG(probe.stdout) };
	const decision = policy.checkGitSsh(call, policy.hostnameFromSshG(probe.stdout), () => allowlist.readAllowlist(allowlistHome()), login);
	if (!decision.allow) return refuse(decision.reason);

	markDecided();
	const run = spawnSync(REAL_SSH, decision.argv, { env, stdio: CALLER.stdio });
	if (run.error) return refuse(`could not start ssh: ${run.error.message}`);
	if (run.signal) {
		process.kill(process.pid, run.signal);
		return 128;
	}
	return run.status ?? 1;
}

/** Imported by tests, the CLI must not run; started by node, it must, even when realpath fails. */
function runDirectly(): boolean {
	const argv1 = process.argv[1];
	if (!argv1) return false;
	const self = fileURLToPath(import.meta.url);
	try {
		return fs.realpathSync(argv1) === fs.realpathSync(self);
	} catch {
		return argv1.endsWith("/ssh-guard-cli.ts");
	}
}

// Dynamic import: a missing or broken policy module refuses instead of crashing open.
if (runDirectly()) Promise.all([import(new URL("./ssh-policy.ts", import.meta.url).href), import(new URL("./git-write-allowlist.ts", import.meta.url).href)])
	.then(([policy, allowlist]: [typeof Policy, typeof Allowlist]) => main(policy, allowlist))
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error: unknown) => {
		process.exitCode = refuse(`checker failed: ${error instanceof Error ? error.message : String(error)}`);
	});
