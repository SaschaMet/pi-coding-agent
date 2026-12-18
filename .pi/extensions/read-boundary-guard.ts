import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ToolCallEvent,
	ToolCallEventResult,
	ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import {
	bashReadRoots,
	bashWriteRoots,
	firstNonEmptyString,
	isOutsideWorkingDirectory,
	isShadowedProjectCopy,
	isWithinClaudeToolResults,
	isWithinMainCheckout,
	isWithinRoot,
	isWithinTempDir,
	NO_ANSWER,
	readLastCustomEntry,
	resolveInputPath,
	resolvePathWithRealAncestor,
	toRepoRelative,
} from "./lib/extension-helpers.ts";
// factoryOwnerDeny lives in the leaf module lib/factory-owner.ts (node builtins only): importing
// lib/sandbox-bash.ts here would pull its heavy load graph (policy.ts, skill-audit-gate.ts,
// skill-import.ts), and a throwing import there would skip this guard entirely — the read
// boundary would fail open. The leaf keeps the load graph small; lib/sandbox-bash.ts re-exports
// the same function for the profile callers.
import { factoryOwnerDeny } from "./lib/factory-owner.ts";
import { shouldStandDown } from "./lib/unguarded.ts";
// Case-insensitive containment for darwin, where APFS ignores case: `~/.Local/...` is the same
// folder as `~/.local/...` and must not slip through the owner deny.
import { within } from "./lib/protected-config.ts";
// The scope part reads specs with node:fs and parses them through this pure lib, so both are
// static imports now: a throwing import there would take down the whole boundary guard (read +
// scope), which is why the parser stays pure and tested.
import {
	matchesAny,
	parseScopeSection,
	SCOPE_STATE_TYPE,
	type ScopeLists,
	type ScopeParseResult,
} from "./lib/spec-scope.ts";
import type * as GuardCore from "../security/guard-core.ts";
import type * as PolicyModule from "../security/policy.ts";

type Refusal = (toolName: string, input: Record<string, unknown>, cwd: string) => string | undefined;

// security-guard refuses credential paths on its own; asking about them here only offers a "Yes" that
// cannot work. If the policy cannot load, the prompt stays (security-guard then blocks every call).
async function loadSecurityRefusal(): Promise<Refusal> {
	try {
		const [core, policyModule] = await Promise.all([
			import(new URL("../security/guard-core.ts", import.meta.url).href) as Promise<typeof GuardCore>,
			import(new URL("../security/policy.ts", import.meta.url).href) as Promise<typeof PolicyModule>,
		]);
		return (tool, input, cwd) => {
			const result = core.evaluateToolCall({ tool, input, cwd, home: os.homedir() }, policyModule.policy);
			return result.decision === "deny" ? result.reason : undefined;
		};
	} catch {
		return () => undefined;
	}
}

// The human proof is a leaf module (unguarded and subagent-tag only), so a static import is safe here.
import { isAgentStartedEnv, isHumanSession, sessionFacts } from "./lib/session-kind.ts";

// The file tools cannot see nono's deny groups. Every secret store those groups and the credential
// lists name lives in a hidden home folder or under ~/Library, so a human read pass covers only
// the other home folders. grep stays out: it reads file contents, and a root like ~/Documents
// would print credential files the bash sandbox denies. The home folder itself passes for ls and
// find, which return names only.
const HUMAN_PASS_TOOLS = new Set(["read", "ls", "find"]);
function passesHumanRead(toolName: string, target: string): boolean {
	if (!HUMAN_PASS_TOOLS.has(toolName)) return false;
	const home = resolvePathWithRealAncestor(os.homedir());
	if (!isWithinRoot(target, home)) return false;
	const first = path.relative(home, target).split(path.sep)[0] ?? "";
	if (first === "") return toolName !== "read";
	if (first.startsWith(".")) return false;
	// APFS ignores case: ~/library is ~/Library.
	const name = process.platform === "darwin" ? first.toLowerCase() : first;
	return name !== "library";
}

const READ_BOUNDARY_GUARD_REGISTERED = Symbol.for("pi.extensions.read-boundary-guard.registered");
const GUARDED_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
// Tools that take one search root and recurse from it: rooted at an ancestor of the owner
// folder they still reach its contents, so they must refuse ancestors too. `ls` lists one level
// only and never reads the owner folder's contents, so it stays inside-rule only; the owner
// folder itself is still blocked for `ls` by the inside check below.
const RECURSIVE_TOOLS = new Set(["grep", "find"]);
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const MUTATING_TOOLS = new Set(["write", "edit"]);
const ALLOW_ONCE = "Yes, once";
const ALLOW_FILE = "Yes, this file for the session";
const DENY = "No";

