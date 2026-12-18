import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePathWithRealAncestor } from "./extension-helpers.ts";
import * as delegationsNamespace from "./delegations.ts";

// Self-import on purpose: the writable-roots check below must resolve through
// the module namespace so a vi.spyOn on delegations.agentWritableRoots reaches
// it, the same pattern the delegation loader itself uses.

// One approval the first agent gave an agent it started: one run of one exact
// command in one folder by one worker, before an expiry. One file per approval
// in a protected folder; taking it removes the file, so it cannot be used twice.
// Fail closed everywhere: an unreadable store, a malformed file or a failed
// removal all mean "no approval".

export interface OutsideApproval {
	id: string;
	command: string; // exact, trimmed
	cwd: string; // real path; the run's folder must equal it
	worker: string; // "surface:<n>" for a cmux worker, "pid:<n>" for the subagents of the approver's process
	expires: number; // now + APPROVAL_TTL_MS
	approver: string; // session id of the approving human session
	reason: string;
}

/** How long a grant stays takeable. */
export const APPROVAL_TTL_MS = 15 * 60 * 1000;

/** The store holds at most this many live approvals; a grant past the cap is refused. */
export const MAX_STORED_APPROVALS = 50;

/** Every loop over store files stops here: the cap plus slack for files mid-sweep. */
const MAX_SCAN_FILES = MAX_STORED_APPROVALS * 2;

const WORKER_PATTERN = /^(surface|pid):(\d+)$/;

/** Reads env PI_OUTSIDE_APPROVALS_DIR per call, like delegationsDir(); the fallback sits under the agent dir. */
export function approvalsDir(): string {
	return (
		process.env.PI_OUTSIDE_APPROVALS_DIR?.trim() ||
		path.join(process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent"), "outside-approvals")
	);
}

/** A worker value is a surface:N ref or a pid:N; anything else is not a worker. The parse carries the kind and the id, so no caller re-splits the string. */
export function parseWorker(value: string): { kind: "surface" | "pid"; id: number } | undefined {
	const match = WORKER_PATTERN.exec(value);
	if (match === null) return undefined;
	return { kind: match[1] as "surface" | "pid", id: Number(match[2]) };
}

interface GrantInput {
	command: string;
	cwd: string;
	worker: string;
	approver: string;
	reason: string;
	now: number;
}

interface TakeRequest {
	command: string;
	realCwd: string;
	// The session's own folder — the one the agent can write. The owned-file
	// gauntlet judges it, not the command's folder the caller picked.
	sessionCwd: string;
	worker: string;
	now: number;
}

function listApprovalFiles(dir: string): string[] {
	try {
		return fs
			.readdirSync(dir)
			.filter((name) => name.endsWith(".json"))
			.sort((a, b) => a.localeCompare(b))
			.slice(0, MAX_SCAN_FILES);
	} catch {
		return [];
	}
}

// The owned-file gauntlet's inputs never change during a scan: the dir stat,
// the writable roots and the resolved session cwd are computed once per call
// and passed to every file read. The roots stay on the delegations namespace
// so a test spy on agentWritableRoots reaches them.
function scanContext(request: TakeRequest, dir: string): { dirStat: fs.Stats; roots: readonly string[]; realSessionCwd: string } | undefined {
	let dirStat: fs.Stats;
	try {
		dirStat = fs.lstatSync(dir);
	} catch {
		return undefined;
	}
	return {
		dirStat,
		roots: delegationsNamespace.agentWritableRoots(),
		realSessionCwd: resolvePathWithRealAncestor(request.sessionCwd),
	};
}

function readApprovalFile(
	file: string,
	ctx: { dirStat: fs.Stats; roots: readonly string[]; realSessionCwd: string },
): OutsideApproval | undefined {
	// The same owned-file gauntlet the delegation loader applies: the folder
	// plain and non-group-writable, the file a regular file owned by this uid
	// with no group or other write, outside every root the session can write
	// and outside the session cwd.
	const checked = delegationsNamespace.readHumanOwnedFile(file, {
		dirStat: ctx.dirStat,
		roots: ctx.roots,
		realCwd: ctx.realSessionCwd,
	});
	if (!checked.ok) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	if (
		typeof record.id !== "string" ||
		typeof record.command !== "string" ||
		typeof record.cwd !== "string" ||
		typeof record.worker !== "string" ||
		typeof record.expires !== "number" ||
		typeof record.approver !== "string" ||
		typeof record.reason !== "string"
	) {
		return undefined;
	}
	if (!WORKER_PATTERN.test(record.worker)) return undefined;
	return {
		id: record.id,
		command: record.command,
		cwd: record.cwd,
		worker: record.worker,
		expires: record.expires,
		approver: record.approver,
		reason: record.reason,
	};
}

/** Removes expired files first, so a full store frees its dead grants before a new one. */
function sweepExpired(dir: string, now: number): void {
	for (const name of listApprovalFiles(dir)) {
		const file = path.join(dir, name);
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		const expires = (parsed as { expires?: unknown })?.expires;
		if (typeof expires === "number" && expires <= now) {
			try {
				fs.unlinkSync(file);
			} catch {
				// A file that vanished on its own is already gone; nothing to sweep.
			}
		}
	}
}

/**
 * Grants one approval: the folder is created 0700, the file written 0600 via a
 * temp file and a rename, so a reader never sees a half-written grant. The
 * store at the cap refuses the grant after the sweep freed the expired ones.
 */
export function grantApproval(input: GrantInput, dir: string = approvalsDir()): OutsideApproval | { refused: string } {
	const command = input.command.trim();
	if (!command) return { refused: "the command must not be empty" };
	if (!parseWorker(input.worker)) return { refused: `the worker ${input.worker} is not a surface:N or pid:N ref` };
	const cwd = resolvePathWithRealAncestor(input.cwd);
	try {
		if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
			return { refused: `the folder ${cwd} is not an existing directory` };
		}
	} catch {
		return { refused: `the folder ${cwd} cannot be read` };
	}
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch (error) {
		return { refused: `the approvals folder ${dir} cannot be created (${error instanceof Error ? error.message : String(error)})` };
	}
	sweepExpired(dir, input.now);
	if (listApprovalFiles(dir).length >= MAX_STORED_APPROVALS) {
		return { refused: `the approvals store ${dir} already holds ${MAX_STORED_APPROVALS} approvals` };
	}
	const approval: OutsideApproval = {
		id: crypto.randomUUID(),
		command,
		cwd,
		worker: input.worker,
		expires: input.now + APPROVAL_TTL_MS,
		approver: input.approver,
		reason: input.reason,
	};
	const file = path.join(dir, `${approval.id}.json`);
	const temp = path.join(dir, `${approval.id}.tmp`);
	try {
		fs.writeFileSync(temp, `${JSON.stringify(approval)}\n`, { mode: 0o600 });
		fs.chmodSync(temp, 0o600);
		fs.renameSync(temp, file);
	} catch (error) {
		try {
			fs.unlinkSync(temp);
		} catch {
			// The temp file may never have been written; nothing to clean.
		}
		return { refused: `the approval could not be written (${error instanceof Error ? error.message : String(error)})` };
	}
	return approval;
}

