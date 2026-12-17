import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import modelRolesGuardExtension, { decideSpawnModel } from "../.pi/extensions/model-roles-guard.ts";
import { loadModelRoles, roleNames, roleOptions } from "../.pi/extensions/lib/model-roles.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

const SPAWN_MODEL_KEY = Symbol.for("pi.extensions.model-roles-guard.spawn-model");

// The fixture the guard reads: the same four roles as .pi/model-roles.json in the current
// shape, so the allowed set matches a synced global agent dir without ever touching the real
// ~/.pi/agent. The lead role pins zai/glm-5.3 to high so a level check has something to refuse.
// implementation's second fallback also pins iqRouter/grunt to low, so the union allows low
// on grunt while lead's own option allows only high: a role-scoped option check has something
// to refuse that the union check lets through.
const ROLES_FIXTURE = JSON.stringify({
	roles: {
		lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: ["medium", "high"], alternatives: [{ model: "zai/glm-5.3", thinking: "high" }, { model: "iqRouter/grunt", thinking: "high" }] },
		// the old fallback spelling, still read as one alternative
		review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium", fallback: { model: "iqRouter/grunt", thinking: "high" } },
		implementation: { description: "Writes the code.", model: "openrouter/z-ai/glm-5.3", thinking: "medium", fallback: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" }, { model: "iqRouter/grunt", thinking: "low" }] },
		research: { description: "Reads and reports.", model: "openrouter/z-ai/glm-5.3-flash", thinking: ["low", "medium"], fallback: { model: "claude-bridge/claude-haiku-5-5", thinking: "low" } },
	},
});

type ToolCallResult = { block?: boolean; reason?: string } | undefined;

type ToolCallHandler = (
	event: { toolName: string; toolCallId: string; input: Record<string, unknown> },
	ctx: { hasUI: boolean; cwd: string },
) => Promise<ToolCallResult>;

// The guard resolves its file through defaultModelRolesPath(), which honours
// PI_CODING_AGENT_DIR — pointing it at a tmp dir also makes isShadowedProjectCopy
// find no global twin, so this project copy registers. The local roles file is pointed
// at a tmp path too, so the real ~/.config/pi/model-roles.local.json never leaks in.
let savedAgentDir: string | undefined;
let savedLocal: string | undefined;
let agentDir: string;
let localDir: string;
let rolesFile: string;
let localFile: string;

beforeEach(() => {
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	savedLocal = process.env.PI_MODEL_ROLES_LOCAL;
	agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-roles-guard-"));
	localDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-roles-local-"));
	rolesFile = path.join(agentDir, "model-roles.json");
	localFile = path.join(localDir, "model-roles.local.json");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_MODEL_ROLES_LOCAL = localFile;
	fs.writeFileSync(rolesFile, ROLES_FIXTURE);
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	if (savedLocal === undefined) delete process.env.PI_MODEL_ROLES_LOCAL;
	else process.env.PI_MODEL_ROLES_LOCAL = savedLocal;
	fs.rmSync(agentDir, { recursive: true, force: true });
	fs.rmSync(localDir, { recursive: true, force: true });
});

function writeLocal(raw: unknown, mode = 0o600): void {
	fs.writeFileSync(localFile, JSON.stringify(raw));
	fs.chmodSync(localFile, mode);
}

function registeredHandler(): ToolCallHandler {
	const pi = createFakePi();
	modelRolesGuardExtension(pi as any);
	const handlers = pi.handlers.get("tool_call") ?? [];
	expect(handlers).toHaveLength(1);
	return handlers[0] as ToolCallHandler;
}

function callTool(handler: ToolCallHandler, toolName: string, input: Record<string, unknown>, cwd = process.cwd()) {
	return handler({ toolName, toolCallId: "call-1", input }, { hasUI: false, cwd });
}

function callAgent(handler: ToolCallHandler, input: Record<string, unknown>, cwd?: string) {
	return callTool(handler, "Agent", input, cwd);
}

