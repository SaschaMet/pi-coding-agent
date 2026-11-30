// What ssh-guard lets through: only the calls git makes for fetch and push to GitHub. The SSH agent can
// sign for every server the owner's keys open, so anything else (a shell, port forwarding, extra options,
// other hosts) is refused. Pushes additionally need the repo in the write allowlist. Pure functions only.
import { normalizeRepo, type WriteAllowlist } from "./git-write-allowlist.ts";

export type GitService = "upload-pack" | "receive-pack";

export interface GitSshCall {
	/** Options git added, in order; only -o SendEnv=GIT_PROTOCOL, -p <port>, -4 and -6. */
	options: string[];
	host: string;
	service: GitService;
	/** Normalized owner/repo. */
	repo: string;
	/** The remote command exactly as git sent it. */
	command: string;
}

export type SshDecision = { allow: true; argv: string[] } | { allow: false; reason: string };

const HOST = /^[A-Za-z0-9_.-]+(@[A-Za-z0-9_.-]+)?$/;
// git quotes the path with single quotes and escapes none inside a plain owner/repo.
const COMMAND = /^git-(upload-pack|receive-pack) '([^']*)'$/;
const ALLOWED_HOSTNAME = "github.com";

/** Splits the argv git gives ssh; returns an error for every other shape. */
export function parseGitSshArgs(argv: readonly string[]): GitSshCall | { error: string } {
	const options: string[] = [];
	let i = 0;
	for (; i < argv.length && argv[i].startsWith("-"); i++) {
		const arg = argv[i];
		if (arg === "-4" || arg === "-6") {
			options.push(arg);
		} else if (arg === "-o" && argv[i + 1] === "SendEnv=GIT_PROTOCOL") {
			options.push(arg, argv[++i]);
		} else if (arg === "-p" && /^[0-9]{1,5}$/.test(argv[i + 1] ?? "") && Number(argv[i + 1]) > 0 && Number(argv[i + 1]) < 65536) {
			options.push(arg, argv[++i]);
		} else {
			const shown = arg === "-o" || arg === "-p" ? `${arg} ${argv[i + 1] ?? ""}`.trim() : arg;
			return { error: `option ${shown} is not allowed (only git's -o SendEnv=GIT_PROTOCOL, -p <port>, -4, -6)` };
		}
	}
	const host = argv[i];
	if (host === undefined) return { error: "no host given" };
	if (!HOST.test(host)) return { error: `host ${host} is not a plain host name` };
	const rest = argv.slice(i + 1);
	if (rest.length === 0) return { error: "no remote command: only git fetch and push over ssh are allowed" };
	if (rest.length > 1) return { error: "only one remote command is allowed" };
	const command = rest[0];
	const match = COMMAND.exec(command);
	if (!match) return { error: `remote command ${command.split(/\s/)[0]} is not allowed: only git-upload-pack and git-receive-pack` };
	const repo = normalizeRepo(match[2]);
	if (!repo) return { error: `repository path ${match[2]} is not owner/repo` };
	return { options, host, service: match[1] as GitService, repo, command };
}

/** The effective `hostname` from `ssh -G <host>` output, lower case. */
export function hostnameFromSshG(output: string): string | undefined {
	const match = /^hostname\s+(\S+)\s*$/im.exec(output);
	return match ? match[1].toLowerCase() : undefined;
}

/**
 * Decides one parsed call. `resolvedHostname` comes from `ssh -G`, so host aliases count by where they lead.
 * The allowlist is read only for a push: fetch keeps working when the file is missing or broken.
 */
export function checkGitSsh(call: GitSshCall, resolvedHostname: string | undefined, allowlist: () => WriteAllowlist): SshDecision {
	if (resolvedHostname !== ALLOWED_HOSTNAME) {
		return { allow: false, reason: `host ${call.host} resolves to ${resolvedHostname ?? "an unknown host"}, not github.com` };
	}
	const argv = [...call.options, call.host, call.command];
	if (call.service === "upload-pack") return { allow: true, argv };
	const list = allowlist();
	if (!list.ok) return { allow: false, reason: `push refused: ${list.reason}` };
	if (!list.repos.has(call.repo)) return { allow: false, reason: `push to ${call.repo} is not in the write allowlist (~/.config/nono/pi-git-write.json)` };
	return { allow: true, argv };
}
