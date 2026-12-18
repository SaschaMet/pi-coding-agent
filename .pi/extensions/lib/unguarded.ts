// One process-wide fact: a human session started with --no-sandbox and answered
// yes to the startup question. Only the sandbox extension sets it, and only
// after that yes; spawned sessions never stand down.
import { isSubagentContext } from "./delegations.ts";

// pi loads every extension through its own jiti instance with moduleCache:false
// (dist/core/extensions/loader.js), so a module-level boolean here would be a
// private copy per extension and the startup answer could never reach the guards.
// The state lives on globalThis under a Symbol.for key instead: Symbol.for and
// globalThis are shared across jiti instances, so every extension reads the same flag.
const UNGUARDED_STATE = Symbol.for("pi.unguarded.state");

interface UnguardedState {
	unguarded: boolean;
}

function state(): UnguardedState {
	// SAFETY: globalThis is the one process-wide object every jiti instance shares, and
	// Symbol.for returns the same symbol in each, so this key and its value are genuinely
	// shared across extensions; TypeScript cannot see that globalThis carries this key.
	const g = globalThis as unknown as Record<symbol, UnguardedState | undefined>;
	const existing = g[UNGUARDED_STATE];
	if (existing instanceof Object) return existing;
	const fresh: UnguardedState = { unguarded: false };
	g[UNGUARDED_STATE] = fresh;
	return fresh;
}

export function setUnguarded(on: boolean): void {
	state().unguarded = on;
}

export function isUnguarded(): boolean {
	// Deliberate fail-safe: state() cannot throw today, but a read error must read as
	// guarded, never as unguarded — the safest value wins.
	try {
		return state().unguarded === true;
	} catch {
		return false;
	}
}

// Stand down only for the confirmed top-level session. The shared fact reaches a
// subagent too (pi-subagents runs children in-process), so isSubagentContext is
// what keeps them guarded: it fails closed (an unreadable prompt counts as a
// subagent), so a child never stands the guards down no matter the shared flag.
export function shouldStandDown(ctx: { getSystemPrompt?: () => unknown }): boolean {
	return isUnguarded() && !isSubagentContext(ctx);
}

// The startup question a flagged human session answers once. The approving
// option is first, so a stray Enter approves; nothing else may reach it.
export const UNGUARDED_QUESTION = "--no-sandbox: start this session without the sandbox and the guards?";
export const UNGUARDED_YES = "Yes, start unguarded";
export const UNGUARDED_NO = "No, keep sandbox and guards";

// Test-only: reset the fact between cases.
export function resetUnguardedState(): void {
	state().unguarded = false;
}
