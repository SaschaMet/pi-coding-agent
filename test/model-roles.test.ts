import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as lib from "../.pi/extensions/lib/model-roles.ts";

const PROJECT = path.resolve(import.meta.dirname, "../.pi/model-roles.json");
const BIN = path.resolve(import.meta.dirname, "../.pi/bin/model-role");
const REQUIRED_ROLES = ["implementation", "lead", "research", "review"];

// The committed descriptions reach every session's system prompt, so a silent edit
// to the file must fail a test rather than drift by unnoticed.
const LEAD_DESCRIPTION =
	"Owns one delegated brief end to end: writes the spec or plan, dispatches implementation, research and review workers, verifies their output, runs the gate and reports. It never implements or reviews itself. Use high for cross-module or security work; pick an alternative for routine work or when the default is unavailable.";
const ORCHESTRATOR_DESCRIPTION =
	"An Orchestrator plans the goal, writes delegated briefs, boots lead agents, tracks their done signals, verifies each report against its evidence. It never implements, researches or reviews itself. It takes a task and completes it end to end without human intervention unless absolutely necessary.";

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
 * The four required roles as plain objects in the current shape of `.pi/model-roles.json`.
 * Every validator fixture starts from a deep copy of this and breaks one thing.
 */
type Alt = { model: string; thinking?: string | string[] };
type RoleShape =
	| { description: string; model: string; thinking: string | string[]; alternatives?: Alt[]; fallback?: Alt | Alt[] }
	| Alt[];

function validRoles(): Record<string, RoleShape> {
	return {
		lead: {
			description: "Owns the brief.",
			model: "claude-bridge/claude-opus-5-5",
			thinking: ["medium", "high"],
			alternatives: [{ model: "iqRouter/grunt", thinking: "high" }],
		},
		review: {
			description: "Reviews the diff.",
			model: "claude-bridge/claude-opus-5-5",
			thinking: ["medium", "high"],
			alternatives: [{ model: "iqRouter/grunt", thinking: "high" }],
		},
		implementation: {
			description: "Writes the code.",
			model: "openrouter/z-ai/glm-5.3",
			thinking: "medium",
			alternatives: [{ model: "claude-bridge/claude-sonnet-5-5" }],
		},
		research: {
			description: "Reads and reports.",
			model: "zai/glm-5.3-flash",
			thinking: ["low", "medium"],
			alternatives: [{ model: "claude-bridge/claude-haiku-5-5" }],
		},
	};
}

/** A fresh, valid roles file; mutating the returned object never affects the next call. */
function baseFile(): { roles: Record<string, any> } {
	return JSON.parse(JSON.stringify({ roles: validRoles() }));
}

/** A full shape: array alternatives on most roles, and one legacy object `fallback` alias on lead. */
function arrayFile(): { roles: Record<string, any> } {
	return {
		roles: {
			// the old key, still read as exactly one alternative
			lead: {
				description: "Owns the brief.",
				model: "claude-bridge/claude-opus-5-5",
				thinking: ["medium", "high"],
				fallback: { model: "iqRouter/grunt", thinking: "high" },
			},
			review: {
				description: "Reviews the diff.",
				model: "claude-bridge/claude-opus-5-5",
				thinking: ["medium", "high"],
				alternatives: [
					{ model: "zai/glm-5.3", thinking: "high" },
					{ model: "iqRouter/grunt", thinking: "high" },
				],
			},
			implementation: {
				description: "Writes the code.",
				model: "openrouter/z-ai/glm-5.3",
				thinking: "medium",
				alternatives: [
					{ model: "claude-bridge/claude-sonnet-5-5" },
					{ model: "iqRouter/grunt", thinking: "low" },
				],
			},
			research: {
				description: "Reads and reports.",
				model: "zai/glm-5.3-flash",
				thinking: ["low", "medium"],
				alternatives: [{ model: "claude-bridge/claude-haiku-5-5" }],
			},
		},
	};
}