/** Planning artifacts (spec or plan files) that arm the guard when written. */
const PLANNING_PATH_PATTERN =
	/(^|\/)docs\/(specs\/(?:[^/]+\/)?spec-|plans\/(?:[^/]+\/)?plan-)[^/]+\.md$/;

/** Planning artifacts the agent must always be able to maintain while armed. */
const ALWAYS_WRITABLE_PREFIXES = ["docs/specs/", "docs/research/", "docs/plans/"];

type Access = "read" | "write";

function getToolPathInput(
	toolName: string,
	input: Record<string, unknown>,
): string | undefined {
	if (toolName === "read" || toolName === "write" || toolName === "edit") {
		return firstNonEmptyString(input.path, input.file_path, input.filePath);
	}

	if (toolName === "grep" || toolName === "find" || toolName === "ls") {
		const explicit = firstNonEmptyString(
			input.path,
			input.file_path,
			input.filePath,
		);
		return explicit ?? ".";
	}

	return undefined;
}

/**
 * One containment decision for both reach checks. A root that is itself a symlink grants
 * nothing: nono follows a granted folder that was swapped for a link into the link's
 * target, and this side must not. A root that cannot be stat'd (it does not exist yet)
 * keeps the plain containment below, so a grant for a not-yet-created path still works,
 * exactly as before.
 */
function withinGrantRoots(resolvedTarget: string, roots: readonly string[]): boolean {
	return roots.some((root) => {
		try {
			if (fs.lstatSync(root).isSymbolicLink()) return false;
		} catch {
			// No stat, no symlink: the containment below decides.
		}
		return isWithinRoot(resolvedTarget, resolvePathWithRealAncestor(root));
	});
}

function isWithinBashReadReach(resolvedTarget: string, cwd: string): boolean {
	return withinGrantRoots(resolvedTarget, bashReadRoots({ cwd, home: os.homedir(), tmpdir: os.tmpdir() }));
}

function isWithinBashWriteReach(resolvedTarget: string, cwd: string): boolean {
	// The human-owned stores are never writable through a grant, not even one that
	// covers ~/.config: no agent may change where its own permissions come from. The
	// two ~/.config stores mirror the list in run-outside-sandbox.ts:146-148 (copied,
	// not imported — pulling the tool module in would load its graph); the third entry
	// there, ~/.pi/agent/skill-audit, needs no line here: globalPiReadOnlyRoot already
	// refuses every mutating tool under ~/.pi before this check.
	const humanOwnedStores = [
		path.join(os.homedir(), ".config", "pi"),
		path.join(os.homedir(), ".config", "nono"),
	].map(resolvePathWithRealAncestor);
	if (humanOwnedStores.some((store) => isWithinRoot(resolvedTarget, store))) return false;
	return withinGrantRoots(resolvedTarget, bashWriteRoots({ cwd, home: os.homedir(), tmpdir: os.tmpdir() }));
}

function resolveGlobalPiReadOnlyRoot(): string {
	const configuredGlobalAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (configuredGlobalAgentDir) {
		return resolvePathWithRealAncestor(configuredGlobalAgentDir);
	}
	return resolvePathWithRealAncestor(path.join(os.homedir(), ".pi"));
}

type Scope = {
	specPath: string;
	modify: string[];
	forbid: string[];
	/** Bullets the parser dropped as not path-like; reported so a drop stays visible. */
	ignored?: string[];
};

type ScopeChange = "widens" | "narrows";

/** Scope edits the user approved, waiting for their write to land. */
type PendingScope = ScopeLists & { change: ScopeChange };

type GuardState = { scope: Scope | null; pending: Map<string, PendingScope> };

const states = new WeakMap<object, GuardState>();

function getState(pi: ExtensionAPI): GuardState {
	let state = states.get(pi as object);
	if (!state) {
		state = { scope: null, pending: new Map() };
		states.set(pi as object, state);
	}
	return state;
}

type ParseResult = { scope: Scope } | { error: string };

