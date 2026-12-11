import crypto from "node:crypto";
import { execSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classify } from "../.pi/extensions/lib/command-effects.ts";
import { evaluateToolCall } from "../.pi/security/guard-core.ts";
import { policy } from "../.pi/security/policy.ts";
import { SUBAGENT_TAG, leadEvidence, type LeadFacts } from "../.pi/extensions/lib/sandbox-bash.ts";
import type { ModelRoles, RoleOption } from "../.pi/extensions/lib/model-roles.ts";
import * as modelRoles from "../.pi/extensions/lib/model-roles.ts";
import * as mandate from "../.pi/extensions/lib/mandate.ts";
import type { Mandate } from "../.pi/extensions/lib/mandate-file.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

// The orchestrator proof, pinned as a pure decision over facts the caller
// supplies: nothing here touches the process env, the real role files or the
// real mandate file — the extension wiring tests do that with temp fixtures.

const option = (model: string, level: "low" | "medium" | "high" = "medium"): RoleOption => ({
	model,
	thinking: level,
	levels: [level],
});

// The role fixture the proof runs against: the orchestrator role names a Fable
// model (default and alternative), and the lead role sits on another model.
const ROLES: ModelRoles = {
	roles: {
		lead: {
			description: "Owns the brief.",
			...option("claude-bridge/claude-opus-5-5"),
			alternatives: [option("iqRouter/grunt", "high")],
		},
		review: { description: "Reviews the diff.", ...option("claude-bridge/claude-opus-5-5"), alternatives: [] },
		implementation: { description: "Writes the code.", ...option("zai/glm-5.3"), alternatives: [] },
		research: { description: "Reads and reports.", ...option("zai/glm-5.3-flash", "low"), alternatives: [] },
		orchestrator: {
			description: "Plans the goal, dispatches leads, verifies their reports.",
			...option("claude-bridge/claude-fable-5-2"),
			alternatives: [option("claude-bridge/claude-fable-5-3")],
		},
	},
};

const agentTool = { name: "Agent", sourceInfo: { source: "node_modules/@tintinweb/pi-subagents/dist/agent" } };

const leadOk: LeadFacts = {
	env: {},
	hasUI: true,
	mode: "tui",
	tools: [agentTool],
	systemPrompt: "You are the orchestrator session prompt.",
};

type ProofFacts = {
	flag: boolean;
	lead: LeadFacts;
	env: NodeJS.ProcessEnv;
	paused: boolean;
};

const facts = (overrides: Partial<ProofFacts> = {}): ProofFacts => ({
	flag: true,
	lead: leadOk,
	env: {},
	paused: false,
	...overrides,
});

const missing = (f: ProofFacts): string => {
	const result = mandate.orchestratorProof(f);
	if (result.ok) throw new Error("expected a missing proof");
	return result.missing;
};

describe("rolesForModel", () => {
	it("returns every role whose default or an alternative names the exact id", () => {
		expect(modelRoles.rolesForModel(ROLES, "claude-bridge/claude-fable-5-2")).toEqual(["orchestrator"]);
		// The orchestrator role's alternative names it too, not just the default.
		expect(modelRoles.rolesForModel(ROLES, "claude-bridge/claude-fable-5-3")).toEqual(["orchestrator"]);
		expect(modelRoles.rolesForModel(ROLES, "iqRouter/grunt")).toEqual(["lead"]);
		// Two roles name the opus id: both come back, in roleNames order.
		expect(modelRoles.rolesForModel(ROLES, "claude-bridge/claude-opus-5-5")).toEqual(["lead", "review"]);
	});

	it("returns nothing for an unknown id and matches exactly, never by prefix", () => {
		expect(modelRoles.rolesForModel(ROLES, "zai/glm-5.4")).toEqual([]);
		// A longer id that merely starts with a known one is a different id.
		expect(modelRoles.rolesForModel(ROLES, "claude-bridge/claude-fable-5-2-x")).toEqual([]);
		// The lookup takes the full "provider/id"; a bare id is not one.
		expect(modelRoles.rolesForModel(ROLES, "claude-fable-5-2")).toEqual([]);
	});
});

describe("orchestratorProof", () => {
	it("passes a session that holds every marker", () => {
		expect(mandate.orchestratorProof(facts())).toEqual({ ok: true });
	});

	it("refuses a session without the flag", () => {
		expect(missing(facts({ flag: false }))).toBe("no --orchestrator flag");
	});

	it.each([
		["no interactive UI", { ...leadOk, hasUI: false }, "no interactive UI in this session"],
		["a cmux worker env", { ...leadOk, env: { CMUX_PI_HOOKS_DISABLED: "1" } }, "cmux worker (CMUX_PI_HOOKS_DISABLED=1)"],
		["a worker env", { ...leadOk, env: { WB_WORKER: "1" } }, "worker session (WB_WORKER=1)"],
		["no Agent tool from pi-subagents", { ...leadOk, tools: [] }, "no Agent tool from the pi-subagents extension in this session"],
		[
			"a subagent-tagged system prompt",
			{ ...leadOk, systemPrompt: `child ${SUBAGENT_TAG}x"> subagent mode.` },
			"subagent session (its system prompt carries the subagent tag)",
		],
		["a non-tui mode", { ...leadOk, mode: "rpc" }, "neither a Pi TUI nor a human-driven lead session"],
	] as [string, LeadFacts, string][])("%s passes leadEvidence's own missing through", (_label, badLead, expected) => {
		// The proof does not reword the human-presence evidence: whatever
		// leadEvidence misses is exactly what the caller sees.
		expect(missing(facts({ lead: badLead }))).toBe(expected);
		expect(leadEvidence(badLead).ok).toBe(false);
	});

	it("refuses a cmux lead", () => {
		expect(missing(facts({ env: { CMUX_PI_LEAD: "1" } }))).toBe("a cmux lead");
	});

	it("refuses a session that runs inside the sandbox", () => {
		expect(missing(facts({ env: { NONO_CAP_FILE: "/tmp/cap.json" } }))).toBe("runs inside the sandbox");
	});

	it("refuses a paused session", () => {
		expect(missing(facts({ paused: true }))).toBe("mandate paused (/mandate off)");
	});

	it("passes any model: the proof carries no model or role fact at all", () => {
		// The proof's fact set has no model dimension: a flagged, human-driven,
		// unsandboxed, unpaused session passes whatever model it runs on.
		expect(mandate.orchestratorProof(facts())).toEqual({ ok: true });
		expect(Object.keys(facts()).sort()).toEqual(["env", "flag", "lead", "paused"]);
	});
});

describe("MandateSession pause", () => {
	it("starts unpaused and ungranted", () => {
		// The state shape the GREEN step ships: paused plus granted.
		expect((new mandate.MandateSession().state() as { paused: boolean; granted: boolean }).granted).toBe(false);
		expect(new mandate.MandateSession().state().paused).toBe(false);
	});

	it("off pauses; on unpauses", () => {
		const latch = new mandate.MandateSession();
		latch.off();
		expect(latch.state().paused).toBe(true);
		latch.on();
		expect(latch.state().paused).toBe(false);
	});
});

describe("MandateSession grant", () => {
	it("granted defaults to false; grant sets it and revoke clears it", () => {
		const session = new mandate.MandateSession();
		expect(session.state().granted).toBe(false);
		session.grant();
		expect(session.state().granted).toBe(true);
		session.revoke();
		expect(session.state().granted).toBe(false);
	});

	it("pause and grant are independent latches", () => {
		const session = new mandate.MandateSession();
		session.off();
		session.grant();
		expect(session.state()).toEqual({ paused: true, granted: true });
		session.on();
		expect(session.state()).toEqual({ paused: false, granted: true });
		session.revoke();
		expect(session.state()).toEqual({ paused: false, granted: false });
	});
});

