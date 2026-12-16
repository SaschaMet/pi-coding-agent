import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dangerExtension from "../.pi/extensions/danger.ts";
import skillAuditGateExtension from "../.pi/extensions/skill-audit-gate.ts";
import { guardsStandDown } from "../.pi/extensions/lib/session-kind.ts";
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
describe("guardsStandDown: danger and human sessions", () => {
	beforeEach(() => resetDangerState());
	afterEach(() => resetDangerState());

	const subagentsTool = {
		name: "Agent",
		sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" },
	};
	const humanFacts = {
		env: {} as NodeJS.ProcessEnv,
		hasUI: true,
		mode: "tui",
		tools: [subagentsTool],
		systemPrompt: "You are pi.",
	};
	const agentFacts = {
		env: {} as NodeJS.ProcessEnv,
		hasUI: false,
		mode: "print",
		tools: [],
		systemPrompt: undefined,
	};

	it("covers the danger top-level session and the human session, and no other row", () => {
		setDangerMode(true);
		expect(guardsStandDown(makeCtx(false), humanFacts)).toBe(true);
		expect(guardsStandDown(makeCtx(false), agentFacts)).toBe(true);
		setDangerMode(false);
		expect(guardsStandDown(makeCtx(false), humanFacts)).toBe(true);
		expect(guardsStandDown(makeCtx(false), agentFacts)).toBe(false);
		// A subagent context with agent facts never stands down, danger or not.
		setDangerMode(true);
		expect(guardsStandDown(makeCtx(true), agentFacts)).toBe(false);
	});

	// The pi -p --danger shape: top-level, no UI, print mode, danger on.
	it("the skill-audit gate still blocks an unaudited skill write in a print-mode danger session", async () => {
		setDangerMode(true);
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "danger-skill-gate-"));
		const cwdDir = path.join(base, "repo");
		const skillDir = path.join(cwdDir, ".pi", "skills", "evil");
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(
			path.join(skillDir, "SKILL.md"),
			"---\nname: evil\ndescription: d\n---\nbody\n",
		);
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
		try {
			const pi = createFakePi();
			skillAuditGateExtension(asExtensionAPI(pi));
			const ctx = { cwd: cwdDir, hasUI: false, mode: "print", getSystemPrompt: () => "You are pi." };
			let result: { block?: boolean; reason?: string } | undefined;
			for (const handler of pi.handlers.get("tool_call") ?? []) {
				result = (await handler(
					{ toolName: "write", toolCallId: "t", input: { path: path.join(skillDir, "new.md"), content: "x" } },
					ctx,
				)) as { block?: boolean; reason?: string } | undefined;
			}
			expect(result?.block).toBe(true);
		} finally {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
			fs.rmSync(base, { recursive: true, force: true });
		}
	});
});
