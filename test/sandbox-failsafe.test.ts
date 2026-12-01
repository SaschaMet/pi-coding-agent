import { describe, expect, it } from "vitest";
import sandboxBashExtension from "../.pi/extensions/sandbox-bash.ts";
import sandboxFailsafeExtension from "../.pi/extensions/sandbox-failsafe.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// Same shape as Pi's event bus: emit runs subscribed handlers synchronously, so a reply set on the
// payload is visible right after emit returns.
function createBus() {
	const handlers = new Map<string, Array<(data: any) => unknown>>();
	return {
		on: (channel: string, handler: (data: any) => unknown) => {
			handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
			return () => undefined;
		},
		emit: (channel: string, data: unknown) => {
			for (const handler of handlers.get(channel) ?? []) void handler(data);
		},
	};
}

const PING = "sandbox-bash:loaded";

function setup(options: { sandboxLoaded: boolean }) {
	const pi = createFakePi();
	const bus = createBus();
	pi.events = bus;
	if (options.sandboxLoaded) bus.on(PING, (data: { loaded?: boolean }) => void (data.loaded = true));
	sandboxFailsafeExtension(pi as any);
	const toolCall = async (toolName: string, input: Record<string, unknown> = {}) =>
		pi.handlers.get("tool_call")![0]({ toolName, input }, { cwd: process.cwd() });
	const userBash = async () => pi.handlers.get("user_bash")![0]({ command: "ls" }, { cwd: process.cwd() });
	return { pi, bus, toolCall, userBash };
}

describe("sandbox fail-safe", () => {
	it("blocks a bash tool call when the sandbox extension did not load", async () => {
		const { toolCall } = setup({ sandboxLoaded: false });
		const result = await toolCall("bash", { command: "ls" });
		expect(result).toMatchObject({ block: true });
		expect(result.reason).toContain("the sandbox extension did not load");
		expect(result.reason).toContain("restart pi after fixing the load error");
	});

	it("blocks a user ! command when the sandbox extension did not load", async () => {
		const { userBash } = setup({ sandboxLoaded: false });
		const result = await userBash();
		expect(result.result.exitCode).toBe(1);
		expect(result.result.output).toContain("the sandbox extension did not load");
	});

	it("lets both through when the sandbox extension answers", async () => {
		const { toolCall, userBash } = setup({ sandboxLoaded: true });
		expect(await toolCall("bash", { command: "ls" })).toBeUndefined();
		expect(await userBash()).toBeUndefined();
	});

	it("never blocks other tools", async () => {
		const { toolCall } = setup({ sandboxLoaded: false });
		for (const name of ["read", "write", "edit", "grep", "git_worktree"]) {
			expect(await toolCall(name)).toBeUndefined();
		}
	});

	it("blocks when the event bus is unusable", async () => {
		const { pi, toolCall, userBash } = setup({ sandboxLoaded: true });
		pi.events = {
			on: () => undefined,
			emit: () => {
				throw new Error("bus down");
			},
		};
		expect(await toolCall("bash", { command: "ls" })).toMatchObject({ block: true });
		expect((await userBash()).result.exitCode).toBe(1);
	});

	it("checks at call time, not at load time", async () => {
		const pi = createFakePi();
		const bus = createBus();
		pi.events = bus;
		sandboxFailsafeExtension(pi as any);
		// The sandbox extension registers after the fail-safe, as with the opposite load order.
		bus.on(PING, (data: { loaded?: boolean }) => void (data.loaded = true));
		const result = await pi.handlers.get("tool_call")![0]({ toolName: "bash", input: {} }, { cwd: process.cwd() });
		expect(result).toBeUndefined();
	});

	it("the real sandbox extension answers the ping", () => {
		const pi = createFakePi();
		const bus = createBus();
		pi.events = bus;
		sandboxBashExtension(pi as any);
		const reply: { loaded?: boolean } = {};
		bus.emit(PING, reply);
		expect(reply.loaded).toBe(true);
	});
});

// The project copy of sandbox-bash stands down when a global twin exists, and an older global twin
// does not answer the ping. A project fail-safe that stayed armed there would block every bash call.
describe("sandbox fail-safe: project copy next to a global sandbox", () => {
	it("stands down when the global copy of the sandbox extension is the one that acts", async () => {
		const fs = await import("node:fs");
		const path = await import("node:path");
		const globalExtensions = path.join(process.env.PI_CODING_AGENT_DIR!, "extensions");
		fs.mkdirSync(globalExtensions, { recursive: true });
		fs.writeFileSync(path.join(globalExtensions, "sandbox-bash.ts"), "// older global copy\n");
		try {
			const pi = createFakePi();
			pi.events = createBus();
			sandboxFailsafeExtension(pi as any);
			expect(pi.handlers.get("tool_call") ?? []).toHaveLength(0);
			expect(pi.handlers.get("user_bash") ?? []).toHaveLength(0);
		} finally {
			fs.rmSync(globalExtensions, { recursive: true, force: true });
		}
	});

	it("acts when no global twin exists (empty agent dir)", async () => {
		const fs = await import("node:fs");
		const path = await import("node:path");
		const globalExtensions = path.join(process.env.PI_CODING_AGENT_DIR!, "extensions");
		fs.rmSync(path.join(globalExtensions, "sandbox-bash.ts"), { force: true });
		const pi = createFakePi();
		pi.events = createBus();
		sandboxFailsafeExtension(pi as any);
		expect(pi.handlers.get("tool_call") ?? []).toHaveLength(1);
		expect(pi.handlers.get("user_bash") ?? []).toHaveLength(1);
	});

	it("the global copy never stands down, even with a sandbox-bash.ts next to it and a symlinked agent dir", async () => {
		const fs = await import("node:fs");
		const os = await import("node:os");
		const path = await import("node:path");
		const realDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "failsafe-agent-"));
		const linkDir = `${realDir}-link`;
		fs.symlinkSync(realDir, linkDir);
		const globalExtensions = path.join(realDir, "extensions");
		fs.mkdirSync(globalExtensions, { recursive: true });
		const copy = path.join(globalExtensions, "sandbox-failsafe.ts");
		fs.copyFileSync(path.join(import.meta.dirname, "../.pi/extensions/sandbox-failsafe.ts"), copy);
		fs.writeFileSync(path.join(globalExtensions, "sandbox-bash.ts"), "// global sandbox\n");
		const savedDir = process.env.PI_CODING_AGENT_DIR;
		// The agent dir is given through a symlink while the loader reports the resolved file path.
		process.env.PI_CODING_AGENT_DIR = linkDir;
		try {
			const mod = await import(/* @vite-ignore */ copy);
			const pi = createFakePi();
			pi.events = createBus();
			mod.default(pi as any);
			expect(pi.handlers.get("tool_call") ?? []).toHaveLength(1);
			expect(pi.handlers.get("user_bash") ?? []).toHaveLength(1);
		} finally {
			process.env.PI_CODING_AGENT_DIR = savedDir;
			fs.rmSync(linkDir, { force: true });
			fs.rmSync(realDir, { recursive: true, force: true });
		}
	});
});
