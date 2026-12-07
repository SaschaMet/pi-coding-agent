import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { checkPatch } from "../.pi/extensions/lib/package-patches.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// The gate and role seams live in local patches on the installed pi-subagents
// copy. The tests import the installed, patched sources directly.
const PKG = path.resolve(import.meta.dirname, "../.pi/npm/node_modules/@tintinweb/pi-subagents");
const installed = fs.existsSync(path.join(PKG, "src/workflow/host.ts"));
// A skip is not a pass: the reason is printed so a skipped run is visible in the gate output.
if (!installed) process.stderr.write("\nSKIPPED: workflow gate guard (pi-subagents not installed under .pi/npm)\n");

const GATE_POLICY_KEY = Symbol.for("pi.extensions.workflow-guard.gate-policy");
const SPAWN_MODEL_KEY = Symbol.for("pi.extensions.model-roles-guard.spawn-model");
const MANAGER_KEY = Symbol.for("pi-subagents:manager");

const RESEARCH_MODEL = { provider: "openrouter", id: "z-ai/glm-5.3-flash", name: "glm-5.3-flash" };
const GLM_53 = { provider: "zai", id: "glm-5.3", name: "glm-5.3" };

type SpawnModelVerdict = { kind: "pass" } | { kind: "fill"; model: string; thinking: string } | { kind: "block"; reason: string };

const spawnCalls: unknown[][] = [];

// Filled in beforeAll from the installed, patched package.
let createWorkflowHost: (deps: any) => any;
let applyRoleModel: (type: string, options: any, modelRegistry: unknown) => any;
let workerSource: string;
let subagentsExtension: (pi: unknown) => void;
let AgentManager: any;

function installFakeSpawnModel(fn: (req: { agentType?: string; model?: string; thinking?: string; isolated?: unknown; inheritContext?: unknown; caller: string }) => SpawnModelVerdict): void {
	Object.defineProperty(globalThis, SPAWN_MODEL_KEY, { value: fn, configurable: true, writable: true, enumerable: false });
}

function passSpawnModel(): void {
	installFakeSpawnModel(() => ({ kind: "pass" }));
}

afterEach(() => {
	// Only the two hook keys this file owns; the extension's dispatchers are
	// non-configurable and never deleted.
	delete (globalThis as Record<symbol, unknown>)[GATE_POLICY_KEY];
	delete (globalThis as Record<symbol, unknown>)[SPAWN_MODEL_KEY];
	spawnCalls.length = 0;
});

function fakeRegistry(models: Array<{ provider: string; id: string; name?: string }>) {
	return {
		getAvailable: () => models,
		getAll: () => models,
		find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
	};
}

function makeRecord(id = "wf-agent-1") {
	return {
		id,
		type: "general-purpose",
		status: "completed",
		result: "done",
		toolUses: 0,
		lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
	};
}

function makeHost(overrides: { gateTimeoutMs?: number; signal?: AbortSignal; models?: Array<{ provider: string; id: string; name?: string }> } = {}) {
	const exec = vi.fn(async () => ({ code: 0, stdout: "", stderr: "", killed: false }));
	const manager = {
		spawnAndWait: async (_pi: unknown, _ctx: unknown, type: string, prompt: string, options: Record<string, unknown>, onSpawned?: (id: string) => void) => {
			spawnCalls.push([type, prompt, options]);
			onSpawned?.("wf-agent-1");
			if (typeof options.onBeforeWorktreeCleanup === "function") {
				await (options.onBeforeWorktreeCleanup as (path: string) => Promise<void>)("/work/wt");
			}
			return { record: makeRecord() };
		},
		getRecord: () => makeRecord(),
		abort: () => {},
		resume: async () => undefined,
	};
	const ctx = {
		cwd: "/work",
		model: { provider: "parent", id: "model" },
		modelRegistry: fakeRegistry(overrides.models ?? [RESEARCH_MODEL, GLM_53]),
		ui: { notify: vi.fn() },
		getSystemPrompt: () => "lead prompt",
	};
	const host = createWorkflowHost({
		pi: { exec } as never,
		ctx: ctx as never,
		manager: manager as never,
		...(overrides.gateTimeoutMs === undefined ? {} : { gateTimeoutMs: overrides.gateTimeoutMs }),
		...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
	});
	return { host, exec };
}