describe("model-roles", () => {
	it("the committed file defines the seven shared roles, each with a description, and nothing personal", () => {
		const roles = lib.loadModelRoles(PROJECT);
		expect(lib.roleNames(roles)).toEqual(["orchestrator", "lead", "review", "implementation", "research", "adversarial", "ocr"]);
		expect(roles.roles.writer).toBeUndefined();
		for (const role of lib.roleNames(roles)) {
			expect(roles.roles[role].description, role).toBeTruthy();
		}
	});

	it("the real .pi/model-roles.json loads and every role resolves", () => {
		const roles = lib.loadModelRoles(PROJECT);
		for (const role of lib.roleNames(roles)) {
			const chain = lib.roleChain(roles, role);
			expect(chain.length).toBeGreaterThan(0);
			expect(lib.roleRef(roles, role)).toBe(chain[0]);
		}
		expect(lib.allowedModels(roles).length).toBeGreaterThan(0);
	});

	it("the committed file carries a models reference with an intelligence index per model", () => {
		const roles = lib.loadModelRoles(PROJECT);
		const models = roles.models;
		expect(models).toBeDefined();
		for (const [id, detail] of Object.entries(models!)) {
			expect(Number.isFinite(detail.intelligenceIndex), id).toBe(true);
			expect(detail.baseModel, id).toBeTruthy();
		}
		expect(models!["iqRouter/grunt"]).toEqual({ baseModel: "Qwen4-35B-A3B", intelligenceIndex: 25 });
	});

	it("validateModelRoles accepts a models block and rejects malformed ones", () => {
		const withModels = baseFile() as { roles: Record<string, any>; models?: unknown };
		withModels.models = { "iqRouter/grunt": { baseModel: "Qwen4-35B-A3B", intelligenceIndex: 25 } };
		expect(lib.validateModelRoles(withModels, "f.json").models).toEqual({
			"iqRouter/grunt": { intelligenceIndex: 25, baseModel: "Qwen4-35B-A3B" },
		});

		const unknownKey = baseFile() as { roles: Record<string, any>; models?: unknown };
		unknownKey.models = { "iqRouter/grunt": { intelligenceIndex: 25, provider: "x" } };
		expect(() => lib.validateModelRoles(unknownKey, "f.json")).toThrow(/provider/);

		const badIndex = baseFile() as { roles: Record<string, any>; models?: unknown };
		badIndex.models = { "iqRouter/grunt": { intelligenceIndex: "25" } };
		expect(() => lib.validateModelRoles(badIndex, "f.json")).toThrow(/intelligenceIndex/);

		const badId = baseFile() as { roles: Record<string, any>; models?: unknown };
		badId.models = { grunt: { intelligenceIndex: 25 } };
		expect(() => lib.validateModelRoles(badId, "f.json")).toThrow(/provider\/id/);

		const unknownTop = baseFile() as { roles: Record<string, any>; other?: unknown };
		unknownTop.other = {};
		expect(() => lib.validateModelRoles(unknownTop, "f.json")).toThrow(/not allowed/);
	});

	it("a fixed role carries one level and no alternatives; a level list makes the first the default", () => {
		const raw = baseFile();
		raw.roles.orchestrator = { description: "Plans the work.", model: "claude-bridge/claude-fable-5-2", thinking: "medium" };
		const roles = lib.validateModelRoles(raw, "f.json");
		expect(roles.roles.orchestrator.thinking).toBe("medium");
		expect(roles.roles.orchestrator.levels).toEqual(["medium"]);
		expect(roles.roles.orchestrator.alternatives).toEqual([]);
		expect(lib.roleChain(roles, "orchestrator")).toEqual(["claude-bridge/claude-fable-5-2:medium"]);
		expect(roles.roles.lead.thinking).toBe("medium");
		expect(roles.roles.lead.levels).toEqual(["medium", "high"]);
	});

	it("rejects an empty, duplicated or unknown thinking list, naming the role and key", () => {
		const msg = (raw: unknown): string => {
			try {
				lib.validateModelRoles(raw, "f.json");
			} catch (e) {
				return (e as Error).message;
			}
			return "";
		};
		const empty = baseFile();
		empty.roles.lead.thinking = [];
		expect(msg(empty)).toMatch(/lead.*thinking/i);
		const dup = baseFile();
		dup.roles.lead.thinking = ["high", "high"];
		expect(msg(dup)).toMatch(/lead.*thinking/i);
		const unknown = baseFile();
		unknown.roles.lead.thinking = ["medium", "sideways"];
		expect(msg(unknown)).toMatch(/lead.*thinking/i);
	});

	it("an alternative without thinking inherits the role's levels; a pinned one carries exactly its own", () => {
		const roles = lib.validateModelRoles(baseFile(), "f.json");
		const implAlt = roles.roles.implementation.alternatives[0];
		expect(implAlt.model).toBe("claude-bridge/claude-sonnet-5-5");
		expect(implAlt.thinking).toBe("medium");
		expect(implAlt.levels).toEqual(["medium"]);
		const researchAlt = roles.roles.research.alternatives[0];
		expect(researchAlt.model).toBe("claude-bridge/claude-haiku-5-5");
		expect(researchAlt.thinking).toBe("low");
		expect(researchAlt.levels).toEqual(["low", "medium"]);
		const pinned = baseFile();
		pinned.roles.lead.alternatives = [{ model: "iqRouter/grunt", thinking: "high" }];
		const pinnedAlt = lib.validateModelRoles(pinned, "f.json").roles.lead.alternatives[0];
		expect(pinnedAlt.thinking).toBe("high");
		expect(pinnedAlt.levels).toEqual(["high"]);
	});

	it("an alternative thinking pins one level or a list of them, the first the default", () => {
		const listAlt = baseFile();
		listAlt.roles.lead.alternatives = [{ model: "iqRouter/grunt", thinking: ["high", "xhigh"] }];
		const listed = lib.validateModelRoles(listAlt, "f.json").roles.lead.alternatives[0];
		expect(listed.thinking).toBe("high");
		expect(listed.levels).toEqual(["high", "xhigh"]);

		const unknownAlt = baseFile();
		unknownAlt.roles.lead.alternatives = [{ model: "iqRouter/grunt", thinking: "sideways" }];
		expect(() => lib.validateModelRoles(unknownAlt, "f.json")).toThrow(/lead.*thinking/i);

		// a level listed twice is the same mistake as a model listed twice in one chain
		const repeated = baseFile();
		repeated.roles.lead.alternatives = [{ model: "iqRouter/grunt", thinking: ["high", "high"] }];
		expect(() => lib.validateModelRoles(repeated, "f.json")).toThrow(/lead.*thinking/i);
	});

	it("the old fallback key reads exactly like alternatives, in object and array form", () => {
		const alias = baseFile();
		alias.roles.lead.fallback = { model: "iqRouter/grunt", thinking: "high" };
		delete alias.roles.lead.alternatives;
		const withAlias = lib.validateModelRoles(alias, "f.json");
		const withNew = lib.validateModelRoles(baseFile(), "f.json");
		expect(withAlias.roles.lead.alternatives).toEqual(withNew.roles.lead.alternatives);
		expect(withAlias.roles.lead).toEqual(withNew.roles.lead);

		const aliasArray = baseFile();
		aliasArray.roles.review.fallback = [{ model: "zai/glm-5.3", thinking: "high" }];
		delete aliasArray.roles.review.alternatives;
		const newArray = baseFile();
		newArray.roles.review.alternatives = [{ model: "zai/glm-5.3", thinking: "high" }];
		expect(lib.validateModelRoles(aliasArray, "f.json").roles.review).toEqual(
			lib.validateModelRoles(newArray, "f.json").roles.review,
		);
	});

	it("fallback and alternatives together are a broken file", () => {
		const both = baseFile();
		both.roles.lead.fallback = { model: "iqRouter/grunt", thinking: "high" };
		expect(() => lib.validateModelRoles(both, "f.json")).toThrow(/fallback/);
		expect(() => lib.validateModelRoles(both, "f.json")).toThrow(/alternatives/);
	});

	it("a present alternatives key must be a non-empty array, while fallback keeps its object and array forms", () => {
		const msg = (mutate: (raw: any) => void): string => {
			const raw = baseFile();
			mutate(raw);
			try {
				lib.validateModelRoles(raw, "f.json");
			} catch (e) {
				return (e as Error).message;
			}
			return "";
		};
		// null and a lone object must not read as "no alternatives" or one alternative
		expect(msg((raw) => (raw.roles.lead.alternatives = null))).toMatch(/lead.*alternatives/i);
		expect(msg((raw) => (raw.roles.lead.alternatives = { model: "iqRouter/grunt", thinking: "high" }))).toMatch(/lead.*alternatives/i);
		expect(msg((raw) => (raw.roles.lead.alternatives = []))).toMatch(/lead.*alternatives/i);
		// the old key keeps both spellings it always accepted
		expect(msg((raw) => {
			raw.roles.lead.fallback = { model: "iqRouter/grunt", thinking: "high" };
			delete raw.roles.lead.alternatives;
		})).toBe("");
		expect(msg((raw) => {
			raw.roles.lead.fallback = [{ model: "iqRouter/grunt", thinking: "high" }];
			delete raw.roles.lead.alternatives;
		})).toBe("");
	});

	it("a shared role needs a trimmed, single-line description of at most 500 characters", () => {
		const msg = (mutate: (raw: any) => void): string => {
			const raw = baseFile();
			mutate(raw);
			try {
				lib.validateModelRoles(raw, "f.json");
			} catch (e) {
				return (e as Error).message;
			}
			return "";
		};
		expect(msg((raw) => delete raw.roles.lead.description)).toMatch(/lead.*description/i);
		expect(msg((raw) => (raw.roles.lead.description = ""))).toMatch(/lead.*description/i);
		expect(msg((raw) => (raw.roles.lead.description = "   "))).toMatch(/lead.*description/i);
		expect(msg((raw) => (raw.roles.lead.description = "two\nlines"))).toMatch(/lead.*description/i);
		expect(msg((raw) => (raw.roles.lead.description = "bad\u0007char"))).toMatch(/lead.*description/i);
		expect(msg((raw) => (raw.roles.lead.description = "x".repeat(501)))).toMatch(/lead.*description/i);
		// the boundary itself is fine
		expect(msg((raw) => (raw.roles.lead.description = "y".repeat(500)))).toBe("");
	});

	it("a description also rejects C1 controls, Unicode separators, bidi overrides and padded ends", () => {
		const msg = (mutate: (raw: any) => void): string => {
			const raw = baseFile();
			mutate(raw);
			try {
				lib.validateModelRoles(raw, "f.json");
			} catch (e) {
				return (e as Error).message;
			}
			return "";
		};
		// these render as line breaks, controls or reordered text in the prompt, and an
		// ASCII-only code-point check lets every one of them through
		for (const bad of ["\u0085", "\u009b", "\u2028", "\u2029", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069"]) {
			expect(msg((raw) => (raw.roles.lead.description = `x${bad}y`)), JSON.stringify(bad)).toMatch(/lead.*description/i);
		}
		expect(msg((raw) => (raw.roles.lead.description = " padded"))).toMatch(/lead.*description/i);
		expect(msg((raw) => (raw.roles.lead.description = "padded "))).toMatch(/lead.*description/i);
	});

	it("a description also rejects invisible Unicode format characters", () => {
		const msg = (mutate: (raw: any) => void): string => {
			const raw = baseFile();
			mutate(raw);
			try {
				lib.validateModelRoles(raw, "f.json");
			} catch (e) {
				return (e as Error).message;
			}
			return "";
		};
		// zero-width marks and bidi controls are invisible in every review surface but
		// still reach the system prompt verbatim, so the format class joins the rejected
		// set; an ASCII-only code-point check lets every one of them through
		for (const bad of ["\u200b", "\u200c", "\u200d", "\u200e", "\u200f", "\u2060", "\ufeff", "\u061c"]) {
			expect(msg((raw) => (raw.roles.lead.description = `x${bad}y`)), JSON.stringify(bad)).toMatch(/lead.*description/i);
		}
		// the boundary itself is fine
		expect(msg((raw) => (raw.roles.lead.description = "clean words"))).toBe("");
	});

	it("unknown keys in a role or an alternative are rejected", () => {
		const roleKey = baseFile();
		roleKey.roles.lead.extra = 1;
		expect(() => lib.validateModelRoles(roleKey, "f.json")).toThrow(/extra/);
		const altKey = baseFile();
		altKey.roles.lead.alternatives = [{ model: "iqRouter/grunt", thinking: "high", levels: ["high"] }];
		expect(() => lib.validateModelRoles(altKey, "f.json")).toThrow(/levels/);
	});

	it("accepts systemPrompt on an object role, carries it through describeRoles, and never opens the file at load", () => {
		const raw = baseFile();
		raw.roles.lead.systemPrompt = "~/x/.pi/agents/r/SYSTEM.md";
		const roles = lib.validateModelRoles(raw, "f.json");
		expect((roles.roles.lead as { systemPrompt?: string }).systemPrompt).toBe("~/x/.pi/agents/r/SYSTEM.md");

		// syntax only: a missing file, dot segments and a temp-root path all load unchanged
		const missing = baseFile();
		missing.roles.lead.systemPrompt = "/nowhere/at/all/.pi/agents/r/SYSTEM.md";
		expect(() => lib.validateModelRoles(missing, "f.json")).not.toThrow();
		const dotted = baseFile();
		dotted.roles.lead.systemPrompt = "/a/../b/.pi/agents/r/SYSTEM.md";
		expect(() => lib.validateModelRoles(dotted, "f.json")).not.toThrow();

		const described = lib.describeRoles(roles);
		expect((described.find((d) => d.role === "lead") as { systemPrompt?: string }).systemPrompt).toBe(
			"~/x/.pi/agents/r/SYSTEM.md",
		);
		// a role without the key carries no value
		expect((described.find((d) => d.role === "review") as { systemPrompt?: string }).systemPrompt).toBeUndefined();
	});

	it("rejects each malformed systemPrompt value, naming the file, the role and the key", () => {
		const msg = (value: unknown): string => {
			const raw = baseFile();
			raw.roles.lead.systemPrompt = value;
			try {
				lib.validateModelRoles(raw, "f.json");
			} catch (e) {
				return (e as Error).message;
			}
			return "";
		};
		const cases: [string, unknown][] = [
			["a number", 123],
			["an object", { path: "/x/y.md" }],
			["an empty string", ""],
			["a leading-space string", " /x/.pi/agents/r/SYSTEM.md"],
			["a trailing-space string", "/x/.pi/agents/r/SYSTEM.md "],
			["a relative path", "x/.pi/agents/r/SYSTEM.md"],
			["a control character", "/x/\u0007/.pi/agents/r/SYSTEM.md"],
			["a non-.md name", "/x/.pi/agents/r/SYSTEM.txt"],
		];
		for (const [label, value] of cases) {
			const message = msg(value);
			expect(message, label).toContain("f.json");
			expect(message, label).toMatch(/roles\.lead/);
			expect(message, label).toMatch(/"systemPrompt"/);
		}
		// the boundary values load: ~/ form and a plain absolute .md path
		expect(() => {
			const ok = baseFile();
			ok.roles.lead.systemPrompt = "~/a.md";
			lib.validateModelRoles(ok, "f.json");
		}).not.toThrow();
		expect(() => {
			const ok = baseFile();
			ok.roles.lead.systemPrompt = "/abs/.pi/agents/r/SYSTEM.md";
			lib.validateModelRoles(ok, "f.json");
		}).not.toThrow();
		// the allowed-keys message names every key a role may carry, the new one included
		const unknown = baseFile();
		unknown.roles.lead.extra = 1;
		expect(() => lib.validateModelRoles(unknown, "f.json")).toThrow(/systemPrompt/);
	});

	it("alternatives obey the provider, duplicate-id and claude-bridge rules", () => {
		const sameProvider = baseFile();
		sameProvider.roles.implementation.alternatives = [{ model: "openrouter/other", thinking: "low" }];
		expect(() => lib.validateModelRoles(sameProvider, "f.json")).toThrow(/provider/i);
		const duplicate = baseFile();
		duplicate.roles.review.alternatives = [
			{ model: "iqRouter/grunt", thinking: "high" },
			{ model: "iqRouter/grunt", thinking: "low" },
		];
		expect(() => lib.validateModelRoles(duplicate, "f.json")).toThrow(/twice|duplicate/i);
		const noBridge = baseFile();
		noBridge.roles.implementation = {
			description: "Writes the code.",
			model: "openrouter/z-ai/glm-5.3",
			thinking: "medium",
			alternatives: [{ model: "iqRouter/grunt", thinking: "low" }],
		};
		expect(() => lib.validateModelRoles(noBridge, "f.json")).toThrow(/claude-bridge/);
		// a bridge id at any position satisfies the rule
		expect(() => lib.validateModelRoles(baseFile(), "f.json")).not.toThrow();
	});

	it("roleRef resolves the default, alternative n, and thinking overrides within the allowed levels", () => {
		const roles = lib.validateModelRoles(arrayFile(), "f.json");
		expect(lib.roleRef(roles, "implementation")).toBe("openrouter/z-ai/glm-5.3:medium");
		expect(lib.roleRef(roles, "implementation", { fallback: true })).toBe("claude-bridge/claude-sonnet-5-5:medium");
		expect(lib.roleRef(roles, "implementation", { fallback: 1 })).toBe("claude-bridge/claude-sonnet-5-5:medium");
		expect(lib.roleRef(roles, "implementation", { fallback: 2 })).toBe("iqRouter/grunt:low");
		expect(lib.roleRef(roles, "lead", { thinking: "high" })).toBe("claude-bridge/claude-opus-5-5:high");
		expect(lib.roleRef(roles, "research", { thinking: "medium" })).toBe("zai/glm-5.3-flash:medium");
		expect(() => lib.roleRef(roles, "implementation", { fallback: 3 })).toThrow("implementation: no fallback 3");
		expect(() => lib.roleRef(roles, "implementation", { fallback: 0 })).toThrow(/no fallback/);
		// the legacy single-object alias is still one alternative
		expect(lib.roleRef(roles, "lead", { fallback: true })).toBe("iqRouter/grunt:high");
		expect(() => lib.roleRef(roles, "lead", { fallback: 2 })).toThrow("lead: no fallback 2");
		// a level outside the selected option's list is refused with the allowed ones
		expect(() => lib.roleRef(roles, "implementation", { fallback: 2, thinking: "max" })).toThrow(
			"implementation: thinking max is not allowed for iqRouter/grunt; allowed: low",
		);
		expect(() => lib.roleRef(roles, "lead", { thinking: "low" })).toThrow(
			"lead: thinking low is not allowed for claude-bridge/claude-opus-5-5; allowed: medium, high",
		);
		expect(() => lib.roleRef(roles, "implementation", { thinking: "high" })).toThrow(
			"implementation: thinking high is not allowed for openrouter/z-ai/glm-5.3; allowed: medium",
		);
	});

	it("roleRef refuses a role that is only an inherited property name", () => {
		const roles = lib.validateModelRoles(baseFile(), "f.json");
		// "constructor" passes the role-name pattern; a prototype lookup must not resolve it
		expect(() => lib.roleRef(roles, "constructor")).toThrow(/constructor/);
	});

	it("roleChain lists each option at its default level and allowedModels every id once", () => {
		const roles = lib.validateModelRoles(arrayFile(), "f.json");
		expect(lib.roleChain(roles, "implementation")).toEqual([
			"openrouter/z-ai/glm-5.3:medium",
			"claude-bridge/claude-sonnet-5-5:medium",
			"iqRouter/grunt:low",
		]);
		expect(lib.roleChain(roles, "lead")).toEqual(["claude-bridge/claude-opus-5-5:medium", "iqRouter/grunt:high"]);
		expect(lib.roleChain(roles, "review")).toEqual([
			"claude-bridge/claude-opus-5-5:medium",
			"zai/glm-5.3:high",
			"iqRouter/grunt:high",
		]);
		expect(lib.allowedModels(roles)).toEqual([
			"claude-bridge/claude-opus-5-5",
			"iqRouter/grunt",
			"zai/glm-5.3",
			"openrouter/z-ai/glm-5.3",
			"claude-bridge/claude-sonnet-5-5",
			"zai/glm-5.3-flash",
			"claude-bridge/claude-haiku-5-5",
		]);
	});

	it("hasRole is true only for roles the file itself defines", () => {
		const roles = lib.validateModelRoles(arrayFile(), "f.json");
		for (const role of ["lead", "review", "implementation", "research"]) {
			expect(lib.hasRole(roles, role), role).toBe(true);
		}
		// inherited Object.prototype names are not roles, and neither is an unknown name
		expect(lib.hasRole(roles, "constructor")).toBe(false);
		expect(lib.hasRole(roles, "toString")).toBe(false);
		expect(lib.hasRole(roles, "scribe")).toBe(false);
	});

	it("roleOptions lists the default first, then each alternative with its pinned levels", () => {
		const roles = lib.validateModelRoles(arrayFile(), "f.json");
		type Option = { model: string; thinking: string; levels: string[] };
		const options = lib.roleOptions(roles, "implementation");
		expect(options.map((option: Option) => option.model)).toEqual([
			"openrouter/z-ai/glm-5.3",
			"claude-bridge/claude-sonnet-5-5",
			"iqRouter/grunt",
		]);
		expect(options.map((option: Option) => option.thinking)).toEqual(["medium", "medium", "low"]);
		expect(options.map((option: Option) => option.levels)).toEqual([["medium"], ["medium"], ["low"]]);
		// the first option is the role's default
		expect(options[0].model).toBe(roles.roles.implementation.model);
		// the old fallback spelling is still exactly one alternative
		expect(lib.roleOptions(roles, "lead").map((option: Option) => option.model)).toEqual([
			"claude-bridge/claude-opus-5-5",
			"iqRouter/grunt",
		]);
	});

	it("roleOptions throws for a role the file does not define", () => {
		const roles = lib.validateModelRoles(baseFile(), "f.json");
		expect(() => lib.roleOptions(roles, "scribe")).toThrow(/scribe/);
		// an inherited property name must not resolve as a role
		expect(() => lib.roleOptions(roles, "constructor")).toThrow(/constructor/);
	});

	it("validator names the key and index for each broken shape", () => {
		const file = "model-roles.json";
		const msg = (raw: unknown): string => {
			try {
				lib.validateModelRoles(raw, file);
			} catch (e) {
				return (e as Error).message;
			}
			return "";
		};
		expect(msg(arrayFile())).toBe("");

		const emptyAlias = arrayFile();
		emptyAlias.roles.lead.fallback = [];
		expect(msg(emptyAlias)).toMatch(/roles\.lead.*fallback.*non-empty/);

		const badAltModel = arrayFile();
		badAltModel.roles.implementation.alternatives[1].model = "no-slash";
		expect(msg(badAltModel)).toMatch(/roles\.implementation.*alternatives.*\[1\].*model/);

		const badAltLevel = arrayFile();
		badAltLevel.roles.implementation.alternatives[0].thinking = "ultra";
		expect(msg(badAltLevel)).toMatch(/roles\.implementation.*alternatives.*\[0\].*thinking/);

		const notObject = arrayFile();
		notObject.roles.review.alternatives[1] = "iqRouter/grunt";
		expect(msg(notObject)).toMatch(/roles\.review.*alternatives.*\[1\].*object/);

		const altUnknownKey = arrayFile();
		altUnknownKey.roles.review.alternatives[0].extra = 1;
		expect(msg(altUnknownKey)).toMatch(/roles\.review.*alternatives.*\[0\].*extra/);
	});

	it("a role without alternatives loads with an empty list", () => {
		const single = baseFile();
		single.roles.review = { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" };
		const singleRoles = lib.validateModelRoles(single, "f.json");
		expect(singleRoles.roles.review.alternatives).toEqual([]);
		expect(singleRoles.roles.review.levels).toEqual(["medium"]);
		expect(() => lib.roleRef(singleRoles, "review", { fallback: true })).toThrow("review: no fallback");
	});

	it("validateModelRoles rejects each broken shape and accepts the same shape with one field fixed", () => {
		const file = "model-roles.json";
		const rejects = (raw: unknown) => {
			expect(() => lib.validateModelRoles(raw, file)).toThrow(/^model-roles\.json:/);
		};
		const accepts = (raw: unknown) => {
			expect(() => lib.validateModelRoles(raw, file)).not.toThrow();
		};

		// unknown top-level key — fixed by removing it
		const raw: Record<string, unknown> = { ...baseFile(), extra: 1 };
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

		// an alternative on the role's own provider dies with the provider, not after it
		const sameProvider = baseFile();
		sameProvider.roles.implementation.alternatives = [{ model: "openrouter/z-ai/glm-5.3-flash", thinking: "low" }];
		rejects(sameProvider);
		const otherProvider = baseFile();
		otherProvider.roles.implementation.alternatives = [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" }];
		accepts(otherProvider);

		// iqRouter is the universal retry, not a Claude Code model: without a
		// claude-bridge/ model or alternative the rule fires, and the error names it
		const fallbackOnly = baseFile();
		fallbackOnly.roles.implementation.alternatives = [{ model: "iqRouter/grunt", thinking: "high" }];
		rejects(fallbackOnly);
		expect(() => lib.validateModelRoles(fallbackOnly, file)).toThrow(/claude-bridge/);

		// a role without any claude-bridge/ id — fixed by a claude-bridge alternative
		const noBridge = baseFile();
		noBridge.roles.review = { description: "Reviews the diff.", model: "openrouter/x", thinking: "low", alternatives: [{ model: "openrouter/y", thinking: "low" }] };
		rejects(noBridge);
		const withBridge = baseFile();
		withBridge.roles.review = { description: "Reviews the diff.", model: "openrouter/x", thinking: "low", alternatives: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" }] };
		accepts(withBridge);

		// an extra role name is data: valid when the file defines it and it holds a bridge id
		const extra = baseFile();
		extra.roles.writer = { description: "Writes prose.", model: "claude-bridge/claude-sonnet-5-5", thinking: "low" };
		accepts(extra);
	});

	it("accepts any role name of the documented form and refuses every other name", () => {
		const withRole = (name: string) => {
			const raw = baseFile();
			raw.roles[name] = { description: "Writes prose.", model: "claude-bridge/claude-sonnet-5-5", thinking: "low" };
			return raw;
		};
		for (const good of ["writer", "a", "x-1", "copy-edit", `a${"b".repeat(31)}`]) {
			expect(lib.ROLE_NAME_PATTERN.test(good), good).toBe(true);
			expect(() => lib.validateModelRoles(withRole(good), "f.json"), good).not.toThrow();
		}
		for (const bad of ["Writer", "a b", "-x", "1a", "a;b", "$(id)", "a_b", "", `a${"b".repeat(32)}`]) {
			expect(lib.ROLE_NAME_PATTERN.test(bad), bad).toBe(false);
			expect(() => lib.validateModelRoles(withRole(bad), "f.json"), bad).toThrow(/^f\.json: .*role/);
		}
	});

	it("roleNames lists the core roles in canonical order, then extra roles sorted", () => {
		const raw = baseFile();
		raw.roles.zeta = { description: "Z.", model: "claude-bridge/claude-sonnet-5-5", thinking: "low" };
		raw.roles.alpha = { description: "A.", model: "claude-bridge/claude-sonnet-5-5", thinking: "low" };
		raw.roles.orchestrator = { description: "Plans.", model: "claude-bridge/claude-opus-5-5", thinking: "high" };
		expect(lib.roleNames(lib.validateModelRoles(raw, "f.json"))).toEqual([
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
		expect(() => lib.loadModelRoles(missing)).toThrow(/not found or unreadable/);

		const broken = path.join(dir, "broken.json");
		fs.writeFileSync(broken, "{ not json");
		let caught: unknown;
		try {
			lib.loadModelRoles(broken);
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
			expect(lib.defaultModelRolesPath()).toBe(path.join(envDir, "model-roles.json"));
			expect(lib.defaultModelRolesPath(explicitDir)).toBe(path.join(explicitDir, "model-roles.json"));
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		}
	});

	it("allowedLevels returns the union of levels any role allows for a model id, in canonical order", () => {
		const roles = lib.loadModelRoles(PROJECT);
		// Every model the file offers resolves to its levels; an unknown id resolves to none.
		const offered = lib.allowedModels(roles);
		expect(offered.length).toBeGreaterThan(0);
		for (const model of offered) {
			const levels = lib.allowedLevels(roles, model);
			expect(levels.length, model).toBeGreaterThan(0);
			// canonical order: the result is a subsequence of THINKING_LEVELS
			const order = levels.map((level) => lib.THINKING_LEVELS.indexOf(level));
			expect(order, model).toEqual([...order].sort((a, b) => a - b));
		}
		expect(lib.allowedLevels(roles, "nope/nope")).toEqual([]);
	});

	it("allowedLevels unions across roles in canonical level order, not file order", () => {
		const raw = baseFile();
		raw.roles.lead.alternatives = [{ model: "zai/glm-5.3-flash", thinking: "max" }];
		const roles = lib.validateModelRoles(raw, "f.json");
		// research allows low|medium on the same id, lead's alternative pins max
		expect(lib.allowedLevels(roles, "zai/glm-5.3-flash")).toEqual(["low", "medium", "max"]);
	});

	it("describeRoles lists every role in roleNames order with description, default, levels and alternatives", () => {
		const roles = lib.loadModelRoles(PROJECT);
		const described = lib.describeRoles(roles);
		expect(described.map((d) => d.role)).toEqual(lib.roleNames(roles));
		for (const d of described) {
			expect(d.description, d.role).toBeTruthy();
			expect(d.model, d.role).toBe(roles.roles[d.role].model);
			expect(Array.isArray(d.levels), d.role).toBe(true);
			expect(d.levels.length, d.role).toBeGreaterThan(0);
		}
		// the committed descriptions are drift-checked prose, not model ids
		const lead = described.find((d) => d.role === "lead")!;
		expect(lead.description).toBe(LEAD_DESCRIPTION);
		const orchestrator = described.find((d) => d.role === "orchestrator")!;
		expect(orchestrator.description).toBe(ORCHESTRATOR_DESCRIPTION);
		expect(orchestrator.alternatives).toEqual([]);
	});
});

describe("model-role command", () => {
	// Spawns the CLI 16 times through bash+node; on a loaded machine that alone
	// runs past vitest's 5000 ms default.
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
		expect(JSON.parse(jsonAfter.stdout)).toEqual({ model: "claude-bridge/claude-haiku-5-5", thinking: "low", levels: ["low", "medium"] });
		const roleAfter = run("--fallback", "research");
		expect(roleAfter.status).toBe(0);
		expect(roleAfter.stdout).toBe("claude-bridge/claude-haiku-5-5:low\n");
		const overridden = run("lead", "--thinking", "high");
		expect(overridden.status).toBe(0);
		expect(overridden.stdout).toBe("claude-bridge/claude-opus-5-5:high\n");
		const refused = run("lead", "--thinking", "low");
		expect(refused.status).toBe(1);
		expect(refused.stderr).toMatch(/lead: thinking low is not allowed for claude-bridge\/claude-opus-5-5; allowed: medium, high/);

		const chain = run("implementation", "--chain");
		expect(chain.status).toBe(0);
		expect(chain.stdout).toBe("openrouter/z-ai/glm-5.3:medium\nclaude-bridge/claude-sonnet-5-5:medium\niqRouter/grunt:low\n");
		const chainJson = run("review", "--chain", "--json");
		expect(JSON.parse(chainJson.stdout)).toEqual([
			{ model: "claude-bridge/claude-opus-5-5", thinking: "medium", levels: ["medium", "high"] },
			{ model: "zai/glm-5.3", thinking: "high", levels: ["high"] },
			{ model: "iqRouter/grunt", thinking: "high", levels: ["high"] },
		]);
		expect(run("lead", "--chain", "--thinking", "high").stdout).toBe("claude-bridge/claude-opus-5-5:high\niqRouter/grunt:high\n");
		const chainRefused = run("lead", "--chain", "--thinking", "low");
		expect(chainRefused.status).toBe(1);
		expect(chainRefused.stderr).toMatch(/thinking low is not allowed for/);
		expect(run("nope", "--chain").status).toBe(2);
		expect(run("research", "--fallback", "--chain").status).toBe(1);
	}, 60_000);

	it("model-role prints the resolved line and fails closed on bad input", () => {
		// The --file path is the only input: the command must not read any global config.
		const env = cliEnv();
		const run = (...args: string[]) =>
			spawnSync("bash", [BIN, ...args], { encoding: "utf8", env });

		const plain = run("--file", PROJECT, "implementation");
		expect(plain.status).toBe(0);
		expect(plain.stdout).toBe("iqRouter/grunt:medium\n");

		const json = run("--file", PROJECT, "implementation", "--json");
		expect(json.status).toBe(0);
		expect(JSON.parse(json.stdout)).toEqual({ model: "iqRouter/grunt", thinking: "medium", levels: ["medium", "high"] });

		const override = run("--file", PROJECT, "research", "--thinking", "low");
		expect(override.status).toBe(0);
		expect(override.stdout).toBe("iqRouter/grunt:low\n");
		const refused = run("--file", PROJECT, "research", "--thinking", "medium");
		expect(refused.status).toBe(1);
		expect(refused.stderr).toMatch(/research: thinking medium is not allowed/);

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
		expect(listed).toEqual([...REQUIRED_ROLES].sort());
	});

	it("model-role accepts a leading -- before the role, as every pointer calls it", () => {
		// Node passes a bare `--` through to the script, so the entry must strip it.
		const env = cliEnv();
		const run = (...args: string[]) =>
			spawnSync("bash", [BIN, ...args], { encoding: "utf8", env });

		const dashed = run("--", "implementation", "--file", PROJECT);
		expect(dashed.status).toBe(0);
		expect(dashed.stdout).toBe("iqRouter/grunt:medium\n");

		const dashedOverride = run("--", "research", "--thinking", "low", "--file", PROJECT);
		expect(dashedOverride.status).toBe(0);
		expect(dashedOverride.stdout).toBe("iqRouter/grunt:low\n");
	});
});

describe("model-role against the committed roles file", () => {
	// A fresh HOME per invocation keeps the synced global copy out of every run.
	const run = (...args: string[]) =>
		spawnSync("bash", [BIN, ...args, "--file", PROJECT], { encoding: "utf8", env: cliEnv() });

	it("--fallback <n> selects alternative n, and --thinking stays within the selected option's levels", () => {
		const roles = lib.loadModelRoles(PROJECT);
		const lead = roles.roles.lead;
		// The default is the role's own model at its first level.
		expect(run("--", "lead").stdout).toBe(lib.roleRef(roles, "lead") + "\n");
		// Fallback n selects the nth alternative, in the file's order.
		for (let i = 1; i <= lead.alternatives.length; i++) {
			expect(run("--", "lead", "--fallback", String(i)).stdout).toBe(lib.roleRef(roles, "lead", { fallback: i }) + "\n");
		}
		// One past the end is refused.
		expect(run("--", "lead", "--fallback", String(lead.alternatives.length + 1)).status).toBe(1);
	});

	// One model may offer several levels in one chain position, so a role can reach a
	// deeper level without repeating the model — a repeat would be a dead fallback link.
	// The committed file no longer carries such an alternative, so a fixture keeps the
	// behaviour covered.
	it("an alternative may offer a level list: the first is the default, a deeper one is selectable", () => {
		const env = cliEnv();
		const file = path.join(tmpDir(), "roles.json");
		const raw = arrayFile();
		raw.roles.review.alternatives = [{ model: "iqRouter/grunt", thinking: ["high", "xhigh"] }];
		fs.writeFileSync(file, JSON.stringify(raw));
		const run = (...args: string[]) => spawnSync("bash", [BIN, ...args, "--file", file], { encoding: "utf8", env });

		expect(run("--", "review").stdout).toBe("claude-bridge/claude-opus-5-5:medium\n");
		expect(run("--", "review", "--fallback", "1").stdout).toBe("iqRouter/grunt:high\n");
		expect(run("--", "review", "--fallback", "1", "--thinking", "xhigh").stdout).toBe("iqRouter/grunt:xhigh\n");
		const refused = run("--", "review", "--fallback", "1", "--thinking", "medium");
		expect(refused.status).toBe(1);
		expect(refused.stderr).toMatch(/review: thinking medium is not allowed for iqRouter\/grunt; allowed: high, xhigh/);
	});

	// The shared file must keep a claude-bridge id in every chain, so a non-claude default
	// still ends at a bridge fallback. The chain is read from the file, never hardcoded.
	it("the adversarial role runs at its default level and keeps a claude-bridge fallback", () => {
		const roles = lib.loadModelRoles(PROJECT);
		const adversarial = roles.roles.adversarial;
		const chain = lib.roleChain(roles, "adversarial");
		expect(run("--", "adversarial").stdout).toBe(lib.roleRef(roles, "adversarial") + "\n");
		expect(run("--", "adversarial", "--chain").stdout).toBe(chain.join("\n") + "\n");
		expect(chain.some((ref) => ref.startsWith("claude-bridge/"))).toBe(true);
		// A level the default option does not allow is refused.
		const disallowed = lib.THINKING_LEVELS.find((level) => !adversarial.levels.includes(level))!;
		expect(run("--", "adversarial", "--thinking", disallowed).status).toBe(1);
	});

	it("refuses a --thinking the chosen option does not allow, naming the allowed levels", () => {
		const roles = lib.loadModelRoles(PROJECT);
		const lead = roles.roles.lead;
		// Ask for a level the default option does not allow; the refusal names the allowed ones.
		const disallowed = lib.THINKING_LEVELS.find((level) => !lead.levels.includes(level))!;
		const outside = run("--", "lead", "--thinking", disallowed);
		expect(outside.status).toBe(1);
		expect(outside.stderr).toContain(`lead: thinking ${disallowed} is not allowed for`);
		expect(outside.stderr).toContain(lead.levels.join(", "));
		// The same refusal happens for a --chain call.
		const chain = run("--", "lead", "--chain", "--thinking", disallowed);
		expect(chain.status).toBe(1);
		expect(chain.stderr).toMatch(/thinking .* is not allowed for/);
	});

	it("refuses a --thinking outside a fixed role's single level", () => {
		const fixed = run("--", "orchestrator", "--thinking", "high");
		expect(fixed.status).toBe(1);
		expect(fixed.stderr).toMatch(/orchestrator: thinking high is not allowed for claude-bridge\/claude-fable-5-2; allowed: medium/);
	});

	it("--json prints model, thinking and levels; --chain --json one object per option", () => {
		const roles = lib.loadModelRoles(PROJECT);
		const lead = roles.roles.lead;
		const single = run("--", "lead", "--json");
		expect(single.status).toBe(0);
		expect(JSON.parse(single.stdout)).toEqual({ model: lead.model, thinking: lead.thinking, levels: lead.levels });
		const chain = run("--", "lead", "--chain", "--json");
		expect(chain.status).toBe(0);
		const options = [lead, ...lead.alternatives];
		expect(JSON.parse(chain.stdout)).toEqual(options.map((o) => ({ model: o.model, thinking: o.thinking, levels: o.levels })));
	});

	it("--describe prints every role with its description, default and numbered alternatives", () => {
		const roles = lib.loadModelRoles(PROJECT);
		const described = lib.describeRoles(roles);
		const text = run("--", "--describe");
		expect(text.status).toBe(0);
		// every role and its description appears, with its default line
		for (const d of described) {
			expect(text.stdout).toContain(`${d.role}: ${d.description}`);
			expect(text.stdout).toContain(`  default  ${d.model}  ${d.levels.join("|")}`);
		}
		// the committed descriptions are drift-checked prose, not model ids
		expect(text.stdout).toContain(LEAD_DESCRIPTION);
		expect(text.stdout).toContain(ORCHESTRATOR_DESCRIPTION);
		// roles appear in the canonical order
	  const at = ["orchestrator", "lead", "review", "implementation", "research"].map((role) => text.stdout.indexOf(`${role}:`));
		for (const pos of at) expect(pos).toBeGreaterThanOrEqual(0);
		expect(at).toEqual([...at].sort((a, b) => a - b));
	});

	it("--describe --json prints the describeRoles array", () => {
		const roles = lib.loadModelRoles(PROJECT);
		const json = run("--", "--describe", "--json");
		expect(json.status).toBe(0);
		const described = JSON.parse(json.stdout);
		expect(Array.isArray(described)).toBe(true);
		// the CLI prints exactly the loaded file's describeRoles array
		expect(described).toEqual(lib.describeRoles(roles));
	});

	it("a role named before --describe prints only that role", () => {
		const text = run("--", "lead", "--describe");
		expect(text.status).toBe(0);
		expect(text.stdout).toContain(`lead: ${LEAD_DESCRIPTION}`);
		expect(text.stdout).not.toContain("orchestrator:");
		expect(text.stdout).not.toContain("research:");
	});

	it("--describe refuses --fallback, --chain and --thinking", () => {
		for (const args of [["--fallback"], ["--fallback", "1"], ["--chain"], ["--thinking", "high"]]) {
			const r = run("--", "--describe", ...args);
			expect(r.status, args.join(" ")).toBe(1);
		}
		const withRole = run("--", "lead", "--describe", "--chain");
		expect(withRole.status).toBe(1);
	});
});

describe("drift", () => {
	it("the roster boots both workers on exactly the implementation model:level", () => {
		const roles = lib.loadModelRoles(PROJECT);
		const expected = `npm run agent -- --new-session --model ${lib.roleRef(roles, "implementation")}`;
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
			// strict: the roster must carry the role's own resolution, not any level the union allows
			expect(command).toBe(expected);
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

	/** A personal role as a user might run it: no description, no bridge id, a level list and one alternative. */
	const localProse = { model: "zai/glm-5.3", thinking: ["low", "medium"], alternatives: [{ model: "iqRouter/grunt", thinking: "medium" }] };
	const localWriter = [
		{ model: "zai/glm-5.3", thinking: "medium" },
		{ model: "iqRouter/grunt", thinking: "medium" },
	];
	const localImplementation = { model: "zai/glm-5.3", thinking: "high", alternatives: [{ model: "claude-bridge/claude-sonnet-5-5" }] };

	it("defaultLocalRolesPath honours PI_MODEL_ROLES_LOCAL and treats a blank value as unset", () => {
		process.env.PI_MODEL_ROLES_LOCAL = "/some/where/roles.json";
		expect(lib.defaultLocalRolesPath()).toBe("/some/where/roles.json");
		process.env.PI_MODEL_ROLES_LOCAL = "  ";
		expect(lib.defaultLocalRolesPath()).toBe(path.join(os.homedir(), ".config", "pi", "model-roles.local.json"));
		delete process.env.PI_MODEL_ROLES_LOCAL;
		expect(lib.defaultLocalRolesPath()).toBe(path.join(os.homedir(), ".config", "pi", "model-roles.local.json"));
	});

	it("without a local file the result equals the shared file and the required roles resolve", () => {
		const { shared, local } = layout();
		const merged = lib.loadModelRoles(shared, local);
		expect(merged).toEqual(lib.validateModelRoles(baseFile(), shared));
		for (const role of REQUIRED_ROLES) expect(lib.roleRef(merged, role)).toBe(lib.roleChain(merged, role)[0]);
		// the default local path is the env override, which points at nothing here
		expect(lib.loadModelRoles(shared)).toEqual(merged);
	});

	it("merges per role, local wins, and a local-only role needs no description or bridge id", () => {
		const { shared, local } = layout();
		writeLocal(local, { roles: { prose: localProse, implementation: localImplementation } });
		const merged = lib.loadModelRoles(shared, local);
		expect(lib.roleChain(merged, "prose")).toEqual(["zai/glm-5.3:low", "iqRouter/grunt:medium"]);
		expect(lib.roleChain(merged, "implementation")).toEqual(["zai/glm-5.3:high", "claude-bridge/claude-sonnet-5-5:high"]);
		// untouched roles keep the shared value
		expect(merged.roles.lead).toEqual(lib.validateModelRoles(baseFile(), shared).roles.lead);
		expect(lib.roleNames(merged)).toEqual(["lead", "review", "implementation", "research", "prose"]);
		expect(lib.allowedModels(merged)).toEqual(expect.arrayContaining(["zai/glm-5.3", "iqRouter/grunt"]));
		// the shared implementation primary is replaced, not kept beside the local one
		expect(lib.allowedModels(merged)).not.toContain("openrouter/z-ai/glm-5.3");
		// the level list governs overrides on the local role too
		expect(() => lib.roleRef(merged, "prose", { thinking: "high" })).toThrow(
			/prose: thinking high is not allowed for zai\/glm-5\.3; allowed: low, medium/,
		);
	});

	it("a bare-array local role is primary plus alternatives, each entry at a fixed level", () => {
		const { shared, local } = layout();
		writeLocal(local, {
			roles: {
				writer: [
					{ model: "zai/glm-5.3", thinking: "medium" },
					{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" },
					{ model: "iqRouter/grunt", thinking: "medium" },
				],
			},
		});
		const merged = lib.loadModelRoles(shared, local);
		expect(lib.roleChain(merged, "writer")).toEqual([
			"zai/glm-5.3:medium",
			"claude-bridge/claude-sonnet-5-5:medium",
			"iqRouter/grunt:medium",
		]);
		expect(merged.roles.writer.thinking).toBe("medium");
		expect(merged.roles.writer.levels).toEqual(["medium"]);
		expect(merged.roles.writer.alternatives.map((a) => a.model)).toEqual(["claude-bridge/claude-sonnet-5-5", "iqRouter/grunt"]);
		expect(() => lib.roleRef(merged, "writer", { fallback: 3 })).toThrow("writer: no fallback 3");
		// every entry is fixed: no other level may be requested
		expect(() => lib.roleRef(merged, "writer", { thinking: "high" })).toThrow(/not allowed/);

		// an unknown key inside an array entry is named with its index
		const { shared: shared2, local: local2 } = layout();
		writeLocal(local2, {
			roles: {
				writer: [
					{ model: "zai/glm-5.3", thinking: "medium" },
					{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium", fallback: [] as Alt[] },
				],
			},
		});
		expect(() => lib.loadModelRoles(shared2, local2)).toThrow(/writer.*\[1\].*fallback/);
	});

	it("a local object role may carry systemPrompt, and a local replacement drops the shared one unless it repeats it", () => {
		const { shared, local } = layout();
		writeLocal(local, { roles: { prose: { ...localProse, systemPrompt: "~/x/.pi/agents/r/SYSTEM.md" } } });
		const merged = lib.loadModelRoles(shared, local);
		expect((merged.roles.prose as { systemPrompt?: string }).systemPrompt).toBe("~/x/.pi/agents/r/SYSTEM.md");

		// a shared role's value survives when the local file does not replace the role
		const sharedWithPrompt = baseFile();
		sharedWithPrompt.roles.research.systemPrompt = "~/x/.pi/agents/r/SYSTEM.md";
		const { shared: shared2, local: local2 } = layout(sharedWithPrompt);
		writeLocal(local2, { roles: { prose: localProse } });
		const merged2 = lib.loadModelRoles(shared2, local2);
		expect((merged2.roles.research as { systemPrompt?: string }).systemPrompt).toBe("~/x/.pi/agents/r/SYSTEM.md");

		// a local replacement drops the shared value unless it repeats it
		writeLocal(local2, {
			roles: { research: { model: "zai/glm-5.3", thinking: "high", alternatives: [{ model: "claude-bridge/claude-sonnet-5-5" }] } },
		});
		const merged3 = lib.loadModelRoles(shared2, local2);
		expect((merged3.roles.research as { systemPrompt?: string }).systemPrompt).toBeUndefined();
	});

	it("the array role form stays key-less: systemPrompt inside an array entry is rejected", () => {
		const { shared, local } = layout();
		writeLocal(local, {
			roles: {
				writer: [{ model: "zai/glm-5.3", thinking: "medium", systemPrompt: "/x/.pi/agents/r/SYSTEM.md" }],
			},
		});
		expect(() => lib.loadModelRoles(shared, local)).toThrow(/writer.*\[0\].*systemPrompt/);
	});

	it("keeps the bridge rule on a shared role the local file replaces", () => {
		const { shared, local } = layout();
		writeLocal(local, { roles: { review: { model: "zai/glm-5.3", thinking: "high", alternatives: [{ model: "iqRouter/grunt", thinking: "high" }] } } });
		expect(() => lib.loadModelRoles(shared, local)).toThrow(/review.*claude-bridge/);
		// the same chain under a name the shared file lacks is the user's business
		writeLocal(local, { roles: { reviewer: { model: "zai/glm-5.3", thinking: "high", alternatives: [{ model: "iqRouter/grunt", thinking: "high" }] } } });
		expect(() => lib.loadModelRoles(shared, local)).not.toThrow();
	});

	it("checks the shared file's own extra roles for a bridge id too", () => {
		const raw = baseFile();
		raw.roles.writer = localWriter;
		const { shared, local } = layout(raw);
		expect(() => lib.loadModelRoles(shared, local)).toThrow(/writer.*claude-bridge/);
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
				lib.loadModelRoles(shared, local);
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
			lib.loadModelRoles(shared, local);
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
		expect(() => lib.loadModelRoles(shared, local)).toThrow(new RegExp(`${local.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*(uid|owned)`));
	});

	it("model-role resolves local roles through PI_MODEL_ROLES_LOCAL and fails closed on a broken local file", () => {
		const { shared, local } = layout();
		writeLocal(local, { roles: { prose: localProse, implementation: localImplementation } });
		const env = { ...cliEnv(), PI_MODEL_ROLES_LOCAL: local };
		const run = (...args: string[]) => spawnSync("bash", [BIN, "--", ...args, "--file", shared], { encoding: "utf8", env });

		const prose = run("prose");
		expect(prose.status).toBe(0);
		expect(prose.stdout).toBe("zai/glm-5.3:low\n");
		const impl = run("implementation");
		expect(impl.status).toBe(0);
		expect(impl.stdout).toBe("zai/glm-5.3:high\n");

		fs.chmodSync(local, 0o666);
		const broken = run("implementation");
		expect(broken.status).toBe(1);
		expect(broken.stderr).toContain(local);
	});

	it("model-role --describe prints a local role without a description as a bare name", () => {
		const { shared, local } = layout();
		writeLocal(local, { roles: { prose: localProse } });
		const env = { ...cliEnv(), PI_MODEL_ROLES_LOCAL: local };
		const r = spawnSync("bash", [BIN, "--", "--describe", "--file", shared], { encoding: "utf8", env });
		expect(r.status).toBe(0);
		expect(r.stdout).toMatch(/^prose:$/m);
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

describe("model-roles: overlay layers", () => {
	// The four-layer merge: shared file, then the global overlays in link order,
	// then the project overlay, then the human's local file (wins last). Each
	// overlay layer is an overlay.json path; loadModelRoles reads, pins and
	// validates it, and a layer that fails is skipped with a reported problem
	// while the layers below it still apply.
	let agentDir: string;
	let savedAgentDir: string | undefined;

	beforeEach(() => {
		// The pin lives under the session's agent dir; the suite must not read or
		// write the developer's real one.
		savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-roles-agent-"));
		tmpDirs.push(agentDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	});

	/** A shared file on disk from `raw`. */
	function sharedFile(raw: unknown = baseFile()): string {
		const file = path.join(tmpDir(), "model-roles.json");
		fs.writeFileSync(file, JSON.stringify(raw));
		return file;
	}

	/** A local file on disk from `raw`, mode 0600 like the loader's gauntlet wants. */
	function localFile(raw: unknown): string {
		const file = path.join(tmpDir(), "model-roles.local.json");
		fs.writeFileSync(file, JSON.stringify(raw));
		fs.chmodSync(file, 0o600);
		return file;
	}

	/**
		* One overlay layer: a folder with an overlay.json and its pin, returned as
		* the overlay.json path. The pin is the convention the spec fixes —
		* <agentDir>/skill-audit/linked/<sha256 of the overlay's real path>.overlay.json
		* holding the sha256 of the overlay.json bytes — written here so the merge
		* tests pin the convention themselves and do not depend on the writer.
		*/
	function makeLayer(name: string, roles: Record<string, unknown>, raw?: string): string {
		const dir = path.join(tmpDir(), name);
		fs.mkdirSync(dir, { recursive: true });
		const content = raw ?? JSON.stringify({ version: 1, roles });
		fs.writeFileSync(path.join(dir, "overlay.json"), content);
		const id = crypto.createHash("sha256").update(fs.realpathSync(dir).normalize("NFC")).digest("hex");
		const pinDir = path.join(agentDir, "skill-audit", "linked");
		fs.mkdirSync(pinDir, { recursive: true });
		fs.writeFileSync(
			path.join(pinDir, `${id}.overlay.json`),
			JSON.stringify({
				version: 1,
				configSha256: crypto.createHash("sha256").update(content).digest("hex"),
				linkedAt: new Date().toISOString(),
			}),
		);
		return path.join(dir, "overlay.json");
	}

	/** A layer role that a Claude Code session can run: a bridge alternative. */
	const layerRole = (model: string) => ({
		model,
		thinking: "high",
		alternatives: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "high" }],
	});

	// loadModelRoles does not accept the ordered `layers` parameter or return
	// `problems` yet; the cast lets this suite compile and fail at runtime for
	// the right reason (the layers are ignored, problems is undefined).
	const loadWithLayers = (file: string, local: string | null, layers: string[]): any =>
		(lib.loadModelRoles as any)(file, local, layers);

	it("the human local file wins over every overlay layer", () => {
		// AC 15: all four layers define `research`; the local file's value wins.
		const shared = sharedFile();
		const local = localFile({ roles: { research: layerRole("iqRouter/local-research") } });
		const globalLayer = makeLayer("global", {
			research: layerRole("zai/global-research"),
			"notes-writer": layerRole("zai/notes-writer"),
		});
		const projectLayer = makeLayer("project", { research: layerRole("zai/project-research") });
		const merged = loadWithLayers(shared, local, [globalLayer, projectLayer]);
		expect(merged.roles.research.model).toBe("iqRouter/local-research");
		// The layers were merged at all: a role only the global layer defines is present.
		expect(lib.hasRole(merged, "notes-writer")).toBe(true);
		expect(Array.isArray(merged.problems)).toBe(true);
	});

	it("a project overlay wins over a global overlay", () => {
		// AC 16: a global and a project overlay both define `review`; the project wins.
		const shared = sharedFile();
		const globalLayer = makeLayer("global", { review: layerRole("zai/global-review") });
		const projectLayer = makeLayer("project", { review: layerRole("zai/project-review") });
		const merged = loadWithLayers(shared, null, [globalLayer, projectLayer]);
		expect(merged.roles.review.model).toBe("zai/project-review");
	});

	it("global overlays merge in file order", () => {
		// AC 17: two global overlays define `lead`; the later packages entry wins.
		const shared = sharedFile();
		const first = makeLayer("first", { lead: layerRole("zai/first-lead") });
		const second = makeLayer("second", { lead: layerRole("zai/second-lead") });
		const merged = loadWithLayers(shared, null, [first, second]);
		expect(merged.roles.lead.model).toBe("zai/second-lead");
	});

	it("an invalid overlay layer is dropped, the rest still resolve", () => {
		// AC 18: an overlay layer whose overlay.json is invalid is skipped with a
		// reported problem; the shared and local layers still resolve.
		const shared = sharedFile();
		const local = localFile({ roles: { research: layerRole("iqRouter/local-research") } });
		const bad = makeLayer("bad", {}, '{"version":1,"mcpServers":[]}');
		const merged = loadWithLayers(shared, local, [bad]);
		expect(merged.roles.research.model).toBe("iqRouter/local-research");
		expect(merged.problems.length).toBeGreaterThan(0);
		expect(merged.problems.join("\n")).toMatch(/mcpServers|invalid|bad/i);
	});
});

// The contract at the top of lib/model-roles.ts: the file must also run from a plain
// agent directory where no installed packages are resolvable. The probe copies the lib
// folder to a temp folder with no node_modules above it and imports the module under
// plain node, so any value import that reaches the pi package fails here, not at runtime.
describe("package-free import graph", () => {
	it("imports lib/model-roles.ts from a folder with no node_modules", () => {
		const libSource = path.resolve(import.meta.dirname, "../.pi/extensions/lib");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-roles-import-"));
		tmpDirs.push(dir);
		const libDir = path.join(dir, "lib");
		fs.mkdirSync(libDir);
		for (const name of fs.readdirSync(libSource)) {
			if (name.endsWith(".ts")) fs.copyFileSync(path.join(libSource, name), path.join(libDir, name));
		}
		const script = `import(${JSON.stringify(path.join(libDir, "model-roles.ts"))})
			.then((m) => { if (typeof m.loadModelRoles !== "function") throw new Error("loadModelRoles missing"); })
			.catch((e) => { console.error(e); process.exit(1); });`;
		const run = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(run.status, run.stderr).toBe(0);
	});
});

describe("readOwnedTextFile", () => {
	it("reads a regular file owned by this user and returns undefined for a missing one", () => {
		const dir = tmpDir();
		const file = path.join(dir, "roles.json");
		fs.writeFileSync(file, "text\n");
		fs.chmodSync(file, 0o600);
		expect(lib.readOwnedTextFile(file)).toBe("text\n");
		expect(lib.readOwnedTextFile(path.join(dir, "absent.json"))).toBeUndefined();
	});

	it("rejects a hard-linked file only when the nlink option is asked for", () => {
		const dir = tmpDir();
		const file = path.join(dir, "roles.json");
		fs.writeFileSync(file, "text\n");
		fs.chmodSync(file, 0o600);
		fs.linkSync(file, path.join(dir, "second.json"));
		expect(() => lib.readOwnedTextFile(file, { nlink: true })).toThrow(/link/i);
		// without the option the link count is not the reader's business
		expect(lib.readOwnedTextFile(file)).toBe("text\n");
	});

	it("checks nlink before mode and mode before ownership, all before the read", () => {
		const dir = tmpDir();
		const file = path.join(dir, "roles.json");
		fs.writeFileSync(file, "text\n");
		fs.chmodSync(file, 0o664);
		fs.linkSync(file, path.join(dir, "second.json"));
		// nlink first: the hard link is reported even though the mode is also bad
		expect(() => lib.readOwnedTextFile(file, { nlink: true })).toThrow(/link/i);
		// mode before ownership: the group-writable mode is reported even though the
		// file would also fail the uid check
		const realUid = process.getuid?.() ?? 0;
		vi.spyOn(process, "getuid").mockReturnValue(realUid + 1);
		expect(() => lib.readOwnedTextFile(file)).toThrow(/mode|writable/i);
	});
});
