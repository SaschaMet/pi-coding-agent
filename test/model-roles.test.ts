import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	ROLE_NAMES,
	allowedModels,
	defaultModelRolesPath,
	roleChain,
	loadModelRoles,
	roleRef,
	validateModelRoles,
} from "../.pi/extensions/lib/model-roles.ts";

const PROJECT = path.resolve(import.meta.dirname, "../.pi/model-roles.json");
const BIN = path.resolve(import.meta.dirname, "../.pi/bin/model-role");
const FIVE_ROLES = ["copywriter", "implementation", "lead", "research", "review"];

let tmpDirs: string[] = [];

/**
 * The launcher prefers the synced copy under $HOME/.pi/agent; an empty HOME makes it use this
 * checkout's entry, so the tests exercise the code under change, not an installed older copy.
 */
function cliEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmpDir() };
	delete env.PI_CODING_AGENT_DIR;
	return env;
}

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
type Ref = { model: string; thinking: string };
type RoleShape = { model: string; thinking: string; fallback?: Ref | Ref[] } | Ref[];
function validRoles(): Record<string, RoleShape> {
	return {
		lead: { model: "claude-bridge/claude-opus-5-5", thinking: "medium", fallback: { model: "iqRouter/grunt", thinking: "high" } },
		review: { model: "claude-bridge/claude-opus-5-5", thinking: "medium", fallback: { model: "iqRouter/grunt", thinking: "high" } },
		implementation: { model: "openrouter/z-ai/glm-5.3", thinking: "medium", fallback: { model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" } },
		research: { model: "openrouter/z-ai/glm-5.3-flash", thinking: "low", fallback: { model: "claude-bridge/claude-haiku-5-5", thinking: "low" } },
		copywriter: { model: "openrouter/z-ai/glm-5.3", thinking: "medium" },
	};
}

/** A fresh, valid roles file; mutating the returned object never affects the next call. */
function baseFile(): { roles: Record<string, any> } {
	return JSON.parse(JSON.stringify({ roles: validRoles() }));
}

/** The owner's shape: array fallbacks, an array role, one legacy object fallback (lead). */
function arrayFile(): { roles: Record<string, any> } {
	return {
		roles: {
			lead: { model: "claude-bridge/claude-opus-5-5", thinking: "medium", fallback: { model: "iqRouter/grunt", thinking: "high" } },
			review: { model: "claude-bridge/claude-opus-5-5", thinking: "medium", fallback: [{ model: "zai/z-ai/glm-5.3", thinking: "high" }, { model: "iqRouter/grunt", thinking: "high" }] },
			implementation: {
				model: "openrouter/z-ai/glm-5.3",
				thinking: "medium",
				fallback: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" }, { model: "iqRouter/grunt", thinking: "low" }],
			},
			research: { model: "openrouter/z-ai/glm-5.3-flash", thinking: "low", fallback: [{ model: "claude-bridge/claude-haiku-5-5", thinking: "low" }] },
			copywriter: [
				{ model: "openrouter/z-ai/glm-5.3", thinking: "medium" },
				{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" },
				{ model: "iqRouter/grunt", thinking: "medium" },
			],
		},
	};
}

describe("model-roles", () => {
	it("loadModelRoles(PROJECT) returns the five required roles (orchestrator optional)", () => {
		const roles = loadModelRoles(PROJECT);
		const names = Object.keys(roles.roles).filter((n) => n !== "orchestrator").sort();
		expect(names).toEqual(FIVE_ROLES);
		expect(ROLE_NAMES).toEqual(expect.arrayContaining(FIVE_ROLES));
	});

	it("the real .pi/model-roles.json loads, every role resolves, and non-copywriter chains hold a claude-bridge id", () => {
		const roles = loadModelRoles(PROJECT);
		for (const role of ROLE_NAMES) {
			if (roles.roles[role] === undefined) continue;
			const chain = roleChain(roles, role);
			expect(chain.length).toBeGreaterThan(0);
			expect(roleRef(roles, role)).toBe(chain[0]);
			if (role !== "copywriter") expect(chain.some((ref) => ref.startsWith("claude-bridge/"))).toBe(true);
		}
		expect(allowedModels(roles).length).toBeGreaterThan(0);
	});

	it("roleRef resolves model, numbered fallbacks and thinking overrides", () => {
		const roles = validateModelRoles(arrayFile(), "f.json");
		expect(roleRef(roles, "implementation")).toBe("openrouter/z-ai/glm-5.3:medium");
		expect(roleRef(roles, "implementation", { fallback: true })).toBe("claude-bridge/claude-sonnet-5-5:medium");
		expect(roleRef(roles, "implementation", { fallback: 1 })).toBe("claude-bridge/claude-sonnet-5-5:medium");
		expect(roleRef(roles, "implementation", { fallback: 2 })).toBe("iqRouter/grunt:low");
		expect(roleRef(roles, "implementation", { fallback: 2, thinking: "max" })).toBe("iqRouter/grunt:max");
		expect(roleRef(roles, "research", { thinking: "medium" })).toBe("openrouter/z-ai/glm-5.3-flash:medium");
		expect(() => roleRef(roles, "implementation", { fallback: 3 })).toThrow("implementation: no fallback 3");
		expect(() => roleRef(roles, "implementation", { fallback: 0 })).toThrow(/no fallback/);
		// the legacy single-object form is still one fallback
		expect(roleRef(roles, "lead", { fallback: true })).toBe("iqRouter/grunt:high");
		expect(() => roleRef(roles, "lead", { fallback: 2 })).toThrow("lead: no fallback 2");
	});

	it("an array role is primary plus fallbacks, and an array fallback keeps its order", () => {
		const roles = validateModelRoles(arrayFile(), "f.json");
		expect(roleChain(roles, "copywriter")).toEqual([
			"openrouter/z-ai/glm-5.3:medium",
			"claude-bridge/claude-sonnet-5-5:medium",
			"iqRouter/grunt:medium",
		]);
		expect(roles.roles.copywriter.model).toBe("openrouter/z-ai/glm-5.3");
		expect(roles.roles.copywriter.fallbacks.map((r) => r.model)).toEqual(["claude-bridge/claude-sonnet-5-5", "iqRouter/grunt"]);
		expect(roleChain(roles, "implementation")).toEqual([
			"openrouter/z-ai/glm-5.3:medium",
			"claude-bridge/claude-sonnet-5-5:medium",
			"iqRouter/grunt:low",
		]);
		expect(roleChain(roles, "lead")).toEqual(["claude-bridge/claude-opus-5-5:medium", "iqRouter/grunt:high"]);
		expect(roles.roles.lead.fallbacks).toHaveLength(1);
		expect(roleChain(roles, "research")).toHaveLength(2);
		expect(roles.roles.research.fallbacks).toHaveLength(1);
		expect(() => roleRef(roles, "copywriter", { fallback: 3 })).toThrow("copywriter: no fallback 3");
	});

	it("allowedModels lists every chain id once, in role order", () => {
		expect(allowedModels(validateModelRoles(arrayFile(), "f.json"))).toEqual([
			"claude-bridge/claude-opus-5-5",
			"iqRouter/grunt",
			"zai/z-ai/glm-5.3",
			"openrouter/z-ai/glm-5.3",
			"claude-bridge/claude-sonnet-5-5",
			"openrouter/z-ai/glm-5.3-flash",
			"claude-bridge/claude-haiku-5-5",
		]);
	});

	it("validator names the key and index for each broken array shape", () => {
		const file = "model-roles.json";
		const msg = (raw: unknown): string => {
			try {
				validateModelRoles(raw, file);
			} catch (e) {
				return (e as Error).message;
			}
			return "";
		};
		const ok = arrayFile();
		expect(msg(ok)).toBe("");

		const emptyFb = arrayFile();
		emptyFb.roles.lead.fallback = [];
		expect(msg(emptyFb)).toMatch(/roles\.lead.*fallback.*non-empty/);

		const emptyRole = arrayFile();
		emptyRole.roles.copywriter = [];
		expect(msg(emptyRole)).toMatch(/roles\.copywriter.*non-empty/);

		const badModel = arrayFile();
		badModel.roles.implementation.fallback[1].model = "no-slash";
		expect(msg(badModel)).toMatch(/roles\.implementation.*fallback.*\[1\].*model/);

		const badLevel = arrayFile();
		badLevel.roles.implementation.fallback[0].thinking = "ultra";
		expect(msg(badLevel)).toMatch(/roles\.implementation.*fallback.*\[0\].*thinking/);

		const notObject = arrayFile();
		notObject.roles.review.fallback[1] = "iqRouter/grunt";
		expect(msg(notObject)).toMatch(/roles\.review.*fallback.*\[1\].*object/);

		const unknownKey = arrayFile();
		unknownKey.roles.review.fallback[0].extra = 1;
		expect(msg(unknownKey)).toMatch(/roles\.review.*\[0\].*extra/);

		const roleUnknownKey = arrayFile();
		roleUnknownKey.roles.copywriter[2].fallback = [];
		expect(msg(roleUnknownKey)).toMatch(/roles\.copywriter.*\[2\].*fallback/);

		const sameProvider = arrayFile();
		sameProvider.roles.implementation.fallback[1] = { model: "openrouter/other", thinking: "low" };
		expect(msg(sameProvider)).toMatch(/roles\.implementation.*\[1\].*provider/);

		const duplicate = arrayFile();
		duplicate.roles.lead.fallback = [
			{ model: "iqRouter/grunt", thinking: "high" },
			{ model: "iqRouter/grunt", thinking: "low" },
		];
		expect(msg(duplicate)).toMatch(/roles\.lead.*\[1\].*(twice|duplicate)/);

		const noBridge = arrayFile();
		noBridge.roles.review = { model: "openrouter/x", thinking: "low", fallback: [{ model: "iqRouter/a", thinking: "low" }, { model: "zai/b", thinking: "low" }] };
		expect(msg(noBridge)).toMatch(/claude-bridge/);

		// a bridge id at any position satisfies the rule; copywriter is exempt
		const lateBridge = arrayFile();
		lateBridge.roles.review = { model: "openrouter/x", thinking: "low", fallback: [{ model: "iqRouter/a", thinking: "low" }, { model: "claude-bridge/c", thinking: "low" }] };
		expect(msg(lateBridge)).toBe("");
		const copyNoBridge = arrayFile();
		copyNoBridge.roles.copywriter = [{ model: "zai/a", thinking: "low" }, { model: "iqRouter/b", thinking: "low" }];
		expect(msg(copyNoBridge)).toBe("");
	});

	it("the legacy object role and object fallback stay valid", () => {
		const roles = validateModelRoles(baseFile(), "f.json");
		expect(roleChain(roles, "lead")).toEqual(["claude-bridge/claude-opus-5-5:medium", "iqRouter/grunt:high"]);
		expect(roles.roles.copywriter.fallbacks).toEqual([]);
		expect(() => roleRef(roles, "copywriter", { fallback: true })).toThrow("copywriter: no fallback");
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

	it("model-role --fallback, --fallback <n>, --chain and flag order", () => {
		const env = cliEnv();
		const file = path.join(tmpDir(), "roles.json");
		fs.writeFileSync(file, JSON.stringify(arrayFile()));
		const run = (...args: string[]) => spawnSync("bash", [BIN, ...args, "--file", file], { encoding: "utf8", env });

		expect(run("implementation", "--fallback").stdout).toBe("claude-bridge/claude-sonnet-5-5:medium\n");
		expect(run("implementation", "--fallback", "1").stdout).toBe("claude-bridge/claude-sonnet-5-5:medium\n");
		expect(run("implementation", "--fallback", "2").stdout).toBe("iqRouter/grunt:low\n");
		expect(run("--fallback", "2", "implementation").stdout).toBe("iqRouter/grunt:low\n");
		const past = run("implementation", "--fallback", "3");
		expect(past.status).toBe(1);
		expect(past.stderr).toMatch(/no fallback 3/);
		const none = run("research", "--fallback", "2");
		expect(none.status).toBe(1);

		// optional numeric value: a following flag or role is not its value
		const jsonAfter = run("research", "--fallback", "--json");
		expect(jsonAfter.status).toBe(0);
		expect(JSON.parse(jsonAfter.stdout)).toEqual({ model: "claude-bridge/claude-haiku-5-5", thinking: "low" });
		const roleAfter = run("--fallback", "research");
		expect(roleAfter.status).toBe(0);
		expect(roleAfter.stdout).toBe("claude-bridge/claude-haiku-5-5:low\n");
		const overridden = run("implementation", "--fallback", "2", "--thinking", "high");
		expect(overridden.stdout).toBe("iqRouter/grunt:high\n");

		const chain = run("implementation", "--chain");
		expect(chain.status).toBe(0);
		expect(chain.stdout).toBe("openrouter/z-ai/glm-5.3:medium\nclaude-bridge/claude-sonnet-5-5:medium\niqRouter/grunt:low\n");
		const chainJson = run("copywriter", "--chain", "--json");
		expect(JSON.parse(chainJson.stdout)).toEqual([
			{ model: "openrouter/z-ai/glm-5.3", thinking: "medium" },
			{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" },
			{ model: "iqRouter/grunt", thinking: "medium" },
		]);
		expect(run("implementation", "--chain", "--thinking", "max").stdout.split("\n")[0]).toBe("openrouter/z-ai/glm-5.3:max");
		expect(run("nope", "--chain").status).toBe(2);
		expect(run("research", "--fallback", "--chain").status).toBe(1);
	});

	it("model-role command prints one line per role and fails closed on bad input", () => {
		// The --file path is the only input: the command must not read any global config.
		const env = cliEnv();
		const run = (...args: string[]) =>
			spawnSync("bash", [BIN, ...args], { encoding: "utf8", env });

		const plain = run("--file", PROJECT, "implementation");
		expect(plain.status).toBe(0);
		const impl = loadModelRoles(PROJECT).roles.implementation;
		expect(plain.stdout).toBe(`${impl.model}:${impl.thinking}\n`);

		const json = run("--file", PROJECT, "implementation", "--json");
		expect(json.status).toBe(0);
		expect(JSON.parse(json.stdout)).toEqual({ model: impl.model, thinking: impl.thinking });

		const override = run("--file", PROJECT, "research", "--thinking", "medium");
		expect(override.status).toBe(0);
		expect(override.stdout).toBe(`${loadModelRoles(PROJECT).roles.research.model}:medium\n`);

		const unknown = run("--file", PROJECT, "nope");
		expect(unknown.status).toBe(2);
		expect(unknown.stderr).toMatch(/lead/);

		const missingFile = path.join(tmpDir(), "missing.json");
		const broken = run("--file", missingFile, "implementation");
		expect(broken.status).toBe(1);
		expect(broken.stderr).toMatch(/not found|unreadable/);
	});

	it("model-role lists only the roles the file defines when asked for an undefined one", () => {
		const env = cliEnv();
		const file = path.join(tmpDir(), "roles.json");
		fs.writeFileSync(file, JSON.stringify(arrayFile()));
		const r = spawnSync("bash", [BIN, "--", "orchestrator", "--file", file], { encoding: "utf8", env });
		expect(r.status).toBe(2);
		const listed = r.stderr.match(/available: (.*)/)?.[1]?.split(", ").map((n) => n.trim()).sort();
		expect(listed).toEqual(FIVE_ROLES);
	});

	it("model-role accepts a leading -- before the role, as every pointer calls it", () => {
		// Node passes a bare `--` through to the script, so the entry must strip it.
		const env = cliEnv();
		const run = (...args: string[]) =>
			spawnSync("bash", [BIN, ...args], { encoding: "utf8", env });

		const dashed = run("--", "implementation", "--file", PROJECT);
		expect(dashed.status).toBe(0);
		const impl = loadModelRoles(PROJECT).roles.implementation;
		expect(dashed.stdout).toBe(`${impl.model}:${impl.thinking}\n`);

		const dashedOverride = run("--", "research", "--thinking", "medium", "--file", PROJECT);
		expect(dashedOverride.status).toBe(0);
		expect(dashedOverride.stdout).toBe(`${loadModelRoles(PROJECT).roles.research.model}:medium\n`);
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
