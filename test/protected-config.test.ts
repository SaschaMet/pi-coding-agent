import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	PROTECTED_CONFIG_ENTRIES,
	protectedConfigEntry,
	protectedConfigEntryForSession,
} from "../.pi/extensions/lib/protected-config.ts";

const agentDir = "/Users/me/.pi/agent";

describe("protectedConfigEntry", () => {
	it("matches every protected entry under a project .pi, the entry itself or below", () => {
		for (const entry of PROTECTED_CONFIG_ENTRIES) {
			expect(protectedConfigEntry(`/r/.pi/${entry}`, agentDir), entry).toBe(entry);
			expect(protectedConfigEntry(`/r/.pi/${entry}/x`, agentDir), entry).toBe(entry);
		}
	});

	it("matches a .pi at any depth and the agent dir", () => {
		expect(protectedConfigEntry("/r/sub/.pi/bin/x", agentDir)).toBe("bin");
		expect(protectedConfigEntry("/r/a/b/.pi/security/policy.ts", agentDir)).toBe("security");
		expect(protectedConfigEntry(`${agentDir}/nono/pi-bash.json`, agentDir)).toBe("nono");
		expect(protectedConfigEntry(`${agentDir}/extensions/lib/x.ts`, agentDir)).toBe("extensions");
		expect(protectedConfigEntry(`${agentDir}/settings.json`, agentDir)).toBe("settings.json");
	});

	it("matches regardless of letter case (macOS disks ignore case)", () => {
		expect(protectedConfigEntry("/r/.PI/Extensions/a.ts", agentDir)).toBe("extensions");
		expect(protectedConfigEntry("/R/Sub/.Pi/NONO/x", agentDir)).toBe("nono");
		expect(protectedConfigEntry("/USERS/ME/.PI/AGENT/Settings.json", agentDir)).toBe("settings.json");
	});

	it("does not match look-alikes or unprotected paths", () => {
		expect(protectedConfigEntry("/r/.pi/extensions-notes.md", agentDir)).toBeUndefined();
		expect(protectedConfigEntry("/r/.pi/settings.json.bak", agentDir)).toBeUndefined();
		expect(protectedConfigEntry("/r/.pi-old/extensions", agentDir)).toBeUndefined();
		expect(protectedConfigEntry("/r/x.pi/extensions", agentDir)).toBeUndefined();
		expect(protectedConfigEntry("/r/docs/x.md", agentDir)).toBeUndefined();
		expect(protectedConfigEntry("/r/.pi/skills/a/SKILL.md", agentDir)).toBeUndefined();
		expect(protectedConfigEntry("/r/.pi/skill-audit/ledger.json", agentDir)).toBeUndefined();
	});
});

describe("protectedConfigEntryForSession", () => {
	const tempRoot = path.join("/", "tmp");
	const sessionCwd = path.join(tempRoot, "scratch", "repo");
	const tempRoots = [path.join("/", "var", "tmp"), tempRoot];

	it("protectedConfigEntryForSession ignores a .pi shape under a temp root outside the session cwd", () => {
		// A staging copy under temp, outside the cwd: not live config, and sandboxed
		// bash can already write it, so the shape stops matching.
		expect(
			protectedConfigEntryForSession(
				path.join(tempRoot, "stage", ".pi", "extensions", "x.ts"),
				agentDir,
				sessionCwd,
				tempRoots,
			),
		).toBeUndefined();
		// Containment is case-insensitive, the same normalization the entry matcher applies.
		expect(
			protectedConfigEntryForSession(
				"/TMP/STAGE/.PI/EXTENSIONS/x.ts",
				agentDir,
				sessionCwd,
				tempRoots,
			),
		).toBeUndefined();
	});

	it("protectedConfigEntryForSession keeps the entry under the session cwd", () => {
		// A scratch repo rooted in temp keeps today's rule: its own .pi is live config.
		const resolved = path.join(sessionCwd, ".pi", "settings.json");
		expect(
			protectedConfigEntryForSession(resolved, agentDir, sessionCwd, tempRoots),
		).toBe(protectedConfigEntry(resolved, agentDir));
	});

	it("protectedConfigEntryForSession keeps the agent dir protected even under temp", () => {
		// The agent-dir rule outranks the temp exemption: tests and unusual machines
		// keep the agent dir under a temp root, and it is live config wherever it sits.
		const tempAgentDir = path.join(tempRoot, "agent");
		expect(
			protectedConfigEntryForSession(
				path.join(tempAgentDir, "nono", "x.json"),
				tempAgentDir,
				sessionCwd,
				tempRoots,
			),
		).toBe("nono");
		expect(
			protectedConfigEntryForSession(
				path.join(tempAgentDir, "settings.json"),
				tempAgentDir,
				sessionCwd,
				tempRoots,
			),
		).toBe("settings.json");
	});

	it("protectedConfigEntryForSession is unchanged for non-temp shapes", () => {
		const protectedShape = path.join("/", "Users", "me", "dev", "repo", ".pi", "extensions", "a.ts");
		const unprotected = path.join("/", "Users", "me", "dev", "repo", "docs", "x.md");
		for (const resolved of [protectedShape, unprotected]) {
			expect(
				protectedConfigEntryForSession(resolved, agentDir, sessionCwd, tempRoots),
			).toBe(protectedConfigEntry(resolved, agentDir));
		}
	});
});