function matches(request: TakeRequest, approval: OutsideApproval): boolean {
	return (
		approval.command === request.command.trim() &&
		approval.cwd === request.realCwd &&
		approval.worker === request.worker &&
		approval.expires > request.now
	);
}

/** The first live approval that matches command, folder and worker, without taking it. */
export function peekApproval(request: TakeRequest, dir: string = approvalsDir()): OutsideApproval | undefined {
	const ctx = scanContext(request, dir);
	if (ctx === undefined) return undefined;
	for (const name of listApprovalFiles(dir)) {
		const approval = readApprovalFile(path.join(dir, name), ctx);
		if (approval && matches(request, approval)) return approval;
	}
	return undefined;
}

/**
 * Takes the first live approval that matches command, folder and worker. The
 * file is removed before the caller runs anything, so an approval runs once
 * even when two sessions race: a removal that fails means someone else took it
 * first, and the search goes on. An unreadable store means no approval.
 */
export function takeApproval(request: TakeRequest, dir: string = approvalsDir()): OutsideApproval | undefined {
	const ctx = scanContext(request, dir);
	if (ctx === undefined) return undefined;
	for (const name of listApprovalFiles(dir)) {
		const file = path.join(dir, name);
		const approval = readApprovalFile(file, ctx);
		if (!approval || !matches(request, approval)) continue;
		try {
			fs.unlinkSync(file);
		} catch {
			// The file is gone: another session took this approval first.
			continue;
		}
		return approval;
	}
	return undefined;
}