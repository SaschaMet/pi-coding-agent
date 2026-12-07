// glab-guard: nono's exec intercept runs this (through .pi/bin/guard) inside the glab command sandbox,
// the only place that can read the GitLab token. It checks glab's arguments with glab-policy.ts, then runs
// the real glab; anything else prints `glab refused: <reason>` and exits 126. Every error refuses.
import fs from "node:fs";
import path from "node:path";
import { allowlistHome, createGuard, keptEnv, runIfEntry, toolArgs } from "./guard-harness.ts";
import type * as Policy from "./glab-policy.ts";

const guard = createGuard("glab");
// Absolute candidates only: a PATH lookup would hit nono's glab shim and loop back here.
const REAL_GLAB = ["/opt/homebrew/bin/glab", "/usr/local/bin/glab"];
// Caller variables that could point glab at another token, host or config never reach it (GITLAB_TOKEN,
// GLAB_CONFIG_DIR, GITLAB_HOST, proxies). HOME and PATH are set, not kept.
const KEEP_ENV = /^(USER|LOGNAME|LANG|LC_[A-Z_]+|TERM|TMPDIR|NO_COLOR)$/;
const FIXED_PATH = "/opt/homebrew/bin:/usr/bin:/bin";

/** glab's environment: the real home's config folder, no prompts, no update check, no editor or pager. */
export function childEnv(source: NodeJS.ProcessEnv, home = allowlistHome()): NodeJS.ProcessEnv {
	return {
		...keptEnv(source, KEEP_ENV),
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

function main(policy: typeof Policy): number {
	const argv = toolArgs();
	const decision = policy.checkGlabArgs(argv);
	if (!decision.allow) return guard.refuse(decision.reason);
	const glab = REAL_GLAB.find((p) => fs.existsSync(p));
	if (!glab) return guard.refuse(`real glab binary not found (looked in ${REAL_GLAB.join(", ")}); run: brew install glab`);
	// glab runs in / so it never reads a repo's .git/glab-cli/config.yml or runs git: -R names the project.
	return guard.run(glab, decision.argv, { cwd: "/", env: childEnv(process.env) });
}

// Dynamic import: a missing or broken policy module refuses instead of crashing open.
runIfEntry(guard, import.meta.url, () => import(new URL("./glab-policy.ts", import.meta.url).href).then((policy: typeof Policy) => main(policy)));
