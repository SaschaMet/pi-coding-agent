// The human-owned list of repos that agents may write to: GitHub repos (push, PR and issue writes) and,
// under sshHosts, repos on other SSH git hosts (push only).
// ssh-guard and gh-guard read it on every call, inside their own command sandboxes; the session's bash
// and Pi's file tools cannot read or change it. A missing or broken file means: no writes anywhere.
import fs from "node:fs";
import path from "node:path";

export const ALLOWLIST_RELATIVE = ".config/nono/pi-git-write.json";
const SHOWN = `~/${ALLOWLIST_RELATIVE}`;
const SEGMENT = /^[a-z0-9_.-]+$/;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
// GitHub's ssh hostnames: GitHub runs through "write" only, so one repo never has two rules.
const GITHUB_HOSTS = new Set(["github.com", "ssh.github.com"]);

/**
 * `repos`: GitHub repos. `ghConfig`: GitHub owner (lower case) -> absolute gh config folder; gh-guard sets
 * GH_CONFIG_DIR from it. `sshHosts`: other SSH git hostname (lower case) -> repos agents may push to there.
 */
export type WriteAllowlist =
	| { ok: true; repos: ReadonlySet<string>; ghConfig: ReadonlyMap<string, string>; sshHosts: ReadonlyMap<string, ReadonlySet<string>> }
	| { ok: false; reason: string };

/** `owner/repo` in lower case, or undefined for anything else (globs, extra parts, `.`/`..`). */
export function normalizeRepo(raw: string): string | undefined {
	const parts = raw.trim().toLowerCase().replace(/^\//, "").replace(/\/$/, "").replace(/\.git$/, "").split("/");
	if (parts.length !== 2) return undefined;
	for (const part of parts) if (!SEGMENT.test(part) || part === "." || part === "..") return undefined;
	return parts.join("/");
}

/** Parses the file text; `undefined` means the file does not exist. */
export function parseAllowlist(text: string | undefined): WriteAllowlist {
	if (text === undefined) return { ok: false, reason: `${SHOWN} is missing` };
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { ok: false, reason: `${SHOWN} is not valid JSON` };
	}
	const record = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as { write?: unknown; ghConfig?: unknown; sshHosts?: unknown }) : undefined;
	const write = record?.write;
	if (!Array.isArray(write) || !write.every((e) => typeof e === "string")) {
		return { ok: false, reason: `${SHOWN} must be {"write": ["owner/repo", ...]}` };
	}
	const repos = new Set<string>();
	for (const entry of write as string[]) {
		const repo = normalizeRepo(entry);
		if (!repo) return { ok: false, reason: `${SHOWN} has an invalid entry: ${entry}` };
		repos.add(repo);
	}
	const ghConfig = parseGhConfig(record?.ghConfig);
	if (typeof ghConfig === "string") return { ok: false, reason: ghConfig };
	const sshHosts = parseSshHosts(record?.sshHosts);
	if (typeof sshHosts === "string") return { ok: false, reason: sshHosts };
	return { ok: true, repos, ghConfig, sshHosts };
}

// A broken map refuses the whole file: a wrong account for an owner is a mistake, not a choice.
function parseGhConfig(raw: unknown): Map<string, string> | string {
	const map = new Map<string, string>();
	if (raw === undefined) return map;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return `${SHOWN} ghConfig must be {"owner": "/absolute/gh/config/folder"}`;
	for (const [owner, folder] of Object.entries(raw)) {
		const key = owner.trim().toLowerCase();
		if (!SEGMENT.test(key) || key === "." || key === "..") return `${SHOWN} ghConfig has an invalid owner: ${owner}`;
		// Only a folder named .gh: Pi's file tools refuse every .gh path, so its token stays out of their reach too.
		if (typeof folder !== "string" || !path.isAbsolute(folder) || path.basename(folder) !== ".gh" || folder.endsWith("/")) {
			return `${SHOWN} ghConfig.${owner} must be an absolute path to a folder named .gh`;
		}
		map.set(key, folder);
	}
	return map;
}

// Like ghConfig, a broken host map refuses the whole file: a typo must not pass silently.
function parseSshHosts(raw: unknown): Map<string, ReadonlySet<string>> | string {
	const map = new Map<string, ReadonlySet<string>>();
	if (raw === undefined) return map;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return `${SHOWN} sshHosts must be {"hostname": ["owner/repo", ...]}`;
	for (const [host, list] of Object.entries(raw)) {
		const key = host.trim().toLowerCase();
		if (!HOSTNAME.test(key)) return `${SHOWN} sshHosts has an invalid hostname: ${host}`;
		if (GITHUB_HOSTS.has(key)) return `${SHOWN} sshHosts must not list ${key} (GitHub uses "write")`;
		if (map.has(key)) return `${SHOWN} sshHosts lists ${key} twice`;
		if (!Array.isArray(list) || !list.every((e) => typeof e === "string")) return `${SHOWN} sshHosts.${host} must be a list of "owner/repo"`;
		const repos = new Set<string>();
		for (const entry of list as string[]) {
			const repo = normalizeRepo(entry);
			if (!repo) return `${SHOWN} sshHosts.${host} has an invalid entry: ${entry}`;
			repos.add(repo);
		}
		map.set(key, repos);
	}
	return map;
}

export function readAllowlist(home: string, read: (file: string) => string = (f) => fs.readFileSync(f, "utf8")): WriteAllowlist {
	let text: string | undefined;
	try {
		text = read(path.join(home, ALLOWLIST_RELATIVE));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, reason: `${SHOWN} is not readable` };
	}
	return parseAllowlist(text);
}
