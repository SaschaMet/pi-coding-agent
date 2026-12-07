// gh-guard: nono's exec intercept runs this (through .pi/bin/guard) inside the gh command sandbox,
// the only place that can read the gh token. It checks gh's arguments with gh-policy.ts, then runs the
// real gh; anything else prints `gh refused: <reason>` and exits 126. Every error refuses (fail closed).
import fs from "node:fs";
import path from "node:path";
import type * as Allowlist from "./git-write-allowlist.ts";
import type * as Policy from "./gh-policy.ts";
import { allowlistHome, createGuard, keptEnv, runIfEntry, toolArgs } from "./guard-harness.ts";

const guard = createGuard("gh");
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

// PWD names the folder gh runs in: Go's os.Getwd trusts it after a stat, where getcwd may be denied.
export function childEnv(source: NodeJS.ProcessEnv, cwd = "/"): NodeJS.ProcessEnv {
	return { ...keptEnv(source, KEEP_ENV), HOME: allowlistHome(), PATH: FIXED_PATH, PWD: cwd, ...FIXED_ENV };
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
	const argv = toolArgs();
	// Read once: the write check and the account choice see the same file.
	const list = allowlist.readAllowlist(allowlistHome());
	const decision = policy.checkGhArgs(argv, () => list);
	if (!decision.allow) return guard.refuse(decision.reason);
	const gh = REAL_GH.find((p) => fs.existsSync(p));
	if (!gh) return guard.refuse(`real gh binary not found (looked in ${REAL_GH.join(", ")})`);
	const cwd = workingDir(process.env.PI_GUARD_CWD);
	return guard.run(gh, decision.argv, { cwd, env: { ...childEnv(process.env, cwd), ...ghConfigEnv(decision.repo, list) } });
}

// Dynamic import: a missing or broken policy module refuses instead of crashing open.
runIfEntry(guard, import.meta.url, () =>
	Promise.all([import(new URL("./gh-policy.ts", import.meta.url).href), import(new URL("./git-write-allowlist.ts", import.meta.url).href)])
		.then(([policy, allowlist]: [typeof Policy, typeof Allowlist]) => main(policy, allowlist)));
