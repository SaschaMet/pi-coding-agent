import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import modelRolesGuardExtension from "../.pi/extensions/model-roles-guard.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// The fixture the guard reads: the same four roles as .pi/model-roles.json in the current
// shape, so the allowed set matches a synced global agent dir without ever touching the real
// ~/.pi/agent. The lead role pins zai/glm-5.3 to high so a level check has something to refuse.
const ROLES_FIXTURE = JSON.stringify({
	roles: {
		lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: ["medium", "high"], alternatives: [{ model: "zai/glm-5.3", thinking: "high" }, { model: "iqRouter/grunt", thinking: "high" }] },
		// the old fallback spelling, still read as one alternative
		review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium", fallback: { model: "iqRouter/grunt", thinking: "high" } },
		implementation: { description: "Writes the code.", model: "openrouter/z-ai/glm-5.3", thinking: "medium", fallback: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" }] },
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

function callTool(handler: ToolCallHandler, toolName: string, input: Record<string, unknown>) {
	return handler({ toolName, toolCallId: "call-1", input }, { hasUI: false, cwd: process.cwd() });
}

function callAgent(handler: ToolCallHandler, input: Record<string, unknown>) {
	return callTool(handler, "Agent", input);
}

describe("model roles guard", () => {
	it("blocks an Agent model outside the roles file and names the allowed models and the command", async () => {
		const handler = registeredHandler();

		const result = await callAgent(handler, { model: "openrouter/no-such-model" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/not in/);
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
		expect(result?.reason).toMatch(/not in/);
	});

	it("blocks every model when the roles file is invalid, and still allows a call without a model", async () => {
		fs.writeFileSync(rolesFile, "{ not json");
		const handler = registeredHandler();

		const withModel = await callAgent(handler, { model: "openrouter/z-ai/glm-5.3" });
		const withoutModel = await callAgent(handler, { prompt: "delegate something" });

		expect(withModel?.block).toBe(true);
		expect(withModel?.reason).toMatch(/invalid/);
		expect(withModel?.reason).toMatch(/model-roles\.json/);
		expect(withModel?.reason).toMatch(/pi:sync-global/);
		// a session keeps the validator it loaded at start, so a sync alone does not help it
		expect(withModel?.reason).toMatch(/restart/i);
		expect(withoutModel?.block).not.toBe(true);
	});

	it("blocks a thinking level no role allows for the model, naming the allowed levels", async () => {
		const handler = registeredHandler();

		// the fixture pins zai/glm-5.3 to high, so medium is a listed model at an unlisted level
		const result = await callAgent(handler, { model: "zai/glm-5.3", thinking: "medium" });

		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/thinking medium is not allowed for zai\/glm-5\.3/);
		expect(result?.reason).toMatch(/allowed: high/);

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
});
