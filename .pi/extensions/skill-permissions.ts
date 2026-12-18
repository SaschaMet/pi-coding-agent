import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentContext } from "./lib/delegations.ts";
import { isAgentStartedEnv } from "./lib/session-kind.ts";
import { isShadowedProjectCopy, isWithinRoot, resolveInputPath, resolvePathWithRealAncestor } from "./lib/extension-helpers.ts";
import {
	createGateCache,
	linkedLocalPackages,
	linkedPackageSkillRoot,
	loadGateState,
	verifiedSkillEntry,
	type GateCache,
} from "./lib/skill-audit-gate.ts";
import {
	activateGrant,
	activeGrant,
	clearGrants,
	expandForSkill,
	PERMISSIONS_FILE,
	parsePermissionsFile,
	type ActiveGrant,
} from "./lib/skill-permissions.ts";

// Switches a skill's approved pi-permissions.json on when the skill loads in a lead
// session (/skill:<name> or a successful read of its SKILL.md) and off on
// session_start. run_outside_sandbox reads the grants; this file only wires events.

const REGISTERED = Symbol.for("pi.extensions.skill-permissions.registered");

export type Activation =
	| { kind: "none" }
	| { kind: "active"; grant: ActiveGrant; commands: string[] }
	// `reauditHelps: false`: the reason names its own remedy, and a re-audit would not help.
	| { kind: "refused"; name: string; reason: string; reauditHelps?: false };

function expandHome(raw: string): string {
	if (raw === "~") return os.homedir();
	return raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
}

/**
 * The linked package that holds `skillDir` when the session runs inside that package.
 * There bash can rename the package folder itself and move a forged one (own ledger, own
 * skill) into its place, which the `.pi` write denies never see; so such a skill may load
 * but never unlock commands outside the sandbox. A cwd above the package adds no root.
 */
function enclosingLinkedPackage(skillDir: string, cwd: string, agentDir: string, home: string): string | undefined {
	const realCwd = resolvePathWithRealAncestor(cwd);
	for (const pkg of linkedLocalPackages(agentDir, home)) {
		const root = linkedPackageSkillRoot(pkg);
		if (root !== undefined && isWithinRoot(skillDir, root) && isWithinRoot(realCwd, pkg)) return pkg;
	}
	return undefined;
}

/**
 * Judges one loaded SKILL.md. "none" = not a skill folder or no permission file
 * (silent). Every other outcome names the skill; a refusal says why.
 */
export function judgeActivation(input: { filePath: string; cwd: string; agentDir: string; home: string; cache: GateCache }): Activation {
	const loadedFile = path.resolve(input.cwd, expandHome(input.filePath));
	if (path.basename(loadedFile) !== "SKILL.md") return { kind: "none" };
	const realFile = resolveInputPath(input.filePath, input.cwd);
	if (!fs.existsSync(path.join(path.dirname(realFile), PERMISSIONS_FILE))) return { kind: "none" };
	const stateNow = () => loadGateState(input.cwd, input.agentDir, input.home, input.cache);
	// Uncached: a grant runs commands outside the sandbox, so it is judged on the bytes,
	// never on a stat stamp a same-size, same-mtime swap would keep.
	const verified = verifiedSkillEntry(stateNow(), realFile, { uncached: true });
	const fallbackName = path.basename(path.dirname(realFile));
	if (!verified.ok) return { kind: "refused", name: fallbackName, reason: verified.reason };
	const insidePackage = () => enclosingLinkedPackage(verified.skillDir, input.cwd, input.agentDir, input.home);
	const pkg = insidePackage();
	if (pkg !== undefined) {
		return {
			kind: "refused",
			name: verified.name,
			reason: `permissions are off inside the package folder ${pkg}; start pi in another folder to use them`,
			reauditHelps: false,
		};
	}
	const parsed = parsePermissionsFile(verified.skillDir, input.home);
	if (parsed === undefined) return { kind: "none" };
	if (!parsed.ok) return { kind: "refused", name: verified.name, reason: `${PERMISSIONS_FILE} is invalid: ${parsed.reason}` };
	const approved = verified.entry.permissionsSha256;
	if (approved === undefined) return { kind: "refused", name: verified.name, reason: "its permissions were never approved" };
	if (approved !== parsed.sha256) return { kind: "refused", name: verified.name, reason: `${PERMISSIONS_FILE} differs from the approved one` };
	const skillDir = verified.skillDir;
	const grant: ActiveGrant = {
		name: verified.name,
		sha256: parsed.sha256,
		entries: expandForSkill(parsed.permissions, skillDir, input.home),
		recheck: () => {
			const again = verifiedSkillEntry(stateNow(), realFile, { uncached: true });
			if (!again.ok || again.entry.permissionsSha256 !== parsed.sha256) return false;
			if (insidePackage() !== undefined) return false;
			const now = parsePermissionsFile(skillDir, input.home);
			return now?.ok === true && now.sha256 === parsed.sha256;
		},
	};
	const commands = parsed.permissions.outside.map((entry) => {
		const command = entry.exact ?? `${entry.prefix} …`;
		return entry.cwdRoots.length > 0 ? `${command} (only in ${entry.cwdRoots.join(", ")})` : command;
	});
	return { kind: "active", grant, commands };
}