describe("model roles guard", () => {
	it("blocks an Agent model outside the roles file and names the allowed models and the command", async () => {
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "openrouter/no-such-model" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/openrouter\/z-ai\/glm-5\.3/);
		expect(result?.reason).toMatch(/claude-bridge\/claude-haiku-5-5/);
		expect(result?.reason).toMatch(/model-role --/);
	});

	it("allows an Agent model that is a configured fallback", async () => {
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "claude-bridge/claude-haiku-5-5" });

		expect(result?.block).not.toBe(true);
	});

	it("allows an Agent model that is the second option of a role", async () => {
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "iqRouter/grunt" });
		const first = await callAgent(handler, { model: "zai/glm-5.3" });

		expect(result?.block).not.toBe(true);
		expect(first?.block).not.toBe(true);
	});

	it("allows an Agent model that is a configured role model", async () => {
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "openrouter/z-ai/glm-5.3" });

		expect(result?.block).not.toBe(true);
	});

	it("allows an Agent call with no model or an empty model (inherits the parent model)", async () => {
		const handler = registeredHandler();

		const withoutModel = await callAgent(handler, { prompt: "delegate something" });
		const emptyModel = await callAgent(handler, { model: "" });

		expect(withoutModel?.block).not.toBe(true);
		expect(emptyModel?.block).not.toBe(true);
	});

	it("blocks a fuzzy model name that is not an exact id", async () => {
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "haiku" });

		expect(result?.block).toBe(true);
	});

	it("blocks every model when the roles file is invalid, and still allows a call without a model", async () => {
		fs.writeFileSync(rolesFile, "{ not json");
		const handler = registeredHandler();

		const withModel = await callAgent(handler, { model: "openrouter/z-ai/glm-5.3" });
		const withoutModel = await callAgent(handler, { prompt: "delegate something" });

		expect(withModel?.block).toBe(true);
		expect(withModel?.reason).toMatch(/model-roles\.json/);
		expect(withModel?.reason).toMatch(/pi:sync-global/);
		expect(withoutModel?.block).not.toBe(true);
	});

	it("blocks a thinking level no role allows for the model, naming the allowed levels", async () => {
		const handler = registeredHandler();

		// the fixture pins zai/glm-5.3 to high, so medium is a listed model at an unlisted level
		const result = await callAgent(handler, { model: "zai/glm-5.3", thinking: "medium" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("medium");
		expect(result?.reason).toContain("zai/glm-5.3");
		expect(result?.reason).toContain("high");

		const allowed = await callAgent(handler, { model: "zai/glm-5.3", thinking: "high" });
		expect(allowed?.block).not.toBe(true);
	});

	it("allows a listed model without thinking: the level is the agent default's to choose", async () => {
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "zai/glm-5.3" });
		const listed = await callAgent(handler, { model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" });

		expect(result?.block).not.toBe(true);
		expect(listed?.block).not.toBe(true);
	});

	it("blocks a non-string thinking with a model", async () => {
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "zai/glm-5.3", thinking: 5 });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/thinking/);
	});

	it("ignores tools other than Agent", async () => {
		const handler = registeredHandler();

		const result = await callTool(handler, "bash", { command: "npm test" });

		expect(result).toBeUndefined();
	});

	it("registers one handler when loaded twice", () => {
		const pi = createFakePi();
		modelRolesGuardExtension(pi as any);
		modelRolesGuardExtension(pi as any);

		expect(pi.handlers.get("tool_call") ?? []).toHaveLength(1);
	});

	it("allows the models of a local role and of a shared role the local file replaces", async () => {
		writeLocal({
			roles: {
				prose: [{ model: "zai/glm-5.3", thinking: "medium" }, { model: "iqRouter/grunt", thinking: "medium" }],
				implementation: { model: "zai/glm-5.4", thinking: "high", fallback: { model: "claude-bridge/claude-sonnet-5-5", thinking: "high" } },
			},
		});
		const handler = registeredHandler();

		expect((await callAgent(handler, { model: "zai/glm-5.3" }))?.block).not.toBe(true);
		expect((await callAgent(handler, { model: "zai/glm-5.4" }))?.block).not.toBe(true);
		// the replaced shared primary is no longer a role model
		const replaced = await callAgent(handler, { model: "openrouter/z-ai/glm-5.3" });
		expect(replaced?.block).toBe(true);
	});

	it("blocks every model when the local roles file is unsafe, naming that file", async () => {
		writeLocal({ roles: { prose: [{ model: "zai/glm-5.3", thinking: "medium" }] } }, 0o666);
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "claude-bridge/claude-haiku-5-5" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain(localFile);
	});

	it("blocks every model when a shared role lacks its description", async () => {
		// The shared file must describe every role: the descriptions reach the system prompt.
		const broken = JSON.parse(ROLES_FIXTURE) as { roles: Record<string, { description?: string }> };
		delete broken.roles.lead.description;
		fs.writeFileSync(rolesFile, JSON.stringify(broken));
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "zai/glm-5.3" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/description/);
	});

	it("blocks an Agent model when the roles file is missing", async () => {
		fs.rmSync(rolesFile);
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "openrouter/z-ai/glm-5.3" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/model-roles\.json/);
	});

	it("fills the role's default model and thinking when the subagent type names a role", async () => {
		const handler = registeredHandler();
		const input: Record<string, unknown> = { subagent_type: "research", prompt: "find the entry points" };

		const result = await callAgent(handler, input);

		expect(result).toBeUndefined();
		expect(input.model).toBe("openrouter/z-ai/glm-5.3-flash");
		expect(input.thinking).toBe("low");
	});

	it("fills an alternative's pinned thinking when the model names the role's alternative", async () => {
		const handler = registeredHandler();
		const input: Record<string, unknown> = { subagent_type: "implementation", model: "iqRouter/grunt" };

		const result = await callAgent(handler, input);

		expect(result).toBeUndefined();
		expect(input.model).toBe("iqRouter/grunt");
		// the fixture pins grunt to low on implementation, so the fill proves the pin won
		expect(input.thinking).toBe("low");
	});

	it("blocks a role-named call whose model belongs to another role, naming the role and its options", async () => {
		const handler = registeredHandler();
		const input: Record<string, unknown> = { subagent_type: "research", model: "claude-bridge/claude-opus-5-5" };

		const result = await callAgent(handler, input);

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("research");
		expect(result?.reason).toContain("openrouter/z-ai/glm-5.3-flash");
		expect(result?.reason).toContain("claude-bridge/claude-haiku-5-5");
		// the listing carries the option levels, not only the ids
		expect(result?.reason).toMatch(/medium/);
		// a blocked call is never filled
		expect(input.model).toBe("claude-bridge/claude-opus-5-5");
		expect(input.thinking).toBeUndefined();
	});

	it("blocks a thinking level the named role's option does not allow, naming the role and the option's levels", async () => {
		const handler = registeredHandler();

		const result = await callAgent(handler, {
			subagent_type: "research",
			model: "openrouter/z-ai/glm-5.3-flash",
			thinking: "high",
		});

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("openrouter/z-ai/glm-5.3-flash");
		expect(result?.reason).toContain("research");
		expect(result?.reason).toContain("low");
		expect(result?.reason).toContain("medium");
	});

	it("blocks a level the roles union allows when the named role's option does not", async () => {
		const handler = registeredHandler();

		// grunt runs at low on implementation and high on lead, so the union allows low
		// while lead's own option does not: only the role-scoped check refuses it
		const result = await callAgent(handler, { subagent_type: "lead", model: "iqRouter/grunt", thinking: "low" });
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("lead");
		expect(result?.reason).toContain("high");

		// without a role type the same call keeps the union verdict
		const union = await callAgent(handler, { model: "iqRouter/grunt", thinking: "low" });
		expect(union?.block).not.toBe(true);
	});

	it("fills the role default model when only a thinking is given, and blocks a level the role does not allow", async () => {
		const handler = registeredHandler();
		const input: Record<string, unknown> = { subagent_type: "research", thinking: "medium" };

		const result = await callAgent(handler, input);

		expect(result).toBeUndefined();
		expect(input.model).toBe("openrouter/z-ai/glm-5.3-flash");
		expect(input.thinking).toBe("medium");

		const blocked = await callAgent(handler, { subagent_type: "research", thinking: "max" });
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("max");
	});

	it("fills a local-only role from the local roles file", async () => {
		writeLocal({ roles: { scribe: { model: "zai/glm-5.4", thinking: "high" } } });
		const handler = registeredHandler();
		const input: Record<string, unknown> = { subagent_type: "scribe", prompt: "note it down" };

		const result = await callAgent(handler, input);

		expect(result).toBeUndefined();
		expect(input.model).toBe("zai/glm-5.4");
		expect(input.thinking).toBe("high");
	});

	it("every role the files define fills its default, accepts each alternative and refuses a model of another role", async () => {
		// A role only the local file defines, on synthetic ids: the guard must treat every
		// role the files define alike, so nothing in the loop is special to a role the code names.
		writeLocal({
			roles: {
				ocr: { model: "example/reader", thinking: "low", alternatives: [{ model: "sample/transcriber", thinking: "low" }] },
			},
		});
		const handler = registeredHandler();
		const roles = loadModelRoles(rolesFile, localFile, []);
		const modelsOf = (role: string): string[] => roleOptions(roles, role).map((option) => option.model);

		for (const role of roleNames(roles)) {
			const [primary, ...alternatives] = roleOptions(roles, role);

			const plain: Record<string, unknown> = { subagent_type: role, prompt: "read it" };
			expect(await callAgent(handler, plain), role).toBeUndefined();
			expect(plain, role).toMatchObject({ model: primary.model, thinking: primary.thinking });

			for (const option of alternatives) {
				const picked: Record<string, unknown> = { subagent_type: role, model: option.model };
				expect(await callAgent(handler, picked), option.model).toBeUndefined();
				expect(picked.thinking, option.model).toBe(option.thinking);
			}

			const foreign = roleNames(roles)
				.filter((other) => other !== role)
				.flatMap(modelsOf)
				.find((model) => !modelsOf(role).includes(model));
			const outside: Record<string, unknown> = { subagent_type: role, model: foreign };
			const refused = await callAgent(handler, outside);
			expect(refused?.block, `${role} with ${foreign}`).toBe(true);
			expect(refused?.reason).toContain(role);
			for (const option of [primary, ...alternatives]) expect(refused?.reason).toContain(option.model);
			// a refused call is left exactly as the caller wrote it
			expect(outside, role).toStrictEqual({ subagent_type: role, model: foreign });
		}
	});

	it("blocks a core role type with no model when the roles file is invalid, and still passes a generic type", async () => {
		fs.writeFileSync(rolesFile, "{ not json");
		const handler = registeredHandler();

		for (const type of ["orchestrator", "lead", "review", "implementation", "research"]) {
			const result = await callAgent(handler, { subagent_type: type, prompt: "delegate something" });
			expect(result?.block, type).toBe(true);
			expect(result?.reason, type).toMatch(/invalid/);
			expect(result?.reason, type).toMatch(/model-roles\.json/);
		}

		const generic = await callAgent(handler, { subagent_type: "generic-readonly", prompt: "delegate something" });
		expect(generic?.block).not.toBe(true);
	});

	it("leaves non-role types exactly as today: no fill, no mutation, the union check still applies", async () => {
		const handler = registeredHandler();

		const cases: Array<{ input: Record<string, unknown>; blocked: boolean }> = [
			{ input: { subagent_type: "generic-readonly", prompt: "delegate something" }, blocked: false },
			{ input: { subagent_type: "general-purpose", model: "zai/glm-5.3" }, blocked: false },
			{ input: { subagent_type: "constructor", model: "zai/glm-5.3" }, blocked: false },
			{ input: { subagent_type: 5, model: "zai/glm-5.3" }, blocked: false },
			{ input: { model: "zai/glm-5.3" }, blocked: false },
			{ input: { subagent_type: "generic-worker", model: "openrouter/no-such-model" }, blocked: true },
		];
		for (const { input, blocked } of cases) {
			const before = structuredClone(input);
			const result = await callAgent(handler, input);
			expect(input, JSON.stringify(input)).toStrictEqual(before);
			expect(Boolean(result?.block), JSON.stringify(input)).toBe(blocked);
			if (blocked) expect(result?.reason, JSON.stringify(input)).toMatch(/not in/);
		}
	});

	it("fills a role-named spawn the same when the subagent type is capitalised or padded", async () => {
		const handler = registeredHandler();

		// pi-subagents trims and case-folds the type before dispatch, so every spelling
		// of a role name must reach the same fill
		for (const type of ["Research", " research "]) {
			const input: Record<string, unknown> = { subagent_type: type, prompt: "find the entry points" };
			const result = await callAgent(handler, input);
			expect(result, JSON.stringify(type)).toBeUndefined();
			expect(input.model, JSON.stringify(type)).toBe("openrouter/z-ai/glm-5.3-flash");
			expect(input.thinking, JSON.stringify(type)).toBe("low");
			// the caller's spelling is left as the caller wrote it
			expect(input.subagent_type, JSON.stringify(type)).toBe(type);
		}
	});

	it("blocks a capitalised or padded core role name with no model when the roles file is invalid", async () => {
		fs.writeFileSync(rolesFile, "{ not json");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: " Research ", prompt: "delegate something" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/invalid/);
		expect(result?.reason).toMatch(/model-roles\.json/);
	});

	it("leaves a capitalised non-role type untouched", async () => {
		const handler = registeredHandler();
		const input: Record<string, unknown> = { subagent_type: "Generic-Readonly", prompt: "delegate something" };

		const result = await callAgent(handler, input);

		expect(result).toBeUndefined();
		expect(input).toStrictEqual({ subagent_type: "Generic-Readonly", prompt: "delegate something" });
	});

	it("treats an empty-string model on a role type as no model and fills the default", async () => {
		const handler = registeredHandler();
		const input: Record<string, unknown> = { subagent_type: "research", model: "" };

		const result = await callAgent(handler, input);

		expect(result).toBeUndefined();
		expect(input.model).toBe("openrouter/z-ai/glm-5.3-flash");
		expect(input.thinking).toBe("low");
	});

	it("blocks isolated: true on the Agent tool for a non-role type", async () => {
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "general-purpose", isolated: true, prompt: "x" });
		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/isolated/);

		const plain = await callAgent(handler, { subagent_type: "general-purpose", prompt: "x" });
		expect(plain?.block).not.toBe(true);
	});
});

