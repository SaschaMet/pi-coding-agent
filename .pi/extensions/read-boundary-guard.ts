import os from "node:os";
import path from "node:path";
import type {
	ExtensionAPI,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import {
	bashReadRoots,
	firstNonEmptyString,
	isOutsideWorkingDirectory,
	isShadowedProjectCopy,
	isWithinClaudeToolResults,
	isWithinMainCheckout,
	isWithinRoot,
	isWithinTempDir,
	NO_ANSWER,
	resolveInputPath,
	resolvePathWithRealAncestor,
} from "./lib/extension-helpers.ts";
// factoryOwnerDeny lives in the leaf module lib/factory-owner.ts (node builtins only): importing
// lib/sandbox-bash.ts here would pull its heavy load graph (policy.ts, skill-audit-gate.ts,
// skill-import.ts), and a throwing import there would skip this guard entirely — the read
// boundary would fail open. The leaf keeps the load graph small; lib/sandbox-bash.ts re-exports
// the same function for the profile callers.
import { factoryOwnerDeny } from "./lib/factory-owner.ts";
// Case-insensitive containment for darwin, where APFS ignores case: `~/.Local/...` is the same
// folder as `~/.local/...` and must not slip through the owner deny.
import { within } from "./lib/protected-config.ts";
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

const READ_BOUNDARY_GUARD_REGISTERED = Symbol.for(
	"pi.extensions.read-boundary-guard.registered",
);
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

function isWithinBashReadReach(resolvedTarget: string, cwd: string): boolean {
	return bashReadRoots({ cwd, home: os.homedir(), tmpdir: os.tmpdir() }).some((root) =>
		isWithinRoot(resolvedTarget, resolvePathWithRealAncestor(root)),
	);
}

function resolveGlobalPiReadOnlyRoot(): string {
	const configuredGlobalAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (configuredGlobalAgentDir) {
		return resolvePathWithRealAncestor(configuredGlobalAgentDir);
	}
	return resolvePathWithRealAncestor(path.join(os.homedir(), ".pi"));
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
	pi.on("session_start", async () => {
		fileGrants.clear();
		dirGrants.length = 0;
	});

	pi.on(
		"tool_call",
		async (
			event: ToolCallEvent,
			ctx,
		): Promise<ToolCallEventResult | undefined> => {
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

			const reason = `Path '${inputPath}' is outside the current working directory and requires approval.`;
			if (!ctx.hasUI) {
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

			const choice = await ctx.ui.select(
				`Allow ${event.toolName} outside current directory?\n\nPath: ${inputPath}\nCWD: ${currentCwd}`,
				options,
				// Pi's native dialog timeout: an unanswered prompt closes as "No".
				{ timeout: 120_000 },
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
}
