import fs from "node:fs";
import path from "node:path";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolCallEvent,
	type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import {
	firstNonEmptyString,
	getToolPath,
	isShadowedProjectCopy,
	isWithinRoot,
	resolveInputPath,
	resolvePathWithRealAncestor,
	systemTempRoots,
} from "./lib/extension-helpers.ts";
import { coveredByDelegationEditPaths, delegationsDir, isSubagentContext } from "./lib/delegations.ts";
import { shouldStandDown } from "./lib/unguarded.ts";
import { policyForSession } from "./lib/agent-policy.ts";
import { isAgentStartedEnv } from "./lib/session-kind.ts";
import { protectedConfigEntryForSession } from "./lib/protected-config.ts";

const CONFIG_WRITE_GUARD_REGISTERED = Symbol.for(
	"pi.extensions.config-write-guard.registered",
);

/** Built-in file tools whose target is one path. */
const FILE_TOOLS = new Set(["write", "edit"]);

/**
 * A protected target the call would touch. `exact` marks one the shared matcher pinned
 * to a protected entry; anything else (a directory, a glob, an unchecked command scope)
 * is a scope the call rewrites across, not a single judgeable file.
 */
type Hit = { path: string; exact: boolean };

/** Targets of a guarded call, or `undefined` when the call cannot rewrite files. */
type Guarded = { hits: Hit[] } | { missingPath: true } | undefined;

const MISSING_PATH: Guarded = { missingPath: true };

/** Glob characters: an entry carrying any of them expands to many files. */
const GLOB_CHARS = /[*?[\]{}]/;

function statKind(resolved: string): "file" | "directory" | "missing" {
	try {
		return fs.statSync(resolved).isDirectory() ? "directory" : "file";
	} catch {
		return "missing";
	}
}

/**
 * Targets the shared matcher pins to a protected entry. Used by every tool that touches
 * named paths: a miss here is a pass, because the call names exactly one file each.
 */
function exactHits(targets: string[], cwd: string, agentDir: string): Hit[] {
	const sessionRoot = resolvePathWithRealAncestor(cwd);
	const tempRoots = systemTempRoots();
	return [...new Set(targets)]
		.map((target) => resolveInputPath(target, cwd))
		.filter((resolved) => protectedConfigEntryForSession(resolved, agentDir, sessionRoot, tempRoots) !== undefined)
		.map((resolved) => ({ path: resolved, exact: true }));
}

/**
 * ast_grep_replace expands globs and walks directories recursively, so a target is safe
 * only when it is an existing plain file outside protected config. A glob cannot be
 * enumerated here, a directory can hold protected entries anywhere below it, and a
 * missing entry says nothing about what the expansion would reach — all count as hits
 * (fail closed).
 */
function astGrepHits(targets: string[], cwd: string, agentDir: string): Hit[] {
	const sessionRoot = resolvePathWithRealAncestor(cwd);
	const tempRoots = systemTempRoots();
	const hits: Hit[] = [];
	for (const target of [...new Set(targets)]) {
		const resolved = resolveInputPath(target, cwd);
		if (protectedConfigEntryForSession(resolved, agentDir, sessionRoot, tempRoots) !== undefined) {
			hits.push({ path: resolved, exact: true });
		} else if (GLOB_CHARS.test(resolved) || statKind(resolved) !== "file") {
			hits.push({ path: resolved, exact: false });
		}
	}
	return hits;
}

/**
 * Whether a directory a workspace-wide operation rewrites across can reach protected
 * entries: it holds a `.pi` folder, or it contains the agent dir, whose protected
 * entries sit directly below it. Used only for the lsp_navigation operations whose
 * edits pi-lens confines to the session root, so the root itself is the one target;
 * ast_grep_replace walks whatever it is given and uses the stricter astGrepHits.
 */
function directoryReachesProtectedConfig(
	directory: string,
	agentDir: string,
): boolean {
	if (fs.existsSync(path.join(directory, ".pi"))) return true;
	return isWithinRoot(agentDir, directory);
}

/**
 * lsp_navigation's mutating operations, with `apply` already checked true by the
 * caller. A symbol `rename` rewrites every referencing file in the workspace, so the
 * session cwd joins the named file as an implicit target; `rename_file` moves `path` to
 * `newFilePath`, so both ends count; an advertised `executeCommand` can edit anything
 * and names no checkable target, so it is a hit on the workspace scope. The other
 * operations stay read-only even with `apply` set (`codeAction` only lists actions).
 * The schema aliases `path` as `file` and `filePath`; the shared path helper does not
 * read `file`, so it is added here or a call named through the alias looks missing.
 */