function parseSpecScope(specRelativePath: string, cwd: string): ParseResult {
	const absolute = path.isAbsolute(specRelativePath)
		? specRelativePath
		: path.join(cwd, specRelativePath);

	let specText: string;
	try {
		specText = fs.readFileSync(absolute, "utf8");
	} catch {
		return { error: `could not read spec '${specRelativePath}'` };
	}

	const parsed: ScopeParseResult = parseScopeSection(specText);
	if ("error" in parsed)
		return { error: `${parsed.error} in '${specRelativePath}'` };

	return {
		scope: {
			specPath: toRepoRelative(specRelativePath, cwd),
			modify: parsed.lists.modify,
			forbid: parsed.lists.forbid,
			...(parsed.ignored ? { ignored: parsed.ignored } : {}),
		},
	};
}

function pendingKey(event: unknown, relativePath: string): string {
	const id = (event as { toolCallId?: unknown }).toolCallId;
	return `${typeof id === "string" ? id : ""}|${relativePath}`;
}

const toLF = (text: string) => text.replace(/\r\n/g, "\n");

function toEdits(input: Record<string, unknown>): { oldText: string; newText: string }[] {
	const raw = Array.isArray(input.edits)
		? input.edits
		: input.edits && typeof input.edits === "object"
			? [input.edits]
			: [];
	const edits = [...raw, { oldText: input.oldText, newText: input.newText }];
	return edits.filter(
		(e): e is { oldText: string; newText: string } =>
			typeof e?.oldText === "string" && typeof e?.newText === "string",
	);
}

/**
 * The text a write or edit would leave on disk; `null` when the input carries nothing the
 * tool could apply. Edits match exactly, never fuzzily: a prediction that could differ
 * from what the tool writes is reported as an error, so the caller fails closed.
 */
function predictContent(
	toolName: string,
	input: Record<string, unknown>,
	absolutePath: string,
): { content: string } | { error: string } | null {
	if (toolName === "write") {
		return typeof input.content === "string" ? { content: input.content } : null;
	}
	const edits = toEdits(input);
	if (edits.length === 0) return null;

	let content: string;
	try {
		content = toLF(fs.readFileSync(absolutePath, "utf8").replace(/^\uFEFF/, ""));
	} catch {
		return { error: "the file could not be read" };
	}
	const ranges: { start: number; end: number; text: string }[] = [];
	for (const edit of edits) {
		const oldText = toLF(edit.oldText);
		const start = oldText ? content.indexOf(oldText) : -1;
		if (start < 0 || content.indexOf(oldText, start + 1) >= 0) {
			return { error: "an edit does not match the file exactly once" };
		}
		ranges.push({ start, end: start + oldText.length, text: toLF(edit.newText) });
	}
	ranges.sort((a, b) => a.start - b.start);
	if (ranges.some((r, i) => i > 0 && r.start < ranges[i - 1].end)) {
		return { error: "edits overlap" };
	}
	for (const r of ranges.reverse()) {
		content = content.slice(0, r.start) + r.text + content.slice(r.end);
	}
	return { content };
}

/**
 * Order-insensitive. Any new Modify entry or dropped Forbid entry widens, even a
 * stricter-looking glob.
 */
function compareScope(armed: ScopeLists, next: ScopeLists): ScopeChange | "same" {
	const sameSet = (a: string[], b: string[]) =>
		new Set(a).size === new Set(b).size && a.every((p) => b.includes(p));
	if (sameSet(armed.modify, next.modify) && sameSet(armed.forbid, next.forbid)) return "same";
	const widens =
		next.modify.some((p) => !armed.modify.includes(p)) ||
		armed.forbid.some((p) => !next.forbid.includes(p));
	return widens ? "widens" : "narrows";
}

const listLine = (label: string, before: string[], after: string[]) =>
	`${label}: ${before.join(", ") || "(none)"} → ${after.join(", ") || "(none)"}`;

/**
 * Why this write is not allowed, or `undefined` when it is. The system temp directory is
 * exempt: scratch space is outside the spec's jurisdiction, and the check runs on the
 * resolved path, so a tmp path that symlinks out of the temp directory still resolves
 * outside it and stays blocked. Order otherwise matters: containment and `Forbid` are
 * decided before any allowance, so no allowlist can override a denial.
 */
