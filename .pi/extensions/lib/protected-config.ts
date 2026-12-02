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
