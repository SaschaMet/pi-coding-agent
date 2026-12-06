import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import readBoundaryGuardExtension from "../.pi/extensions/read-boundary-guard.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// Same harness as read-boundary-guard.test.ts: the temp exemption is switched off so the
// outside-cwd fixtures keep the normal flow, and a missing nono profile adds no read reach.
const tempSwitch = vi.hoisted(() => ({ off: false }));
vi.mock("../.pi/extensions/lib/extension-helpers.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../.pi/extensions/lib/extension-helpers.ts")>();
	return { ...original, isWithinTempDir: (p: string, c: string) => !tempSwitch.off && original.isWithinTempDir(p, c) };
});

// A fake home with the owner folder inside it: the guard builds the deny list from
// os.homedir(), so the tests fake home and point the tools at <fakeHome>/.local/state/... .
const FIXTURES = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-rbg-owner-")));
const FAKE_HOME = path.join(FIXTURES, "fake-home");
const OWNER_DIR = path.join(FAKE_HOME, ".local", "state", "software-factory", "owner");
const PARENT_DIR = path.join(FAKE_HOME, ".local", "state", "software-factory");
const CWD = path.join(FIXTURES, "cwd");

const savedNono = { profile: process.env.PI_NONO_PROFILE, local: process.env.PI_NONO_LOCAL };
beforeAll(() => {
	fs.mkdirSync(OWNER_DIR, { recursive: true });
	fs.writeFileSync(path.join(OWNER_DIR, "token"), "secret-token");
	fs.mkdirSync(CWD, { recursive: true });
	process.env.PI_NONO_PROFILE = path.join(FIXTURES, "no-profile.json");
	process.env.PI_NONO_LOCAL = path.join(FIXTURES, "no-pi-local.json");
});
afterAll(() => {
	for (const [key, value] of [["PI_NONO_PROFILE", savedNono.profile], ["PI_NONO_LOCAL", savedNono.local]] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	fs.rmSync(FIXTURES, { recursive: true, force: true });
});

const mac = process.platform === "darwin";

/** The exact refusal the guard must return, per the task's message contract. */
function ownerMessage(tool: string, inputPath: string): string {
	return `Blocked ${tool}: '${inputPath}' is inside the software-factory owner folder (~/.local/state/software-factory/owner); no agent may read or write it.`;
}

/** The exact ancestor refusal the guard must return for the recursive/directory tools. */
function ancestorMessage(tool: string, inputPath: string): string {
	return `Blocked ${tool}: '${inputPath}' is an ancestor of the software-factory owner folder (~/.local/state/software-factory/owner); the tool would reach the owner folder from there.`;
}



describe("read boundary guard: software-factory owner folder", () => {
	beforeEach(() => {
		tempSwitch.off = true;
		vi.spyOn(os, "homedir").mockReturnValue(FAKE_HOME);
	});
	afterEach(() => {
		tempSwitch.off = false;
	});

	function guard() {
		const pi = createFakePi();
		readBoundaryGuardExtension(pi as any);
		const select = vi.fn(async (_title: string, _options: string[], _opts?: { timeout?: number }) => "No");
		const run = (toolName: string, input: Record<string, unknown>, hasUI = false, cwd = CWD) =>
			(pi.handlers.get("tool_call") ?? [])[0]({ toolName, input }, { hasUI, cwd, ui: { select } });
		return { run, select };
	}

	it.each(["read", "grep", "find", "ls", "write", "edit"])("%s on a file inside the owner folder is blocked with the exact message and no dialog", async (tool) => {
		const { run, select } = guard();
		const target = path.join(OWNER_DIR, "token");
		const result = await run(tool, { path: target }, true);
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(ownerMessage(tool, target));
		expect(select).not.toHaveBeenCalled();
	});

	it.each(["read", "grep", "find", "ls", "write", "edit"])("%s inside the owner folder is blocked the same way without UI", async (tool) => {
		const { run } = guard();
		const target = path.join(OWNER_DIR, "token");
		const result = await run(tool, { path: target }, false);
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(ownerMessage(tool, target));
	});

	it("blocks edit through the file_path key too", async () => {
		const { run, select } = guard();
		const target = path.join(OWNER_DIR, "token");
		const result = await run("edit", { file_path: target }, true);
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(ownerMessage("edit", target));
		expect(select).not.toHaveBeenCalled();
	});

	it("blocks a write target inside the owner folder that does not exist yet", async () => {
		const { run } = guard();
		const target = path.join(OWNER_DIR, "new-file.txt");
		const result = await run("write", { path: target, content: "x" }, false);
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(ownerMessage("write", target));
	});

	it("blocks a path that reaches the owner folder through a symlink", async () => {
		const link = path.join(FIXTURES, "owner-link");
		fs.symlinkSync(OWNER_DIR, link);
		const { run, select } = guard();
		const target = path.join(link, "token");
		const result = await run("read", { path: target }, true);
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(ownerMessage("read", target));
		expect(select).not.toHaveBeenCalled();
	});

	it.skipIf(!mac)("blocks a case-variant path on darwin", async () => {
		const { run } = guard();
		const target = path.join(FAKE_HOME, ".Local", "State", "Software-Factory", "Owner", "token");
		const result = await run("read", { path: target }, false);
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(ownerMessage("read", target));
	});

	it("blocks grep with no path when the cwd is the owner folder", async () => {
		const { run } = guard();
		const result = await run("grep", {}, false, OWNER_DIR);
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(ownerMessage("grep", "."));
	});

	it.each(["grep", "find"])("%s rooted at the parent of the owner folder is blocked as an ancestor with UI and no dialog", async (tool) => {
		const { run, select } = guard();
		const result = await run(tool, { path: PARENT_DIR }, true);
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(ancestorMessage(tool, PARENT_DIR));
		expect(select).not.toHaveBeenCalled();
	});

	it.each(["grep", "find"])("%s rooted at the parent of the owner folder is blocked the same way without UI", async (tool) => {
		const { run } = guard();
		const result = await run(tool, { path: PARENT_DIR }, false);
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(ancestorMessage(tool, PARENT_DIR));
	});

	it.each(["grep", "find"])("%s with no path whose cwd is the parent folder is blocked", async (tool) => {
		const { run } = guard();
		const result = await run(tool, {}, false, PARENT_DIR);
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(ancestorMessage(tool, "."));
	});

	it.each(["read", "write", "edit"])("%s on the parent folder is not hard-blocked by the owner rule", async (tool) => {
		const { run } = guard();
		const result = await run(tool, { path: PARENT_DIR }, false);
		expect(result?.reason ?? "").not.toContain("software-factory owner folder");
	});

	it("does not hard-block ls rooted at the parent folder: it falls through to the normal flow", async () => {
		const { run } = guard();
		const result = await run("ls", { path: PARENT_DIR }, false);
		expect(result?.reason ?? "").not.toContain("software-factory owner folder");
		// Temp exemption off and no read reach: the normal outside-cwd flow blocks without UI.
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("requires approval");
	});

	it("does not hard-block the sibling folder: it falls through to the normal flow", async () => {
		const { run } = guard();
		const target = path.join(FAKE_HOME, ".local", "state", "software-factory", "other", "notes.md");
		const result = await run("read", { path: target }, false);
		expect(result?.reason ?? "").not.toContain("software-factory owner folder");
		// Temp exemption off and no read reach: the normal outside-cwd flow blocks without UI.
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("requires approval");
	});
});