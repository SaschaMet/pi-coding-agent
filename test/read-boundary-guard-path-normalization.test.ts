import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveInputPath } from "../.pi/extensions/lib/extension-helpers.ts";
import readBoundaryGuardExtension from "../.pi/extensions/read-boundary-guard.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// These cases test the prompt itself. Temp and the bash read reach now pass without one, so the
// fixtures (in temp) run with the temp exemption off and no nono profile; temp has its own tests.
vi.mock("../.pi/extensions/lib/extension-helpers.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../.pi/extensions/lib/extension-helpers.ts")>()),
	isWithinTempDir: () => false,
}));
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
let FIXTURE_PARENT: string;
beforeAll(() => {
	FIXTURE_PARENT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-path-norm-")));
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

// pi's file tools strip a leading `@` and decode `file://` URLs before they open a path,
// so the guard must check that same path, not the literal argument.
function setup() {
	const parent = fs.mkdtempSync(path.join(FIXTURE_PARENT, "case-"));
	const cwd = path.join(parent, "project");
	fs.mkdirSync(cwd);
	const pi = createFakePi();
	readBoundaryGuardExtension(pi as any);
	const handler = (pi.handlers.get("tool_call") ?? [])[0];
	const call = async (toolName: string, target: string) => {
		const select = vi.fn(async () => "No");
		const result = await handler({ toolName, input: { path: target, content: "x" } }, { hasUI: true, cwd, ui: { select } });
		return { result, select };
	};
	return { parent, cwd, call };
}

describe("guard path normalization", () => {
	it("resolves a leading @ the way pi's tools do", () => {
		const { parent, cwd } = setup();
		expect(resolveInputPath("@../x.md", cwd)).toBe(path.join(parent, "x.md"));
		expect(resolveInputPath("@/etc/hosts", cwd)).toBe(fs.realpathSync("/etc/hosts"));
		expect(resolveInputPath("@notes.md", cwd)).toBe(path.join(cwd, "notes.md"));
	});

	it("decodes file:// URLs the way pi's tools do", () => {
		const { cwd } = setup();
		expect(resolveInputPath("file:///etc/ho%73ts", cwd)).toBe(fs.realpathSync("/etc/hosts"));
		expect(resolveInputPath("@file:///etc/hosts", cwd)).toBe(fs.realpathSync("/etc/hosts"));
	});

	it("asks before reading an @-prefixed path outside the working directory", async () => {
		const { call } = setup();
		const { result, select } = await call("read", "@../x.md");
		expect(select).toHaveBeenCalledTimes(1);
		expect(result?.block).toBe(true);
	});

	it("asks before reading a file:// URL outside the working directory", async () => {
		const { call } = setup();
		const { result, select } = await call("read", "file:///etc/hosts");
		expect(select).toHaveBeenCalledTimes(1);
		expect(result?.block).toBe(true);
	});

	it("keeps the global PI directory read-only behind an @ prefix", async () => {
		const { call } = setup();
		const globalDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
		const { result } = await call("write", `@${path.join(globalDir, "extensions", "evil.ts")}`);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("read-only global PI directory");
	});

	it("still allows an @-prefixed path inside the working directory without asking", async () => {
		const { call } = setup();
		const { result, select } = await call("read", "@notes.md");
		expect(select).not.toHaveBeenCalled();
		expect(result).toBeUndefined();
	});
});
