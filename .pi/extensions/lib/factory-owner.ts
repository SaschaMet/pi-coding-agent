import fs from "node:fs";
import path from "node:path";

// Leaf module: imports only node builtins. The read-boundary guard depends on this file, not on
// lib/sandbox-bash.ts, so a throwing import in the sandbox-bash load graph (policy.ts,
// skill-audit-gate.ts, skill-import.ts) cannot remove the read boundary: an extension whose load
// throws is skipped and the session continues (sandbox-failsafe.ts doctrine). lib/sandbox-bash.ts
// re-exports factoryOwnerDeny so its profile callers keep one import.
/**
 * The software-factory owner folder, denied to the session's bash: it holds the owner process's Unix
 * socket (owner.sock) and its token and run history, so a step agent that reached it could approve its
 * own work. macOS: one deny blocks read, write, list and the socket connect at the filesystem and
 * network layers, like the cmux deny. When the folder is missing (realpath throws), the deepest
 * existing ancestor is resolved and the missing tail reattached onto its real spelling, so a
 * symlinked ~/.local is still denied; only when no ancestor resolves does the literal path stand
 * in — never no deny at all.
 */
export function factoryOwnerDeny(home: string, realpath: (p: string) => string = fs.realpathSync): string[] {
	const canonical = path.join(home, ".local", "state", "software-factory", "owner");
	// The literal path and its real path: a symlinked ~/.local must not let the folder through. The
	// default realpath is fs.realpathSync, which throws for a missing folder so the walk-up below runs;
	// a realpath that throws for every ancestor still falls back to the literal, never to no deny.
	let real = canonical;
	try {
		real = realpath(canonical);
	} catch {
		// The folder is missing, but a symlinked ancestor (e.g. ~/.local) must still be resolved:
		// walk up to the deepest ancestor realpath accepts and reattach the missing tail onto its
		// real spelling. / always resolves, so the literal fallback should not be reached.
		let a = path.dirname(canonical);
		for (;;) {
			try {
				real = path.join(realpath(a), canonical.slice(a.length));
				break;
			} catch {
				if (a === path.dirname(a)) break;
				a = path.dirname(a);
			}
		}
	}
	const deny = new Set([canonical, real]);
	return [...deny];
}