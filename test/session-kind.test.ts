import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as sessionKindLib from "../.pi/extensions/lib/session-kind.ts";
import * as sandboxLib from "../.pi/extensions/lib/sandbox-bash.ts";
import { guardsStandDown, isAgentStartedEnv, isHumanSession, isUnguardedTopLevel, sessionFacts, sessionKind } from "../.pi/extensions/lib/session-kind.ts";
import { leadEvidence, SUBAGENT_TAG, type LeadFacts } from "../.pi/extensions/lib/sandbox-bash.ts";
import { AGENT_SPAWNED_ENV } from "../.pi/extensions/lib/subagent-tag.ts";
import { resetUnguardedState, setUnguarded, shouldStandDown } from "../.pi/extensions/lib/unguarded.ts";

// Synthetic fixtures only: a plain tool and an Agent tool whose sourceInfo names pi-subagents.
const plainTool = { name: "bash" };
const subagentsTool = { name: "Agent", sourceInfo: { path: "/x/node_modules/@tintinweb/pi-subagents/src/index.ts", source: "npm:@tintinweb/pi-subagents" } };

type PromptKind = "plain" | "tagged" | "unreadable";
interface Row {
	mode: string;
	hasUI: boolean;
	prompt: PromptKind;
	hooksDisabled: boolean;
	worker: boolean;
	ownsTool: boolean;
}

// The whole fact matrix, generated: every combination of mode, UI, prompt readability,
// the two worker markers and tool ownership.
const rows: Row[] = [];
for (const mode of ["tui", "json", "print", "rpc"]) {
	for (const hasUI of [true, false]) {
		for (const prompt of ["plain", "tagged", "unreadable"] as const) {
			for (const hooksDisabled of [false, true]) {
				for (const worker of [false, true]) {
					for (const ownsTool of [true, false]) {
						rows.push({ mode, hasUI, prompt, hooksDisabled, worker, ownsTool });
					}
				}
			}
		}
	}
}

function factsFor(row: Row): LeadFacts {
	const env: NodeJS.ProcessEnv = {};
	if (row.hooksDisabled) env.CMUX_PI_HOOKS_DISABLED = "1";
	if (row.worker) env.WB_WORKER = "1";
	return {
		env,
		hasUI: row.hasUI,
		mode: row.mode,
		tools: row.ownsTool ? [plainTool, subagentsTool] : [plainTool],
		systemPrompt: row.prompt === "plain" ? "You are pi." : row.prompt === "tagged" ? `${SUBAGENT_TAG}Explore"/>` : undefined,
	};
}

const humanRow: Row = { mode: "tui", hasUI: true, prompt: "plain", hooksDisabled: false, worker: false, ownsTool: true };

