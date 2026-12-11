// Danger mode: a human-switchable state that stands the guards and the sandbox down
// for the top-level session only. Per-process and never persisted: stopping and
// resuming a session returns every guard, the sandbox, and the full tool set.
import { isSubagentContext } from "./delegations.ts";

// pi loads every extension through its own jiti instance with moduleCache:false
// (dist/core/extensions/loader.js), so a module-level boolean here would be a
// private copy per extension and /danger could never reach the guards. The state
// lives on globalThis under a Symbol.for key instead: Symbol.for and globalThis
// are shared across jiti instances, so every extension reads the same flag.
const DANGER_STATE = Symbol.for("pi.danger.state");

interface DangerState {
	danger: boolean;
	reasserted: boolean;
}

function state(): DangerState {
	// SAFETY: globalThis is the one process-wide object every jiti instance shares, and
	// Symbol.for returns the same symbol in each, so this key and its value are genuinely
	// shared across extensions; TypeScript cannot see that globalThis carries this key.
	const g = globalThis as unknown as Record<symbol, DangerState | undefined>;
	if (!(g[DANGER_STATE] instanceof Object)) g[DANGER_STATE] = { danger: false, reasserted: false };
	return g[DANGER_STATE]!;
}

export function isDangerMode(): boolean {
	return state().danger;
}

export function setDangerMode(on: boolean): void {
	state().danger = on;
}

// Startup-race guard: tools.ts restores a saved tool selection on
// session_start/session_tree/session_fork in an order unspecified relative to
// danger.ts. before_agent_start runs after all of those, so danger.ts re-asserts
// the danger tool set there once; the flag keeps a later mid-session /tools change
// sticking (accepted risk).
export function hasReasserted(): boolean {
	return state().reasserted;
}

export function markReasserted(): void {
	state().reasserted = true;
}

// Stand down only for the top-level danger session. The shared state reaches a
// subagent too (pi-subagents runs children in-process), so isSubagentContext is
// what keeps them guarded: it fails closed (an unreadable prompt counts as a
// subagent), so a child never stands the guards down no matter the shared flag.
export function shouldStandDown(ctx: { getSystemPrompt?: () => unknown }): boolean {
	return isDangerMode() && !isSubagentContext(ctx);
}

// Test-only: reset all danger state between cases.
export function resetDangerState(): void {
	const s = state();
	s.danger = false;
	s.reasserted = false;
}