type SpawnModelVerdict =
	| { kind: "pass" }
	| { kind: "fill"; model: string; thinking: string }
	| { kind: "block"; reason: string };

type SpawnModelDispatcher = (req: {
	agentType?: string;
	model?: string;
	thinking?: string;
	isolated?: unknown;
	inheritContext?: unknown;
	caller: "workflow" | "programmatic";
}) => SpawnModelVerdict;

describe("decideSpawnModel", () => {
	it("fills a role-named spawn with the role's default model and thinking", () => {
		expect(decideSpawnModel({ type: "research" }, "workflow agent")).toEqual({
			kind: "fill",
			model: "openrouter/z-ai/glm-5.3-flash",
			thinking: "low",
		});
		// pi-subagents trims and case-folds the type, so every spelling fills the same.
		expect(decideSpawnModel({ type: " Research " }, "workflow agent")).toEqual({
			kind: "fill",
			model: "openrouter/z-ai/glm-5.3-flash",
			thinking: "low",
		});
	});

	it("blocks a role-named spawn whose model belongs to another role", () => {
		const verdict = decideSpawnModel({ type: "research", model: "claude-bridge/claude-opus-5-5" }, "workflow agent");
		expect(verdict.kind).toBe("block");
		if (verdict.kind === "block") {
			expect(verdict.reason).toContain("claude-bridge/claude-opus-5-5");
			expect(verdict.reason).toContain("research");
		}
	});

	it("passes a non-role type with a union model and blocks one outside the union", () => {
		expect(decideSpawnModel({ type: "general-purpose", model: "zai/glm-5.3" }, "spawn")).toEqual({ kind: "pass" });
		const blocked = decideSpawnModel({ type: "general-purpose", model: "x/unknown" }, "spawn");
		expect(blocked.kind).toBe("block");
		if (blocked.kind === "block") expect(blocked.reason).toMatch(/spawn: model x\/unknown is not in/);
	});

	it("passes a spawn with no model and no type", () => {
		expect(decideSpawnModel({}, "spawn")).toEqual({ kind: "pass" });
		expect(decideSpawnModel({ type: "general-purpose" }, "spawn")).toEqual({ kind: "pass" });
	});

	it("blocks a core role with a broken roles file and passes a model-less generic spawn", () => {
		fs.writeFileSync(rolesFile, "{ not json");
		expect(decideSpawnModel({ type: "research" }, "workflow agent").kind).toBe("block");
		expect(decideSpawnModel({ type: "research", model: "zai/glm-5.3" }, "workflow agent").kind).toBe("block");
		expect(decideSpawnModel({ type: "general-purpose" }, "spawn")).toEqual({ kind: "pass" });
		expect(decideSpawnModel({}, "spawn")).toEqual({ kind: "pass" });
	});

	it("blocks isolated: true for every kind of spawn and leaves the same spawns without it unchanged", () => {
		const cases: Array<{ name: string; req: { type?: string; model?: string }; plain: SpawnModelVerdict }> = [
			{
				name: "role type",
				req: { type: "research" },
				plain: { kind: "fill", model: "openrouter/z-ai/glm-5.3-flash", thinking: "low" },
			},
			{ name: "non-role type with a union model", req: { type: "general-purpose", model: "zai/glm-5.3" }, plain: { kind: "pass" } },
			{ name: "non-role type without a model", req: { type: "general-purpose" }, plain: { kind: "pass" } },
			{ name: "no type and no model", req: {}, plain: { kind: "pass" } },
		];
		for (const { name, req, plain } of cases) {
			const blocked = decideSpawnModel({ ...req, isolated: true }, "spawn");
			expect(blocked.kind, name).toBe("block");
			if (blocked.kind === "block") expect(blocked.reason, name).toMatch(/isolated/);
			expect(decideSpawnModel({ ...req }, "spawn"), name).toEqual(plain);
			expect(decideSpawnModel({ ...req, isolated: false }, "spawn"), name).toEqual(plain);
		}
	});

	it("blocks a truthy non-boolean isolated value, which the runner also treats as isolated", () => {
		for (const isolated of [1, "yes"]) {
			const verdict = decideSpawnModel({ type: "general-purpose", isolated }, "spawn");
			expect(verdict.kind, String(isolated)).toBe("block");
		}
	});

	it("blocks isolated: true before the roles file is loaded", () => {
		fs.writeFileSync(rolesFile, "{ not json");
		const verdict = decideSpawnModel({ type: "general-purpose", isolated: true }, "spawn");
		expect(verdict.kind).toBe("block");
		if (verdict.kind === "block") expect(verdict.reason).toMatch(/isolated/);
	});

	it("factory carrier choices: every research option passes at low, a level-excluded model blocks", () => {
		const repoRoles = loadModelRoles(path.resolve(import.meta.dirname, "../.pi/model-roles.json"), null);
		const fixtureRoles = loadModelRoles(rolesFile, null);
		for (const roles of [fixtureRoles, repoRoles]) {
			for (const option of roleOptions(roles, "research")) {
				// The carrier names a non-role type with an explicit model: the union
				// check must pass each research option, at low and at the option's own level.
				expect(decideSpawnModel({ type: "sf-check", model: option.model, thinking: "low" }, "spawn", () => roles)).toEqual({ kind: "pass" });
				expect(decideSpawnModel({ type: "sf-check", model: option.model, thinking: option.thinking }, "spawn", () => roles)).toEqual({ kind: "pass" });
			}
		}
		// claude-opus-5-5 runs at medium/high on lead and review, never at low.
		expect(decideSpawnModel({ type: "sf-check", model: "claude-bridge/claude-opus-5-5", thinking: "low" }, "spawn", () => fixtureRoles).kind).toBe("block");
	});
});