function lspNavigationHits(
	record: Record<string, unknown>,
	cwd: string,
	agentDir: string,
): Guarded {
	const sessionRoot = resolvePathWithRealAncestor(cwd);
	const fileTarget = getToolPath(record) ?? firstNonEmptyString(record.file);

	if (record.operation === "rename") {
		if (fileTarget === undefined) return MISSING_PATH;
		const hits = exactHits([fileTarget], cwd, agentDir);
		if (directoryReachesProtectedConfig(sessionRoot, agentDir)) {
			hits.push({ path: sessionRoot, exact: false });
		}
		return { hits };
	}
	if (record.operation === "rename_file") {
		const targets = [
			fileTarget,
			firstNonEmptyString(record.newFilePath),
		].filter((t): t is string => t !== undefined);
		return targets.length === 0
			? MISSING_PATH
			: { hits: exactHits(targets, cwd, agentDir) };
	}
	if (record.operation === "executeCommand") {
		return { hits: [{ path: sessionRoot, exact: false }] };
	}
	return undefined;
}

/**
 * Which protected targets a call could rewrite, `undefined` when the call cannot rewrite
 * files. `write`/`edit` touch one named path. An applied `ast_grep_replace` rewrites
 * every file under its `paths` entries — the session cwd when the input carries none,
 * which is the tool's own default. A mutating call that names no path at all cannot be
 * checked and is reported missing; the caller blocks (fail closed).
 */
function guardedHits(
	toolName: string,
	input: unknown,
	cwd: string,
	agentDir: string,
): Guarded {
	const record = input as Record<string, unknown>;

	if (FILE_TOOLS.has(toolName)) {
		const target = getToolPath(record);
		return target === undefined
			? MISSING_PATH
			: { hits: exactHits([target], cwd, agentDir) };
	}

	if (toolName === "ast_grep_replace") {
		if (record.apply !== true) return undefined;
		const rawPaths = Array.isArray(record.paths) ? record.paths : [];
		const targets = rawPaths.filter(
			(p): p is string => typeof p === "string" && p.trim() !== "",
		);
		return {
			hits: astGrepHits(
				targets.length > 0 ? targets : [resolvePathWithRealAncestor(cwd)],
				cwd,
				agentDir,
			),
		};
	}

	if (toolName === "lsp_navigation") {
		if (record.apply !== true) return undefined;
		return lspNavigationHits(record, cwd, agentDir);
	}

	return undefined;
}

/**
 * Whether the session allow covers this hit: only a hit pinned to an entry, under the
 * session cwd's own `.pi`, and clear of the agent dir in both directions. Otherwise a
 * session started at $HOME, in ~/Projects, or inside ~/.pi/agent would carry a blanket
 * pass over live global config or other repos. A scope hit (directory, glob, unchecked
 * command) is never covered: it needs a fresh decision on every call.
 */
function coveredBySessionAllow(
	hit: Hit,
	projectConfigRoot: string,
	agentDir: string,
): boolean {
	return (
		hit.exact &&
		isWithinRoot(hit.path, projectConfigRoot) &&
		!isWithinRoot(hit.path, agentDir) &&
		!isWithinRoot(agentDir, hit.path)
	);
}

/**
 * The human decision for a call with hits: ask, and honour the answer. An explicit "No"
 * (or any unexpected value) blocks as declined; no answer blocks as NEEDS_HUMAN; a
 * session-level answer arms the caller's allow, which later calls consult first.
 */
async function dialogResult(
	toolName: string,
	ctx: ExtensionContext,
	hits: Hit[],
	allowSession: () => void,
): Promise<ToolCallEventResult | undefined> {
	const choice = await ctx.ui.select(
		`Allow ${toolName} on protected config?\n\n${hits
			.map((hit) => hit.path)
			.join("\n")}`,
		["Allow once", "Allow config edits for this session", "No"],
		// The dialog waits until answered; a dismissal, or a session with a dialog
		// surface but no human behind it (an in-process subagent), resolves undefined.
		// That is not a refusal, so it is reported as NEEDS_HUMAN, never as "declined".
	);
	if (choice === undefined) {
		return {
			block: true,
			reason: `config-write-guard: no answer to the protected-config dialog for ${toolName} on ${hits[0].path} (dismissed, or no human to ask); NEEDS_HUMAN`,
		};
	}
	if (
		choice === "Allow once" ||
		choice === "Allow config edits for this session"
	) {
		if (choice === "Allow config edits for this session") allowSession();
		return undefined;
	}
	return {
		block: true,
		reason: `config-write-guard: the human declined ${toolName} on ${hits[0].path}`,
	};
}