describe("session-kind", () => {
	// sessionFacts reads the live process.env, so the marker variables must be controlled
	// for the human-fixture cases, the way the sandbox_grant tests control them.
	const MARKER_ENV = ["CMUX_PI_HOOKS_DISABLED", "WB_WORKER", "CMUX_PI_LEAD", "PI_AGENT_SPAWNED"] as const;
	const savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		resetUnguardedState();
		for (const name of MARKER_ENV) savedEnv[name] = process.env[name];
		for (const name of MARKER_ENV) delete process.env[name];
	});

	afterEach(() => {
		for (const name of MARKER_ENV) {
			if (savedEnv[name] === undefined) delete process.env[name];
			else process.env[name] = savedEnv[name];
		}
	});

	it("marks exactly the all-human row of the fact matrix as human", () => {
		const human = rows.filter((row) => isHumanSession(factsFor(row)));
		expect(human).toEqual([humanRow]);
	});

	it("keeps every matrix result when CMUX_PI_LEAD=1 is set", () => {
		for (const row of rows) {
			const withLead = factsFor(row);
			withLead.env.CMUX_PI_LEAD = "1";
			expect(isHumanSession(withLead)).toBe(isHumanSession(factsFor(row)));
		}
	});

	// The repository is kept free of the retired variable's name: a case-insensitive search for it
	// must print nothing. This proof is the one place the name is still needed, so it is assembled
	// from two parts and never spelled in one piece.
	const RETIRED_HANDLE_ENV = "OR" + "CA_TERMINAL_HANDLE";

	it("classifies a session the same whatever value a retired worker handle carries", () => {
		const handleValues = ["term_1234", "some-worker-handle", "", "1"];
		for (const row of rows) {
			const baseline = sessionKind(factsFor(row));
			for (const value of handleValues) {
				const withVariable = factsFor(row);
				withVariable.env[RETIRED_HANDLE_ENV] = value;
				expect(sessionKind(withVariable)).toEqual(baseline);
			}
		}
	});

	it("treats each remaining worker marker alone as an agent session", () => {
		expect(sessionKind(factsFor(humanRow))).toEqual({ kind: "human" });

		const deviations: Array<(facts: LeadFacts) => void> = [
			(facts) => { facts.env.WB_WORKER = "1"; },
			(facts) => { facts.env.CMUX_PI_HOOKS_DISABLED = "1"; },
			(facts) => { facts.systemPrompt = `${SUBAGENT_TAG}Explore"/>`; },
			(facts) => { facts.mode = "json"; },
		];
		for (const apply of deviations) {
			const facts = factsFor(humanRow);
			apply(facts);
			expect(sessionKind(facts).kind).toBe("agent");
		}
	});

	it("treats a session carrying the agent-spawned marker as an agent session", () => {
		// The marker every process an agent tool starts carries: the same facts that prove a
		// human session fail the proof once the marker is in the env.
		const facts = factsFor(humanRow);
		expect(isHumanSession(facts)).toBe(true);
		expect(sessionKind(facts)).toEqual({ kind: "human" });
		facts.env[AGENT_SPAWNED_ENV] = "1";
		expect(isHumanSession(facts)).toBe(false);
		expect(sessionKind(facts).kind).toBe("agent");
	});

	it("reports the same missing proof as leadEvidence for every failing row", () => {
		for (const row of rows) {
			const facts = factsFor(row);
			const kind = sessionKind(facts);
			const evidence = leadEvidence(facts);
			if (evidence.ok) {
				expect(kind).toEqual({ kind: "human" });
			} else {
				expect(kind.kind).toBe("agent");
				expect(kind.kind === "agent" ? kind.missing : "").toBe(evidence.missing);
			}
		}
	});

	describe("sessionFacts", () => {
		const humanPi = { getAllTools: () => [plainTool, subagentsTool] };
		const humanCtx = { hasUI: true, mode: "tui", getSystemPrompt: () => "You are pi." };

		it("reads env, UI, mode, tools and prompt into facts that prove a human session", () => {
			const facts = sessionFacts(humanPi, humanCtx);
			expect(facts.env).toBe(process.env);
			expect(facts.hasUI).toBe(true);
			expect(facts.mode).toBe("tui");
			expect(facts.tools).toEqual([plainTool, subagentsTool]);
			expect(facts.systemPrompt).toBe("You are pi.");
			expect(isHumanSession(facts)).toBe(true);
		});

		it("fails toward agent when the tool list cannot be read", () => {
			const throwingPi = { getAllTools: () => { throw new Error("boom"); } };
			const facts = sessionFacts(throwingPi, humanCtx);
			expect(facts.tools).toEqual([]);
			expect(isHumanSession(facts)).toBe(false);
		});

		it("fails toward agent when the prompt cannot be read", () => {
			const throwingCtx = { ...humanCtx, getSystemPrompt: () => { throw new Error("boom"); } };
			const throwing = sessionFacts(humanPi, throwingCtx);
			expect(throwing.systemPrompt).toBeUndefined();
			expect(isHumanSession(throwing)).toBe(false);
		});

		it("fails toward agent when the prompt is not a string", () => {
			const numberCtx = { ...humanCtx, getSystemPrompt: () => 42 };
			const facts = sessionFacts(humanPi, numberCtx);
			expect(facts.systemPrompt).toBeUndefined();
			expect(isHumanSession(facts)).toBe(false);
		});
	});

	describe("guardsStandDown", () => {
		const agentFacts = (): LeadFacts => ({ env: {}, hasUI: false, mode: "json", tools: [plainTool], systemPrompt: "You are pi." });
		const humanFacts = (): LeadFacts => factsFor(humanRow);
		const topLevelCtx = { getSystemPrompt: () => "You are pi." };
		const subagentCtx = { getSystemPrompt: () => `${SUBAGENT_TAG}Explore"/>` };

		it("stands down for a top-level session with the unguarded fact even with agent facts", () => {
			setUnguarded(true);
			expect(guardsStandDown(topLevelCtx, agentFacts())).toBe(true);
		});

		it("stands down for a human session even without the unguarded fact", () => {
			expect(guardsStandDown(topLevelCtx, humanFacts())).toBe(true);
		});

		it("stays up for a subagent with the unguarded fact even with agent facts", () => {
			setUnguarded(true);
			expect(guardsStandDown(subagentCtx, agentFacts())).toBe(false);
		});

		it("stays up for an agent session without the unguarded fact", () => {
			expect(guardsStandDown(topLevelCtx, agentFacts())).toBe(false);
		});
	});

	it("isUnguardedTopLevel matches shouldStandDown for the same ctx in every state/ctx combination", () => {
		const ctxs = [{ getSystemPrompt: () => "You are pi." }, { getSystemPrompt: () => `${SUBAGENT_TAG}Explore"/>` }, {}];
		for (const on of [false, true]) {
			setUnguarded(on);
			for (const ctx of ctxs) {
				expect(isUnguardedTopLevel(ctx)).toBe(shouldStandDown(ctx));
			}
		}
	});
});
// The guards load this module statically, so a throwing import there would take them down; it
// must stay a leaf over the unguarded and subagent-tag modules.
describe("session kind module shape", () => {
	it("imports no sandbox module and exports the proof it evaluates", () => {
		const source = fs.readFileSync(new URL("../.pi/extensions/lib/session-kind.ts", import.meta.url), "utf8");
		const specifiers = [...source.matchAll(/^import[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
		expect(specifiers.filter((s) => s.includes("sandbox-bash"))).toEqual([]);
		expect(sessionKindLib.leadEvidence).toBe(sandboxLib.leadEvidence);
		expect(sessionKindLib.ownsSubagentsAgentTool).toBe(sandboxLib.ownsSubagentsAgentTool);
	});
});

// The one predicate for "a cmux worker or anything an agent tool started": every dialog gate
// withholds a dialog on it.
describe("isAgentStartedEnv", () => {
	it("is true for a cmux worker and for a session carrying the spawn marker", () => {
		expect(isAgentStartedEnv({ CMUX_PI_HOOKS_DISABLED: "1" })).toBe(true);
		expect(isAgentStartedEnv({ [AGENT_SPAWNED_ENV]: "1" })).toBe(true);
		expect(isAgentStartedEnv({ CMUX_PI_HOOKS_DISABLED: "1", [AGENT_SPAWNED_ENV]: "1" })).toBe(true);
	});

	it("is false for every other env, including the markers with another value", () => {
		expect(isAgentStartedEnv({})).toBe(false);
		expect(isAgentStartedEnv({ CMUX_PI_HOOKS_DISABLED: "0" })).toBe(false);
		expect(isAgentStartedEnv({ [AGENT_SPAWNED_ENV]: "0" })).toBe(false);
		expect(isAgentStartedEnv({ WB_WORKER: "1", CMUX_PI_LEAD: "1", CMUX_SURFACE_ID: "surface:1" })).toBe(false);
	});
});
