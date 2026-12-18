import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import configWriteGuardExtension from "../.pi/extensions/config-write-guard.ts";
import readBoundaryGuardExtension from "../.pi/extensions/read-boundary-guard.ts";
import sandboxBashExtension from "../.pi/extensions/sandbox-bash.ts";
import securityGuardExtension from "../.pi/extensions/security-guard.ts";
import { SUBAGENT_TAG } from "../.pi/extensions/lib/subagent-tag.ts";
import {
	isUnguarded,
	resetUnguardedState,
	setUnguarded,
	shouldStandDown,
	UNGUARDED_NO,
	UNGUARDED_YES,
} from "../.pi/extensions/lib/unguarded.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";

// Synthetic fixture: an Agent tool whose sourceInfo names pi-subagents, the proof a human
// session owns.
const subagentsTool = {
	name: "Agent",
	sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" },
};

const sandboxBashPath = path.resolve(import.meta.dirname, "../.pi/extensions/sandbox-bash.ts");

// The env markers that make a session an agent session: the suites must not see an ambient
// marker (a cmux lead's own shell holds them), or the human proof fails for every fixture.
const MARKER_ENV = ["WB_WORKER", "CMUX_PI_HOOKS_DISABLED", "CMUX_PI_LEAD", "PI_AGENT_SPAWNED"] as const;
const savedEnv: Record<string, string | undefined> = {};

let base: string;
let binDir: string;
let projectDir: string;

// Stands in for nono: drops "-s run --profile <file> --allow-cwd --" and runs the rest,
// marking the output.
function installFakeNono(): void {
	fs.writeFileSync(
		path.join(binDir, "nono"),
		'#!/bin/bash\necho "NONO-WRAPPED profile=$4 runtime=$SANDBOX_RUNTIME"\nshift 6\nexec "$@"\n',
		{ mode: 0o755 },
	);
}

beforeEach(async () => {
	base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unguarded-")));
	binDir = path.join(base, "bin");
	projectDir = path.join(base, "project");
	fs.mkdirSync(binDir);
	fs.mkdirSync(projectDir);
	fs.mkdirSync(path.join(projectDir, ".pi", "extensions"), { recursive: true });
	fs.writeFileSync(path.join(projectDir, ".pi", "extensions", "a.ts"), "// ext\n");
	installFakeNono();
	for (const name of [...MARKER_ENV, "PI_CODING_AGENT_DIR", "PI_NONO_PROFILE", "PI_NONO_LOCAL", "PI_DELEGATIONS_DIR", "PATH", "TMPDIR", "CMUX_SOCKET_PATH"]) {
		savedEnv[name] = process.env[name];
	}
	for (const name of MARKER_ENV) delete process.env[name];
	process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
	process.env.PATH = `${binDir}:/usr/bin:/bin`;
	// The fake nono must sit outside every writable root, and the system temp folder is one.
	process.env.TMPDIR = path.join(base, "tmp");
	fs.mkdirSync(process.env.TMPDIR);
	process.env.PI_NONO_LOCAL = path.join(base, "pi-local.json");
	process.env.PI_DELEGATIONS_DIR = path.join(base, "delegations");
	fs.mkdirSync(process.env.PI_DELEGATIONS_DIR);
	delete process.env.PI_NONO_PROFILE;
	delete process.env.CMUX_SOCKET_PATH;
	resetUnguardedState();
});

