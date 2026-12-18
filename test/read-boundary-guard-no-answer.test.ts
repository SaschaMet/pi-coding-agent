import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_ANSWER } from "../.pi/extensions/lib/extension-helpers.ts";
import readBoundaryGuardExtension from "../.pi/extensions/read-boundary-guard.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// These cases test the prompt itself. Temp and the bash read reach now pass without one, so the
// fixtures (in temp) run with the temp exemption off and no nono profile; temp has its own tests.
vi.mock("../.pi/extensions/lib/extension-helpers.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../.pi/extensions/lib/extension-helpers.ts")>()),
	isWithinTempDir: () => false,
}));
const savedNono = { profile: process.env.PI_NONO_PROFILE, local: process.env.PI_NONO_LOCAL };
// The markers that make a session agent-started. These cases expect a human-session dialog,
// so the suite must not see an ambient marker (a cmux lead's own shell holds them); every case
// clears them and the file restores the previous values afterwards.
const AGENT_MARKER_ENV = ["CMUX_PI_HOOKS_DISABLED", "CMUX_PI_LEAD", "PI_AGENT_SPAWNED"] as const;
const savedAgentMarkers: Record<string, string | undefined> = {};
beforeEach(() => {
	for (const key of AGENT_MARKER_ENV) savedAgentMarkers[key] = process.env[key];
	for (const key of AGENT_MARKER_ENV) delete process.env[key];
});
afterEach(() => {
	for (const key of AGENT_MARKER_ENV) {
		if (savedAgentMarkers[key] === undefined) delete process.env[key];
		else process.env[key] = savedAgentMarkers[key];
	}
});
let FIXTURE_PARENT: string;
beforeAll(() => {
	FIXTURE_PARENT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-boundary-no-answer-")));
	process.env.PI_NONO_PROFILE = path.join(os.tmpdir(), `pi-no-profile-${process.pid}.json`);
	process.env.PI_NONO_LOCAL = path.join(os.tmpdir(), `pi-no-pi-local-${process.pid}.json`);
});
afterAll(() => {
	for (const [key, value] of [["PI_NONO_PROFILE", savedNono.profile], ["PI_NONO_LOCAL", savedNono.local]] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	fs.rmSync(FIXTURE_PARENT, { recursive: true, force: true });
});

async function askOutsideRead(answer: string | undefined) {
	const tmp = fs.mkdtempSync(
		path.join(FIXTURE_PARENT, "case-"),
	);
	const pi = createFakePi();
	readBoundaryGuardExtension(pi as any);
	const handlers = pi.handlers.get("tool_call") ?? [];

	return handlers[0](
		{ toolName: "read", input: { path: "../secrets.txt" } },
		{
			hasUI: true,
			cwd: tmp,
			ui: {
				select: async () => answer,
			},
		},
	);
}

describe("read boundary guard approval answers", () => {
	it("blocks with the no-answer reason when the dialog closes without a choice", async () => {
		const result = await askOutsideRead(undefined);

		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(NO_ANSWER);
		expect(result?.reason).not.toContain("Blocked by user");
	});

	it("keeps 'Blocked by user' for an explicit No", async () => {
		const result = await askOutsideRead("No");

		expect(result?.block).toBe(true);
		expect(result?.reason).toBe("Blocked by user");
	});
});
