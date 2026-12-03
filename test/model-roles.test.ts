import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	REQUIRED_ROLE_NAMES,
	ROLE_NAME_PATTERN,
	allowedModels,
	defaultLocalRolesPath,
	defaultModelRolesPath,
	roleChain,
	roleNames,
	loadModelRoles,
	roleRef,
	validateModelRoles,
} from "../.pi/extensions/lib/model-roles.ts";

const PROJECT = path.resolve(import.meta.dirname, "../.pi/model-roles.json");
const BIN = path.resolve(import.meta.dirname, "../.pi/bin/model-role");
const REQUIRED_ROLES = ["implementation", "lead", "research", "review"];

let tmpDirs: string[] = [];

/**
 * The launcher prefers the synced copy under $HOME/.pi/agent; an empty HOME makes it use this
 * checkout's entry, so the tests exercise the code under change, not an installed older copy.
 */
function cliEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmpDir() };
	delete env.PI_CODING_AGENT_DIR;
	delete env.PI_MODEL_ROLES_LOCAL;
	return env;
}

// The real ~/.config/pi/model-roles.local.json must never leak into a test: every
// in-process load sees a local path that does not exist unless a test sets one.
let savedLocal: string | undefined;
beforeEach(() => {
	savedLocal = process.env.PI_MODEL_ROLES_LOCAL;
	process.env.PI_MODEL_ROLES_LOCAL = path.join(tmpDir(), "absent.local.json");
});

afterEach(() => {
	if (savedLocal === undefined) delete process.env.PI_MODEL_ROLES_LOCAL;
	else process.env.PI_MODEL_ROLES_LOCAL = savedLocal;
	vi.restoreAllMocks();
	for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
	tmpDirs = [];
});

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-roles-"));
	tmpDirs.push(dir);
	return dir;
}

/**
 * The four required roles as plain objects, matching `.pi/model-roles.json`.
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
	};
}

/** A fresh, valid roles file; mutating the returned object never affects the next call. */
function baseFile(): { roles: Record<string, any> } {
	return JSON.parse(JSON.stringify({ roles: validRoles() }));
}

/** A full shape: array fallbacks, an extra array role, one legacy object fallback (lead). */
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
			writer: [
				{ model: "openrouter/z-ai/glm-5.3", thinking: "medium" },
				{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" },
				{ model: "iqRouter/grunt", thinking: "medium" },
			],
		},
	};
}

