import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	ROLE_NAMES,
	allowedModels,
	defaultModelRolesPath,
	loadModelRoles,
	roleRef,
	validateModelRoles,
} from "../.pi/extensions/lib/model-roles.ts";

const PROJECT = path.resolve(import.meta.dirname, "../.pi/model-roles.json");
const BIN = path.resolve(import.meta.dirname, "../.pi/bin/model-role");
const FIVE_ROLES = ["copywriter", "implementation", "lead", "research", "review"];

let tmpDirs: string[] = [];

afterEach(() => {
	for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
	tmpDirs = [];
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-roles-"));
	tmpDirs.push(dir);
	return dir;
}

/**
 * The five roles as plain objects, matching `.pi/model-roles.json`.
 * Every validator fixture starts from a deep copy of this and breaks one thing.
 */
function validRoles(): Record<string, { model: string; thinking: string; fallback?: { model: string; thinking: string } }> {
	return {
		lead: { model: "claude-bridge/claude-opus-5-5", thinking: "medium", fallback: { model: "iqRouter/grunt", thinking: "high" } },
		review: { model: "claude-bridge/claude-opus-5-5", thinking: "medium", fallback: { model: "iqRouter/grunt", thinking: "high" } },
		implementation: { model: "openrouter/z-ai/glm-5.3", thinking: "medium", fallback: { model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" } },
		research: { model: "openrouter/z-ai/glm-5.3-flash", thinking: "low", fallback: { model: "claude-bridge/claude-haiku-5-5", thinking: "low" } },
		copywriter: { model: "openrouter/z-ai/glm-5.3", thinking: "medium" },
	};
}

/** A fresh, valid roles file; mutating the returned object never affects the next call. */
function baseFile(): { roles: Record<string, { model: string; thinking: string; fallback?: { model: string; thinking: string } }> } {
	return JSON.parse(JSON.stringify({ roles: validRoles() }));
}

describe("model-roles", () => {
	it("loadModelRoles(PROJECT) returns exactly the five role names", () => {
		const roles = loadModelRoles(PROJECT);
		expect(Object.keys(roles.roles).sort()).toEqual(FIVE_ROLES);
		expect([...ROLE_NAMES].sort()).toEqual(FIVE_ROLES);
	});

	it("roleRef resolves model, fallback and thinking overrides", () => {
		const roles = loadModelRoles(PROJECT);
		expect(roleRef(roles, "implementation")).toBe("openrouter/z-ai/glm-5.3:medium");
		expect(roleRef(roles, "research")).toBe("openrouter/z-ai/glm-5.3-flash:low");
		expect(roleRef(roles, "implementation", { fallback: true })).toBe("claude-bridge/claude-sonnet-5-5:medium");
		expect(roleRef(roles, "research", { thinking: "medium" })).toBe("openrouter/z-ai/glm-5.3-flash:medium");
		expect(roleRef(roles, "lead")).toBe("claude-bridge/claude-opus-5-5:medium");
		expect(() => roleRef(roles, "copywriter", { fallback: true })).toThrow(/no fallback/);
	});

	it("allowedModels lists each model and fallback once, in role order", () => {
		expect(allowedModels(loadModelRoles(PROJECT))).toEqual([
			"claude-bridge/claude-opus-5-5",
			"iqRouter/grunt",
			"openrouter/z-ai/glm-5.3",
			"claude-bridge/claude-sonnet-5-5",
			"openrouter/z-ai/glm-5.3-flash",
			"claude-bridge/claude-haiku-5-5",
		]);
	});

	it("validateModelRoles rejects each broken shape and accepts the same shape with one field fixed", () => {
		const file = "model-roles.json";
		const rejects = (raw: unknown) => {
			expect(() => validateModelRoles(raw, file)).toThrow(/^model-roles\.json:/);
		};
		const accepts = (raw: unknown) => {
			expect(() => validateModelRoles(raw, file)).not.toThrow();
		};

		// unknown top-level key — fixed by removing it
		let raw: Record<string, unknown> = { ...baseFile(), extra: 1 };
		rejects(raw);
		delete raw.extra;
		accepts(raw);

		// missing role — fixed by restoring it
		const missing = baseFile();
		delete missing.roles.copywriter;
		rejects(missing);
		accepts(baseFile());

		// malformed model id — fixed by restoring a well-formed id
		const badModel = baseFile();
		badModel.roles.lead.model = "no-slash";
		rejects(badModel);
		const fixedModel = baseFile();
		fixedModel.roles.lead.model = "claude-bridge/claude-sonnet-5-5";
		accepts(fixedModel);

		// unknown thinking level — fixed by restoring a valid level
		const badThinking = baseFile();
		badThinking.roles.implementation.thinking = "ultra";
		rejects(badThinking);
		const fixedThinking = baseFile();
		fixedThinking.roles.implementation.thinking = "high";
		accepts(fixedThinking);

		// fallback on the role's own provider — fixed by a claude-bridge/ fallback from another provider
		const sameProvider = baseFile();
		sameProvider.roles.implementation.fallback = { model: "openrouter/z-ai/glm-5.3-flash", thinking: "low" };
		rejects(sameProvider);
		const otherProvider = baseFile();
		otherProvider.roles.implementation.fallback = { model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" };
		accepts(otherProvider);

		// iqRouter is the universal retry, not a Claude Code model: without a
		// claude-bridge/ model or fallback the rule fires, and the error names it
		const fallbackOnly = baseFile();
		fallbackOnly.roles.implementation.fallback = { model: "iqRouter/grunt", thinking: "high" };
		rejects(fallbackOnly);
		expect(() => validateModelRoles(fallbackOnly, file)).toThrow(/claude-bridge/);

		// non-copywriter role without any claude-bridge/ id — fixed by a claude-bridge fallback
		const noBridge = baseFile();
		noBridge.roles.review = { model: "openrouter/x", thinking: "low", fallback: { model: "openrouter/y", thinking: "low" } };
		rejects(noBridge);
		const withBridge = baseFile();
		withBridge.roles.review = { model: "openrouter/x", thinking: "low", fallback: { model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" } };
		accepts(withBridge);

		// copywriter without a fallback is the one allowed no-bridge shape
		accepts(baseFile());
	});

	it("loadModelRoles fails closed on a missing or unparseable file", () => {
		const dir = tmpDir();

		const missing = path.join(dir, "missing.json");
		expect(() => loadModelRoles(missing)).toThrow(/not found or unreadable/);

		const broken = path.join(dir, "broken.json");
		fs.writeFileSync(broken, "{ not json");
		let caught: unknown;
		try {
			loadModelRoles(broken);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message.startsWith(broken)).toBe(true);
		expect((caught as Error).message).toMatch(/JSON|json|parse|Unexpected/i);
	});

	it("defaultModelRolesPath prefers an explicit agent dir, then PI_CODING_AGENT_DIR", () => {
		const envDir = tmpDir();
		const explicitDir = tmpDir();
		const previous = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = envDir;
			expect(defaultModelRolesPath()).toBe(path.join(envDir, "model-roles.json"));
			expect(defaultModelRolesPath(explicitDir)).toBe(path.join(explicitDir, "model-roles.json"));
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		}
	});

	it("model-role command prints one line per role and fails closed on bad input", () => {
		// The --file path is the only input: the command must not read any global config.
		const env = { ...process.env };
		delete env.PI_CODING_AGENT_DIR;
		const run = (...args: string[]) =>
			spawnSync("bash", [BIN, ...args], { encoding: "utf8", env });

		const plain = run("--file", PROJECT, "implementation");
		expect(plain.status).toBe(0);
		expect(plain.stdout).toBe("openrouter/z-ai/glm-5.3:medium\n");

		const json = run("--file", PROJECT, "implementation", "--json");
		expect(json.status).toBe(0);
		expect(JSON.parse(json.stdout)).toEqual({ model: "openrouter/z-ai/glm-5.3", thinking: "medium" });

		const override = run("--file", PROJECT, "research", "--thinking", "medium");
		expect(override.status).toBe(0);
		expect(override.stdout).toBe("openrouter/z-ai/glm-5.3-flash:medium\n");

		const unknown = run("--file", PROJECT, "nope");
		expect(unknown.status).toBe(2);
		expect(unknown.stderr).toMatch(/lead/);

		const missingFile = path.join(tmpDir(), "missing.json");
		const broken = run("--file", missingFile, "implementation");
		expect(broken.status).toBe(1);
		expect(broken.stderr).toMatch(/not found|unreadable/);
	});

	it("model-role accepts a leading -- before the role, as every pointer calls it", () => {
		// Node passes a bare `--` through to the script, so the entry must strip it.
		const env = { ...process.env };
		delete env.PI_CODING_AGENT_DIR;
		const run = (...args: string[]) =>
			spawnSync("bash", [BIN, ...args], { encoding: "utf8", env });

		const dashed = run("--", "implementation", "--file", PROJECT);
		expect(dashed.status).toBe(0);
		expect(dashed.stdout).toBe("openrouter/z-ai/glm-5.3:medium\n");

		const dashedOverride = run("--", "research", "--thinking", "medium", "--file", PROJECT);
		expect(dashedOverride.status).toBe(0);
		expect(dashedOverride.stdout).toBe("openrouter/z-ai/glm-5.3-flash:medium\n");
	});
});

describe("drift", () => {
	it("the roster boots both workers on the implementation role", () => {
		const roles = loadModelRoles(PROJECT);
		const rosterPath = path.resolve(import.meta.dirname, "../.cmux/cmux.json");
		const roster = (JSON.parse(fs.readFileSync(rosterPath, "utf-8")) as {
			commands: { workspace: { layout: { children: { pane: { surfaces: { command?: unknown }[] } }[] } } }[];
		}).commands;
		const commands = roster.flatMap((c) =>
			c.workspace.layout.children.flatMap((child) =>
				child.pane.surfaces.flatMap((s) => (typeof s.command === "string" ? [s.command] : [])),
			),
		);
		expect(commands).toHaveLength(2);
		for (const command of commands) {
			expect(command).toBe(`npm run agent -- --new-session --model ${roleRef(roles, "implementation")}`);
		}
	});

	it("the copywriter frontmatter carries its role's model and thinking", () => {
		const roles = loadModelRoles(PROJECT);
		const text = fs.readFileSync(path.resolve(import.meta.dirname, "../.pi/agents/copywriter.md"), "utf-8");
		expect(text.match(/^model:\s*(\S+)\s*$/m)?.[1]).toBe(roles.roles.copywriter.model);
		expect(text.match(/^thinking:\s*(\S+)\s*$/m)?.[1]).toBe(roles.roles.copywriter.thinking);
	});
});