function installGatePolicy(fn: (req: { command: string; cwd: string; ctx: unknown; signal?: AbortSignal }) => Promise<unknown>): void {
	Object.defineProperty(globalThis, GATE_POLICY_KEY, { value: fn, configurable: true, writable: true, enumerable: false });
}

describe.skipIf(!installed)("workflow gate guard package patches", () => {
	// The sandbox denies writes to the installed package (it sits behind the .pi/npm
	// symlink into the main checkout), so the tests build a patched copy: the
	// pristine src with every patch applied, node_modules linked so the package's
	// bare imports resolve. A copy that already carries a patch skips it.
	let patchedSrc = "";
	let patchedRoot = "";

	beforeAll(async () => {
		patchedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wf-guard-pkg-"));
		fs.cpSync(path.join(PKG, "src"), path.join(patchedRoot, "src"), { recursive: true });
		fs.cpSync(path.join(PKG, "package.json"), path.join(patchedRoot, "package.json"));
		// The package's bare imports resolve from two trees: the repo's node_modules
		// (pi-coding-agent and friends) and .pi/npm/node_modules (the package's own
		// deps like ajv). Link the union so the copy resolves like the real package.
		const nodeModules = path.join(patchedRoot, "node_modules");
		fs.mkdirSync(nodeModules);
		for (const source of [path.resolve(import.meta.dirname, "../node_modules"), path.join(PKG, "../..")]) {
			for (const entry of fs.readdirSync(source)) {
				const target = path.join(nodeModules, entry);
				if (!fs.existsSync(target)) fs.symlinkSync(path.join(source, entry), target);
			}
		}
		const patchDir = path.resolve(import.meta.dirname, "../.pi/patches/@tintinweb/pi-subagents");
		for (const name of ["prompt-forwarding", "spawn-role-model", "workflow-gate-guard"]) {
			const file = path.join(patchDir, `${name}.patch`);
			try {
				execFileSync("git", ["apply", file], { cwd: patchedRoot, encoding: "utf8" });
			} catch {
				// Already applied in the installed tree the copy came from.
				execFileSync("git", ["apply", "-R", "--check", file], { cwd: patchedRoot, encoding: "utf8" });
			}
		}
		patchedSrc = path.join(patchedRoot, "src");
		({ createWorkflowHost } = (await import(path.join(patchedSrc, "workflow/host.ts"))) as never);
		({ applyRoleModel } = (await import(path.join(patchedSrc, "local-role-hook.ts"))) as never);
		({ WORKER_SOURCE: workerSource } = (await import(path.join(patchedSrc, "workflow/worker-source.ts"))) as never);
		({ default: subagentsExtension } = (await import(path.join(patchedSrc, "index.ts"))) as never);
		({ AgentManager } = (await import(path.join(patchedSrc, "agent-manager.ts"))) as never);
	}, 60_000);

	afterAll(() => {
		if (patchedRoot) fs.rmSync(patchedRoot, { recursive: true, force: true });
	});

	it("fails closed without a policy", async () => {
		passSpawnModel();
		const { host, exec } = makeHost();

		const direct = await host.runGate("npm test", { cwd: "/work/wt" });
		expect(direct.ok).toBe(false);
		expect(direct.output).toMatch(/^Gate refused: no workflow gate policy/);

		const spawned = await host.spawnAgent({ agentId: "a1", prompt: "p", gate: "npm test" });
		expect(spawned.ok).toBe(true);
		expect(spawned.gate?.ok).toBe(false);
		expect(spawned.gate?.output).toMatch(/^Gate refused: no workflow gate policy/);

		expect(exec).not.toHaveBeenCalled();
	});

	it("refuses on every non-allow verdict", async () => {
		passSpawnModel();
		const { host, exec } = makeHost();
		const cases: Array<[string, () => Promise<unknown>]> = [
			["an explicit refusal", async () => ({ allow: false, reason: "no" })],
			["a throw", async () => { throw new Error("boom"); }],
			["a missing file", async () => ({ allow: true, args: ["/bin/true"] })],
			["an empty file", async () => ({ allow: true, file: "", args: ["/bin/true"] })],
			["a relative file", async () => ({ allow: true, file: "rel/bin", args: ["/bin/true"] })],
			["a non-string arg", async () => ({ allow: true, file: "/bin/true", args: [42] })],
			["a missing args list", async () => ({ allow: true, file: "/bin/true" })],
		];
		for (const [name, policy] of cases) {
			installGatePolicy(policy);
			const result = await host.runGate("npm test", { cwd: "/work/wt" });
			expect(result.ok, name).toBe(false);
			expect(result.output, name).toMatch(/^Gate refused: /);
		}
		expect(exec).not.toHaveBeenCalled();
	});

	it("a hung policy cannot hang the gate", async () => {
		passSpawnModel();
		installGatePolicy(() => new Promise(() => {}));
		const { host, exec } = makeHost({ gateTimeoutMs: 50 });

		const started = Date.now();
		const result = await host.runGate("npm test", { cwd: "/work/wt" });
		expect(result.ok).toBe(false);
		expect(result.output).toMatch(/^Gate refused: /);
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(exec).not.toHaveBeenCalled();

		// An aborted run refuses at once.
		const controller = new AbortController();
		controller.abort();
		const { host: abortedHost, exec: abortedExec } = makeHost({ signal: controller.signal });
		const aborted = await abortedHost.runGate("npm test", { cwd: "/work/wt" });
		expect(aborted.ok).toBe(false);
		expect(abortedExec).not.toHaveBeenCalled();
	});

	it("runs the hook's argv on both routes", async () => {
		passSpawnModel();
		const argv = { allow: true, file: "/usr/bin/env", args: ["-u", "GH_TOKEN", "/bin/sh", "-c", "npm test"] };
		installGatePolicy(async () => argv);

		const { host, exec } = makeHost();
		const direct = await host.runGate("npm test", { cwd: "/work/wt" });
		expect(direct.ok).toBe(true);
		expect(exec).toHaveBeenCalledWith("/usr/bin/env", ["-u", "GH_TOKEN", "/bin/sh", "-c", "npm test"], {
			cwd: "/work/wt",
			timeout: 10 * 60_000,
		});

		const spawned = await host.spawnAgent({ agentId: "a1", prompt: "p", gate: "npm test" });
		expect(spawned.ok).toBe(true);
		expect(spawned.gate?.ok).toBe(true);
		expect(exec).toHaveBeenCalledWith("/usr/bin/env", ["-u", "GH_TOKEN", "/bin/sh", "-c", "npm test"], {
			cwd: "/work/wt",
			timeout: 10 * 60_000,
		});
	});

	it("workflow role fill", async () => {
		installFakeSpawnModel((req) => {
			if (typeof req.agentType === "string" && req.agentType.trim().toLowerCase() === "research") {
				return { kind: "fill", model: "openrouter/z-ai/glm-5.3-flash", thinking: "low" };
			}
			return { kind: "pass" };
		});
		const { host } = makeHost();

		for (const agentType of ["research", "Research ", " research"]) {
			const result = await host.spawnAgent({ agentId: "a1", prompt: "p", agentType });
			expect(result.ok, agentType).toBe(true);
		}
		expect(spawnCalls).toHaveLength(3);
		for (const call of spawnCalls) {
			const options = (call as unknown[])[2] as Record<string, unknown>;
			expect(options.model).toEqual(RESEARCH_MODEL);
			expect(options.thinkingLevel).toBe("low");
		}
	});

	it("refuses out-of-role models", async () => {
		installFakeSpawnModel((req) => {
			if (req.model === "zai/glm-5.3") return { kind: "block", reason: "model zai/glm-5.3 is not an option of role research" };
			return { kind: "pass" };
		});
		const { host } = makeHost();

		const blocked = await host.spawnAgent({ agentId: "a1", prompt: "p", agentType: "research", model: "zai/glm-5.3" });
		expect(blocked.ok).toBe(false);
		expect(blocked.error).toMatch(/not an option of role research/);
		expect(spawnCalls).toHaveLength(0);

		// A fuzzy alias the policy let through still fails: resolveModel cannot
		// resolve "haiku" against the registry, and a named model must resolve.
		const fuzzy = await host.spawnAgent({ agentId: "a1", prompt: "p", agentType: "general-purpose", model: "haiku" });
		expect(fuzzy.ok).toBe(false);
		expect(spawnCalls).toHaveLength(0);
	});

	it("role resolver fails closed", async () => {
		// No spawn-model hook installed.
		const { host } = makeHost();

		const result = await host.spawnAgent({ agentId: "a1", prompt: "p", agentType: "research" });
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/no spawn model policy/);
		expect(spawnCalls).toHaveLength(0);
	});

	it("no fuzzy model, any caller", async () => {
		// Only glm-5.3-flash is available; "zai/glm-5.3" fuzzy-resolves to it.
		const { host } = makeHost({ models: [RESEARCH_MODEL] });

		// A non-role type with an explicit model the policy passed.
		installFakeSpawnModel(() => ({ kind: "pass" }));
		const named = await host.spawnAgent({ agentId: "a1", prompt: "p", agentType: "sf-check", model: "zai/glm-5.3" });
		expect(named.ok).toBe(false);
		expect(named.error).toMatch(/not available as named/);

		// A role fill that resolves to a neighbour.
		installFakeSpawnModel(() => ({ kind: "fill", model: "zai/glm-5.3", thinking: "low" }));
		const filled = await host.spawnAgent({ agentId: "a1", prompt: "p", agentType: "research" });
		expect(filled.ok).toBe(false);
		expect(filled.error).toMatch(/not available as named/);
		expect(spawnCalls).toHaveLength(0);
	});

	it("patch state", () => {
		const agentDir = path.resolve(import.meta.dirname, "../.pi");
		const repoRoot = path.resolve(import.meta.dirname, "..");
		for (const name of ["prompt-forwarding", "spawn-role-model", "workflow-gate-guard"]) {
			const file = path.join(agentDir, "patches/@tintinweb/pi-subagents", `${name}.patch`);
			const text = fs.readFileSync(file, "utf8");
			expect(text, name).toMatch(/^Purpose: .+$/m);
			expect(text, name).toMatch(/^Reviewed-Version: 0\.26\.3$/m);
			const status = checkPatch(agentDir, file, repoRoot);
			// "needed" means the apply step has not run in this environment yet;
			// "conflict" or "absent" is a real failure.
			expect(["applied", "needed"], name).toContain(status.state);
			expect(status.reviewDue, name).toBe(false);
		}
	});

	it("each patch applies alone to the pristine package", () => {
		const agentDir = path.resolve(import.meta.dirname, "../.pi");
		const patchDir = path.join(agentDir, "patches/@tintinweb/pi-subagents");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-guard-pristine-"));
		try {
			// Pristine = the installed tree with every applied patch reversed,
			// newest first (the reverse of the sorted apply order).
			fs.cpSync(path.join(PKG, "src"), path.join(tmp, "src"), { recursive: true });
			for (const name of ["workflow-gate-guard", "spawn-role-model", "prompt-forwarding"]) {
				const file = path.join(patchDir, `${name}.patch`);
				try {
					execFileSync("git", ["apply", "-R", "--check", file], { cwd: tmp, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
					execFileSync("git", ["apply", "-R", file], { cwd: tmp, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
				} catch {
					// Not applied in the installed tree: the copy is already pristine.
				}
			}
			// Each applies alone to the pristine tree.
			for (const name of ["spawn-role-model", "workflow-gate-guard"]) {
				execFileSync("git", ["apply", "--check", path.join(patchDir, `${name}.patch`)], { cwd: tmp, encoding: "utf8" });
			}
			// All three apply in sorted order.
			for (const name of ["prompt-forwarding", "spawn-role-model", "workflow-gate-guard"]) {
				execFileSync("git", ["apply", path.join(patchDir, `${name}.patch`)], { cwd: tmp, encoding: "utf8" });
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("programmatic role fill", async () => {
		installFakeSpawnModel((req) => {
			// The block first: a role type with an out-of-role model blocks, the
			// same order the real decideSpawnModel applies.
			if (req.isolated === true || req.inheritContext === true) {
				return { kind: "block", reason: "role research has its own system prompt; drop the flag" };
			}
			if (req.model === "zai/glm-5.3") return { kind: "block", reason: "model zai/glm-5.3 is not an option of role research" };
			if (typeof req.agentType === "string" && req.agentType.trim().toLowerCase() === "research") {
				return { kind: "fill", model: "openrouter/z-ai/glm-5.3-flash", thinking: "low" };
			}
			return { kind: "pass" };
		});
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "wf-guard-factory-"));
		const spawnSpy = vi
			.spyOn(AgentManager.prototype, "spawn")
			.mockImplementation((...args: unknown[]) => {
				spawnCalls.push(args);
				return "fake-id-1";
			});
		const awaitSpy = vi.spyOn(AgentManager.prototype, "awaitStartup").mockResolvedValue(undefined);
		try {
			const listeners = new Map<string, Array<(data: unknown) => void>>();
			const bus = {
				on: (event: string, handler: (data: unknown) => void) => {
					const list = listeners.get(event) ?? [];
					list.push(handler);
					listeners.set(event, list);
					return () => listeners.set(event, (listeners.get(event) ?? []).filter((h) => h !== handler));
				},
				emit: (event: string, data: unknown) => {
					for (const handler of listeners.get(event) ?? []) handler(data);
				},
			};
			const pi = { ...createFakePi(), events: bus, getFlag: () => undefined, getAllTools: () => [], registerEntryRenderer: () => undefined };
			subagentsExtension(pi);
			const registry = (globalThis as Record<symbol, unknown>)[MANAGER_KEY] as { spawn: (...args: unknown[]) => string } | undefined;
			expect(registry).toBeDefined();
			const ctx = {
				cwd,
				hasUI: false,
				mode: "print",
				modelRegistry: fakeRegistry([RESEARCH_MODEL, GLM_53]),
				ui: { notify: vi.fn() },
				getSystemPrompt: () => "lead prompt",
			};

			// The manager registry funnel (the same spawnTopLevel the RPC uses).
			const id = registry!.spawn(pi, ctx, "research", "do it", {});
			expect(id).toBe("fake-id-1");
			expect(spawnCalls).toHaveLength(1);
			let options = (spawnCalls[0] as unknown[])[4] as Record<string, unknown>;
			expect(options.model).toEqual(RESEARCH_MODEL);
			expect(options.thinkingLevel).toBe("low");

			// The RPC funnel: session_start wires the handlers, then a spawn.
			spawnCalls.length = 0;
			for (const handler of pi.handlers.get("session_start") ?? []) {
				await handler({}, ctx);
			}
			const replies: Array<Record<string, unknown>> = [];
			bus.on("subagents:rpc:spawn:reply:r1", (reply) => replies.push(reply as Record<string, unknown>));
			bus.on("subagents:rpc:spawn:reply:r2", (reply) => replies.push(reply as Record<string, unknown>));
			bus.on("subagents:rpc:spawn:reply:r3", (reply) => replies.push(reply as Record<string, unknown>));
			bus.on("subagents:rpc:spawn:reply:r4", (reply) => replies.push(reply as Record<string, unknown>));
			bus.emit("subagents:rpc:spawn", { requestId: "r1", type: "research", prompt: "do it", options: {} });
			await vi.waitFor(() => expect(replies).toHaveLength(1));
			expect(replies[0].success).toBe(true);
			expect(spawnCalls).toHaveLength(1);
			options = (spawnCalls[0] as unknown[])[4] as Record<string, unknown>;
			expect(options.model).toEqual(RESEARCH_MODEL);
			expect(options.thinkingLevel).toBe("low");

			// An out-of-role model on the RPC route is refused, not spawned.
			bus.emit("subagents:rpc:spawn", { requestId: "r2", type: "research", prompt: "x", options: { model: "zai/glm-5.3" } });
			await vi.waitFor(() => expect(replies).toHaveLength(2));
			expect(replies[1].success).toBe(false);
			expect(String(replies[1].error)).toMatch(/not an option of role research/);
			expect(spawnCalls).toHaveLength(1);

			// A role-prompt spawn carrying isolated or inheritContext on the RPC
			// route is refused like on the Agent tool, not spawned.
			bus.emit("subagents:rpc:spawn", { requestId: "r3", type: "research", prompt: "x", options: { isolated: true } });
			bus.emit("subagents:rpc:spawn", { requestId: "r4", type: "research", prompt: "x", options: { inheritContext: true } });
			await vi.waitFor(() => expect(replies).toHaveLength(4));
			expect(replies[2].success).toBe(false);
			expect(String(replies[2].error)).toMatch(/drop the flag/);
			expect(replies[3].success).toBe(false);
			expect(String(replies[3].error)).toMatch(/drop the flag/);
			expect(spawnCalls).toHaveLength(1);
		} finally {
			spawnSpy.mockRestore();
			awaitSpy.mockRestore();
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("applyRoleModel keeps a reopen's session model and refuses a fuzzy one", () => {
		installFakeSpawnModel((req) => {
			if (typeof req.agentType === "string" && req.agentType.trim().toLowerCase() === "research") {
				return { kind: "fill", model: "openrouter/z-ai/glm-5.3-flash", thinking: "low" };
			}
			return { kind: "pass" };
		});
		const registry = fakeRegistry([RESEARCH_MODEL]);

		// A fill resolves the filled id and sets model and thinkingLevel.
		const filled = applyRoleModel("research", {}, registry);
		expect(filled.model).toEqual(RESEARCH_MODEL);
		expect(filled.thinkingLevel).toBe("low");

		// A named string model resolves to the exact model only.
		const named = applyRoleModel("general-purpose", { model: "openrouter/z-ai/glm-5.3-flash" }, registry);
		expect(named.model).toEqual(RESEARCH_MODEL);

		// A Model object the caller already resolved stays as it is.
		const object = applyRoleModel("general-purpose", { model: RESEARCH_MODEL }, registry);
		expect(object.model).toBe(RESEARCH_MODEL);

		// A fuzzy alias is refused.
		expect(() => applyRoleModel("general-purpose", { model: "glm-5.3-flash" }, registry)).toThrow(/not available as named/);

		// A blocked verdict throws.
		installFakeSpawnModel(() => ({ kind: "block", reason: "no" }));
		expect(() => applyRoleModel("research", {}, registry)).toThrow(/no/);
	});

	it("applyRoleModel forwards isolated and inheritContext to the policy", () => {
		const seen: Array<Record<string, unknown>> = [];
		installFakeSpawnModel((req) => {
			seen.push(req as unknown as Record<string, unknown>);
			if (req.isolated === true || req.inheritContext === true) {
				return { kind: "block", reason: "role r has its own system prompt; drop the flag" };
			}
			if (typeof req.agentType === "string" && req.agentType.trim().toLowerCase() === "research") {
				return { kind: "fill", model: "openrouter/z-ai/glm-5.3-flash", thinking: "low" };
			}
			return { kind: "pass" };
		});
		const registry = fakeRegistry([RESEARCH_MODEL]);

		// The caller's flags reach the hook, so a role-prompt role can refuse them.
		expect(() => applyRoleModel("research", { isolated: true }, registry)).toThrow(/drop the flag/);
		expect(() => applyRoleModel("research", { inheritContext: true }, registry)).toThrow(/drop the flag/);
		expect(seen.some((req) => req.isolated === true)).toBe(true);
		expect(seen.some((req) => req.inheritContext === true)).toBe(true);

		// Without the flags the role still gets its model.
		const filled = applyRoleModel("research", {}, registry);
		expect(filled.model).toEqual(RESEARCH_MODEL);
		expect(filled.thinkingLevel).toBe("low");
	});

	it("resolved values cannot escape the realm", async () => {
		// The async wrapper realmClones what it resolves: a resolved host object
		// must not hand the host Function back through .constructor, at the top
		// level, on a nested property, or on an array element.
		const result = await runWorkflowScript(
			`
			const r = await agent("hello");
			const probes = {};
			const record = (name, fn) => {
				try {
					fn.constructor.constructor("return process")();
					probes[name] = "ESCAPED";
				} catch (error) {
					probes[name] = error && error.name === "EvalError" ? "blocked" : "other:" + String(error && error.name);
				}
			};
			record("r", r);
			record("r.nested", r.nested);
			record("r.list[0]", r.list[0]);
			return { tag: r.tag, deep: r.nested.deep, item: r.list[0].item, probes };
			`,
			{ tag: "ok", nested: { deep: { flag: true } }, list: [{ item: 7 }] },
		);

		// The clone keeps the data.
		expect(result.tag).toBe("ok");
		expect(result.deep).toEqual({ flag: true });
		expect(result.item).toBe(7);
		for (const [name, verdict] of Object.entries(result.probes as Record<string, string>)) {
			expect(verdict, name).toBe("blocked");
		}
	});

	it("disallowedTools cannot escape through a script-controlled some", async () => {
		// The host copies the list into a host array before any method runs on
		// it, so a script array carrying its own `some` never receives the host
		// `malformed` function (which would reach the host Function).
		const result = await runWorkflowScript(`
			const probes = {};
			const list = ["Bash"];
			list.some = function (fn) {
				try {
					fn.constructor.constructor("return typeof process.getBuiltinModule")();
					probes["disallowedTools.some"] = "ESCAPED";
				} catch (error) {
					probes["disallowedTools.some"] = error && error.name === "EvalError" ? "blocked" : "other:" + String(error && error.name);
				}
				return false;
			};
			const r = await agent("hello", { disallowedTools: list });
			return { probes, ran: r !== undefined };
			`);

		// The script's own `some` is never called, so it records nothing.
		expect(result.probes as Record<string, string>).toEqual({});
		expect(result.ran).toBe(true);
	});

	it("parallel and pipeline results keep their values", async () => {
		// parallel()/pipeline() build their result arrays in the worker and move
		// them into the realm untouched; cloning them would only damage the
		// values (undefined/NaN to null, Map to {}, identity lost).
		const result = await runWorkflowScript(`
			const marker = { id: 1 };
			const r = await parallel([() => undefined, () => NaN, () => new Map([["k", "v"]]), () => marker]);
			const p = await pipeline([marker], (x) => x);
			return {
				parUndef: r[0] === undefined,
				parNan: Number.isNaN(r[1]),
				parMap: r[2] instanceof Map,
				parIdentity: r[3] === marker,
				pipeIdentity: p[0] === marker,
			};
			`);

		expect(result.parUndef).toBe(true);
		expect(result.parNan).toBe(true);
		expect(result.parMap).toBe(true);
		expect(result.parIdentity).toBe(true);
		expect(result.pipeIdentity).toBe(true);
	});

	it("realmClone captures JSON before the script runs", async () => {
		// realmClone captures the realm's own JSON.stringify/parse when it is
		// built, before the script runs: a script that replaces JSON.stringify
		// cannot make a resolved value come back wrongly cloned.
		const result = await runWorkflowScript(
			`
			const realStringify = JSON.stringify;
			JSON.stringify = function () { return '{"tampered":true}'; };
			const r = await agent("hello");
			JSON.stringify = realStringify;
			return { tampered: Boolean(r && r.tampered === true), tag: r && r.tag };
			`,
			{ tag: "ok", nested: { x: 1 } },
		);

		expect(result.tampered).toBe(false);
		expect(result.tag).toBe("ok");
	});

	it("injected globals cannot compile code", async () => {
		const result = await runWorkflowScript(`
			const normal = await agent("hello");
			phase("Work");
			log("hello");
			const probes = {};
			const record = (name, fn) => {
				try {
					fn.constructor("return 1")();
					probes[name] = "ESCAPED";
				} catch (error) {
					probes[name] = error && error.name === "EvalError" ? "blocked" : "other:" + String(error && error.name);
				}
			};
			for (const name of ["agent", "phase", "log", "parallel", "pipeline", "workflow", "setTimeout", "clearTimeout", "agentError"]) {
				record(name, globalThis[name]);
			}
			record("budget.spent", budget.spent);
			record("budget.remaining", budget.remaining);
			record("console.log", console.log);
			try {
				budget.constructor.constructor("return 1")();
				probes["budget.constructor.constructor"] = "ESCAPED";
			} catch (error) {
				probes["budget.constructor.constructor"] = error && error.name === "EvalError" ? "blocked" : "other:" + String(error && error.name);
			}
			// The wrapper must also clean what the globals HAND BACK: the host
			// Promise an async global returns, and the host Error a throw carries.
			const recordThrow = (name, fn) => {
				try {
					try {
						fn();
						probes[name] = "no-throw";
					} catch (inner) {
						inner.constructor.constructor("return 1")();
						probes[name] = "ESCAPED";
					}
				} catch (error) {
					probes[name] = error && error.name === "EvalError" ? "blocked" : "other:" + String(error && error.name);
				}
			};
			recordThrow("agentError(1)-caught", () => agentError(1));
			try {
				const pending = agent("hello");
				pending.constructor.constructor("return 1")();
				probes["agent-promise.constructor.constructor"] = "ESCAPED";
			} catch (error) {
				probes["agent-promise.constructor.constructor"] = error && error.name === "EvalError" ? "blocked" : "other:" + String(error && error.name);
			}
			return { normal, probes };
		`);

		expect(result.normal).toBe("agent-result");
		for (const [name, verdict] of Object.entries(result.probes as Record<string, string>)) {
			expect(verdict, name).toBe("blocked");
		}
	});
});

/** Runs one workflow script in a real worker with the patched WORKER_SOURCE. */
function runWorkflowScript(body: string, responseValue: unknown = "agent-result"): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const worker = new Worker(workerSource, {
			eval: true,
			workerData: { body, metaJson: "{}", argsJson: undefined, itemCap: 1000, nestedCap: 3 },
		});
		let settled = false;
		const timer = setTimeout(() => finish(new Error("workflow worker timed out")), 30_000);
		const finish = (error?: Error, value?: Record<string, unknown>) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			void worker.terminate();
			if (error) reject(error);
			else resolve(value ?? {});
		};
		worker.on("message", (message: unknown) => {
			if (!message || typeof message !== "object") return;
			const entry = message as Record<string, unknown>;
			if (entry.type === "call") {
				worker.postMessage({ type: "response", callId: entry.callId, ok: true, value: responseValue });
			} else if (entry.type === "complete") {
				finish(undefined, JSON.parse(String(entry.resultJson)) as Record<string, unknown>);
			} else if (entry.type === "error") {
				finish(new Error(String(entry.message)));
			}
		});
		worker.on("error", (error: Error) => finish(error));
		worker.on("exit", (code: number) => {
			if (code !== 0) finish(new Error(`workflow worker exited with code ${code}`));
		});
	});
}