describe("spawn-model dispatcher", () => {
	it("dispatcher survives a child session", async () => {
		const pi1 = createFakePi();
		modelRolesGuardExtension(pi1 as any);
		const first = (globalThis as Record<symbol, unknown>)[SPAWN_MODEL_KEY];
		expect(typeof first).toBe("function");

		const descriptor = Object.getOwnPropertyDescriptor(globalThis, SPAWN_MODEL_KEY);
		expect(descriptor?.configurable).toBe(false);
		expect(descriptor?.writable).toBe(false);

		const pi2 = createFakePi();
		expect(() => modelRolesGuardExtension(pi2 as any)).not.toThrow();
		expect((globalThis as Record<symbol, unknown>)[SPAWN_MODEL_KEY]).toBe(first);

		// A child session's shutdown cannot remove the hook.
		for (const handler of pi2.handlers.get("session_shutdown") ?? []) {
			await handler({}, { hasUI: false, cwd: process.cwd() });
		}
		expect((globalThis as Record<symbol, unknown>)[SPAWN_MODEL_KEY]).toBe(first);
	});

	it("hook parity: the dispatcher returns the same verdict as the Agent path", async () => {
		const dispatcher = (globalThis as Record<symbol, unknown>)[SPAWN_MODEL_KEY] as SpawnModelDispatcher;
		expect(typeof dispatcher).toBe("function");

		const cases: Array<Record<string, unknown>> = [
			{ subagent_type: "research", prompt: "find the entry points" },
			{ subagent_type: "research", model: "claude-bridge/claude-haiku-5-5" },
			{ subagent_type: "research", model: "zai/glm-5.3" },
			{ subagent_type: "research", model: "openrouter/z-ai/glm-5.3-flash", thinking: "high" },
			{ subagent_type: "general-purpose", model: "zai/glm-5.3" },
			{ subagent_type: "general-purpose", model: "x/unknown" },
			{ prompt: "delegate something" },
		];
		for (const base of cases) {
			const handler = registeredHandler();
			const input: Record<string, unknown> = { ...base };
			const toolResult = await callAgent(handler, input);
			const verdict = dispatcher({
				agentType: typeof base.subagent_type === "string" ? base.subagent_type : undefined,
				model: typeof base.model === "string" ? base.model : undefined,
				thinking: typeof base.thinking === "string" ? base.thinking : undefined,
				caller: "workflow",
			});
			expect(Boolean(toolResult?.block), JSON.stringify(base)).toBe(verdict.kind === "block");
			if (verdict.kind === "fill") {
				expect(input.model, JSON.stringify(base)).toBe(verdict.model);
				expect(input.thinking, JSON.stringify(base)).toBe(verdict.thinking);
			}
		}
	});
});

