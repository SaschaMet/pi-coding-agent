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
import {
	loadTrustedDirectories,
	isWithinTrustedDirectory,
} from "./lib/trust-loader.ts";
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

			// Check .pi/trust.json for whitelisted directories
			const trustedDirs = loadTrustedDirectories(currentCwd);
			if (isWithinTrustedDirectory(resolvedTarget, trustedDirs))
				return undefined;

			// A write grant covers reads of the same file; a read grant never covers writes.
			const access: Access = MUTATING_TOOLS.has(event.toolName) ? "write" : "read";
			if (isWithinTrustedDirectory(resolvedTarget, dirGrants)) return undefined;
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
