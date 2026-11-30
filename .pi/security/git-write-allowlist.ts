// The human-owned list of GitHub repos that agents may write to (push, PR and issue writes).
// ssh-guard and gh-guard read it on every call, inside their own command sandboxes; the session's bash
// and Pi's file tools cannot read or change it. A missing or broken file means: no writes anywhere.
import fs from "node:fs";
import path from "node:path";

export const ALLOWLIST_RELATIVE = ".config/nono/pi-git-write.json";
const SHOWN = `~/${ALLOWLIST_RELATIVE}`;
const SEGMENT = /^[a-z0-9_.-]+$/;

export type WriteAllowlist = { ok: true; repos: ReadonlySet<string> } | { ok: false; reason: string };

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
	const write = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as { write?: unknown }).write : undefined;
	if (!Array.isArray(write) || !write.every((e) => typeof e === "string")) {
		return { ok: false, reason: `${SHOWN} must be {"write": ["owner/repo", ...]}` };
	}
	const repos = new Set<string>();
	for (const entry of write as string[]) {
		const repo = normalizeRepo(entry);
		if (!repo) return { ok: false, reason: `${SHOWN} has an invalid entry: ${entry}` };
		repos.add(repo);
	}
	return { ok: true, repos };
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