export default function configWriteGuard(pi: ExtensionAPI): void {
	if (isShadowedProjectCopy(import.meta.url)) return;
	const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
	if (guardPi[CONFIG_WRITE_GUARD_REGISTERED]) return;
	guardPi[CONFIG_WRITE_GUARD_REGISTERED] = true;

	// The session allow lives in memory only, keyed on the session's own manager: an
	// in-process subagent shares this module but not the sessionManager, so it can never
	// inherit another session's allow, and every new session starts unallowed. Keying on
	// the module would leak the flag across sessions; keying on nothing but a boolean
	// would leak it across the whole process.
	const sessionAllowed = new WeakMap<object, true>();

	const sessionKey = (ctx: ExtensionContext): object | undefined => {
		const session = ctx.sessionManager;
		return typeof session === "object" && session !== null ? session : undefined;
	};

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		const session = sessionKey(ctx);
		if (session !== undefined) sessionAllowed.delete(session);
	});

	pi.on(
		"tool_call",
		async (
			event: ToolCallEvent,
			ctx: ExtensionContext,
		): Promise<ToolCallEventResult | undefined> => {
			if (shouldStandDown(ctx)) return undefined;
			try {
				// Same resolution the file tools use (symlinks of existing ancestors, ~,
				// file://), so a link into protected config is judged as the file it names.
				// The agent dir is resolved the same way: both sides of the comparison must
				// be real paths or a symlinked agent dir would slip past its own rule.
				const agentDir = resolvePathWithRealAncestor(getAgentDir());
				const guarded = guardedHits(
					event.toolName,
					event.input,
					ctx.cwd,
					agentDir,
				);
				if (guarded === undefined) return undefined;
				if ("missingPath" in guarded) {
					return {
						block: true,
						reason: `config-write-guard: ${event.toolName} carries no target path, so it cannot be checked against the protected config list; blocked to stay safe`,
					};
				}
				const hits = guarded.hits;
				if (hits.length === 0) return undefined;

				// A human-authored delegation or agent-policy project pre-approves exact
				// hits under its edit paths; a subagent or agent-started caller is covered
				// only when the entry says so. Fail closed: a missing, corrupt, expired,
				// unsafe or agent-dir-reaching file covers nothing, a policy that fails to
				// load contributes nothing, and scope hits are never covered.
				if (
					coveredByDelegationEditPaths(hits, {
						dir: delegationsDir(),
						agentDir,
						realCwd: resolvePathWithRealAncestor(ctx.cwd),
						subagent: isSubagentContext(ctx) || isAgentStartedEnv(process.env),
						// The policy judges "reaches the agent dir" against the same
						// resolved agent dir the delegation check uses, so the two cannot
						// disagree about which folder that is.
						extraEntries: () => policyForSession({ cwd: ctx.cwd, agentDir }).entries,
					})
				) {
					return undefined;
				}

				// No human to ask: block before any allow is even consulted, so a session
				// without UI can never ride on a grant made elsewhere. An agent-started
				// session is treated like no UI: it never reaches a dialog, so no keypress
				// can answer one.
				if (!ctx.hasUI || isAgentStartedEnv(process.env)) {
					return {
						block: true,
						reason: `config-write-guard: ${hits[0].path} is protected config (sandbox, guards, extensions, tool and model routing); NEEDS_HUMAN`,
					};
				}

				const session = sessionKey(ctx);
				const projectConfigRoot = path.join(
					resolvePathWithRealAncestor(ctx.cwd),
					".pi",
				);
				if (
					session !== undefined &&
					sessionAllowed.has(session) &&
					hits.every((hit) =>
						coveredBySessionAllow(hit, projectConfigRoot, agentDir),
					)
				) {
					return undefined;
				}

				// `await` inside the try: a dialog crash must land in the catch below, not
				// escape as an unhandled rejection (fail closed).
				return await dialogResult(event.toolName, ctx, hits, () => {
					if (session !== undefined) sessionAllowed.set(session, true);
				});
			} catch (error) {
				// Fail closed: a guard crash must not become a silent pass.
				return {
					block: true,
					reason: `config-write-guard: internal error (${error instanceof Error ? error.message : String(error)}); blocked to stay safe`,
				};
			}
		},
	);
}
