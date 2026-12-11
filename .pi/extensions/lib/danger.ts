// Danger mode: a human-switchable state that stands the guards and the sandbox down
// for the top-level session only. Per-process and never persisted: stopping and
// resuming a session returns every guard, the sandbox, and the full tool set.
import { isSubagentContext } from "./delegations.ts";

let danger = false;
let reasserted = false;

export function isDangerMode(): boolean {
	return danger;
}

export function setDangerMode(on: boolean): void {
	danger = on;
}

// Startup-race guard: tools.ts restores a saved tool selection on
// session_start/session_tree/session_fork in an order unspecified relative to
// danger.ts. before_agent_start runs after all of those, so danger.ts re-asserts
// the danger tool set there once; the flag keeps a later mid-session /tools change
// sticking (accepted risk).
export function hasReasserted(): boolean {
	return reasserted;
}

export function markReasserted(): void {
	reasserted = true;
}

// Stand down only for the top-level danger session. pi-subagents runs children
// in-process, so the boolean alone would leak into a subagent; isSubagentContext
// fails closed (an unreadable prompt counts as a subagent), keeping subagents
// guarded no matter what the shared module holds.
export function shouldStandDown(ctx: { getSystemPrompt?: () => unknown }): boolean {
	return isDangerMode() && !isSubagentContext(ctx);
}

// Test-only: reset all danger state between cases.
export function resetDangerState(): void {
	danger = false;
	reasserted = false;
}