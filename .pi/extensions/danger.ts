// Danger mode extension: registers the --danger flag and the /danger command.
// Activation stands the guards and the sandbox down for this session and restricts
// the tool set to bash + Agent + codemode (Agent kept so the session can delegate to
// subagents, which stay fully guarded; codemode kept so the session can batch tool
// calls through scripts, which reach only the active tools). One-way per session;
// state is never persisted, so stopping and resuming returns every guard, the sandbox, and tools.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentContext } from "./lib/delegations.ts";
import { isDangerMode, setDangerMode, hasReasserted, markReasserted } from "./lib/danger.ts";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";

const DANGER_TOOLS = ["bash", "Agent", "codemode"];

const DANGER_REGISTERED = Symbol.for("pi.extensions.danger.registered");

function activate(pi: ExtensionAPI): void {
	setDangerMode(true);
	pi.setActiveTools([...DANGER_TOOLS]);
}

export default function dangerExtension(pi: ExtensionAPI): void {
	// Disarm the project copy when a global copy exists, and never register twice in one
	// process: both copies would otherwise try to claim the --danger flag and /danger command.
	if (isShadowedProjectCopy(import.meta.url)) return;
	const guardPi = pi as ExtensionAPI & { [DANGER_REGISTERED]?: boolean };
	if (guardPi[DANGER_REGISTERED]) return;
	guardPi[DANGER_REGISTERED] = true;

	pi.registerFlag("danger", {
		type: "boolean",
		default: false,
		description: "Danger mode: sandbox off, guards off, bash + Agent + codemode tools only",
	});

	pi.registerCommand("danger", {
		description: "Turn off the sandbox and every guard for this session (bash + Agent + codemode tools only)",
		handler: async (_args: string, ctx: ExtensionContext) => {
			// Fail closed: a subagent can never switch danger on for itself.
			if (isSubagentContext(ctx)) {
				ctx.ui?.notify?.("danger mode refused: subagent context");
				return;
			}
			const ok = await ctx.ui.confirm(
				"Danger mode",
				"Turn OFF the sandbox and every guard for this session? Tools become bash + Agent + codemode. Subagents stay guarded.",
			);
			if (!ok) return;
			activate(pi);
		},
	});

	pi.on("session_start", async (_event, _ctx) => {
		if (pi.getFlag("danger") === true) activate(pi);
	});

	// Re-assert once after the tools.ts restore race: before_agent_start runs after
	// every session_start/session_tree/session_fork handler, so the restore order
	// cannot clobber the danger tool set. Once-only, so a mid-session /tools change
	// still sticks (accepted risk).
	pi.on("before_agent_start", async (_event, _ctx) => {
		if (isDangerMode() && !hasReasserted()) {
			pi.setActiveTools([...DANGER_TOOLS]);
			markReasserted();
		}
	});
}