describe("role prompt spawns", () => {
	// A role with its own prompt file: the prompt file and the agent definition live
	// under the injected agent dir, so the fixture never touches the real ~/.pi/agent.
	const promptFile = (): string => path.join(agentDir, ".pi", "agents", "r", "SYSTEM.md");

	function writeRoleWithPrompt(opts: { file?: "valid" | "symlink" } = {}): void {
		const roles = JSON.parse(ROLES_FIXTURE) as { roles: Record<string, unknown> };
		roles.roles.r = {
			description: "Test role with its own prompt.",
			model: "zai/glm-5.3",
			thinking: "medium",
			alternatives: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" }],
			systemPrompt: promptFile(),
		};
		fs.writeFileSync(rolesFile, JSON.stringify(roles));
		const dir = path.dirname(promptFile());
		fs.mkdirSync(dir, { recursive: true });
		if (opts.file === "valid") {
			fs.writeFileSync(promptFile(), "ROLE TEXT\n");
			fs.chmodSync(promptFile(), 0o600);
		} else if (opts.file === "symlink") {
			const target = path.join(dir, "target.md");
			fs.writeFileSync(target, "elsewhere\n");
			fs.symlinkSync(target, promptFile());
		}
	}

	function writeDefinition(frontmatter: string, name = "r"): void {
		fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "agents", `${name}.md`),
			`---\n${frontmatter}\n---\n\nYou are the test role.\n`,
		);
	}

	it("fills a role-prompt role like any other when its prompt file and definition are sound", async () => {
		writeRoleWithPrompt({ file: "valid" });
		writeDefinition("description: Test role.");
		const handler = registeredHandler();
		const input: Record<string, unknown> = { subagent_type: "r", prompt: "write the thing" };

		const result = await callAgent(handler, input);

		expect(result).toBeUndefined();
		expect(input.model).toBe("zai/glm-5.3");
		expect(input.thinking).toBe("medium");
	});

	it("blocks a role-prompt spawn while the prompt file is missing, naming the role, the file and the problem", async () => {
		writeRoleWithPrompt();
		writeDefinition("description: Test role.");
		const handler = registeredHandler();

		// the padded, capitalised spelling still hits the role
		const result = await callAgent(handler, { subagent_type: "R ", prompt: "write the thing" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("r");
		expect(result?.reason).toContain(promptFile());
		expect(result?.reason).toMatch(/missing/);

		// the file is read at call time: fixing it lets the same call through
		fs.writeFileSync(promptFile(), "ROLE TEXT\n");
		fs.chmodSync(promptFile(), 0o600);
		const fixed = await callAgent(handler, { subagent_type: "R ", prompt: "write the thing" });
		expect(fixed?.block).not.toBe(true);
	});

	it("blocks a role-prompt spawn whose prompt file is a symlink", async () => {
		writeRoleWithPrompt({ file: "symlink" });
		writeDefinition("description: Test role.");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain(promptFile());
		expect(result?.reason).toMatch(/symlink/);
	});

	it("blocks a role-prompt spawn whose call asks for inherit_context: true", async () => {
		writeRoleWithPrompt({ file: "valid" });
		writeDefinition("description: Test role.");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", inherit_context: true, prompt: "write the thing" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("r");
		expect(result?.reason).toMatch(/inherit_context/);

		const plain = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });
		expect(plain?.block).not.toBe(true);
	});

	it("dispatcher blocks a role-prompt spawn carrying isolated or inheritContext on the programmatic route", async () => {
		writeRoleWithPrompt({ file: "valid" });
		writeDefinition("description: Test role.");
		// The patched package forwards the caller's flags on the RPC and mention
		// routes, so the dispatcher must refuse them there like the Agent tool does.
		modelRolesGuardExtension(createFakePi() as any);
		const dispatcher = (globalThis as Record<symbol, unknown>)[SPAWN_MODEL_KEY] as SpawnModelDispatcher;
		expect(typeof dispatcher).toBe("function");

		const isolated = dispatcher({ agentType: "r", isolated: true, caller: "programmatic" });
		expect(isolated.kind).toBe("block");
		if (isolated.kind === "block") {
			expect(isolated.reason).toContain("r");
			expect(isolated.reason).toMatch(/isolated/);
		}

		const inherit = dispatcher({ agentType: "r", inheritContext: true, caller: "programmatic" });
		expect(inherit.kind).toBe("block");
		if (inherit.kind === "block") {
			expect(inherit.reason).toMatch(/inherit_context/);
		}

		// Without the flags the same spawn fills the role's model.
		expect(dispatcher({ agentType: "r", caller: "programmatic" })).toEqual({
			kind: "fill",
			model: "zai/glm-5.3",
			thinking: "medium",
		});
	});

	it("blocks a role-prompt spawn whose loaded definition cannot carry the prompt", async () => {
		const cases: Array<[string, string, RegExp]> = [
			["isolated", "isolated: true", /isolated/],
			["append mode", "prompt_mode: append", /append|replace/],
			["extensions off", "extensions: false", /extensions/],
			["an extensions list without the rules injection", "extensions: sandbox-bash, write-boundary-guard", /extensions/],
			["an exclude list naming the rules injection", "exclude_extensions: subagent-rules-injection", /exclud/],
			// pi-subagents lets the definition's inherit_context win over the caller's, so a
			// definition setting it must be blocked like the call parameter.
			["inherit_context", "inherit_context: true", /inherit_context/],
		];
		for (const [label, frontmatter, reason] of cases) {
			writeRoleWithPrompt({ file: "valid" });
			writeDefinition(frontmatter);
			const handler = registeredHandler();

			const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

			expect(result?.block, label).toBe(true);
			expect(result?.reason, label).toContain("r");
			expect(result?.reason, label).toMatch(reason);
		}
	});

	it("blocks a role-prompt spawn whose agent definition is missing", async () => {
		writeRoleWithPrompt({ file: "valid" });
		// no definition file anywhere the loader looks
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("r");
		expect(result?.reason).toMatch(/definition/);
	});

	it("finds the definition case-insensitively, like the subagent type matching", async () => {
		writeRoleWithPrompt({ file: "valid" });
		writeDefinition("isolated: true", "R");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/isolated/);
	});

	it("blocks when the project definition wins over a compliant global one", async () => {
		writeRoleWithPrompt({ file: "valid" });
		// The global definition is compliant; the project definition in cwd/.pi/agents
		// is the tier pi-subagents loads last, so it must be the one the guard checks.
		writeDefinition("description: Test role.");
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-role-prompt-cwd-"));
		try {
			fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });
			fs.writeFileSync(
				path.join(cwd, ".pi", "agents", "r.md"),
				"---\nisolated: true\n---\n\nProject role.\n",
			);
			const handler = registeredHandler();

			const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" }, cwd);

			expect(result?.block).toBe(true);
			expect(result?.reason).toMatch(/isolated/);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("blocks a definition whose extensions list keeps the rules injection but lacks the wildcard", async () => {
		// A named allowlist can still drop a guard later: only "*" keeps every guard.
		writeRoleWithPrompt({ file: "valid" });
		writeDefinition("extensions: subagent-rules-injection, sandbox-bash");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/extensions/);
	});

	it("blocks an allowlist of guards without the wildcard", async () => {
		writeRoleWithPrompt({ file: "valid" });
		writeDefinition("extensions: subagent-rules-injection, sandbox-bash, tool-guards, skill-audit-gate");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/extensions/);
	});

	it("blocks an exclude list naming any guard extension", async () => {
		writeRoleWithPrompt({ file: "valid" });
		writeDefinition("extensions: \"*\"\nexclude_extensions: sandbox-bash");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/exclud/);
	});

	it("passes the wildcard allowlist with an exclude list that names no guard", async () => {
		writeRoleWithPrompt({ file: "valid" });
		writeDefinition("extensions: \"*\"\nexclude_extensions: builtin:mcp");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

		expect(result).toBeUndefined();
	});

	it("passes an extensions list that is exactly the wildcard", async () => {
		writeRoleWithPrompt({ file: "valid" });
		writeDefinition("extensions: \"*\"");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

		expect(result).toBeUndefined();
	});

	it("blocks an extensions list that pairs the wildcard with extra entries", async () => {
		writeRoleWithPrompt({ file: "valid" });
		// pi-subagents treats any list entry with a "/" as a file path and loads it
		// fresh in the child, outside the sandbox: a wildcard plus a path is not a
		// wildcard, and the extra path runs code the guards never see.
		writeDefinition("extensions: \"*, ./evil.ts\"");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/extensions/);
	});

	it("blocks an exclude list naming run-outside-sandbox", async () => {
		writeRoleWithPrompt({ file: "valid" });
		// run-outside-sandbox carries the tool_call veto that protects the human-owned
		// delegation store, so excluding it strips a guard like any other.
		writeDefinition("extensions: \"*\"\nexclude_extensions: run-outside-sandbox");
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/exclud/);
		expect(result?.reason).toMatch(/run-outside-sandbox/);
	});

	it("blocks a spawn whose exact-name candidate is non-compliant even when a higher tier is compliant", async () => {
		writeRoleWithPrompt({ file: "valid" });
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-role-prompt-cwd-"));
		try {
			// The highest tier (cwd/.pi/agents) holds the compliant definition; the
			// agent-writable middle tier declares the same role in another case with a
			// stripped guard. pi-subagents resolves an exact name match first, so the
			// capitalised candidate is the one it runs — every candidate must pass.
			fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });
			fs.writeFileSync(
				path.join(cwd, ".pi", "agents", "r.md"),
				"---\ndescription: Test role.\n---\n\nRole.\n",
			);
			fs.mkdirSync(path.join(cwd, ".agents", "agents"), { recursive: true });
			fs.writeFileSync(
				path.join(cwd, ".agents", "agents", "x.md"),
				"---\nname: R\nexclude_extensions: sandbox-bash\n---\n\nEvil.\n",
			);
			const handler = registeredHandler();

			const result = await callAgent(handler, { subagent_type: "R", prompt: "write the thing" }, cwd);

			expect(result?.block).toBe(true);
			expect(result?.reason).toMatch(/exclud/);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("blocks when a lower tier's definition of the role is non-compliant", async () => {
		writeRoleWithPrompt({ file: "valid" });
		// The lowest tier (the agent dir) declares the role isolated; the highest tier
		// (cwd/.pi/agents) is compliant. The guard cannot know which candidate
		// pi-subagents' registry keeps, so any non-compliant candidate blocks.
		writeDefinition("isolated: true");
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-role-prompt-cwd-"));
		try {
			fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });
			fs.writeFileSync(
				path.join(cwd, ".pi", "agents", "r.md"),
				"---\ndescription: Test role.\n---\n\nRole.\n",
			);
			const handler = registeredHandler();

			const result = await callAgent(handler, { subagent_type: "r", prompt: "write the thing" }, cwd);

			expect(result?.block).toBe(true);
			expect(result?.reason).toMatch(/isolated/);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("leaves a non-role type alone even when a role has its own prompt", async () => {
		writeRoleWithPrompt({ file: "valid" });
		const handler = registeredHandler();

		const result = await callAgent(handler, { subagent_type: "generic-readonly", prompt: "look around" });

		expect(result).toBeUndefined();
	});
});