afterEach(() => {
	resetUnguardedState();
	for (const [name, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	fs.rmSync(base, { recursive: true, force: true });
});

describe("unguarded state", () => {
	it("defaults to false", () => {
		expect(isUnguarded()).toBe(false);
	});

	it("records the human's yes and clears it again", () => {
		setUnguarded(true);
		expect(isUnguarded()).toBe(true);
		setUnguarded(false);
		expect(isUnguarded()).toBe(false);
		setUnguarded(true);
		resetUnguardedState();
		expect(isUnguarded()).toBe(false);
	});
});

describe("shouldStandDown", () => {
	it("stands down for a top-level session with a readable untagged prompt", () => {
		setUnguarded(true);
		expect(shouldStandDown({ getSystemPrompt: () => "You are pi." })).toBe(true);
	});

	it("does not stand down for a subagent even when the fact is set", () => {
		setUnguarded(true);
		expect(shouldStandDown({ getSystemPrompt: () => `${SUBAGENT_TAG}Explore"/>` })).toBe(false);
	});

	it("does not stand down when the fact is off", () => {
		expect(shouldStandDown({ getSystemPrompt: () => "You are pi." })).toBe(false);
	});

	it("fails closed: an unreadable prompt counts as a subagent", () => {
		setUnguarded(true);
		expect(shouldStandDown({})).toBe(false);
		expect(shouldStandDown({ getSystemPrompt: () => undefined })).toBe(false);
		expect(shouldStandDown({ getSystemPrompt: () => 42 })).toBe(false);
		expect(
			shouldStandDown({
				getSystemPrompt: () => {
					throw new Error("boom");
				},
			}),
		).toBe(false);
	});
});

describe("the three guards stand down only for the confirmed top-level session", () => {
	const topCtx = (): Record<string, unknown> => ({ cwd: projectDir, hasUI: false, getSystemPrompt: () => "You are pi." });
	const subCtx = (): Record<string, unknown> => ({ cwd: projectDir, hasUI: false, getSystemPrompt: () => `${SUBAGENT_TAG}Explore"/>` });

	function toolCallHandler(extension: (pi: never) => void) {
		const pi = createFakePi();
		extension(asExtensionAPI(pi) as never);
		const handlers = pi.handlers.get("tool_call") ?? [];
		expect(handlers).toHaveLength(1);
		return handlers[0] as (event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>;
	}

	it("security-guard lets a .env read through and blocks it again for a subagent", async () => {
		const handler = toolCallHandler(securityGuardExtension);
		const event = { toolName: "read", input: { path: ".env" } };
		// A normal session blocks the read.
		expect((await handler(event, topCtx()))?.block).toBe(true);
		// The confirmed session stands the guard down.
		setUnguarded(true);
		expect(await handler(event, topCtx())).toBeUndefined();
		// A subagent in the same process decides as in a normal agent session.
		expect((await handler(event, subCtx()))?.block).toBe(true);
	});

	it("read-boundary-guard lets the factory-owner write through and blocks it again for a subagent", async () => {
		const handler = toolCallHandler(readBoundaryGuardExtension);
		// The factory-owner folder is refused for every session, before any boundary check.
		const event = { toolName: "write", input: { path: path.join(os.homedir(), ".local", "state", "software-factory", "owner", "x.md") } };
		expect((await handler(event, topCtx()))?.block).toBe(true);
		setUnguarded(true);
		expect(await handler(event, topCtx())).toBeUndefined();
		expect((await handler(event, subCtx()))?.block).toBe(true);
	});

	it("config-write-guard lets a protected write through and blocks it again for a subagent", async () => {
		const handler = toolCallHandler(configWriteGuardExtension);
		const event = { toolName: "write", input: { path: path.join(projectDir, ".pi", "extensions", "a.ts") } };
		expect((await handler(event, topCtx()))?.block).toBe(true);
		setUnguarded(true);
		expect(await handler(event, topCtx())).toBeUndefined();
		expect((await handler(event, subCtx()))?.block).toBe(true);
	});
});

describe("the startup question in a flagged human session", () => {
	function setupFlaggedSandbox(answer: () => Promise<string | undefined>) {
		const fake = createFakePi({ flags: { "no-sandbox": true } });
		fake.exec = vi.fn(async (command: string, args: string[]) =>
			command === "git"
				? { stdout: "", stderr: "", code: 128, killed: false }
				: args.includes("--version")
					? { stdout: "nono 0.82.0\n", stderr: "", code: 0, killed: false }
					: { stdout: "", stderr: "", code: 0, killed: false },
		);
		fake.getAllTools = () => [{ name: "bash", sourceInfo: { path: sandboxBashPath } }, subagentsTool];
		sandboxBashExtension(asExtensionAPI(fake));
		const ui: any = createFakeUi();
		ui.select = vi.fn(answer);
		const ctx = { cwd: projectDir, hasUI: true, mode: "tui", ui, getSystemPrompt: () => "You are pi." };
		const start = () => Promise.all((fake.handlers.get("session_start") ?? []).map((h) => h({}, ctx)));
		const lastStatus = () => ui.setStatus.mock.calls.at(-1)?.[1] as string | undefined;
		return { fake, ui, ctx, start, lastStatus };
	}

	const answers: Array<[string, () => Promise<string | undefined>]> = [
		["the no option", () => Promise.resolve(UNGUARDED_NO)],
		["dismissed", () => Promise.resolve(undefined)],
		["the select throws", () => Promise.reject(new Error("the dialog could not open"))],
	];

	it.each(answers)("keeps sandbox and guards on when the question is %s", async (_name, answer) => {
		const s = setupFlaggedSandbox(answer);
		await s.start();
		expect(s.ui.select).toHaveBeenCalledTimes(1);
		// The sandbox stays ON and usable, not merely "not off": a blocked sandbox would
		// pass a weaker assertion even if the throw escaped the question handler.
		expect(s.lastStatus()).toBe("sandbox: nono");
		expect(isUnguarded()).toBe(false);
		// The session is told the sandbox stays on: a warning is reported.
		expect(s.ui.notify.mock.calls.length).toBeGreaterThan(0);
	});

	it("a confirmed session restricts no tools", async () => {
		const s = setupFlaggedSandbox(async () => UNGUARDED_YES);
		const setActiveTools = vi.fn(s.fake.setActiveTools);
		s.fake.setActiveTools = setActiveTools;
		await s.start();
		expect(s.ui.select).toHaveBeenCalledTimes(1);
		expect(isUnguarded()).toBe(true);
		expect(setActiveTools).not.toHaveBeenCalled();
		expect(s.fake.getActiveTools()).toEqual([]);
	});
});