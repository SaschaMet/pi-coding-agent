// What ssh-guard lets through: only the calls git makes for fetch and push, to GitHub or to a host the
// human listed under sshHosts. The SSH agent can sign for every server the owner's keys open, so anything
// else (a shell, port forwarding, extra options, unlisted hosts) is refused. Pushes additionally need the
// repo in the write allowlist for that host. Pure functions only.
import { normalizeRepo, type WriteAllowlist } from "./git-write-allowlist.ts";

export type GitService = "upload-pack" | "receive-pack";

export interface GitSshCall {
	/** Options git added, in order; only -o SendEnv=GIT_PROTOCOL, -p <port>, -4 and -6. */
	options: string[];
	host: string;
	service: GitService;
	/** Normalized owner/repo. */
	repo: string;
	/** The repository path exactly as git sent it, inside the quotes. */
	path: string;
	/** The remote command exactly as git sent it. */
	command: string;
}

export type SshDecision = { allow: true; argv: string[] } | { allow: false; reason: string };

const HOST = /^[A-Za-z0-9_.-]+(@[A-Za-z0-9_.-]+)?$/;
// git quotes the path with single quotes and escapes none inside a plain owner/repo.
const COMMAND = /^git-(upload-pack|receive-pack) '([^']*)'$/;
const GITHUB_HOSTNAME = "github.com";
// A forge serves every repo through this one account; any other login is some other account on that machine.
const FORGE_USER = "git";

/** What `ssh -G` says ssh would use for the login; undefined when the line is missing. */
export type ResolvedLogin = { user?: string; port?: string };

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
		} else if (arg === "-p" && options.includes("-p")) {
			// With two ports the check and ssh could each pick a different one.
			return { error: "option -p is given twice" };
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
	return { options, host, service: match[1] as GitService, repo, path: match[2], command };
}

function sshGField(output: string, key: string): string | undefined {
	const match = new RegExp(`^${key}\\s+(\\S+)\\s*$`, "im").exec(output);
	return match ? match[1] : undefined;
}

/** The effective `user` from `ssh -G <host>` output, case kept: unix user names are case-sensitive. */
export function userFromSshG(output: string): string | undefined {
	return sshGField(output, "user");
}

/** The effective `port` from `ssh -G <host>` output. */
export function portFromSshG(output: string): string | undefined {
	return sshGField(output, "port");
}

/** The effective `hostname` from `ssh -G <host>` output, lower case. */
export function hostnameFromSshG(output: string): string | undefined {
	const match = /^hostname\s+(\S+)\s*$/im.exec(output);
	return match ? match[1].toLowerCase() : undefined;
}

/**
 * Decides one parsed call. `resolvedHostname` comes from `ssh -G`, so host aliases count by where they lead.
 * On github.com the allowlist is read only for a push: fetch keeps working when the file is missing or broken.
 * `login` is used for sshHosts only; GitHub has one account model and needs no such check.
 */
export function checkGitSsh(
	call: GitSshCall,
	resolvedHostname: string | undefined,
	allowlist: () => WriteAllowlist,
	login: ResolvedLogin = {},
): SshDecision {
	const argv = [...call.options, call.host, call.command];
	if (resolvedHostname !== GITHUB_HOSTNAME) return checkListedHost(call, resolvedHostname, argv, allowlist, login);
	if (call.service === "upload-pack") return { allow: true, argv };
	const list = allowlist();
	if (!list.ok) return { allow: false, reason: `push refused: ${list.reason}` };
	if (!list.repos.has(call.repo)) return { allow: false, reason: `push to ${call.repo} is not in the write allowlist (~/.config/nono/pi-git-write.json)` };
	return { allow: true, argv };
}

// Any other host needs the human's sshHosts entry, so a missing or broken file refuses its fetch too.
function checkListedHost(
	call: GitSshCall,
	hostname: string | undefined,
	argv: string[],
	allowlist: () => WriteAllowlist,
	login: ResolvedLogin,
): SshDecision {
	const where = `host ${call.host} resolves to ${hostname ?? "an unknown host"}`;
	if (hostname === undefined) return { allow: false, reason: `${where}, not github.com or a host in sshHosts` };
	const list = allowlist();
	if (!list.ok) return { allow: false, reason: `${where}, not github.com; sshHosts unusable: ${list.reason}` };
	const repos = list.sshHosts.get(hostname);
	if (!repos) return { allow: false, reason: `${where}, not github.com or a host in sshHosts` };
	// The listing trusts the forge, not the machine: the owner's key may also open a shell account there.
	if (login.user !== FORGE_USER) {
		return { allow: false, reason: `${where} as user ${login.user || "unknown"}; only the user ${FORGE_USER} is allowed on a host in sshHosts` };
	}
	// Another port on the same name is another server. ssh resolved the name without git's -p, so they must agree.
	const portAt = call.options.indexOf("-p");
	if (portAt !== -1 && call.options[portAt + 1] !== login.port) {
		return {
			allow: false,
			reason: `port ${call.options[portAt + 1]} is not the port the ssh config gives for ${call.host} (${login.port ?? "unknown"}); set Port in ~/.ssh/config`,
		};
	}
	// The server gets the raw path, so it must be the spelling that was checked: a case or slash variant
	// can be a different repository there.
	const spellings = [call.repo, `${call.repo}.git`, `/${call.repo}`, `/${call.repo}.git`];
	if (!spellings.includes(call.path)) {
		return { allow: false, reason: `repository path ${call.path} must be written as owner/repo in lower case on a host in sshHosts` };
	}
	if (call.service === "upload-pack" || repos.has(call.repo)) return { allow: true, argv };
	return { allow: false, reason: `push to ${hostname}/${call.repo} is not in sshHosts (~/.config/nono/pi-git-write.json)` };
}