describe("model-roles", () => {
	it("loadModelRoles(PROJECT) returns the four required roles (orchestrator optional) and nothing personal", () => {
		const roles = loadModelRoles(PROJECT);
		const names = Object.keys(roles.roles).filter((n) => n !== "orchestrator").sort();
		expect(names).toEqual(REQUIRED_ROLES);
		expect([...REQUIRED_ROLE_NAMES].sort()).toEqual(REQUIRED_ROLES);
	});

	it("the real .pi/model-roles.json loads, every role resolves, and every chain holds a claude-bridge id", () => {
		const roles = loadModelRoles(PROJECT);
		for (const role of roleNames(roles)) {
			const chain = roleChain(roles, role);
			expect(chain.length).toBeGreaterThan(0);
			expect(roleRef(roles, role)).toBe(chain[0]);
			expect(chain.some((ref) => ref.startsWith("claude-bridge/"))).toBe(true);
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
		expect(roleChain(roles, "writer")).toEqual([
			"openrouter/z-ai/glm-5.3:medium",
			"claude-bridge/claude-sonnet-5-5:medium",
			"iqRouter/grunt:medium",
		]);
		expect(roles.roles.writer.model).toBe("openrouter/z-ai/glm-5.3");
		expect(roles.roles.writer.fallbacks.map((r) => r.model)).toEqual(["claude-bridge/claude-sonnet-5-5", "iqRouter/grunt"]);
		expect(roleChain(roles, "implementation")).toEqual([
			"openrouter/z-ai/glm-5.3:medium",
			"claude-bridge/claude-sonnet-5-5:medium",
			"iqRouter/grunt:low",
		]);
		expect(roleChain(roles, "lead")).toEqual(["claude-bridge/claude-opus-5-5:medium", "iqRouter/grunt:high"]);
		expect(roles.roles.lead.fallbacks).toHaveLength(1);
		expect(roleChain(roles, "research")).toHaveLength(2);
		expect(roles.roles.research.fallbacks).toHaveLength(1);
		expect(() => roleRef(roles, "writer", { fallback: 3 })).toThrow("writer: no fallback 3");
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
		emptyRole.roles.writer = [];
		expect(msg(emptyRole)).toMatch(/roles\.writer.*non-empty/);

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
		roleUnknownKey.roles.writer[2].fallback = [];
		expect(msg(roleUnknownKey)).toMatch(/roles\.writer.*\[2\].*fallback/);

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

		// a bridge id at any position satisfies the rule; no role name is exempt from it
		const lateBridge = arrayFile();
		lateBridge.roles.review = { model: "openrouter/x", thinking: "low", fallback: [{ model: "iqRouter/a", thinking: "low" }, { model: "claude-bridge/c", thinking: "low" }] };
		expect(msg(lateBridge)).toBe("");
		const extraNoBridge = arrayFile();
		extraNoBridge.roles.writer = [{ model: "zai/a", thinking: "low" }, { model: "iqRouter/b", thinking: "low" }];
		expect(msg(extraNoBridge)).toMatch(/roles\.writer.*claude-bridge/);
	});

	it("the legacy object role and object fallback stay valid", () => {
		const roles = validateModelRoles(baseFile(), "f.json");
		expect(roleChain(roles, "lead")).toEqual(["claude-bridge/claude-opus-5-5:medium", "iqRouter/grunt:high"]);
		const single = baseFile();
		single.roles.review = { model: "claude-bridge/claude-opus-5-5", thinking: "medium" };
		const singleRoles = validateModelRoles(single, "f.json");
		expect(singleRoles.roles.review.fallbacks).toEqual([]);
		expect(() => roleRef(singleRoles, "review", { fallback: true })).toThrow("review: no fallback");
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
		delete missing.roles.research;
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

		// a role without any claude-bridge/ id — fixed by a claude-bridge fallback
		const noBridge = baseFile();
		noBridge.roles.review = { model: "openrouter/x", thinking: "low", fallback: { model: "openrouter/y", thinking: "low" } };
		rejects(noBridge);
		const withBridge = baseFile();
		withBridge.roles.review = { model: "openrouter/x", thinking: "low", fallback: { model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" } };
		accepts(withBridge);

		// an extra role name is data: valid when the file defines it and it holds a bridge id
		const extra = baseFile();
		extra.roles.writer = { model: "claude-bridge/claude-sonnet-5-5", thinking: "low" };
		accepts(extra);
	});

	it("accepts any role name of the documented form and refuses every other name", () => {
		const withRole = (name: string) => {
			const raw = baseFile();
			raw.roles[name] = { model: "claude-bridge/claude-sonnet-5-5", thinking: "low" };
			return raw;
		};
		for (const good of ["writer", "a", "x-1", "copy-edit", `a${"b".repeat(31)}`]) {
			expect(ROLE_NAME_PATTERN.test(good), good).toBe(true);
			expect(() => validateModelRoles(withRole(good), "f.json"), good).not.toThrow();
		}
		for (const bad of ["Writer", "a b", "-x", "1a", "a;b", "$(id)", "a_b", "", `a${"b".repeat(32)}`]) {
			expect(ROLE_NAME_PATTERN.test(bad), bad).toBe(false);
			expect(() => validateModelRoles(withRole(bad), "f.json"), bad).toThrow(/^f\.json: .*role/);
		}
	});

	it("roleNames lists the core roles in canonical order, then extra roles sorted", () => {
		const raw = baseFile();
		raw.roles.zeta = { model: "claude-bridge/claude-sonnet-5-5", thinking: "low" };
		raw.roles.alpha = { model: "claude-bridge/claude-sonnet-5-5", thinking: "low" };
		raw.roles.orchestrator = { model: "claude-bridge/claude-opus-5-5", thinking: "high" };
		expect(roleNames(validateModelRoles(raw, "f.json"))).toEqual([
			"orchestrator",
			"lead",
			"review",
			"implementation",
			"research",
			"alpha",
			"zeta",
		]);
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
		const chainJson = run("writer", "--chain", "--json");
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
		expect(unknown.stderr).toMatch(/unknown role nope/);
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
		expect(listed).toEqual([...REQUIRED_ROLES, "writer"].sort());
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
});

describe("local roles file", () => {
	/** A shared file on disk (from `raw`) and a local path in a separate folder. */
	function layout(raw: unknown = baseFile()): { shared: string; local: string } {
		const shared = path.join(tmpDir(), "model-roles.json");
		fs.writeFileSync(shared, JSON.stringify(raw));
		return { shared, local: path.join(tmpDir(), "model-roles.local.json") };
	}

	function writeLocal(file: string, raw: unknown, mode = 0o600): void {
		fs.writeFileSync(file, typeof raw === "string" ? raw : JSON.stringify(raw));
		fs.chmodSync(file, mode);
	}

	/** A personal role as a user might run it: no bridge id, which only a local-only role may do. */
	const localWriter = [
		{ model: "zai/glm-5.3", thinking: "medium" },
		{ model: "iqRouter/grunt", thinking: "medium" },
	];
	const localImplementation = { model: "zai/glm-5.3", thinking: "high", fallback: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "high" }] };

	it("defaultLocalRolesPath honours PI_MODEL_ROLES_LOCAL and treats a blank value as unset", () => {
		process.env.PI_MODEL_ROLES_LOCAL = "/some/where/roles.json";
		expect(defaultLocalRolesPath()).toBe("/some/where/roles.json");
		process.env.PI_MODEL_ROLES_LOCAL = "  ";
		expect(defaultLocalRolesPath()).toBe(path.join(os.homedir(), ".config", "pi", "model-roles.local.json"));
		delete process.env.PI_MODEL_ROLES_LOCAL;
		expect(defaultLocalRolesPath()).toBe(path.join(os.homedir(), ".config", "pi", "model-roles.local.json"));
	});

	it("without a local file the result equals the shared file and the required roles resolve", () => {
		const { shared, local } = layout();
		const merged = loadModelRoles(shared, local);
		expect(merged).toEqual(validateModelRoles(baseFile(), shared));
		for (const role of REQUIRED_ROLES) expect(roleRef(merged, role)).toBe(roleChain(merged, role)[0]);
		// the default local path is the env override, which points at nothing here
		expect(loadModelRoles(shared)).toEqual(merged);
	});

	it("merges per role, local wins, and a local-only role needs no bridge id", () => {
		const { shared, local } = layout();
		writeLocal(local, { roles: { prose: localWriter, implementation: localImplementation } });
		const merged = loadModelRoles(shared, local);
		expect(roleChain(merged, "prose")).toEqual(["zai/glm-5.3:medium", "iqRouter/grunt:medium"]);
		expect(roleChain(merged, "implementation")).toEqual(["zai/glm-5.3:high", "claude-bridge/claude-sonnet-5-5:high"]);
		// untouched roles keep the shared value
		expect(merged.roles.lead).toEqual(validateModelRoles(baseFile(), shared).roles.lead);
		expect(roleNames(merged)).toEqual(["lead", "review", "implementation", "research", "prose"]);
		expect(allowedModels(merged)).toEqual(expect.arrayContaining(["zai/glm-5.3", "iqRouter/grunt"]));
		// the shared implementation primary is replaced, not kept beside the local one
		expect(allowedModels(merged)).not.toContain("openrouter/z-ai/glm-5.3");
	});

	it("keeps the bridge rule on a shared role the local file replaces", () => {
		const { shared, local } = layout();
		writeLocal(local, { roles: { review: { model: "zai/glm-5.3", thinking: "high", fallback: { model: "iqRouter/grunt", thinking: "high" } } } });
		expect(() => loadModelRoles(shared, local)).toThrow(/review.*claude-bridge/);
		// the same chain under a name the shared file lacks is the user's business
		writeLocal(local, { roles: { reviewer: { model: "zai/glm-5.3", thinking: "high", fallback: { model: "iqRouter/grunt", thinking: "high" } } } });
		expect(() => loadModelRoles(shared, local)).not.toThrow();
	});

	it("checks the shared file's own extra roles for a bridge id too", () => {
		const raw = baseFile();
		raw.roles.writer = localWriter;
		const { shared, local } = layout(raw);
		expect(() => loadModelRoles(shared, local)).toThrow(/writer.*claude-bridge/);
	});

	it("fails closed on each broken shape of the local file, naming the file and the reason", () => {
		const cases: [string, (file: string) => void, RegExp][] = [
			["symlink", (file) => {
				const target = path.join(tmpDir(), "target.json");
				writeLocal(target, { roles: { prose: localWriter } });
				fs.symlinkSync(target, file);
			}, /symlink/],
			["directory", (file) => fs.mkdirSync(file), /regular file/],
			["group-writable", (file) => writeLocal(file, { roles: { prose: localWriter } }, 0o620), /mode|writable/],
			["other-writable", (file) => writeLocal(file, { roles: { prose: localWriter } }, 0o602), /mode|writable/],
			["not JSON", (file) => writeLocal(file, "{ not json"), /JSON|json|parse|Unexpected/i],
			["not an object", (file) => writeLocal(file, "[]"), /object/],
			["unknown top-level key", (file) => writeLocal(file, { roles: {}, extra: 1 }), /extra/],
			["invalid entry", (file) => writeLocal(file, { roles: { prose: [{ model: "no-slash", thinking: "low" }] } }), /model/],
			["invalid role name", (file) => writeLocal(file, { roles: { "Bad Name": localWriter } }), /role/],
		];
		for (const [label, make, reason] of cases) {
			const { shared, local } = layout();
			make(local);
			let message = "";
			try {
				loadModelRoles(shared, local);
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message, label).toContain(local);
			expect(message, label).toMatch(reason);
		}
	});

	it("refuses a symlink swapped in after the type check, reading through the opened descriptor", () => {
		const { shared, local } = layout();
		const target = path.join(tmpDir(), "target.json");
		writeLocal(target, { roles: { prose: localWriter } });
		fs.symlinkSync(target, local);
		// The path-based check sees a regular file, as it would just before an attacker's swap.
		const targetStat = fs.statSync(target);
		const realLstat = fs.lstatSync.bind(fs);
		vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) =>
			String(p) === local ? targetStat : (realLstat as (...args: unknown[]) => fs.Stats)(p, ...rest)) as typeof fs.lstatSync);
		let message = "";
		try {
			loadModelRoles(shared, local);
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain(local);
		expect(message).toMatch(/symlink/);
	});

	it("fails closed on a local file owned by another user", () => {
		const { shared, local } = layout();
		writeLocal(local, { roles: { prose: localWriter } });
		const realUid = process.getuid?.() ?? 0;
		vi.spyOn(process, "getuid").mockReturnValue(realUid + 1);
		expect(() => loadModelRoles(shared, local)).toThrow(new RegExp(`${local.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*(uid|owned)`));
	});

	it("model-role resolves local roles through PI_MODEL_ROLES_LOCAL and fails closed on a broken local file", () => {
		const { shared, local } = layout();
		writeLocal(local, { roles: { prose: localWriter, implementation: localImplementation } });
		const env = { ...cliEnv(), PI_MODEL_ROLES_LOCAL: local };
		const run = (...args: string[]) => spawnSync("bash", [BIN, "--", ...args, "--file", shared], { encoding: "utf8", env });

		const writer = run("prose");
		expect(writer.status).toBe(0);
		expect(writer.stdout).toBe("zai/glm-5.3:medium\n");
		const impl = run("implementation");
		expect(impl.status).toBe(0);
		expect(impl.stdout).toBe("zai/glm-5.3:high\n");

		fs.chmodSync(local, 0o666);
		const broken = run("implementation");
		expect(broken.status).toBe(1);
		expect(broken.stderr).toContain(local);
	});

	it("model-role refuses a role no file defines with its name and the known roles", () => {
		const env = cliEnv();
		const r = spawnSync("bash", [BIN, "--", "prose", "--file", PROJECT], { encoding: "utf8", env });
		expect(r.status).toBe(2);
		expect(r.stderr).toMatch(/unknown role prose/);
		const listed = r.stderr.match(/available: (.*)/)?.[1]?.split(", ").map((n) => n.trim()).sort();
		expect(listed).toEqual(expect.arrayContaining(REQUIRED_ROLES));
		expect(listed).not.toContain("prose");
	});
});
