// Entries of a .pi folder or the agent dir whose contents later sessions load,
// execute, or route (extensions and guards are code; nono, security and bin are
// sandbox rules; the json files configure tools and model routing). One list feeds every
// consumer of the notion (Seatbelt deny rules, tool guards, sync listings), so they cannot drift.
export const PROTECTED_CONFIG_ENTRIES = [
	"extensions",
	"nono",
	"security",
	"bin",
	"npm",
	"local-packages",
	"settings.json",
	"agents",
	"subagents.json",
	"mcp.json",
	"mcp-adapter.json",
	"models.json",
	"model-roles.json",
	"patches",
	"headroom",
	"outside-approvals",
] as const;

/**
 * The protected entry a resolved absolute path falls under, or undefined. Two shapes
 * count: `<agentDir>/<entry>[/...]`, and any `.pi` segment directly followed by an
 * entry (the entry itself or below), at any depth. Comparison is case-insensitive:
 * macOS disks ignore case, so a different spelling is the same file. Pure — no fs
 * access, the caller resolves symlinks first.
 */
export function protectedConfigEntry(resolved: string, agentDir: string): string | undefined {
	const segments = resolved.split("/").filter((s) => s !== "").map((s) => s.toLowerCase());
	// The first segment below the agent dir names the entry; anything deeper is below it.
	const agent = agentDir.split("/").filter((s) => s !== "").map((s) => s.toLowerCase());
	if (segments.length > agent.length && segments.slice(0, agent.length).join("/") === agent.join("/")) {
		const hit = PROTECTED_CONFIG_ENTRIES.find((e) => e === segments[agent.length]);
		if (hit) return hit;
	}
	// A `.pi` folder anywhere in the path (a nested project, another repo) carries the
	// same code and rules; only the segment directly below it decides.
	for (let i = 0; i + 1 < segments.length; i++) {
		if (segments[i] === ".pi") {
			const hit = PROTECTED_CONFIG_ENTRIES.find((e) => e === segments[i + 1]);
			if (hit) return hit;
		}
	}
	return undefined;
}

/**
 * Case-insensitive containment, the same normalization `protectedConfigEntry` applies
 * (split on `/`, empty segments dropped, lowercased): `target` is within `root` when
 * its first `root.length` segments equal `root`'s. macOS disks ignore case, so a
 * different spelling is the same file.
 */
export function within(target: string, root: string): boolean {
	const targetSegments = target
		.split("/")
		.filter((s) => s !== "")
		.map((s) => s.toLowerCase());
	const rootSegments = root
		.split("/")
		.filter((s) => s !== "")
		.map((s) => s.toLowerCase());
	return (
		targetSegments.length >= rootSegments.length &&
		rootSegments.every((segment, i) => targetSegments[i] === segment)
	);
}

/**
 * The wrapper config-write-guard uses. The agent dir counts even under a temp root
 * (tests and unusual machines keep it there), which is why it is checked first —
 * before the temp exemption could skip it. A `.pi` shape under a system temp root is
 * not live config unless it sits under the session's own real cwd: a scratch repo
 * rooted there keeps today's rule, and staged copies elsewhere in temp stop matching
 * by shape. Sandboxed bash can already write every `.pi` shape under temp (the
 * Seatbelt deny anchors on the session cwd only), so the exemption removes no real
 * protection. Pure: the caller resolves paths and passes the temp roots.
 */
export function protectedConfigEntryForSession(
	resolved: string,
	agentDir: string,
	sessionRealCwd: string,
	tempRoots: readonly string[],
): string | undefined {
	if (within(resolved, agentDir)) return protectedConfigEntry(resolved, agentDir);
	if (tempRoots.some((root) => within(resolved, root)) && !within(resolved, sessionRealCwd)) {
		return undefined;
	}
	return protectedConfigEntry(resolved, agentDir);
}