describe("wireMandate: the in-session grant", () => {
	// The wiring over a fake pi: the proof reads the live process env, so the
	// markers that would fail it are cleared per test and restored after. The
	// fake session carries every lead fact: TUI, the pi-subagents Agent tool,
	// a readable untagged prompt.

	const MARKERS = ["NONO_CAP_FILE", "CMUX_PI_LEAD", "WB_WORKER", "ORCA_TERMINAL_HANDLE", "CMUX_PI_HOOKS_DISABLED"];
	const savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		for (const name of MARKERS) savedEnv[name] = process.env[name];
		for (const name of MARKERS) delete process.env[name];
	});

	afterEach(() => {
		for (const [name, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	const wire = (flags: Record<string, boolean | string> = {}) => {
		const pi = createFakePi({ flags });
		// The fake pi's default tool list is empty; the proof needs the
		// pi-subagents Agent tool to judge the session a lead.
		(pi as any).getAllTools = () => [agentTool];
		const wired = mandate.wireMandate(asExtensionAPI(pi));
		const ctx = {
			hasUI: true,
			mode: "tui",
			getSystemPrompt: () => "You are the orchestrator session prompt.",
		} as never;
		return { pi, wired, ctx };
	};

	it("without the flag proofFor fails; after grant it passes; after revoke it fails with the same missing", () => {
		const { wired, ctx } = wire();
		const before = wired.proofFor(ctx);
		expect(before.ok).toBe(false);
		wired.session.grant();
		expect(wired.proofFor(ctx)).toEqual({ ok: true });
		wired.session.revoke();
		const after = wired.proofFor(ctx);
		expect(after).toEqual(before);
	});

	it("proofFor(ctx, { granted: true }) passes without the flag and leaves the session state untouched", () => {
		const { wired, ctx } = wire();
		expect(wired.proofFor(ctx, { granted: true })).toEqual({ ok: true });
		expect(wired.session.state().granted).toBe(false);
	});

	it.each([
		["a cmux worker env", { CMUX_PI_HOOKS_DISABLED: "1" }],
		["a cmux lead", { CMUX_PI_LEAD: "1" }],
		["the sandbox", { NONO_CAP_FILE: "/tmp/cap.json" }],
	] as [string, Record<string, string>][])("with the grant, %s still fails the proof with orchestratorProof's own missing (AC34)", (_label, marker) => {
		const { wired, ctx } = wire();
		wired.session.grant();
		for (const [name, value] of Object.entries(marker)) process.env[name] = value;
		try {
			const result = wired.proofFor(ctx);
			expect(result.ok).toBe(false);
			// The missing text is derived from orchestratorProof over the same
			// facts, never typed: the grant may lift the flag, nothing else.
			const expected = mandate.orchestratorProof({ flag: true, lead: { ...leadOk, env: process.env }, env: process.env, paused: false });
			expect(expected.ok).toBe(false);
			if (expected.ok) throw new Error("the fixture must miss");
			if (result.ok) throw new Error("expected a miss");
			expect(result.missing).toBe(expected.missing);
		} finally {
			for (const name of Object.keys(marker)) delete process.env[name];
		}
	});

	it("with the grant, a paused mandate still fails the proof (AC34)", () => {
		const { wired, ctx } = wire();
		wired.session.grant();
		wired.session.off();
		const result = wired.proofFor(ctx);
		expect(result.ok).toBe(false);
		const expected = mandate.orchestratorProof({ flag: true, lead: leadOk, env: {}, paused: true });
		expect(expected.ok).toBe(false);
		if (expected.ok) throw new Error("the fixture must miss");
		if (result.ok) throw new Error("expected a miss");
		expect(result.missing).toBe(expected.missing);
	});

	it("flagSource names the launch flag, the grant, or both routes, and the three differ", () => {
		const flagged = wire({ orchestrator: true });
		const granted = wire();
		granted.wired.session.grant();
		const none = wire();
		const flagText = flagged.wired.flagSource();
		const grantText = granted.wired.flagSource();
		const noneText = none.wired.flagSource();
		expect(flagText).toContain("--orchestrator");
		expect(noneText).toContain("pi -o");
		expect(noneText).toContain("/orchestrator");
		expect(new Set([flagText, grantText, noneText]).size).toBe(3);
	});
});

describe("mandateDecision", () => {
	// The decision procedure with every input injected: the mandate file, the
	// proof, the classifier, the git checkout lookup, the platform and the
	// clock. The tests pin the ORDER the checks fire in — each case breaks two
	// things and expects the earlier step's reason — plus the semantics of the
	// deny list and the rate counters. The snapshot and PR-merge steps arrive
	// with later steps; until then their commands fail closed as classes.

	const mandateOf = (overrides: Partial<Mandate> = {}): Mandate => ({
		version: 1,
		enabled: true,
		roots: ["/h/Projects"],
		deny: ["delete", "merged-cleanup", "pr-merge"],
		repos: [],
		limits: { perHour: 30, perSession: 200 },
		securityLabels: ["security"],
		securityPaths: [],
		...overrides,
	});

	interface DecisionDeps {
		loadMandate: () => { ok: true; mandate: Mandate; sha256: string } | { ok: false; reason: string };
		proof: () => { ok: true } | { ok: false; missing: string };
		classify: (text: string, cwd: string) => { classes: readonly string[] };
		checkout: (cwd: string) => { top: string; commonDir: string } | undefined;
		platform: string;
		now: () => number;
	}

	const NOW = 1_000_000;

	const decide = (overrides: {
		command?: string;
		cwd?: string;
		latch?: { paused: boolean };
		rate?: { passesAt: readonly number[] };
		deps?: Partial<DecisionDeps>;
	} = {}) =>
		mandate.mandateDecision({
			command: overrides.command ?? "git fetch origin",
			cwd: overrides.cwd ?? "/h/Projects/repo",
			latch: overrides.latch ?? { paused: false },
			rate: overrides.rate ?? { passesAt: [] },
			deps: {
				loadMandate: overrides.deps?.loadMandate ?? (() => ({ ok: true, mandate: mandateOf(), sha256: "abc" })),
				proof: overrides.deps?.proof ?? (() => ({ ok: true })),
				classify: overrides.deps?.classify ?? (() => ({ classes: [] })),
				checkout: overrides.deps?.checkout ?? (() => ({ top: "/h/Projects/repo", commonDir: "/h/Projects/repo/.git" })),
				platform: overrides.deps?.platform ?? "darwin",
				now: overrides.deps?.now ?? (() => NOW),
			},
		});

	const miss = (result: ReturnType<typeof decide>): string => {
		if (result.kind !== "miss") throw new Error(`expected a miss, got ${JSON.stringify(result)}`);
		return result.reason ?? "";
	};

	it("passes a clean call with empty classes and the checkout as repo", () => {
		const result = decide();
		expect(result.kind).toBe("pass");
		if (result.kind !== "pass") throw new Error("expected a pass");
		expect(result.classes).toEqual([]);
		expect(result.repo).toBe("/h/Projects/repo");
	});

	it("a paused latch wins over a broken file (step 1 before step 2)", () => {
		const result = decide({
			latch: { paused: true },
			deps: { loadMandate: () => ({ ok: false, reason: "mode 666; run chmod 600" }) },
		});
		expect(miss(result)).toBe("mandate paused (/mandate off)");
	});

	it("a missing file is a silent miss (step 2)", () => {
		expect(decide({ deps: { loadMandate: () => ({ ok: false, reason: "no file" }) } })).toEqual({ kind: "miss" });
	});

	it("'no mandate' is a silent miss (step 2)", () => {
		// A policy without defaults.mandate is the normal off state, like "no file":
		// no dialog note, no reason on the miss.
		expect(decide({ deps: { loadMandate: () => ({ ok: false, reason: "no mandate" }) } })).toEqual({ kind: "miss" });
	});

	it("an invalid file shows its reason, even when the proof also fails (step 2 before step 4)", () => {
		const result = decide({
			deps: {
				loadMandate: () => ({ ok: false, reason: "mode 666; run chmod 600" }),
				proof: () => ({ ok: false, missing: "no --orchestrator flag" }),
			},
		});
		expect(miss(result)).toBe("mode 666; run chmod 600");
	});

	it("a disabled mandate shows a reason (step 2)", () => {
		const result = decide({ deps: { loadMandate: () => ({ ok: true, mandate: mandateOf({ enabled: false }), sha256: "abc" }) } });
		expect(result.kind).toBe("miss");
		expect(miss(result)).toMatch(/\S/);
	});

	it("a failing proof shows its missing text (steps 4 and 5)", () => {
		expect(miss(decide({ deps: { proof: () => ({ ok: false, missing: "no --orchestrator flag" }) } }))).toBe(
			"no --orchestrator flag",
		);
	});

	it("a cwd outside every root misses with 'outside roots' (step 6)", () => {
		expect(miss(decide({ cwd: "/elsewhere/repo" }))).toContain("outside roots");
	});

	it("a cwd inside a root but outside a git checkout misses with 'not a git checkout' (step 6)", () => {
		expect(miss(decide({ deps: { checkout: () => undefined } }))).toContain("not a git checkout");
	});

	it("on linux the fence miss fires before the rate limit (step 6a before step 7)", () => {
		// One recorded pass with perHour 1: the rate limit would fire too, but
		// the platform check decides first.
		const result = decide({
			deps: {
				platform: "linux",
				loadMandate: () => ({ ok: true, mandate: mandateOf({ limits: { perHour: 1, perSession: 200 } }), sha256: "abc" }),
			},
			rate: { passesAt: [NOW - 1000] },
		});
		expect(miss(result)).toContain("the write fence has no in-root denies on linux");
		// Without the rate pressure, the platform reason still stands alone.
		expect(miss(decide({ deps: { platform: "linux" } }))).toContain("the write fence has no in-root denies on linux");
	});

	it("the perHour and perSession limits miss with 'rate limit' (step 7), and old passes age out of the hour", () => {
		const perHour = decide({
			deps: { loadMandate: () => ({ ok: true, mandate: mandateOf({ limits: { perHour: 2, perSession: 200 } }), sha256: "abc" }) },
			rate: { passesAt: [NOW - 5000, NOW - 2500] },
		});
		expect(miss(perHour)).toContain("rate limit");

		const perSession = decide({
			deps: { loadMandate: () => ({ ok: true, mandate: mandateOf({ limits: { perHour: 30, perSession: 2 } }), sha256: "abc" }) },
			rate: { passesAt: [NOW - 5000, NOW - 2500] },
		});
		expect(miss(perSession)).toContain("rate limit");

		// Two hours old: outside the rolling window, so only the session count
		// sees them, and perSession 200 does not.
		const aged = decide({
			deps: { loadMandate: () => ({ ok: true, mandate: mandateOf({ limits: { perHour: 2, perSession: 200 } }), sha256: "abc" }) },
			rate: { passesAt: [NOW - 2 * 60 * 60 * 1000, NOW - 2 * 60 * 60 * 1000 - 1000] },
		});
		expect(aged.kind).toBe("pass");
	});

	it("a hard class misses naming it (step 9), after the rate check", () => {
		const rateFirst = decide({
			deps: {
				loadMandate: () => ({ ok: true, mandate: mandateOf({ limits: { perHour: 1, perSession: 200 } }), sha256: "abc" }),
				classify: () => ({ classes: ["opaque"] }),
			},
			rate: { passesAt: [NOW - 1000] },
		});
		expect(miss(rateFirst)).toContain("rate limit");

		expect(miss(decide({ deps: { classify: () => ({ classes: ["opaque"] }) } }))).toContain("opaque");
		// A command with a hard and a soft class reports the hard one: the
		// soft check never runs.
		expect(miss(decide({ deps: { classify: () => ({ classes: ["opaque", "delete"] }) } }))).toContain("opaque");
	});

	it("soft classes follow the deny list and the repo entry's allow (step 11), and the pass records the repo (step 12)", () => {
		// Default deny: delete is in the deny list and no entry allows it.
		expect(miss(decide({ deps: { classify: () => ({ classes: ["delete"] }) } }))).toContain("delete");

		// A class absent from the deny list needs no entry.
		const notDenied = decide({
			deps: {
				loadMandate: () => ({ ok: true, mandate: mandateOf({ deny: ["pr-merge"] }), sha256: "abc" }),
				classify: () => ({ classes: ["delete"] }),
			},
		});
		expect(notDenied.kind).toBe("pass");

		// An entry whose path equals the checkout allows a denied class.
		const allowed = decide({
			deps: {
				loadMandate: () => ({
					ok: true,
					mandate: mandateOf({
						repos: [{ path: "/h/Projects/repo", github: "example-org/example-repo", allow: ["delete"] }],
					}),
					sha256: "abc",
				}),
				classify: () => ({ classes: ["delete"] }),
			},
		});
		expect(allowed.kind).toBe("pass");
		if (allowed.kind !== "pass") throw new Error("expected a pass");
		expect(allowed.repo).toBe("/h/Projects/repo");
	});
});

describe("mandateDecision: script snapshots", () => {
	// Step 5: a lone `bash <file>`, `sh <file>` or `./file` call is read once,
	// judged as text (guard-core first, then the real classifier), and run as a
	// private copy. Real files in a temp folder; the snapshot folder is injected
	// through deps.snapshotDir, so nothing touches ~/.config/pi.

	let tmp: string;
	let repo: string;
	let snaps: string;

	beforeEach(() => {
		tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandate-snap-")));
		repo = path.join(tmp, "repo");
		fs.mkdirSync(repo);
		snaps = path.join(tmp, "snaps");
	});

	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	const mandateOf = (overrides: Partial<Mandate> = {}): Mandate => ({
		version: 1,
		enabled: true,
		roots: [tmp],
		deny: ["delete", "merged-cleanup", "pr-merge"],
		repos: [],
		limits: { perHour: 30, perSession: 200 },
		securityLabels: ["security"],
		securityPaths: [],
		...overrides,
	});

	const classifyReal = (seen: string[]) => (text: string, cwd: string) => {
		seen.push(text);
		const result = classify(text, cwd, os.homedir());
		return {
			classes: [...result.classes],
			networkCreds: result.networkCreds,
			segments: result.segments.map((segment) => ({
				cwd: segment.cwd ?? cwd,
				classes: [...segment.classes],
				paths: segment.paths,
			})),
		};
	};

	const decide = (
		command: string,
		options: { mandate?: Mandate; rate?: number[]; cwd?: string } = {},
	) => {
		const seen: string[] = [];
		const result = mandate.mandateDecision({
			command,
			cwd: options.cwd ?? repo,
			latch: { paused: false },
			rate: { passesAt: options.rate ?? [] },
			deps: {
				loadMandate: () => ({ ok: true, mandate: options.mandate ?? mandateOf(), sha256: "abc" }),
				proof: () => ({ ok: true }),
				classify: classifyReal(seen),
				checkout: () => ({ top: repo, commonDir: path.join(repo, ".git") }),
				platform: "darwin",
				now: () => 1_000_000,
				snapshotDir: () => snaps,
			} as never,
		});
		return { result, seen };
	};

	const write = (name: string, text: string | Buffer, dir = repo): string => {
		const file = path.join(dir, name);
		fs.writeFileSync(file, text);
		return file;
	};

	const sha = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

	const snapshotFiles = (): string[] => (fs.existsSync(snaps) ? fs.readdirSync(snaps) : []);

	const passOf = (result: ReturnType<typeof decide>["result"]) => {
		if (result.kind !== "pass") throw new Error(`expected a pass, got ${JSON.stringify(result)}`);
		const snapshot = (result as unknown as { snapshot?: { file: string; sha256: string; runCommand: string } }).snapshot;
		if (snapshot === undefined) throw new Error("expected a snapshot on the pass");
		return { pass: result, snapshot };
	};

	const missReason = (result: ReturnType<typeof decide>["result"]): string => {
		if (result.kind !== "miss") throw new Error(`expected a miss, got ${JSON.stringify(result)}`);
		return result.reason ?? "";
	};

	// The runCommand's words as a shell reads them back: proves the quoting.
	const wordsOf = (runCommand: string): string[] => {
		const out = spawnSync("/bin/sh", ["-c", `set -- ${runCommand}; printf '%s\\n' "$@"`], { encoding: "utf8" });
		return out.stdout.split("\n").slice(0, -1);
	};

	it("passes a clean script: the classifier sees the file's text, the sha is the text's, the copy is private", () => {
		const text = "git status\ngit log -1\n";
		const file = write("ok.sh", text);
		const { result, seen } = decide(`bash ${file}`);
		const { snapshot } = passOf(result);
		expect(seen).toEqual([text]);
		expect(snapshot.sha256).toBe(sha(text));
		expect(path.dirname(snapshot.file)).toBe(snaps);
		expect(path.basename(snapshot.file)).toMatch(/^[0-9a-f]{8,}\.sh$/);
		expect(fs.readFileSync(snapshot.file, "utf8")).toBe(text);
		expect(fs.statSync(snapshot.file).mode & 0o777).toBe(0o600);
		expect(fs.statSync(snaps).mode & 0o777).toBe(0o700);
		expect(snapshot.runCommand.startsWith("/bin/bash ")).toBe(true);
		expect(wordsOf(snapshot.runCommand)).toEqual(["/bin/bash", snapshot.file]);
	});

	it("two passes use two different copies", () => {
		const file = write("ok.sh", "git status\n");
		const a = passOf(decide(`bash ${file}`).result).snapshot.file;
		const b = passOf(decide(`bash ${file}`).result).snapshot.file;
		expect(a).not.toBe(b);
	});

	it.each(["bash", "sh"])("snapshots `%s <abs file>` with args quoted safely", (shell) => {
		// The script text carries no positional reference: a variable in a path
		// argument is a hard class, so the args are pinned on the run command.
		const file = write("args.sh", "git status\n");
		const { snapshot } = passOf(decide(`${shell} ${file} 'a b' "it's;x" '$HOME' ''`).result);
		expect(wordsOf(snapshot.runCommand)).toEqual(["/bin/bash", snapshot.file, "a b", "it's;x", "$HOME", ""]);
	});

	it("snapshots `./file` and a cwd-relative `bash sub/x.sh`, resolved against the call's cwd", () => {
		write("run.sh", "git status\n");
		fs.mkdirSync(path.join(repo, "sub"));
		write("x.sh", "git status\n", path.join(repo, "sub"));
		const dot = passOf(decide("./run.sh one").result).snapshot;
		expect(wordsOf(dot.runCommand)).toEqual(["/bin/bash", dot.file, "one"]);
		expect(fs.readFileSync(dot.file, "utf8")).toBe("git status\n");
		const rel = passOf(decide("bash sub/x.sh").result).snapshot;
		expect(fs.readFileSync(rel.file, "utf8")).toBe("git status\n");
	});

	it("reads a file of exactly 64 KiB, and refuses nothing about its length otherwise", () => {
		const text = `${"#".repeat(64 * 1024 - 1)}\n`;
		const file = write("edge.sh", text);
		expect(passOf(decide(`bash ${file}`).result).snapshot.sha256).toBe(sha(text));
	});

	it.each([
		["a variable", "bash $TMPDIR/x.sh"],
		["a braced variable", "bash ${TMPDIR}/x.sh"],
		["a tilde", "bash ~/x.sh"],
		["a glob", "bash *.sh"],
		["a glob in the middle", "bash sub/?.sh"],
		["a substitution", "bash $(echo x).sh"],
		["a backtick substitution", "bash `echo x`.sh"],
	])("a script path with %s stays opaque and nothing is copied", (_label, command) => {
		write("x.sh", "ls\n");
		const { result, seen } = decide(command);
		expect(missReason(result)).toContain("opaque");
		expect(seen).toEqual([command]);
		expect(snapshotFiles()).toEqual([]);
	});

	it.each([
		["a chained call", "git status && bash x.sh"],
		["an env wrapper", "env sh x.sh"],
		["another shell", "zsh x.zsh"],
		["a shell flag", "bash --rcfile x.sh"],
		["a piped call", "bash x.sh | cat"],
		["a trailing background", "bash x.sh &"],
	])("%s is not snapshotted: today's classification stands", (_label, command) => {
		write("x.sh", "ls\n");
		write("x.zsh", "ls\n");
		const { result, seen } = decide(command);
		expect(seen).toEqual([command]);
		expect(snapshotFiles()).toEqual([]);
		expect(result.kind).toBe("miss");
		expect(missReason(result)).toContain("opaque");
	});

	it("a bash -c string is not snapshotted either: the classifier sees the typed command", () => {
		const { seen } = decide('bash -c "ls"');
		expect(seen).toEqual(['bash -c "ls"']);
		expect(snapshotFiles()).toEqual([]);
	});

	it.each([
		["a glob", "bash x.sh *.log"],
		["a question mark", "bash x.sh a?b"],
		["a character class", "bash x.sh [abc]"],
	])("an unquoted %s in an argument keeps the call opaque and copies nothing", (_label, command) => {
		write("x.sh", "echo ok\n");
		const { result, seen } = decide(command);
		expect(missReason(result)).toContain("opaque");
		expect(seen).toEqual([command]);
		expect(snapshotFiles()).toEqual([]);
	});

	it("a quoted glob argument still rides the copy, as a literal", () => {
		const file = write("quoted.sh", "git status\n");
		const { snapshot } = passOf(decide(`bash ${file} '*.log'`).result);
		expect(wordsOf(snapshot.runCommand)).toEqual(["/bin/bash", snapshot.file, "*.log"]);
	});

	describe("a file that cannot be read once is opaque, never a throw", () => {
		it("a symlink, even to a fine script", () => {
			const real = write("real.sh", "ls\n");
			const link = path.join(repo, "link.sh");
			fs.symlinkSync(real, link);
			expect(missReason(decide(`bash ${link}`).result)).toContain("opaque");
			expect(missReason(decide("./link.sh").result)).toContain("opaque");
			expect(snapshotFiles()).toEqual([]);
		});

		it("a folder", () => {
			fs.mkdirSync(path.join(repo, "dir.sh"));
			expect(missReason(decide("bash dir.sh").result)).toContain("opaque");
		});

		it("a file one byte over 64 KiB", () => {
			const file = write("big.sh", `${"#".repeat(64 * 1024)}\n`);
			expect(missReason(decide(`bash ${file}`).result)).toContain("opaque");
			expect(snapshotFiles()).toEqual([]);
		});

		it("invalid UTF-8", () => {
			const file = write("bin.sh", Buffer.from([0x6c, 0x73, 0x0a, 0xff, 0xfe, 0x0a]));
			expect(missReason(decide(`bash ${file}`).result)).toContain("opaque");
			expect(snapshotFiles()).toEqual([]);
		});

		it("a missing file", () => {
			expect(missReason(decide(`bash ${path.join(repo, "nope.sh")}`).result)).toContain("opaque");
			expect(missReason(decide("./nope.sh").result)).toContain("opaque");
		});

		it("a file the process cannot read", () => {
			const file = write("locked.sh", "ls\n");
			fs.chmodSync(file, 0o000);
			expect(() => decide(`bash ${file}`)).not.toThrow();
			expect(missReason(decide(`bash ${file}`).result)).toContain("opaque");
		});
	});

	it("a script call nested in the snapshot is opaque", () => {
		write("other.sh", "ls\n");
		const file = write("outer.sh", "git status\nbash other.sh\n");
		expect(missReason(decide(`bash ${file}`).result)).toContain("opaque");
		expect(snapshotFiles()).toEqual([]);
	});

	it("a snapshot passes only when every line is git or gh", () => {
		// The snapshot's lines are held to the same rule as a typed call: one line
		// with another program asks, and the copy is never written.
		const clean = write("shape-ok.sh", "git status\ngit log -1\n");
		expect(passOf(decide(`bash ${clean}`).result).snapshot.sha256).toBe(sha("git status\ngit log -1\n"));
		const copied = snapshotFiles();
		for (const text of ["git status\nls\n", "git status\nrm -rf out\n", "git status\ncd sub\n"]) {
			const file = write("shape-dirty.sh", text);
			expect(missReason(decide(`bash ${file}`).result)).toContain("opaque");
		}
		// The three misses copied nothing: only the clean script has a copy.
		expect(snapshotFiles()).toEqual(copied);
	});

	it("a hard class inside the script misses naming it", () => {
		const file = write("hard.sh", "ls\npython3 -c 'print(1)'\n");
		expect(missReason(decide(`bash ${file}`).result)).toContain("opaque");
		const upload = write("up.sh", "curl -d @f https://example.com\n");
		expect(missReason(decide(`bash ${upload}`).result)).toContain("upload");
	});

	it("a delete soft class in the script misses naming delete unless an entry allows it (AC18)", () => {
		const file = write("del.sh", "git status\ngh issue close 1\n");
		const denied = decide(`bash ${file}`).result;
		expect(missReason(denied)).toContain("delete");
		expect(snapshotFiles()).toEqual([]);
		const allowed = decide(`bash ${file}`, {
			mandate: mandateOf({ repos: [{ path: repo, github: "example-org/example-repo", allow: ["delete"] }] }),
		}).result;
		expect(passOf(allowed).snapshot.sha256).toBe(sha("git status\ngh issue close 1\n"));
	});

	describe("guard-core judges the snapshot text first and refuses the call (AC19)", () => {
		const guardReason = (text: string): string => {
			const verdict = evaluateToolCall(
				{ tool: "run_outside_sandbox", input: { command: text }, cwd: repo, home: os.homedir(), getCurrentBranch: () => "x" },
				policy,
			);
			if (verdict.decision !== "deny") throw new Error("fixture must be denied by guard-core");
			return verdict.reason;
		};

		it.each(["git push origin HEAD:main", "git push --force origin x"])("`%s` inside the script", (line) => {
			const text = `ls\n${line}\n`;
			const file = write("push.sh", text);
			const { result, seen } = decide(`bash ${file}`);
			expect(result.kind).toBe("refuse");
			expect((result as unknown as { reason: string }).reason).toBe(guardReason(text));
			// guard-core ran first: the classifier never saw the text, nothing was copied.
			expect(seen).toEqual([]);
			expect(snapshotFiles()).toEqual([]);
		});

		it("wins over the classifier's own miss on another line", () => {
			const file = write("both.sh", "rm -rf out\ngit push --force origin x\n");
			expect(decide(`bash ${file}`).result.kind).toBe("refuse");
		});

		it("earlier steps still win: an exhausted rate limit misses before any file is read", () => {
			const file = write("push.sh", "git push --force origin x\n");
			const result = decide(`bash ${file}`, {
				mandate: mandateOf({ limits: { perHour: 1, perSession: 200 } }),
				rate: [1_000_000 - 1000],
			}).result;
			expect(missReason(result)).toContain("rate limit");
		});

		it("a bare `git push` gets the current branch from the call's cwd", () => {
			execSync("git init -q -b main .", { cwd: repo, stdio: "ignore" });
			const file = write("bare.sh", "git push\n");
			expect(decide(`bash ${file}`).result.kind).toBe("refuse");
			execSync("git checkout -q -b feature/x", { cwd: repo, stdio: "ignore" });
			expect(decide(`bash ${file}`).result.kind).not.toBe("refuse");
		}, 60_000);
	});
});

describe("mandateDecision: PR merge checks", () => {
	// A pr-merge the entry allows is resolved read-only before it can pass:
	// the PR's labels, changed files and head decide whether the merge is the
	// hard security class, and the typed -R cannot point the merge at another
	// repo. The gh call is an injected dep (the tests never run gh) and the
	// tests pin the argv it receives.

	const REPO = "/h/Projects/repo";
	const GH = "example-org/example-repo";
	const HEAD = "abc123def4567890";
	const JSON_FIELDS = "url,labels,files,changedFiles,headRefOid,baseRefName";

	const mandateOf = (overrides: Partial<Mandate> = {}): Mandate => ({
		version: 1,
		enabled: true,
		roots: ["/h/Projects"],
		deny: ["delete", "merged-cleanup", "pr-merge"],
		repos: [{ path: REPO, github: GH, allow: ["pr-merge"] }],
		limits: { perHour: 30, perSession: 200 },
		securityLabels: ["security"],
		securityPaths: [],
		...overrides,
	});

	// The `gh pr view --json` fields, in gh's own shapes (labels by name, files
	// by path); a stub returns exactly these or a failure.
	const pr = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
		url: `https://github.com/${GH}/pull/12`,
		labels: [{ name: "enhancement" }],
		files: [{ path: "src/a.ts" }, { path: "docs/b.md" }],
		changedFiles: 2,
		headRefOid: HEAD,
		baseRefName: "main",
		...overrides,
	});

	type PrResult = { ok: true; fields: Record<string, unknown> } | { ok: false; reason: string };

	const decide = (
		command: string,
		options: {
			mandate?: Mandate;
			prResult?: PrResult;
			prThrows?: boolean;
			withoutPrView?: boolean;
			rate?: number[];
			snapshotDir?: () => string;
			prOf?: (selector: string) => PrResult;
			defaultBranch?: string | Record<string, string>;
		} = {},
	) => {
		const calls: string[][] = [];
		const result = mandate.mandateDecision({
			command,
			cwd: REPO,
			latch: { paused: false },
			rate: { passesAt: options.rate ?? [] },
			deps: {
				loadMandate: () => ({ ok: true, mandate: options.mandate ?? mandateOf(), sha256: "abc" }),
				proof: () => ({ ok: true }),
				classify: (text: string, cwd: string) => {
					const classified = classify(text, cwd, os.homedir());
					return {
						classes: [...classified.classes],
						networkCreds: classified.networkCreds,
						segments: classified.segments.map((segment) => ({
							cwd: segment.cwd ?? cwd,
							argv: segment.argv,
							classes: [...segment.classes],
							paths: segment.paths,
						})),
					};
				},
				checkout: () => ({ top: REPO, commonDir: path.join(REPO, ".git") }),
				platform: "darwin",
				now: () => 1_000_000,
				...(options.withoutPrView
					? {}
					: {
							prView: (argv: readonly string[]) => {
								calls.push([...argv]);
								if (options.prThrows) throw new Error("gh pr view exploded");
								if (options.prOf !== undefined) return options.prOf(argv[2] ?? "");
								return options.prResult ?? { ok: true, fields: pr() };
							},
						}),
				defaultBranchOf: (_cwd: string, remote: string) =>
					typeof options.defaultBranch === "object" ? options.defaultBranch[remote] : options.defaultBranch,
				configuredRemotesOf: () => ["origin"],
				...(options.snapshotDir !== undefined ? { snapshotDir: options.snapshotDir } : {}),
			} as never,
		});
		return { result, calls };
	};

	const missReason = (result: ReturnType<typeof decide>["result"]): string => {
		if (result.kind !== "miss") throw new Error(`expected a miss, got ${JSON.stringify(result)}`);
		return result.reason ?? "";
	};

	const runCommandOf = (result: ReturnType<typeof decide>["result"]): string | undefined =>
		(result as unknown as { runCommand?: string }).runCommand;

	const securityMiss = (command: string, options: { prResult?: PrResult; mandate?: Mandate } = {}) => {
		const { result, calls } = decide(command, options);
		expect(missReason(result)).toContain("security-pr-merge");
		return calls;
	};

	it("resolves the PR read-only before a merge passes, with the typed selector verbatim", () => {
		const { result, calls } = decide("gh pr merge 12 --squash");
		expect(result.kind).toBe("pass");
		expect(calls).toEqual([["pr", "view", "12", "--json", JSON_FIELDS]]);
		if (result.kind !== "pass") throw new Error("expected a pass");
		expect(result.classes).toContain("pr-merge");
		expect(runCommandOf(result)).toBe("'gh' 'pr' 'merge' '12' '--squash' --match-head-commit abc123def4567890");
	});

	it("passes -R, --repo and --repo= through verbatim", () => {
		const dashR = decide("gh pr merge 12 -R example-org/example-repo");
		expect(dashR.result.kind).toBe("pass");
		expect(dashR.calls).toEqual([["pr", "view", "12", "-R", GH, "--json", JSON_FIELDS]]);
		expect(decide("gh pr merge 12 --repo example-org/example-repo").calls).toEqual([
			["pr", "view", "12", "--repo", GH, "--json", JSON_FIELDS],
		]);
		expect(decide("gh pr merge 12 --repo=example-org/example-repo").calls).toEqual([
			["pr", "view", "12", "--repo=example-org/example-repo", "--json", JSON_FIELDS],
		]);
	});

	it("a review resolves the same PR but runs the typed command unchanged", () => {
		const { result, calls } = decide("gh pr review 12 --approve");
		expect(result.kind).toBe("pass");
		expect(calls).toEqual([["pr", "view", "12", "--json", JSON_FIELDS]]);
		expect(runCommandOf(result)).toBeUndefined();
	});

	it("an api merge form resolves the PR by its path URL and runs the typed command", () => {
		const command = `gh api -X PUT repos/${GH}/pulls/12/merge -f sha=${HEAD}`;
		const { result, calls } = decide(command);
		expect(result.kind).toBe("pass");
		expect(calls).toEqual([["pr", "view", `https://github.com/${GH}/pull/12`, "--json", JSON_FIELDS]]);
		expect(runCommandOf(result)).toBeUndefined();
	});

	it("a typed --match-head-commit equal to the head still passes", () => {
		expect(decide(`gh pr merge 12 --squash --match-head-commit ${HEAD}`).result.kind).toBe("pass");
	});

	it("nothing is resolved without a pr-merge class: a plain pr view passes untouched", () => {
		const { result, calls } = decide("gh pr view 12 --json url");
		expect(result.kind).toBe("pass");
		expect(calls).toEqual([]);
	});

	it("no gh call when the entry does not allow pr-merge: the soft miss names the class", () => {
		const noEntry = decide("gh pr merge 12 --squash", { mandate: mandateOf({ repos: [] }) });
		expect(missReason(noEntry.result)).toContain("pr-merge");
		expect(noEntry.calls).toEqual([]);
		const otherAllow = decide("gh pr merge 12 --squash", {
			mandate: mandateOf({ repos: [{ path: REPO, github: GH, allow: ["delete"] }] }),
		});
		expect(missReason(otherAllow.result)).toContain("pr-merge");
		expect(otherAllow.calls).toEqual([]);
	});

	it("fail closed without an entry pinning github, even when pr-merge is not denied", () => {
		const { result, calls } = decide("gh pr merge 12 --squash", { mandate: mandateOf({ deny: ["delete"], repos: [] }) });
		expect(missReason(result)).toContain("security-pr-merge");
		expect(calls).toEqual([]);
	});

	it("an entry without github misses pr-merge and names github", () => {
		// The cast stands in for the spec change that makes MandateRepo.github
		// optional: a project entry may pin a path without a github repo.
		const { result, calls } = decide("gh pr merge 12 --squash", {
			mandate: mandateOf({ repos: [{ path: REPO, allow: ["pr-merge"] } as unknown as Mandate["repos"][number]] }),
		});
		expect(missReason(result)).toContain("github");
		expect(calls).toEqual([]);
	});

	it("fail closed when the dep is not wired at all", () => {
		const { result, calls } = decide("gh pr merge 12 --squash", { withoutPrView: true });
		expect(missReason(result)).toContain("security-pr-merge");
		expect(calls).toEqual([]);
	});

	it("an exhausted rate limit misses before any gh call", () => {
		const { result, calls } = decide("gh pr merge 12 --squash", {
			mandate: mandateOf({ limits: { perHour: 1, perSession: 200 } }),
			rate: [1_000_000 - 1000],
		});
		expect(missReason(result)).toContain("rate limit");
		expect(calls).toEqual([]);
	});

	it.each([
		["a security label, case-insensitively", pr({ labels: [{ name: "SECURITY" }] })],
		["a changed file under a protected .pi entry", pr({ files: [{ path: ".pi/extensions/x.ts" }, { path: "src/a.ts" }] })],
		["a changed file under the audit ledger", pr({ files: [{ path: ".pi/skill-audit/ledger.json" }] })],
		["a changed skill permission file", pr({ files: [{ path: ".pi/skills/thing/pi-permissions.json" }] })],
		["a changed file under scripts/", pr({ files: [{ path: "scripts/foo.ts" }] })],
		["a changed package.json", pr({ files: [{ path: "package.json" }] })],
		["a changed lock file", pr({ files: [{ path: "package-lock.json" }] })],
		["a changed workflow", pr({ files: [{ path: ".github/workflows/ci.yml" }] })],
		["more changed files than gh returned", pr({ changedFiles: 101 })],
		["a missing field", pr({ headRefOid: undefined })],
		["a non-GitHub URL", pr({ url: "https://gitlab.example.com/example-org/example-repo/pull/12" })],
		["a URL the runner cannot parse", pr({ url: "https://github.com/example-org" })],
	])("a PR with %s is the hard class, not a pass", (_label, fields) => {
		expect(securityMiss("gh pr merge 12 --squash", { prResult: { ok: true, fields } })).toHaveLength(1);
	});

	it("a label listed in securityLabels is the hard class", () => {
		securityMiss("gh pr merge 12 --squash", {
			mandate: mandateOf({ securityLabels: ["security", "sec-label"] }),
			prResult: { ok: true, fields: pr({ labels: [{ name: "sec-label" }] }) },
		});
	});

	it("a changed file under a securityPaths entry is the hard class", () => {
		securityMiss("gh pr merge 12 --squash", {
			mandate: mandateOf({ securityPaths: ["infra/"] }),
			prResult: { ok: true, fields: pr({ files: [{ path: "infra/tf/main.tf" }] }) },
		});
	});

	it("a failing, and a throwing, pr view are the hard class", () => {
		expect(securityMiss("gh pr merge 12 --squash", { prResult: { ok: false, reason: "exit 1" } })).toHaveLength(1);
		const thrown = decide("gh pr merge 12 --squash", { prThrows: true });
		expect(missReason(thrown.result)).toContain("security-pr-merge");
	});

	it.each([
		["--auto", "gh pr merge 12 --squash --auto"],
		["--admin", "gh pr merge 12 --squash --admin"],
		["a --hostname other than github.com", "gh pr merge 12 --squash --hostname example.com"],
		["a typed --match-head-commit with another value", `gh pr merge 12 --squash --match-head-commit deadbeef99`],
		["an api merge without -f sha=<head>", `gh api -X PUT repos/${GH}/pulls/12/merge`],
		["an api merge with --input", `gh api -X PUT repos/${GH}/pulls/5/merge -f sha=${HEAD} --input b.json`],
		["an api merge with --input=", `gh api -X PUT repos/${GH}/pulls/5/merge --input=b.json -f sha=${HEAD}`],
	] as [string, string][])("%s on the typed command is the hard class", (_label, command) => {
		securityMiss(command);
	});

	it("a merge aimed at another repo misses naming the repo mismatch (gh pr form)", () => {
		const { result, calls } = decide("gh pr merge 12 -R other-org/other-repo", {
			prResult: { ok: true, fields: pr({ url: "https://github.com/other-org/other-repo/pull/12" }) },
		});
		expect(missReason(result)).toContain("repo mismatch");
		expect(missReason(result)).toContain("other-org/other-repo");
		expect(calls).toHaveLength(1);
	});

	it("a merge aimed at another repo misses naming the repo mismatch (api form)", () => {
		const command = `gh api -X PUT repos/other-org/other-repo/pulls/12/merge -f sha=${HEAD}`;
		const { result } = decide(command, {
			prResult: { ok: true, fields: pr({ url: "https://github.com/other-org/other-repo/pull/12" }) },
		});
		expect(missReason(result)).toContain("repo mismatch");
		expect(missReason(result)).toContain("other-org/other-repo");
	});

	it.each([
		"gh api graphql -f query='mutation { mergePullRequest(...) }'",
		"gh api -X PUT repos/o/r/contents/a.txt -f content=x",
		"gh secret set X",
	] as string[])("%s stays opaque at the decision level, with no gh call", (command) => {
		const { result, calls } = decide(command);
		expect(missReason(result)).toContain("opaque");
		expect(calls).toEqual([]);
	});

	describe("a merge inside a snapshotted script", () => {
		// The head pin the typed form gets cannot be appended to a script copy,
		// so a head checked now could move before the merge runs: a merge or an
		// approve found in the checked text is the hard class, unresolved.
		let tmp: string;
		let snaps: string;

		beforeEach(() => {
			tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mandate-pr-")));
			snaps = path.join(tmp, "snaps");
		});

		afterEach(() => {
			fs.rmSync(tmp, { recursive: true, force: true });
		});

		it.each([
			["a merge", "gh pr merge 12 --squash\n"],
			["an approve", "gh pr review 12 --approve\n"],
		] as [string, string][])("%s inside the script text is the hard class, with no gh call and no copy", (_label, text) => {
			const file = path.join(tmp, "merge.sh");
			fs.writeFileSync(file, text);
			const { result, calls } = decide(`bash ${file}`, { snapshotDir: () => snaps });
			expect(missReason(result)).toContain("security-pr-merge");
			expect(calls).toEqual([]);
			expect(fs.existsSync(snaps) ? fs.readdirSync(snaps) : []).toEqual([]);
		});
	});

	describe("one merge, a closed flag table, the remote's default branch", () => {
		// A merge passes only as one clean gh command: a second segment can hide a
		// second merge behind the one that was checked. A wrapper or another program
		// is not a gh command at all, so the call asks before the merge check (the
		// next it.each). PR 5 is clean here, PR 6 changes a guard file, and both
		// share a head, so a pin alone cannot tell them apart.
		const HEAD = "aaaaaaa";
		const pr5 = (): Record<string, unknown> => ({
			url: `https://github.com/${GH}/pull/5`,
			labels: [{ name: "enhancement" }],
			files: [{ path: "src/a.ts" }],
			changedFiles: 1,
			headRefOid: HEAD,
			baseRefName: "main",
		});
		const pr6 = (): Record<string, unknown> => ({
			...pr5(),
			url: `https://github.com/${GH}/pull/6`,
			files: [{ path: ".pi/extensions/x.ts" }],
		});
		const prBySelector = (selector: string): PrResult =>
			selector === "6" || selector.endsWith("/pull/6")
				? { ok: true, fields: pr6() }
				: { ok: true, fields: pr5() };

		it.each([
			"gh pr merge 5 --squash && gh pr merge 6 --squash",
			"gh pr merge 5 --squash && gh pr merge 6 --squash; gh pr view 5",
			"gh pr merge 5 --squash; gh pr merge 6 -R evil/other --squash; gh pr view 5",
			`gh api -X PUT repos/${GH}/pulls/5/merge -f sha=${HEAD} && gh api -X PUT repos/${GH}/pulls/6/merge`,
		] as string[])("%s is the hard class: only one clean gh command may merge", (command) => {
			const { result, calls } = decide(command, { prOf: prBySelector });
			expect(missReason(result)).toContain("security-pr-merge");
			// The checked merge is resolved at most once; a hidden second one never runs.
			expect(calls.length).toBeLessThan(2);
		});

		// A wrapper or another program is not a gh command, so the call asks as
		// opaque and the merge is never resolved.
		it.each([
			'bash -c "gh pr merge 5 --squash"',
			"gh pr merge 5 --squash; true",
		] as string[])("%s asks as opaque: only git and gh run without a dialog", (command) => {
			const { result, calls } = decide(command, { prOf: prBySelector });
			expect(missReason(result)).toContain("opaque");
			expect(calls).toEqual([]);
		});

		// A comment asks before the merge check: the raw scan is opaque on it, so
		// the merge is never resolved and the call misses on the hard class.
		it.each([
			"gh pr merge 5 --squash && gh pr merge 6 --squash #",
			"gh pr merge 5 --squash #",
		] as string[])("%s is opaque: a comment asks before the merge check", (command) => {
			const { result, calls } = decide(command, { prOf: prBySelector });
			expect(missReason(result)).toContain("opaque");
			expect(calls).toEqual([]);
		});

		it("a clean single merge passes, its run command built word by word from the argv", () => {
			const { result, calls } = decide("gh pr merge 5 --squash", { prOf: prBySelector });
			expect(result.kind).toBe("pass");
			expect(calls).toEqual([["pr", "view", "5", "--json", JSON_FIELDS]]);
			if (result.kind !== "pass") throw new Error("expected a pass");
			expect(result.runCommand).toBe(`'gh' 'pr' 'merge' '5' '--squash' --match-head-commit ${HEAD}`);
		});

		it("a value flag the table does not know fails closed: the selector shifts and the merge asks", () => {
			const { result } = decide("gh pr merge --subject 5 6 --squash", { prOf: prBySelector });
			expect(missReason(result)).toContain("security-pr-merge");
		});

		it("an attached short repo flag fails closed", () => {
			const { result, calls } = decide("gh pr merge 5 -Revil/x --squash", { prOf: prBySelector });
			expect(missReason(result)).toContain("security-pr-merge");
			expect(calls).toEqual([]);
		});

		it("a known value flag consumes its value: the selector stays the first positional", () => {
			const { result, calls } = decide('gh pr merge 5 --squash -t "msg"', { prOf: prBySelector });
			expect(result.kind).toBe("pass");
			expect(calls).toEqual([["pr", "view", "5", "--json", JSON_FIELDS]]);
		});

		it("the short approve form resolves the PR like the long one", () => {
			const { result, calls } = decide("gh pr review 5 -a", { prOf: prBySelector });
			expect(result.kind).toBe("pass");
			expect(calls).toEqual([["pr", "view", "5", "--json", JSON_FIELDS]]);
		});

		it("a push to the remote's default branch is the hard class, whatever the branch is named", () => {
			const result = decide("git push origin develop", { defaultBranch: "develop" }).result;
			expect(missReason(result)).toContain("default-push");
		});

		it("a push to another branch passes when the default branch reads", () => {
			const result = decide("git push origin feature/x", { defaultBranch: "develop" }).result;
			expect(result.kind).toBe("pass");
		});

		it("a push whose remote default cannot be read fails closed", () => {
			const result = decide("git push origin feature/x").result;
			expect(missReason(result)).toContain("default-push");
		});

		it.each([
			"git -C . push origin develop",
			"git --no-pager push origin develop",
		])("a git option before push does not hide the default branch: %s", (command) => {
			const result = decide(command, { defaultBranch: "develop" }).result;
			expect(missReason(result)).toContain("default-push");
		});

		it.each([
			"git --shallow-file push push origin develop",
			"git --attr-source push push origin develop",
			"git --attr-source push push origin",
			"git --some-future-opt push origin feature/x",
			"git --git-dir=.git push origin develop",
		])("a git option the check cannot place is a miss, never a misread remote: %s", (command) => {
			const result = decide(command, { defaultBranch: { origin: "develop", push: "foo" } }).result;
			expect(missReason(result)).toMatch(/opaque|default-push/);
		});

		it("a git global option that can run chosen code is a miss naming opaque", () => {
			const result = decide("git --config-env=core.sshCommand=PWD fetch origin").result;
			expect(missReason(result)).toContain("opaque");
		});

		it("a listed no-value git option before push still passes with a keyed default", () => {
			const result = decide("git --no-pager push origin feature/x", { defaultBranch: { origin: "develop", push: "foo" } }).result;
			expect(result.kind).toBe("pass");
		});

		it("a git option before push still passes for another branch", () => {
			const result = decide("git --no-pager push origin feature/x", { defaultBranch: "develop" }).result;
			expect(result.kind).toBe("pass");
		});

		it("a push that only sets the upstream passes for another branch", () => {
			const result = decide("git push -u origin feature/x", { defaultBranch: "main" }).result;
			expect(result.kind).toBe("pass");
		});

		it("a force flag stays a miss", () => {
			const result = decide("git push --force-with-lease origin feature/x", { defaultBranch: "main" }).result;
			expect(missReason(result)).toContain("default-push");
		});

		it("an upstream push to the default branch is still the hard class", () => {
			const result = decide("git push -u origin main", { defaultBranch: "main" }).result;
			expect(missReason(result)).toContain("default-push");
		});

		it("an unknown push flag fails closed", () => {
			const result = decide("git push --signed origin feature/x", { defaultBranch: "main" }).result;
			expect(missReason(result)).toContain("default-push");
		});
	});
});

