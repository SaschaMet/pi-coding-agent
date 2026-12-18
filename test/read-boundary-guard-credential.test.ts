import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import readBoundaryGuardExtension from "../.pi/extensions/read-boundary-guard.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// AC22: security-guard blocks credential paths on its own, but this guard used to ask "Allow read outside…?"
// for the same call afterwards. A path security-guard refuses must be blocked here too, with no prompt.
const savedNono = { profile: process.env.PI_NONO_PROFILE, local: process.env.PI_NONO_LOCAL };
// The guard's behavior branches on the session kind, so a worker shell's agent markers must not
// leak into a case: save, clear, and restore them around every test.
const MARKERS = ["CMUX_PI_HOOKS_DISABLED", "CMUX_PI_LEAD", "PI_AGENT_SPAWNED"] as const;
let savedMarkers: Record<string, string | undefined> = {};
beforeEach(() => {
	savedMarkers = {};
	for (const key of MARKERS) {
		savedMarkers[key] = process.env[key];
		delete process.env[key];
	}
});
afterEach(() => {
	for (const key of MARKERS) {
		if (savedMarkers[key] === undefined) delete process.env[key];
		else process.env[key] = savedMarkers[key];
	}
});
beforeAll(() => {
	process.env.PI_NONO_PROFILE = path.join(os.tmpdir(), `pi-no-profile-${process.pid}.json`);
	process.env.PI_NONO_LOCAL = path.join(os.tmpdir(), `pi-no-pi-local-${process.pid}.json`);
});
afterAll(() => {
	for (const [key, value] of [["PI_NONO_PROFILE", savedNono.profile], ["PI_NONO_LOCAL", savedNono.local]] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

async function call(toolName: string, input: Record<string, unknown>) {
	const pi = createFakePi();
	readBoundaryGuardExtension(pi as any);
	const select = vi.fn(async () => "Yes, once");
	const [handler] = pi.handlers.get("tool_call") ?? [];
	const result = await handler({ toolName, input }, { hasUI: true, cwd: process.cwd(), ui: { select } });
	return { result, select };
}

describe("read boundary guard and credential paths", () => {
	const home = os.homedir();

	it.each([
		["read", { path: path.join(home, ".config", "gh", "hosts.yml") }],
		["read", { path: path.join(home, ".ssh", "config") }],
		["write", { path: path.join(home, ".config", "nono", "pi-git-write.json"), content: "{}" }],
		["edit", { path: path.join(home, ".config", "nono", "pi-git-write.json"), edits: [] }],
	])("blocks %s of a credential path without a prompt", async (tool, input) => {
		const { result, select } = await call(tool, input);
		expect(select).not.toHaveBeenCalled();
		expect(result?.block).toBe(true);
	});

	it("still asks for an ordinary path outside the folder", async () => {
		const { result, select } = await call("read", { path: path.join(home, "pi-rbg-not-a-credential.txt") });
		expect(select).toHaveBeenCalledOnce();
		expect(result).toBeUndefined();
	});
});
