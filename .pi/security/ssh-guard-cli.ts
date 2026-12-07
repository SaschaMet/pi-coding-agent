// ssh-guard: nono's exec intercept runs this (through .pi/bin/guard) inside the ssh command sandbox,
// the only place that can reach the SSH agent socket and read the ssh config. It lets through git fetch
// and push to github.com or a host listed under sshHosts (push only for repos the write allowlist names
// for that host), then runs /usr/bin/ssh; anything
// else prints `ssh refused: <reason>` and exits 126. Every error refuses (fail closed).
import { spawnSync } from "node:child_process";
import type * as Allowlist from "./git-write-allowlist.ts";
import type * as Policy from "./ssh-policy.ts";
import { allowlistHome, createGuard, keptEnv, runIfEntry, toolArgs } from "./guard-harness.ts";

const guard = createGuard("ssh");
// Absolute path: a PATH lookup would hit nono's ssh shim and loop back here.
const REAL_SSH = "/usr/bin/ssh";
// ssh needs the agent socket, git's protocol version, and a basic environment; nothing else reaches it.
// HOME and PATH are set, not kept: a fake HOME would swap the allowlist the guard reads.
const KEEP_ENV = /^(USER|LOGNAME|LANG|LC_[A-Z_]+|TERM|TMPDIR|SSH_AUTH_SOCK|GIT_PROTOCOL)$/;

export function childEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return { ...keptEnv(source, KEEP_ENV), HOME: allowlistHome(), PATH: "/usr/bin:/bin" };
}

function main(policy: typeof Policy, allowlist: typeof Allowlist): number {
	const argv = toolArgs();
	const call = policy.parseGitSshArgs(argv);
	if ("error" in call) return guard.refuse(call.error);

	const env = childEnv(process.env);
	const probe = spawnSync(REAL_SSH, ["-G", "--", call.host], { env, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
	if (probe.error || probe.status !== 0) return guard.refuse(`cannot resolve host ${call.host} (ssh -G failed)`);
	const login = { user: policy.userFromSshG(probe.stdout), port: policy.portFromSshG(probe.stdout) };
	const decision = policy.checkGitSsh(call, policy.hostnameFromSshG(probe.stdout), () => allowlist.readAllowlist(allowlistHome()), login);
	if (!decision.allow) return guard.refuse(decision.reason);

	return guard.run(REAL_SSH, decision.argv, { env });
}

// Dynamic import: a missing or broken policy module refuses instead of crashing open.
runIfEntry(guard, import.meta.url, () =>
	Promise.all([import(new URL("./ssh-policy.ts", import.meta.url).href), import(new URL("./git-write-allowlist.ts", import.meta.url).href)])
		.then(([policy, allowlist]: [typeof Policy, typeof Allowlist]) => main(policy, allowlist)));
