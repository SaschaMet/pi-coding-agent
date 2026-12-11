import { beforeEach, describe, expect, it, vi } from "vitest";
import dangerExtension from "../.pi/extensions/danger.ts";
import {
	isDangerMode,
	setDangerMode,
	shouldStandDown,
	resetDangerState,
} from "../.pi/extensions/lib/danger.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";

// The tag pi-subagents writes into every child prompt (lib/subagent-tag.ts).
const SUBAGENT_PROMPT = '<active_agent name="worker">';
const TOP_LEVEL_PROMPT = "You are a coding agent. No subagent tag here.";

function setupDanger(flags: Record<string, boolean | string> = {}) {
	resetDangerState();
	const pi = createFakePi({ flags });
	dangerExtension(asExtensionAPI(pi));
	return pi;
}

// A ctx whose getSystemPrompt decides isSubagentContext; ui.confirm is mocked true.
function makeCtx(subagent = false) {
	return {
		cwd: process.cwd(),
		hasUI: true,
		abort: vi.fn(),
		ui: { ...createFakeUi(), confirm: vi.fn(async () => true) },
		getSystemPrompt: () => (subagent ? SUBAGENT_PROMPT : TOP_LEVEL_PROMPT),
	};
}

function fire(pi: ReturnType<typeof setupDanger>, event: string, ctx: unknown) {
	return async (payload: unknown = {}) => {
		for (const handler of pi.handlers.get(event) ?? []) await handler(payload, ctx);
	};
}

describe("danger mode: shouldStandDown isolation", () => {
	beforeEach(() => resetDangerState());

	it("stands down for a top-level session when danger is on", () => {
		setDangerMode(true);
		expect(shouldStandDown(makeCtx(false))).toBe(true);
	});

	it("does NOT stand down for a subagent even when danger is on", () => {
		setDangerMode(true);
		expect(shouldStandDown(makeCtx(true))).toBe(false);
	});

	it("does not stand down when danger is off", () => {
		setDangerMode(false);
		expect(shouldStandDown(makeCtx(false))).toBe(false);
	});

	it("fails closed: an unreadable prompt counts as a subagent (guards stay on)", () => {
		setDangerMode(true);
		expect(shouldStandDown({})).toBe(false);
		expect(shouldStandDown({ getSystemPrompt: () => undefined })).toBe(false);
		expect(shouldStandDown({ getSystemPrompt: () => 42 })).toBe(false);
	});
});

describe("danger mode: activation", () => {
	beforeEach(() => resetDangerState());

	it("/danger refuses in a subagent context and changes nothing", async () => {
		const pi = setupDanger();
		await pi.commands.get("danger")!.handler("", makeCtx(true));
		expect(isDangerMode()).toBe(false);
		expect(pi.getActiveTools()).toEqual([]);
	});

	it("/danger activates on confirm: danger on, tools bash + Agent + codemode", async () => {
		const pi = setupDanger();
		await pi.commands.get("danger")!.handler("", makeCtx(false));
		expect(isDangerMode()).toBe(true);
		expect(pi.getActiveTools()).toEqual(["bash", "Agent", "codemode"]);
	});

	it("/danger does nothing when the confirm is declined", async () => {
		const pi = setupDanger();
		const ctx = makeCtx(false);
		ctx.ui.confirm = vi.fn(async () => false);
		await pi.commands.get("danger")!.handler("", ctx);
		expect(isDangerMode()).toBe(false);
		expect(pi.getActiveTools()).toEqual([]);
	});

	it("--danger activates on session_start", async () => {
		const pi = setupDanger({ danger: true });
		await fire(pi, "session_start", makeCtx(false))();
		expect(isDangerMode()).toBe(true);
		expect(pi.getActiveTools()).toEqual(["bash", "Agent", "codemode"]);
	});

	it("a session without the flag stays guarded with unrestricted tools (resume)", async () => {
		const pi = setupDanger();
		await fire(pi, "session_start", makeCtx(false))();
		expect(isDangerMode()).toBe(false);
		expect(pi.getActiveTools()).toEqual([]);
	});
});

describe("danger mode: before_agent_start re-assert", () => {
	beforeEach(() => resetDangerState());

	it("re-asserts bash + Agent + codemode once after a competing tools restore", async () => {
		const pi = setupDanger({ danger: true });
		const ctx = makeCtx(false);
		await fire(pi, "session_start", ctx)();
		// Simulate tools.ts restoring a stale selection after activation.
		pi.setActiveTools(["read", "write", "edit"]);
		await fire(pi, "before_agent_start", ctx)();
		expect(pi.getActiveTools()).toEqual(["bash", "Agent", "codemode"]);
	});

	it("does not re-assert again, so a mid-session /tools change sticks", async () => {
		const pi = setupDanger({ danger: true });
		const ctx = makeCtx(false);
		await fire(pi, "session_start", ctx)();
		await fire(pi, "before_agent_start", ctx)();
		pi.setActiveTools(["read"]);
		await fire(pi, "before_agent_start", ctx)();
		expect(pi.getActiveTools()).toEqual(["read"]);
	});
});