// The human-owned list of GitHub repos that agents may write to (push, PR and issue writes).
// ssh-guard and gh-guard read it on every call, inside their own command sandboxes; the session's bash
// and Pi's file tools cannot read or change it. A missing or broken file means: no writes anywhere.
import fs from "node:fs";
import path from "node:path";

export const ALLOWLIST_RELATIVE = ".config/nono/pi-git-write.json";
const SHOWN = `~/${ALLOWLIST_RELATIVE}`;
const SEGMENT = /^[a-z0-9_.-]+$/;

/** `ghConfig`: GitHub owner (lower case) -> absolute gh config folder; gh-guard sets GH_CONFIG_DIR from it. */
export type WriteAllowlist = { ok: true; repos: ReadonlySet<string>; ghConfig: ReadonlyMap<string, string> } | { ok: false; reason: string };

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
	const record = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as { write?: unknown; ghConfig?: unknown }) : undefined;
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
	return { ok: true, repos, ghConfig };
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

export function readAllowlist(home: string, read: (file: string) => string = (f) => fs.readFileSync(f, "utf8")): WriteAllowlist {
	let text: string | undefined;
	try {
		text = read(path.join(home, ALLOWLIST_RELATIVE));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, reason: `${SHOWN} is not readable` };
	}
	return parseAllowlist(text);
}
