// Danger mode extension: registers the --danger flag and the /danger command.
// Activation stands the guards and the sandbox down for this session and restricts
// the tool set to bash + Agent (Agent kept so the session can delegate to
// subagents, which stay fully guarded). One-way per session; state is never
// persisted, so stopping and resuming returns every guard, the sandbox, and tools.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isSubagentContext } from "./lib/delegations.ts";
import { isDangerMode, setDangerMode, hasReasserted, markReasserted } from "./lib/danger.ts";

const DANGER_TOOLS = ["bash", "Agent"];

function activate(pi: ExtensionAPI): void {
	setDangerMode(true);
	pi.setActiveTools([...DANGER_TOOLS]);
}

export default function dangerExtension(pi: ExtensionAPI): void {
	pi.registerFlag("danger", {
		type: "boolean",
		default: false,
		description: "Danger mode: sandbox off, guards off, bash + Agent tools only",
	});

	pi.registerCommand("danger", {
		description: "Turn off the sandbox and every guard for this session (bash + Agent tools only)",
		handler: async (_args: string, ctx: ExtensionContext) => {
			// Fail closed: a subagent can never switch danger on for itself.
			if (isSubagentContext(ctx)) {
				ctx.ui?.notify?.("danger mode refused: subagent context");
				return;
			}
			const ok = await ctx.ui.confirm(
				"Danger mode",
				"Turn OFF the sandbox and every guard for this session? Tools become bash + Agent. Subagents stay guarded.",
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