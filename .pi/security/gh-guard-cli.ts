// gh-guard: nono's exec intercept runs this (through .pi/bin/gh-guard) inside the gh command sandbox,
// the only place that can read the gh token. It checks gh's arguments with gh-policy.ts, then runs the
// real gh; anything else prints `gh refused: <reason>` and exits 126. Every error refuses (fail closed).
import { type StdioOptions, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as Allowlist from "./git-write-allowlist.ts";
import type * as Policy from "./gh-policy.ts";

const REFUSED = 126;
// Absolute candidates only: a PATH lookup would hit nono's gh shim and loop back here.
const REAL_GH = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"];
// Caller variables that could point gh at another token, host, repo, config or binary never reach it.
// HOME and PATH are set, not kept: a fake HOME would swap the allowlist and gh's config folder, a fake
// PATH would make gh run a planted `git` next to the token.
const KEEP_ENV = /^(USER|LOGNAME|LANG|LC_[A-Z_]+|TERM|TMPDIR|NO_COLOR)$/;
const FIXED_PATH = "/opt/homebrew/bin:/usr/bin:/bin";
// gh runs git (pr create, pr status): no config key may make git run code next to the token.
const GIT_OVERRIDES: Array<[string, string]> = [
	["core.fsmonitor", "false"],
	["core.hooksPath", "/dev/null"],
	["core.askPass", ""],
	["credential.helper", ""],
	["gpg.program", "/usr/bin/false"],
	["core.pager", "cat"],
	["core.editor", "/usr/bin/false"],
];
const FIXED_ENV: NodeJS.ProcessEnv = {
	GH_NO_UPDATE_NOTIFIER: "1",
	GH_PROMPT_DISABLED: "1",
	GH_SPINNER_DISABLED: "1",
	GIT_TERMINAL_PROMPT: "0",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_COUNT: String(GIT_OVERRIDES.length),
	...Object.fromEntries(GIT_OVERRIDES.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
};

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

// PWD names the folder gh runs in: Go's os.Getwd trusts it after a stat, where getcwd may be denied.
export function childEnv(source: NodeJS.ProcessEnv, cwd = "/"): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(source)) if (KEEP_ENV.test(name)) env[name] = value;
	return { ...env, HOME: allowlistHome(), PATH: FIXED_PATH, PWD: cwd, ...FIXED_ENV };
}

/** The caller's folder (the launcher passes it, then starts node in /) if this sandbox can list it, else /. */
export function workingDir(dir: string | undefined): string {
	if (!dir || !path.isAbsolute(dir)) return "/";
	try {
		fs.readdirSync(dir);
		return dir;
	} catch {
		return "/";
	}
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
	fs.writeSync(CALLER.errFd, `gh refused: ${reason}\n`);
	return REFUSED;
}

/**
 * The gh account for a repo: the owner's mapped config folder from the human's write-allowlist file, else
 * gh's default (~/.config/gh). The caller's own GH_CONFIG_DIR never reaches gh, so it cannot pick a token.
 */
export function ghConfigEnv(repo: string | undefined, list: Allowlist.WriteAllowlist): { GH_CONFIG_DIR?: string } {
	if (!repo || !list.ok) return {};
	const folder = list.ghConfig.get(repo.split("/")[0] ?? "");
	return folder ? { GH_CONFIG_DIR: folder } : {};
}

function main(policy: typeof Policy, allowlist: typeof Allowlist): number {
	const argv = process.argv.slice(2);
	if (argv[0] === "--") argv.shift();
	// Read once: the write check and the account choice see the same file.
	const list = allowlist.readAllowlist(allowlistHome());
	const decision = policy.checkGhArgs(argv, () => list);
	if (!decision.allow) return refuse(decision.reason);
	const gh = REAL_GH.find((p) => fs.existsSync(p));
	if (!gh) return refuse(`real gh binary not found (looked in ${REAL_GH.join(", ")})`);
	const cwd = workingDir(process.env.PI_GUARD_CWD);
	markDecided();
	const run = spawnSync(gh, decision.argv, { cwd, env: { ...childEnv(process.env, cwd), ...ghConfigEnv(decision.repo, list) }, stdio: CALLER.stdio });
	if (run.error) return refuse(`could not start gh: ${run.error.message}`);
	if (run.signal) {
		process.kill(process.pid, run.signal);
		return 128;
	}
	return run.status ?? 1;
}

// Dynamic import: a missing or broken policy module refuses instead of crashing open.
if (isEntryPoint(process.argv[1], fileURLToPath(import.meta.url))) Promise.all([import(new URL("./gh-policy.ts", import.meta.url).href), import(new URL("./git-write-allowlist.ts", import.meta.url).href)])
	.then(([policy, allowlist]: [typeof Policy, typeof Allowlist]) => main(policy, allowlist))
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error: unknown) => {
		process.exitCode = refuse(`checker failed: ${error instanceof Error ? error.message : String(error)}`);
	});
