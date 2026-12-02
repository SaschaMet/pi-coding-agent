import { describe, expect, it } from "vitest";
import { PROTECTED_CONFIG_ENTRIES, protectedConfigEntry } from "../.pi/extensions/lib/protected-config.ts";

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