describe("mandateDecision: git and gh segments run in the call's checkout", () => {
	// A folder the agent can write may hold a planted git dir whose config runs
	// programs, and git uses it when the call passes --bare or runs there; gh
	// runs git in its own cwd, so it reaches the same dir. Every git or gh
	// segment must therefore resolve to the call's own checkout, or the call
	// misses. The checkout stub returns the call's checkout for the top and
	// `sub`, and undefined for `fk` — a planted bare repo, where the real lookup
	// exits 128 — and for anything else.

	const REPO = "/h/Projects/repo";
	const CALL_CHECKOUT = { top: REPO, commonDir: path.join(REPO, ".git") };

	const mandateOf = (overrides: Partial<Mandate> = {}): Mandate => ({
		version: 1,
		enabled: true,
		roots: ["/h/Projects"],
		deny: ["delete", "merged-cleanup", "pr-merge"],
		repos: [],
		limits: { perHour: 30, perSession: 200 },
		securityLabels: ["security"],
		securityPaths: [],
		...overrides,
	});

	const decide = (
		command: string,
		options: {
			checkout?: (cwd: string) => { top: string; commonDir: string } | undefined;
			defaultBranch?: string;
		} = {},
	) =>
		mandate.mandateDecision({
			command,
			cwd: REPO,
			latch: { paused: false },
			rate: { passesAt: [] },
			deps: {
				loadMandate: () => ({ ok: true, mandate: mandateOf(), sha256: "abc" }),
				proof: () => ({ ok: true }),
				classify: (text: string, cwd: string) => {
					const classified = classify(text, cwd, os.homedir());
					return {
						classes: [...classified.classes],
						networkCreds: classified.networkCreds,
						segments: classified.segments.map((segment) => ({
							cwd: segment.cwd ?? cwd,
							argv: segment.argv,
							classes: [...segment.classes],
							paths: segment.paths,
						})),
					};
				},
				checkout:
					options.checkout ??
					((cwd: string) => (cwd === REPO || cwd === path.join(REPO, "sub") ? CALL_CHECKOUT : undefined)),
				platform: "darwin",
				now: () => 1_000_000,
				defaultBranchOf: () => options.defaultBranch,
				configuredRemotesOf: () => ["origin"],
			} as never,
		});

	const missReason = (result: ReturnType<typeof decide>): string => {
		if (result.kind !== "miss") throw new Error(`expected a miss, got ${JSON.stringify(result)}`);
		return result.reason ?? "";
	};

	it("git --bare fetch origin misses: the cwd becomes the git dir", () => {
		expect(missReason(decide("git --bare fetch origin"))).toContain("opaque");
	});

	it("a git segment in a planted bare repo misses naming opaque", () => {
		expect(missReason(decide("git -C fk fetch origin"))).toContain("opaque");
	});

	it("a push from a planted bare repo misses", () => {
		expect(missReason(decide("git -C fk push origin feature/x", { defaultBranch: "develop" }))).toContain("opaque");
	});

	it("cd into a planted bare repo misses", () => {
		expect(missReason(decide("cd fk && git fetch origin"))).toContain("opaque");
	});

	it("two -C in one git call miss", () => {
		expect(missReason(decide("git -C x -C fk fetch origin"))).toContain("opaque");
	});

	it("a builtin that exports the environment misses naming opaque", () => {
		expect(missReason(decide("declare -x GIT_SSH_COMMAND=x; git fetch origin"))).toContain("opaque");
	});

	it("a program the classifier does not know misses naming opaque", () => {
		expect(missReason(decide("frobnicate; git fetch origin"))).toContain("opaque");
	});

	it("a background job misses naming opaque", () => {
		expect(missReason(decide("git fetch origin &"))).toContain("opaque");
	});

	it("a here-doc misses naming opaque", () => {
		expect(missReason(decide("git commit -F - <<EOF\nmsg\nEOF"))).toContain("opaque");
	});

	it("an option word with an ANSI-C quote misses naming opaque", () => {
		expect(missReason(decide("echo -$'\\'' ; perl -e \"open F, q{>PWN}\" #'"))).toContain("opaque");
	});

	it("an arithmetic assignment in an option word misses naming opaque", () => {
		expect(missReason(decide("echo -$[GIT_CONFIG_COUNT=0]; git -C sub fetch origin"))).toContain("opaque");
	});

	it("a redirect to a network device path misses naming opaque", () => {
		expect(missReason(decide("git fetch origin; cat /etc/hosts > /dev/tcp/127.0.0.1/8799"))).toContain("opaque");
	});

	it("a git clone misses naming opaque", () => {
		expect(missReason(decide("git clone -c core.sshCommand=x https://e.x/r.git d"))).toContain("opaque");
	});

	it("a subshell misses naming opaque", () => {
		expect(missReason(decide("(git fetch origin)"))).toContain("opaque");
	});

	it("a -C back toward the shell's folder does not move the fetch out of it", () => {
		expect(missReason(decide("cd fk; git -C .. status; git fetch origin"))).toContain("opaque");
	});

	it("a git segment outside every checkout misses", () => {
		expect(missReason(decide("git -C /elsewhere/fk fetch origin"))).toContain("opaque");
	});

	it("a git segment in another checkout misses", () => {
		const result = decide("git -C ../other status", {
			checkout: (cwd) =>
				cwd === REPO
					? CALL_CHECKOUT
					: cwd === "/h/Projects/other"
						? { top: "/h/Projects/other", commonDir: "/h/Projects/other/.git" }
						: undefined,
		});
		expect(missReason(result)).toContain("opaque");
	});

	it("a git segment inside the call's checkout passes", () => {
		expect(decide("git -C sub push origin feature/x", { defaultBranch: "develop" }).kind).toBe("pass");
	});

	it("a plain push passes", () => {
		expect(decide("git push origin feature/x", { defaultBranch: "develop" }).kind).toBe("pass");
	});

	it("git -C . status passes", () => {
		expect(decide("git -C . status").kind).toBe("pass");
	});

	it("a gh segment in a planted bare repo misses naming opaque", () => {
		expect(missReason(decide("cd fk && gh pr view 1"))).toContain("opaque");
	});

	it("a gh repo sync from a planted bare repo misses", () => {
		expect(missReason(decide("cd fk && gh repo sync"))).toContain("opaque");
	});

	it("a gh call from the checkout still passes", () => {
		expect(decide("gh pr view 1").kind).toBe("pass");
	});

	it("gh pr checkout from the checkout misses: a write the class table does not name", () => {
		expect(missReason(decide("gh pr checkout 1"))).toContain("opaque");
	});
});
describe("mandateDecision: only git and gh pass", () => {
	// The human's decision: a call passes only when every segment's program is
	// git or gh and the segments are joined only by `&&`, `||`, `;` or a newline.
	// Everything else asks. The classifier is the real one and the checkout is
	// the call's own, so only the shape decides.

	const REPO = "/h/Projects/repo";
	const CALL_CHECKOUT = { top: REPO, commonDir: path.join(REPO, ".git") };

	const mandateOf = (overrides: Partial<Mandate> = {}): Mandate => ({
		version: 1,
		enabled: true,
		roots: ["/h/Projects"],
		deny: ["delete", "merged-cleanup", "pr-merge"],
		repos: [],
		limits: { perHour: 30, perSession: 200 },
		securityLabels: ["security"],
		securityPaths: [],
		...overrides,
	});

	const decide = (command: string, options: { mandate?: Mandate } = {}) =>
		mandate.mandateDecision({
			command,
			cwd: REPO,
			latch: { paused: false },
			rate: { passesAt: [] },
			deps: {
				loadMandate: () => ({ ok: true, mandate: options.mandate ?? mandateOf(), sha256: "abc" }),
				proof: () => ({ ok: true }),
				classify: (text: string, cwd: string) => {
					const classified = classify(text, cwd, os.homedir());
					return {
						classes: [...classified.classes],
						networkCreds: classified.networkCreds,
						segments: classified.segments.map((segment) => ({
							cwd: segment.cwd ?? cwd,
							argv: segment.argv,
							classes: [...segment.classes],
							paths: segment.paths,
						})),
					};
				},
				checkout: () => CALL_CHECKOUT,
				platform: "darwin",
				now: () => 1_000_000,
				defaultBranchOf: () => "develop",
				configuredRemotesOf: () => ["origin"],
			} as never,
		});

	const missReason = (result: ReturnType<typeof decide>): string => {
		if (result.kind !== "miss") throw new Error(`expected a miss, got ${JSON.stringify(result)}`);
		return result.reason ?? "";
	};

	it.each(["git status", "git fetch origin", "gh pr view 5", "git status && gh pr list", "git status; git log -1"])(
		"a git or gh call passes: %s",
		(command) => {
			expect(decide(command).kind).toBe("pass");
		},
	);

	it.each([
		["git status | cat", "a pipe"],
		["cat f | git status", "a pipe"],
		["cd /tmp && git status", "a cd"],
		["rm -rf x", "another program"],
		["ls", "another program"],
		["git status > out", "a redirect"],
		["git status &", "a background job"],
		["if git status; then echo x; fi", "a keyword"],
		["bash -c 'git status'", "a wrapper"],
		["gh pr checkout 5", "a gh write the table does not name"],
	])("%s misses naming opaque: %s", (command, _label) => {
		expect(missReason(decide(command))).toContain("opaque");
	});

	it("the git and gh soft classes keep their meaning", () => {
		expect(missReason(decide("git branch -d merged"))).toContain("merged-cleanup");
		expect(missReason(decide("gh pr merge 5 --squash"))).toContain("pr-merge");
	});

	it("a per-repo entry still lifts a git or gh soft class", () => {
		const lifted = decide("git branch -d merged", {
			mandate: mandateOf({ repos: [{ path: REPO, github: "example-org/example-repo", allow: ["merged-cleanup"] }] }),
		});
		expect(lifted.kind).toBe("pass");
	});

	it("a soft class only another repo's entry allows misses naming the place", () => {
		// The segment runs in the call's own checkout, which no entry names, while
		// another entry would allow the class: the problem is the place, not the class.
		const result = decide("gh issue close 1", {
			mandate: mandateOf({ repos: [{ path: "/h/Projects/other", github: "example-org/other-repo", allow: ["delete"] }] }),
		});
		expect(missReason(result)).toContain("soft class outside the entry's repo");
	});
});