/** Only an interactive lead session can hold grants: no subagent, no agent-started session, no headless run. */
export function canHoldGrants(ctx: ExtensionContext): boolean {
	if (!ctx.hasUI) return false;
	if (isAgentStartedEnv(process.env)) return false;
	return !isSubagentContext(ctx);
}

export default function skillPermissions(pi: ExtensionAPI): void {
	if (isShadowedProjectCopy(import.meta.url)) return;
	const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
	if (guardPi[REGISTERED]) return;
	guardPi[REGISTERED] = true;
	const agentDir = getAgentDir();
	const cache = createGateCache();

	const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void => {
		try {
			ctx.ui.notify(message, level);
		} catch {
			// A notice failure must never break the session.
		}
	};

	const activate = (filePath: string, ctx: ExtensionContext): void => {
		try {
			const session = ctx.sessionManager as unknown;
			if (typeof session !== "object" || session === null) return;
			if (!canHoldGrants(ctx)) return;
			const verdict = judgeActivation({ filePath, cwd: ctx.cwd, agentDir, home: os.homedir(), cache });
			if (verdict.kind === "none") return;
			if (verdict.kind === "refused") {
				const fix = verdict.reauditHelps === false ? "" : `; fix: /skill-import --reaudit ${verdict.name}`;
				notify(ctx, `skill permissions off for ${verdict.name}: ${verdict.reason}${fix}`, "warning");
				return;
			}
			if (activeGrant(session, verdict.grant.name)?.sha256 === verdict.grant.sha256) return;
			activateGrant(session, verdict.grant);
			notify(
				ctx,
				[`skill permissions active for ${verdict.grant.name} until the session ends; these run outside the sandbox with no dialog:`, ...verdict.commands.map((c) => `  ${c}`)].join("\n"),
				"warning",
			);
		} catch {
			// Fail closed: an error activates nothing; the dialogs stay as they are.
		}
	};

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		const session = ctx.sessionManager as unknown;
		if (typeof session === "object" && session !== null) clearGrants(session);
	});

	pi.on("input", async (event, ctx: ExtensionContext) => {
		const text = (event as { text?: unknown }).text;
		if (typeof text !== "string" || !text.startsWith("/skill:")) return { action: "continue" };
		// Same name cut and lookup as Pi's own expansion and the audit gate.
		const space = text.indexOf(" ");
		const name = space === -1 ? text.slice("/skill:".length) : text.slice("/skill:".length, space);
		try {
			const match = pi.getCommands().find((command) => command.name === `skill:${name}` && command.source === "skill");
			const filePath = match?.sourceInfo?.path;
			if (typeof filePath === "string" && filePath !== "") activate(filePath, ctx);
		} catch {
			// Fail closed.
		}
		return { action: "continue" };
	});

	pi.on("tool_result", async (event, ctx: ExtensionContext) => {
		const result = event as { toolName?: unknown; isError?: unknown; input?: Record<string, unknown> };
		if (result.toolName !== "read" || result.isError !== false) return undefined;
		const filePath = result.input?.path;
		if (typeof filePath === "string" && path.basename(filePath) === "SKILL.md") activate(filePath, ctx);
		return undefined;
	});
}
