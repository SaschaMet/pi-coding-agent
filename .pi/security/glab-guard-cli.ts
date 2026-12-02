// glab-guard: nono's exec intercept runs this (through .pi/bin/glab-guard) inside the glab command sandbox,
// the only place that can read the GitLab token. It checks glab's arguments with glab-policy.ts, then runs
// the real glab; anything else prints `glab refused: <reason>` and exits 126. Every error refuses.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allowlistHome, callerStdio, isEntryPoint } from "./gh-guard-cli.ts";
import type * as Policy from "./glab-policy.ts";

const REFUSED = 126;
// Absolute candidates only: a PATH lookup would hit nono's glab shim and loop back here.
const REAL_GLAB = ["/opt/homebrew/bin/glab", "/usr/local/bin/glab"];
// Caller variables that could point glab at another token, host or config never reach it (GITLAB_TOKEN,
// GLAB_CONFIG_DIR, GITLAB_HOST, proxies). HOME and PATH are set, not kept.
const KEEP_ENV = /^(USER|LOGNAME|LANG|LC_[A-Z_]+|TERM|TMPDIR|NO_COLOR)$/;
const FIXED_PATH = "/opt/homebrew/bin:/usr/bin:/bin";

const CALLER = callerStdio(process.env);

/** glab's environment: the real home's config folder, no prompts, no update check, no editor or pager. */
export function childEnv(source: NodeJS.ProcessEnv, home = allowlistHome()): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(source)) if (KEEP_ENV.test(name)) env[name] = value;
	return {
		...env,
		HOME: home,
		PATH: FIXED_PATH,
		PWD: "/",
		GLAB_CONFIG_DIR: path.join(home, ".config", "glab-cli"),
		GLAB_CHECK_UPDATE: "false",
		NO_PROMPT: "1",
		PAGER: "cat",
		GLAB_PAGER: "cat",
	};
}

let decided = false;
// Tells the launcher this checker reached a verdict, so node's exit code is the verdict's and not a crash.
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
	fs.writeSync(CALLER.errFd, `glab refused: ${reason}\n`);
	return REFUSED;
}

function main(policy: typeof Policy): number {
	const argv = process.argv.slice(2);
	if (argv[0] === "--") argv.shift();
	const decision = policy.checkGlabArgs(argv);
	if (!decision.allow) return refuse(decision.reason);
	const glab = REAL_GLAB.find((p) => fs.existsSync(p));
	if (!glab) return refuse(`real glab binary not found (looked in ${REAL_GLAB.join(", ")}); run: brew install glab`);
	markDecided();
	// glab runs in / so it never reads a repo's .git/glab-cli/config.yml or runs git: -R names the project.
	const run = spawnSync(glab, decision.argv, { cwd: "/", env: childEnv(process.env), stdio: CALLER.stdio });
	if (run.error) return refuse(`could not start glab: ${run.error.message}`);
	if (run.signal) {
		process.kill(process.pid, run.signal);
		return 128;
	}
	return run.status ?? 1;
}

// Dynamic import: a missing or broken policy module refuses instead of crashing open.
if (isEntryPoint(process.argv[1], fileURLToPath(import.meta.url)))
	import(new URL("./glab-policy.ts", import.meta.url).href)
		.then((policy: typeof Policy) => main(policy))
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error: unknown) => {
			process.exitCode = refuse(`checker failed: ${error instanceof Error ? error.message : String(error)}`);
		});