describe("mandateDecision: default-deny inside git", () => {
	// The classifier's git allow-list decides here too: a git subcommand off the
	// allow-list, or an option off an allowed subcommand's list, or a remote operand
	// that is not a configured remote name, misses naming opaque. The everyday git
	// forms still reach their normal decision.

	const REPO = "/h/Projects/repo";
	const CALL_CHECKOUT = { top: REPO, commonDir: path.join(REPO, ".git") };

	const mandateOf = (overrides: Partial<Mandate> = {}): Mandate => ({
		version: 1,
		enabled: true,
		roots: ["/h/Projects"],
		deny: ["delete", "merged-cleanup", "pr-merge"],
		repos: [],
		limits: { perHour: 30, perSession: 200 },
		securityLabels: ["security"],
		securityPaths: [],
		...overrides,
	});

	const decide = (command: string, options: { mandate?: Mandate } = {}) =>
		mandate.mandateDecision({
			command,
			cwd: REPO,
			latch: { paused: false },
			rate: { passesAt: [] },
			deps: {
				loadMandate: () => ({ ok: true, mandate: options.mandate ?? mandateOf(), sha256: "abc" }),
				proof: () => ({ ok: true }),
				classify: (text: string, cwd: string) => {
					const classified = classify(text, cwd, os.homedir());
					return {
						classes: [...classified.classes],
						networkCreds: classified.networkCreds,
						segments: classified.segments.map((segment) => ({
							cwd: segment.cwd ?? cwd,
							argv: segment.argv,
							classes: [...segment.classes],
							paths: segment.paths,
						})),
					};
				},
				checkout: () => CALL_CHECKOUT,
				platform: "darwin",
				now: () => 1_000_000,
				defaultBranchOf: () => "develop",
				configuredRemotesOf: () => ["origin"],
			} as never,
		});

	const missReason = (result: ReturnType<typeof decide>): string => {
		if (result.kind !== "miss") throw new Error(`expected a miss, got ${JSON.stringify(result)}`);
		return result.reason ?? "";
	};

	it.each([
		"git rebase --exec='touch $T/r12/PWN.rb1' HEAD~2",
		"git rebase -x'touch $T/r12/PWN.rb3' HEAD~2",
		"git difftool -y -x'touch $T/r12/PWN.dt1' HEAD~1",
		"git fetch --upl='touch $T/r12/PWN.fe1;' .",
		"git pull --upload-pack='touch $T/r12/PWN.pu1;' . main",
		"git ls-remote --upload-pac='touch $T/r12/PWN.ls1;' .",
		"git submodule --quiet foreach 'touch $T/r12/PWN.sm1'",
		"git grep -O'touch $T/r12/PWN.gr1' a",
		"git archive --remote=. --exec='touch $T/r12/PWN.ar1;' HEAD",
		"git archive --remote=/tmp/r12/plant --format=pwn HEAD",
		"git send-email --sendmail-cmd='touch $T/r12/PWN.se1' --from=a@example.com --to=a@example.com --confirm=never HEAD~1",
		"git config --global user.name x",
		"git clean -fdx",
		"git fetch .",
		"git fetch https://example.com/r.git",
		"git push . main",
	])("a git route the allow-list closes misses naming opaque: %s", (command) => {
		expect(missReason(decide(command))).toContain("opaque");
	});

	it.each([
		"git status",
		"git fetch origin",
		"git pull --ff-only",
		"git push origin feature/x",
		"git log --oneline -5",
		"git diff --stat",
		"git show HEAD",
		"git rev-parse HEAD",
		"git add -A",
		"git commit -m \"msg\"",
		"git switch main",
		"git checkout main",
		"git merge feature/x",
		"git stash list",
		"git tag -l",
		"git remote -v",
		"git worktree list",
		"git ls-files",
		"git merge-base main HEAD",
		"git status && git log -1",
	])("an everyday git form passes: %s", (command) => {
		expect(decide(command).kind).toBe("pass");
	});

	it("git branch -d merged passes when the repo allows merged-cleanup", () => {
		const lifted = decide("git branch -d merged", {
			mandate: mandateOf({ repos: [{ path: REPO, github: "example-org/example-repo", allow: ["merged-cleanup"] }] }),
		});
		expect(lifted.kind).toBe("pass");
	});

	it("git branch -d merged still reaches merged-cleanup, not opaque", () => {
		expect(missReason(decide("git branch -d merged"))).toContain("merged-cleanup");
	});
});
describe("mandateDecision: a remote operand must name a configured remote", () => {
	// git reads a word that is not a configured remote as a path, so it would run
	// inside another repository whose config and hooks then apply. The decision
	// reads the configured names once per call and compares them as strings: a
	// case-folding disk answers a ref of the other remote, so no file-system read
	// may decide this. A command that names no remote defaults to `origin`, so
	// that name has to be configured too. An unreadable list is unknown, not safe.

	const REPO = "/h/Projects/repo";
	const CALL_CHECKOUT = { top: REPO, commonDir: path.join(REPO, ".git") };

	const mandateOf = (overrides: Partial<Mandate> = {}): Mandate => ({
		version: 1,
		enabled: true,
		roots: ["/h/Projects"],
		deny: ["delete", "merged-cleanup", "pr-merge"],
		repos: [],
		limits: { perHour: 30, perSession: 200 },
		securityLabels: ["security"],
		securityPaths: [],
		...overrides,
	});

	const classifyDeps = (text: string, cwd: string) => {
		const classified = classify(text, cwd, os.homedir());
		return {
			classes: [...classified.classes],
			networkCreds: classified.networkCreds,
			segments: classified.segments.map((segment) => ({
				cwd: segment.cwd ?? cwd,
				argv: segment.argv,
				classes: [...segment.classes],
				paths: segment.paths,
			})),
		};
	};

	const decide = (
		command: string,
		options: { remotes?: readonly string[] | null; defaultBranch?: string; withReader?: boolean } = {},
	) =>
		mandate.mandateDecision({
			command,
			cwd: REPO,
			latch: { paused: false },
			rate: { passesAt: [] },
			deps: {
				loadMandate: () => ({ ok: true, mandate: mandateOf(), sha256: "abc" }),
				proof: () => ({ ok: true }),
				classify: classifyDeps,
				checkout: () => CALL_CHECKOUT,
				platform: "darwin",
				now: () => 1_000_000,
				defaultBranchOf: () => options.defaultBranch ?? "main",
				...(options.withReader === false ? {} : { configuredRemotesOf: () => (options.remotes === null ? undefined : options.remotes ?? ["origin"]) }),
			} as never,
		});

	const missReason = (result: ReturnType<typeof decide>): string => {
		if (result.kind !== "miss") throw new Error(`expected a miss, got ${JSON.stringify(result)}`);
		return result.reason ?? "";
	};

	// A remote whose name differs only in case is a different remote to git, and
	// a case-folding disk answers a ref of the other remote for it.
	it.each([
		"git push Origin HEAD:z",
		"git push Origin HEAD:x",
		"git push -u Origin HEAD:c4",
		"git -C . push Origin HEAD:c1",
		"git --no-pager push Origin HEAD:c2",
		"git fetch Origin && git push Origin HEAD:c3",
	])("a push to a remote that is only a case fold misses naming opaque: %s", (command) => {
		expect(missReason(decide(command))).toContain("opaque");
	});

	it.each([
		"git fetch pl",
		"git pull pl z",
		"git pull --rebase pl z",
		"git fetch pl z:refs/heads/fromplant",
		"git fetch sub/plant",
	])("a fetch or pull from a remote that is not configured misses naming opaque: %s", (command) => {
		expect(missReason(decide(command))).toContain("opaque");
	});

	it.each(["git fetch", "git pull"])(
		"a command that names no remote misses naming opaque when the default is not configured: %s",
		(command) => {
			expect(missReason(decide(command, { remotes: ["upstream"] }))).toContain("opaque");
		},
	);

	// A bare push already carries the guarded default-branch class, so it misses
	// whatever the remote list says; the remote check only adds to that.
	it("a bare push misses when the default is not configured", () => {
		expect(missReason(decide("git push", { remotes: ["upstream"] }))).toMatch(/default-push|opaque/);
	});

	it("an unreadable remote list misses naming opaque", () => {
		expect(missReason(decide("git fetch origin", { remotes: null }))).toContain("opaque");
	});

	it("a missing remote reader misses naming opaque", () => {
		expect(missReason(decide("git fetch origin", { withReader: false }))).toContain("opaque");
	});

	it.each([
		"git fetch origin",
		"git pull --ff-only",
		"git push origin feature/x",
		"git status",
		"git log --oneline -5",
	])("an everyday form with the default configured still passes: %s", (command) => {
		expect(decide(command).kind).toBe("pass");
	});

	it("a branch delete still reaches merged-cleanup, not opaque", () => {
		expect(missReason(decide("git branch -d merged"))).toContain("merged-cleanup");
	});

	it("a PR merge still reaches pr-merge, not opaque", () => {
		expect(missReason(decide("gh pr merge 5 --squash"))).toContain("pr-merge");
	});

	it("a push to a configured remote still reaches the default-branch rule", () => {
		expect(missReason(decide("git push origin main", { defaultBranch: "main" }))).toContain("default-push");
	});
});
describe("rateExceeded", () => {
	// One rule for every route that records passes: the hour window slides, and
	// the session count sees the whole list. A second route must not drift from
	// the first, so the helper is the shared code, not a copy.
	const HOUR = 60 * 60 * 1000;
	const NOW = 1_700_000_000_000;

	it("counts passes inside the hour window against perHour", () => {
		expect(mandate.rateExceeded([], { perHour: 1, perSession: 10 }, NOW)).toBe(false);
		expect(mandate.rateExceeded([NOW - 1000], { perHour: 2, perSession: 10 }, NOW)).toBe(false);
		expect(mandate.rateExceeded([NOW - 1000, NOW - 2000], { perHour: 2, perSession: 10 }, NOW)).toBe(true);
	});

	it("counts the whole session against perSession, including aged-out passes", () => {
		const aged = [NOW - 2 * HOUR, NOW - 2 * HOUR - 1000];
		expect(mandate.rateExceeded(aged, { perHour: 30, perSession: 200 }, NOW)).toBe(false);
		expect(mandate.rateExceeded(aged, { perHour: 30, perSession: 2 }, NOW)).toBe(true);
	});

	it("ages a pass out of the hour window at exactly one hour", () => {
		expect(mandate.rateExceeded([NOW - HOUR], { perHour: 1, perSession: 10 }, NOW)).toBe(false);
		expect(mandate.rateExceeded([NOW - HOUR + 1], { perHour: 1, perSession: 10 }, NOW)).toBe(true);
	});
});