function describeViolation(
	scope: Scope,
	targetPath: string,
	relativePath: string,
	cwd: string,
): string | undefined {
	if (isWithinTempDir(targetPath, cwd)) return undefined;

	if (isOutsideWorkingDirectory(targetPath, cwd)) {
		return `Path '${targetPath}' resolves outside the working directory, so the scope of spec '${scope.specPath}' cannot cover it.`;
	}

	if (matchesAny(relativePath, scope.forbid)) {
		return `Path '${relativePath}' is in the forbid list of spec '${scope.specPath}'.`;
	}

	if (relativePath === scope.specPath) return undefined;
	if (ALWAYS_WRITABLE_PREFIXES.some((prefix) => relativePath.startsWith(prefix))) return undefined;
	if (matchesAny(relativePath, scope.modify)) return undefined;

	return `Path '${relativePath}' is outside the modify scope of spec '${scope.specPath}' (${scope.modify.join(", ")}).`;
}

export default function readBoundaryGuardExtension(pi: ExtensionAPI): void {
	if (isShadowedProjectCopy(import.meta.url)) return;
	const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
	if (guardPi[READ_BOUNDARY_GUARD_REGISTERED]) return;
	guardPi[READ_BOUNDARY_GUARD_REGISTERED] = true;
	const globalPiReadOnlyRoot = resolveGlobalPiReadOnlyRoot();
	// Grants live in memory only, so a restart or a new session asks again.
	const fileGrants = new Map<string, Access>();
	const dirGrants: string[] = [];
	const securityRefusal = loadSecurityRefusal();

	const report = (content: string) => {
		pi.sendMessage(
			{ customType: SCOPE_STATE_TYPE, display: true, content },
			{ deliverAs: "nextTurn" },
		);
	};

	/**
	 * State lives on the `pi` object and outlives a branch switch, so a branch carrying no
	 * scope entry must disarm rather than inherit the previous branch's boundary.
	 */
	const applyPersistedScope = (ctx: ExtensionContext) => {
		const entry = readLastCustomEntry<{ scope?: Scope | null }>(
			ctx,
			SCOPE_STATE_TYPE,
		);
		getState(pi).scope = entry?.data?.scope ?? null;
	};

	/** The Modify/Forbid report lines; dropped entries ride along so a filter never hides them silently. */
	const scopeReportLines = (scope: Scope): string[] => [
		`Modify: ${scope.modify.join(", ")}`,
		`Forbid: ${scope.forbid.join(", ") || "(none)"}`,
		...(scope.ignored && scope.ignored.length > 0
			? [`Ignored (not path-like): ${scope.ignored.join(", ")}`]
			: []),
	];

	const armFromSpec = (specPath: string, cwd: string, origin: "command" | "auto"): void => {
		const state = getState(pi);
		const parsed = parseSpecScope(specPath, cwd);

		if ("error" in parsed) {
			// Never trade an enforcing boundary for none. Failing to parse a new spec is a
			// reason to keep the current scope, not to unlock the whole repository.
			if (state.scope) {
				report(
					`[SCOPE] Could not arm from '${specPath}': ${parsed.error}. The scope from \`${state.scope.specPath}\` stays armed.`,
				);
				return;
			}
			report(
				`[SCOPE] Write scope not armed: ${parsed.error}. Writes stay unrestricted — fix the spec's Scope section, then run /scope ${specPath}.`,
			);
			return;
		}

		state.scope = parsed.scope;
		pi.appendEntry(SCOPE_STATE_TYPE, { scope: parsed.scope });
		report(
			[
				`[SCOPE] Write scope armed from \`${parsed.scope.specPath}\`${origin === "auto" ? " (auto)" : ""}.`,
				...scopeReportLines(parsed.scope),
				"Writes outside this scope are blocked. /scope off to disarm.",
			].join("\n"),
		);
	};

	/** Re-arms only when the file on disk holds exactly the lists the user approved. */
	const rearmFromApproved = (scope: Scope, approved: PendingScope, cwd: string) => {
		const state = getState(pi);
		const parsed = parseSpecScope(scope.specPath, cwd);
		if ("error" in parsed || compareScope(approved, parsed.scope) !== "same") {
			report(
				`[SCOPE] The Scope in \`${scope.specPath}\` on disk does not match the approved lists. The previous scope stays armed.`,
			);
			return;
		}
		state.scope = parsed.scope;
		pi.appendEntry(SCOPE_STATE_TYPE, { scope: parsed.scope });
		report(
			[
				approved.change === "widens"
					? `[SCOPE] Scope in \`${scope.specPath}\` widens; re-armed from the new lists. Stop and re-grill before continuing.`
					: `[SCOPE] Scope in \`${scope.specPath}\` narrows; re-armed from the new lists. Add an Amendment.`,
				...scopeReportLines(parsed.scope),
			].join("\n"),
		);
	};

	/** One Yes/No dialog for the scope checks; every block reason keeps its exact text. */
	const askYesNo = async (ctx: ExtensionContext, question: string, reason: string, onYes?: () => void) => {
		if (!ctx.hasUI || isAgentStartedEnv(process.env)) {
			return { block: true, reason: `${reason} (no UI for approval)` };
		}
		// The dialog waits for an answer; a dismissal still blocks.
		const choice = await ctx.ui.select(`${question}\n\n${reason}`, ["Yes", "No"]);
		if (choice === undefined) {
			return { block: true, reason: `${reason} ${NO_ANSWER}` };
		}
		if (choice !== "Yes") {
			return { block: true, reason: `${reason} Blocked by user.` };
		}
		onYes?.();
		return undefined;
	};

	/**
	 * A write to the armed spec could rewrite the boundary it is checked against, so a
	 * change to its Scope lists needs a human Yes before it lands.
	 */
	const checkScopeChange = async (event: ToolCallEvent, ctx: ExtensionContext, scope: Scope, absolutePath: string) => {
		const predicted = predictContent(event.toolName, event.input as Record<string, unknown>, absolutePath);
		if (!predicted) return undefined;
		const parsed = "error" in predicted ? predicted : parseScopeSection(predicted.content);

		if ("error" in parsed) {
			return askYesNo(
				ctx,
				`Allow ${event.toolName} to the armed spec?`,
				`Cannot tell what this ${event.toolName} does to the Scope of the armed spec '${scope.specPath}': ${parsed.error}. The current scope stays armed.`,
			);
		}

		const change = compareScope(scope, parsed.lists);
		if (change === "same") return undefined;
		return askYesNo(
			ctx,
			`Allow ${event.toolName} to change the armed Scope?`,
			[
				`This ${event.toolName} changes the Scope of the armed spec '${scope.specPath}'; it ${change} the scope.`,
				listLine("Modify", scope.modify, parsed.lists.modify),
				listLine("Forbid", scope.forbid, parsed.lists.forbid),
				change === "widens"
					? "Yes re-arms from the new lists; a widening change needs a re-grill before work continues."
					: "Yes re-arms from the new lists; record the change as an Amendment.",
			].join("\n"),
			() => {
				getState(pi).pending.set(
					pendingKey(event, scope.specPath),
					{ ...parsed.lists, change },
				);
			},
		);
	};

	/** The armed-scope check for one write/edit call; `undefined` while no scope is armed. */
	const checkScope = async (event: ToolCallEvent, ctx: ExtensionContext, inputPath: string, lexicalTarget: string) => {
		const scope = getState(pi).scope;
		if (!scope) return undefined;

		const relativePath = toRepoRelative(inputPath, ctx.cwd);
		const reason = describeViolation(scope, inputPath, relativePath, ctx.cwd);
		if (reason) {
			return askYesNo(ctx, `Allow ${event.toolName} outside the armed spec scope?`, reason);
		}

		if (relativePath !== scope.specPath) return undefined;
		return checkScopeChange(event, ctx, scope, lexicalTarget);
	};

	pi.on("session_start", async (_event, ctx) => {
		fileGrants.clear();
		dirGrants.length = 0;
		// A session can start without a session manager; without one the persisted scope
		// cannot be read, and keeping the current scope is the restrictive choice.
		if (ctx.sessionManager) applyPersistedScope(ctx);
	});
	pi.on("session_tree", async (_event, ctx) => {
		applyPersistedScope(ctx);
	});

	// Auto-arm once a spec or plan write actually lands, because a skill cannot type `/scope`.
	pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
		if (!MUTATING_TOOLS.has(event.toolName)) return undefined;

		const targetPath = getToolPathInput(event.toolName, event.input as Record<string, unknown>);
		if (!targetPath) return undefined;
		const relativePath = toRepoRelative(targetPath, ctx.cwd);
		const state = getState(pi);
		const key = pendingKey(event, relativePath);
		const approved = state.pending.get(key);
		state.pending.delete(key);

		if (event.isError) return undefined;
		if (!PLANNING_PATH_PATTERN.test(relativePath)) return undefined;

		// Markers and notes land here on every step; only an approved Scope change speaks.
		if (state.scope && relativePath === state.scope.specPath) {
			if (approved) rearmFromApproved(state.scope, approved, ctx.cwd);
			return undefined;
		}

		// Re-arming from a planning artifact the agent just authored would let the work
		// in flight rewrite its own boundary. Replacing an armed scope stays a human
		// action.
		if (state.scope) {
			report(
				`[SCOPE] '${targetPath}' looks like a spec or plan, but the scope from \`${state.scope.specPath}\` is already armed and was left in place. Run /scope off first to switch.`,
			);
			return undefined;
		}

		armFromSpec(targetPath, ctx.cwd, "auto");
		return undefined;
	});

	pi.on(
		"tool_call",
		async (
			event: ToolCallEvent,
			ctx,
		): Promise<ToolCallEventResult | undefined> => {
			if (shouldStandDown(ctx)) return undefined;
			if (!GUARDED_TOOLS.has(event.toolName)) return undefined;

			const inputPath = getToolPathInput(
				event.toolName,
				event.input as Record<string, unknown>,
			);
			if (!inputPath) {
				return {
					block: true,
					reason: `Blocked ${event.toolName}: missing or invalid path argument for boundary enforcement.`,
				};
			}

			const currentCwd = ctx.cwd;
			const resolvedTarget = resolveInputPath(inputPath, currentCwd);

			// The software-factory owner folder is off limits to every file tool, before any other
			// check can allow it first: it holds the owner process's Unix socket, its token and run
			// history, so a step agent that reached it could approve its own work. The refusal is
			// final: no dialog, with or without UI. Both the lexically resolved and the
			// real-ancestor-resolved target are compared against the literal and real deny paths;
			// on darwin the compare is case-insensitive, because APFS ignores case.
			const ownerDeny = factoryOwnerDeny(os.homedir());
			const lexicalTarget = path.resolve(currentCwd, inputPath);
			const contains = process.platform === "darwin" ? within : isWithinRoot;
			if (ownerDeny.some((root) => contains(resolvedTarget, root) || contains(lexicalTarget, root))) {
				return {
					block: true,
					reason: `Blocked ${event.toolName}: '${inputPath}' is inside the software-factory owner folder (~/.local/state/software-factory/owner); no agent may read or write it.`,
				};
			}

			// The recursive/directory tools take one root and descend from it, so a root that is an
			// ANCESTOR of the owner folder reaches the owner contents just the same. Refuse that too,
			// with the containment arguments swapped: contains(root, target) means "root inside
			// target". Single-file tools (read/write/edit) keep the inside-only check above.
			if (
				RECURSIVE_TOOLS.has(event.toolName) &&
				ownerDeny.some((root) => contains(root, resolvedTarget) || contains(root, lexicalTarget))
			) {
				return {
					block: true,
					reason: `Blocked ${event.toolName}: '${inputPath}' is an ancestor of the software-factory owner folder (~/.local/state/software-factory/owner); the tool would reach the owner folder from there.`,
				};
			}

			if (isWithinRoot(resolvedTarget, globalPiReadOnlyRoot)) {
				if (READ_ONLY_TOOLS.has(event.toolName)) return undefined;
				if (MUTATING_TOOLS.has(event.toolName)) {
					return {
						block: true,
						reason: `Path '${inputPath}' is under read-only global PI directory '${globalPiReadOnlyRoot}'.`,
					};
				}
			}

			// The scope part runs before the outside-cwd rule so an armed spec reports its own
			// containment message; both parts must still pass. A throw blocks, never passes.
			if (MUTATING_TOOLS.has(event.toolName)) {
				try {
					const scoped = await checkScope(event, ctx, inputPath, lexicalTarget);
					if (scoped) return scoped;
				} catch {
					return {
						block: true,
						reason: `Blocked ${event.toolName}: the armed scope check failed unexpectedly; fail-safe blocks the call.`,
					};
				}
			}

			if (!isOutsideWorkingDirectory(inputPath, currentCwd)) return undefined;

			// Temp is scratch space that sandboxed bash reads and writes anyway, so every file tool
			// passes there, also from a cwd inside temp. The check runs on the resolved path, so a
			// temp path that symlinks out of temp keeps the prompt.
			if (isWithinTempDir(inputPath, currentCwd)) return undefined;

			// Read tools pass wherever sandboxed bash may read: the nono profile's read grants
			// (caches, Mac ~/Projects and vault) and pi-local.json read paths. `.env` and credential
			// paths are refused by security-guard, which runs on its own.
			// The current project's Claude Code tool results are exempt too: the model must
			// read back output that Claude Code saved there.
			// A worktree may read its main checkout (reads only); `.git/` keeps the prompt because remote URLs can hold tokens.
			if (
				READ_ONLY_TOOLS.has(event.toolName) &&
				(isWithinBashReadReach(resolvedTarget, currentCwd) ||
					isWithinClaudeToolResults(inputPath, currentCwd) ||
					isWithinMainCheckout(resolvedTarget, currentCwd))
			)
				return undefined;

			// A standing write entry in the human-owned grant files lets write and edit
			// through with no prompt, exactly as it lets sandboxed bash write there. The
			// armed scope check above has already run; a read-only entry never passes here.
			if (MUTATING_TOOLS.has(event.toolName) && isWithinBashWriteReach(resolvedTarget, currentCwd))
				return undefined;

			// No allowlist file inside the project: the agent can write there, so it could grant
			// itself any path. Standing reach comes from the human-owned nono files only.
			// A write grant covers reads of the same file; a read grant never covers writes.
			const access: Access = MUTATING_TOOLS.has(event.toolName) ? "write" : "read";
			if (dirGrants.some((dir) => isWithinRoot(resolvedTarget, dir))) return undefined;
			const fileGrant = fileGrants.get(resolvedTarget);
			if (fileGrant === "write" || fileGrant === access) return undefined;

			let refused: string | undefined;
			try {
				refused = (await securityRefusal)(event.toolName, event.input as Record<string, unknown>, currentCwd);
			} catch {
				refused = undefined;
			}
			if (refused) return { block: true, reason: refused };

			// A human session passes read, ls and find on non-hidden home folders; everything else
			// keeps today's question. Mutating tools and reads outside home are unchanged.
			if (passesHumanRead(event.toolName, resolvedTarget) && isHumanSession(sessionFacts(pi, ctx))) return undefined;

			const reason = `Path '${inputPath}' is outside the current working directory and requires approval.`;
			if (!ctx.hasUI || isAgentStartedEnv(process.env)) {
				return { block: true, reason: `${reason} (no UI for approval)` };
			}

			// ls, find and grep target a directory; read, write and edit target a file in one.
			const grantDir =
				event.toolName === "read" || MUTATING_TOOLS.has(event.toolName)
					? path.dirname(resolvedTarget)
					: resolvedTarget;
			// One click must never open the whole home directory or anything above it.
			const dirOption = isWithinRoot(resolvePathWithRealAncestor(os.homedir()), grantDir)
				? undefined
				: `Yes, everything under ${grantDir} for the session`;
			const options = dirOption
				? [ALLOW_ONCE, ALLOW_FILE, dirOption, DENY]
				: [ALLOW_ONCE, ALLOW_FILE, DENY];

			// The dialog waits for an answer; a dismissal still blocks.
			const choice = await ctx.ui.select(
				`Allow ${event.toolName} outside current directory?\n\nPath: ${inputPath}\nCWD: ${currentCwd}`,
				options,
			);
			if (choice === undefined) {
				return { block: true, reason: NO_ANSWER };
			}
			if (choice === ALLOW_FILE) {
				fileGrants.set(resolvedTarget, access);
				return undefined;
			}
			if (dirOption && choice === dirOption) {
				dirGrants.push(grantDir);
				return undefined;
			}
			if (choice !== ALLOW_ONCE) {
				return { block: true, reason: "Blocked by user" };
			}

			return undefined;
		},
	);

	pi.registerCommand("scope", {
		description:
			"Arm write boundaries from a spec's Scope section (<spec-path>|off; no argument reports status)",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const state = getState(pi);
			const requested = args.trim();

			if (requested.toLowerCase() === "off") {
				state.scope = null;
				pi.appendEntry(SCOPE_STATE_TYPE, { scope: null });
				report("[SCOPE] Write scope disarmed. Writes are unrestricted.");
				return;
			}

			if (requested.length > 0) {
				armFromSpec(requested, ctx.cwd, "command");
				return;
			}

			if (!state.scope) {
				report("[SCOPE] No write scope armed. Usage: /scope <spec-path> | /scope off");
				return;
			}

			report(
				[
					`[SCOPE] Armed from \`${state.scope.specPath}\`.`,
					...scopeReportLines(state.scope),
				].join("\n"),
			);
		},
	});
}
