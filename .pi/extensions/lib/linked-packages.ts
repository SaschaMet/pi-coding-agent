import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWithinRoot, resolvePathWithRealAncestor } from "./extension-helpers.ts";
import { agentWritableRoots } from "./delegations.ts";

// The linked-package reader: node builtins only, so the overlay stack and the
// model-role CLI can resolve it from a plain agent directory where no installed
// packages are resolvable. skill-audit-gate.ts re-exports these names so its
// existing importers keep working.

export function realPathOrNull(p: string): string | undefined {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return undefined;
	}
}

export function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/**
 * A source in `<agentDir>/settings.json` `packages` that names a local path: absolute,
 * `~`-relative or starting with `./` or `../`. Pi also takes bare names and `file:` URLs as
 * local; the gate does not, because a trust root it cannot read off the spelling is not
 * one it should grow. Relative paths resolve from the settings file's folder, like Pi's.
 */
function localPackagePath(entry: unknown, agentDir: string, home: string): string | undefined {
	if (entry === null || Array.isArray(entry)) return undefined;
	const source = typeof entry === "string" ? entry : (entry as { source?: unknown }).source;
	if (typeof source !== "string") return undefined;
	const trimmed = source.trim();
	if (trimmed === "~" || trimmed.startsWith("~/")) return path.join(home, trimmed.slice(1));
	if (path.isAbsolute(trimmed)) return trimmed;
	if (trimmed.startsWith("./") || trimmed.startsWith("../")) return path.resolve(agentDir, trimmed);
	return undefined;
}

/**
 * Real paths of the local package folders the human linked in `<agentDir>/settings.json`
 * (`pi install <folder>` writes them there). Only that file counts: a project settings
 * file, an env var or a flag never adds one. A folder inside a path the session can write
 * (temp folders, the sandbox home) is refused, because its ledger would be forgeable from
 * sandboxed bash. Any read or parse problem, a non-local source, a file, or a missing
 * folder contributes nothing; nothing here throws.
 */
export function linkedLocalPackages(
	agentDir: string,
	home = os.homedir(),
	writableRoots: readonly string[] = agentWritableRoots(),
): string[] {
	let packages: unknown;
	try {
		packages = (JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")) as { packages?: unknown } | null)?.packages;
	} catch {
		return [];
	}
	if (!Array.isArray(packages)) return [];
	const writable = writableRoots.map((root) => resolvePathWithRealAncestor(root));
	const linked: string[] = [];
	for (const entry of packages) {
		const candidate = localPackagePath(entry, agentDir, home);
		if (candidate === undefined) continue;
		const real = realPathOrNull(candidate);
		if (real === undefined || !isDirectory(real)) continue;
		if (writable.some((root) => isWithinRoot(real, root))) continue;
		if (!linked.includes(real)) linked.push(real);
	}
	return linked;
}