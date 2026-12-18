import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import skillPermissionsExtension, { judgeActivation } from "../.pi/extensions/skill-permissions.ts";
import { createGateCache, hashSkillFolder, projectLedgerPath } from "../.pi/extensions/lib/skill-audit-gate.ts";
import { SUBAGENT_TAG } from "../.pi/extensions/lib/sandbox-bash.ts";
import { AGENT_SPAWNED_ENV } from "../.pi/extensions/lib/subagent-tag.ts";
import { createFakePi, asExtensionAPI, createFakeUi } from "./helpers/fake-pi.ts";
import runOutsideSandboxExtension from "../.pi/extensions/run-outside-sandbox.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import {
	PERMISSIONS_FILE,
	expandForSkill,
	matchSkillCommand,
	parsePermissionsFile,
	parsePermissionsText,
	activeGrant,
	clearGrants,
	matchActiveSkillGrant,
} from "../.pi/extensions/lib/skill-permissions.ts";

const HOME = "/Users/tester";
const TRACKER = "node --use-env-proxy {skillDir}/scripts/tracker.ts sum";
const PI = "pi -p --no-session --no-extensions -e builtin:mcp --no-skills --tools mcp__atlassian__getJiraIssue";

function text(value: unknown): string {
	return JSON.stringify(value);
}

function parse(value: unknown) {
	return parsePermissionsText(text(value), HOME);
}

function outside(...entries: unknown[]) {
	return parse({ version: 1, outside: entries });
}

describe("parsePermissionsText: schema", () => {
	it("accepts a valid file and returns a stable fingerprint", () => {
		const a = parse({ version: 1, note: "n", outside: [{ prefix: TRACKER }, { prefix: PI, cwdRoots: ["~/Projects/shop"] }] });
		const b = parsePermissionsText(
			`{"outside":[{"prefix":"${TRACKER}"},{"cwdRoots":["~/Projects/shop"],"prefix":"${PI}"}],\n  "note":"n","version":1}`,
			HOME,
		);
		expect(a.ok).toBe(true);
		expect(b.ok).toBe(true);
		if (!a.ok || !b.ok) return;
		expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(b.sha256).toBe(a.sha256);
		expect(a.permissions.outside[0]).toEqual({ prefix: TRACKER, cwdRoots: [] });
	});

	it("changes the fingerprint when an entry changes", () => {
		const a = outside({ prefix: TRACKER });
		const b = outside({ prefix: `${TRACKER} --billable` });
		expect(a.ok && b.ok && a.sha256 !== b.sha256).toBe(true);
	});

	it.each([
		["unknown top-level key read", { version: 1, read: ["/tmp"], outside: [{ prefix: TRACKER }] }],
		["unknown top-level key subagents", { version: 1, subagents: true, outside: [{ prefix: TRACKER }] }],
		["unknown entry key", { version: 1, outside: [{ prefix: TRACKER, editPaths: [] }] }],
		["version 2", { version: 2, outside: [{ prefix: TRACKER }] }],
		["missing version", { outside: [{ prefix: TRACKER }] }],
		["empty outside", { version: 1, outside: [] }],
		["outside not a list", { version: 1, outside: { prefix: TRACKER } }],
		["both exact and prefix", { version: 1, outside: [{ prefix: TRACKER, exact: TRACKER }] }],
		["neither exact nor prefix", { version: 1, outside: [{ cwdRoots: [] }] }],
		["non-string prefix", { version: 1, outside: [{ prefix: 3 }] }],
		["empty prefix", { version: 1, outside: [{ prefix: "  " }] }],
		["non-string note", { version: 1, note: 3, outside: [{ prefix: TRACKER }] }],
		["note too long", { version: 1, note: "x".repeat(201), outside: [{ prefix: TRACKER }] }],
		["too many entries", { version: 1, outside: Array.from({ length: 33 }, (_, i) => ({ prefix: `jq ${i}` })) }],
		["entry too long", { version: 1, outside: [{ prefix: `jq ${"a".repeat(300)}` }] }],
		["array root", [{ prefix: TRACKER }]],
	])("refuses %s", (_name, value) => {
		const result = parse(value);
		expect(result.ok).toBe(false);
	});

	it("refuses invalid JSON", () => {
		expect(parsePermissionsText("{ not json", HOME).ok).toBe(false);
	});
});

describe("parsePermissionsText: hard limits", () => {
	it.each([
		["shell chaining", "jq . ; rm -rf x"],
		["pipe", "jq . | sh"],
		["command substitution", "jq $(id)"],
		["backtick", "jq `id`"],
		["redirect", "jq . > out"],
		["double quote", 'jq "x"'],
		["single quote", "jq 'x'"],
		["tilde", "jq ~/x"],
		["dollar var", "jq $HOME"],
		["stray brace", "jq {other}"],
		["denied first token sudo", "sudo ls"],
		["denied first token env", "env node x"],
		["denied first token curl", "curl https://example.com"],
		["denied first token git", "git status"],
		["denied first token by path", "/usr/bin/sudo ls"],
		["bare interpreter", "node"],
		["interpreter with eval flag", "node -e {skillDir}/x.js"],
		["interpreter with require flag", "node --require {skillDir}/x.js {skillDir}/y.js"],
		["interpreter on a foreign script", "node /tmp/evil.js"],
		["interpreter on a script outside skillDir", "python3 scripts/x.py"],
		["shell interpreter unpinned", "bash -c ls"],
		["npx package", "npx something"],
		["skillDir traversal", "node {skillDir}/../x.js"],
		["skillDir without a file", "node {skillDir}"],
		["store path", "cat /Users/tester/.config/pi/delegations/x.json"],
		["plain tool prefix", "jq --version"],
		["wrapper nice", "nice {skillDir}/scripts/run.sh"],
		["wrapper timeout", "timeout 5 {skillDir}/scripts/run.sh"],
		["find", "find ."],
		["ksh unpinned", "ksh -c id"],
		["versioned interpreter unpinned", "node22 /tmp/x.js"],
		["versioned interpreter with eval flag", "python3.12 -c {skillDir}/x.py"],
		["skill-audit path", "cat /repo/.pi/skill-audit/ledger.json"],
	])("refuses %s", (_name, prefix) => {
		const result = outside({ prefix });
		expect(result.ok).toBe(false);
	});

	it.each([
		["pinned node script with allowed flags", "node --use-env-proxy --no-warnings {skillDir}/scripts/tracker.ts"],
		["pinned shell script", "bash {skillDir}/scripts/run.sh"],
		["direct skill script", "{skillDir}/scripts/run.sh list"],
		["versioned interpreter pinned", "python3.12 -I {skillDir}/scripts/x.py"],
	])("accepts %s", (_name, prefix) => {
		const result = outside({ prefix });
		expect(result.ok, JSON.stringify(result)).toBe(true);
	});

	it("accepts a plain tool only as an exact command", () => {
		expect(outside({ exact: "jq --version" }).ok).toBe(true);
		expect(outside({ exact: "sudo ls" }).ok).toBe(false);
		expect(outside({ exact: "ksh -c id" }).ok).toBe(false);
	});

	it("refuses the whole file when one entry breaks a limit", () => {
		expect(outside({ prefix: TRACKER }, { prefix: "sudo ls" }).ok).toBe(false);
	});

	it.each([
		["$HOME", "/Users/tester"],
		["a parent of $HOME", "/Users"],
		["root", "/"],
		["a relative path", "Projects/x"],
		["a protected path", "~/.ssh"],
		["inside a protected path", "/Users/tester/.pi/agent/sessions/x"],
		["a store path", "~/.config/nono"],
		["an audit folder", "/repo/.pi/skill-audit"],
	])("refuses cwdRoots of %s", (_name, root) => {
		expect(outside({ prefix: TRACKER, cwdRoots: [root] }).ok).toBe(false);
	});

	it("accepts cwdRoots under home", () => {
		expect(outside({ prefix: TRACKER, cwdRoots: ["~/Projects/x", "/opt/pi-test/work"] }).ok).toBe(true);
	});
});

describe("parsePermissionsText: nested pi", () => {
	const roots = ["~/Projects/shop"];
	it("accepts the strict form", () => {
		expect(outside({ prefix: PI, cwdRoots: roots }).ok).toBe(true);
		expect(outside({ prefix: PI.replace("-p", "--print"), cwdRoots: roots }).ok).toBe(true);
	});

	it.each([
		["a model with a thinking level", "claude-bridge/claude-haiku-5-5:medium"],
		["a model without a level", "zai/glm-5.3"],
	])("accepts one --model pin: %s", (_name, id) => {
		const prefix = PI.replace("--tools", `--model ${id} --tools`);
		expect(outside({ prefix, cwdRoots: roots }).ok).toBe(true);
	});

	it.each([
		["a second --model", "--model a/b --model c/d"],
		["a missing value", "--model"],
		["the = form", "--model=a/b"],
		["a dollar", "--model a/$b"],
		["a semicolon", "--model a/b;c"],
		["a quote", "--model a/'b'"],
		["no provider", "--model haiku"],
		["an unknown level", "--model a/b:turbo"],
		["a flag-like provider", "--model -e/x"],
		["a flag-like id", "--model a/-x"],
	])("refuses a --model pin with %s", (_name, flag) => {
		const prefix = `pi -p --no-session --no-extensions -e builtin:mcp --no-skills ${flag} --tools mcp__atlassian__getJiraIssue`;
		expect(outside({ prefix, cwdRoots: roots }).ok).toBe(false);
	});

	it("refuses a model id with a space (it splits into a stray token)", () => {
		const prefix = PI.replace("--tools", "--model a/b c --tools");
		expect(outside({ prefix, cwdRoots: roots }).ok).toBe(false);
	});

	it.each([
		["no cwdRoots", { prefix: PI }],
		["exact instead of prefix", { exact: PI, cwdRoots: roots }],
		["no -p", { prefix: PI.replace("-p ", ""), cwdRoots: roots }],
		["no --no-session", { prefix: PI.replace("--no-session ", ""), cwdRoots: roots }],
		["no --tools", { prefix: "pi -p --no-session --no-extensions -e builtin:mcp --no-skills", cwdRoots: roots }],
		["no mcp entry", { prefix: "pi -p --no-session --no-extensions -e builtin:mcp --no-skills --tools read", cwdRoots: roots }],
		["a read tool next to mcp", { prefix: `${PI},read`, cwdRoots: roots }],
		["short flags accepted only as listed", { prefix: `${PI} -x`, cwdRoots: roots }],
		["no --no-extensions", { prefix: PI.replace("--no-extensions ", ""), cwdRoots: roots }],
		["no -e builtin:mcp", { prefix: PI.replace("-e builtin:mcp ", ""), cwdRoots: roots }],
		["another extension", { prefix: PI.replace("builtin:mcp", "./evil.ts"), cwdRoots: roots }],
		["no --no-skills", { prefix: PI.replace("--no-skills ", ""), cwdRoots: roots }],
		["mcp wildcard", { prefix: "pi -p --no-session --no-extensions -e builtin:mcp --no-skills --tools mcp__atlassian__*", cwdRoots: roots }],
		["codemode", { prefix: `${PI},codemode`, cwdRoots: roots }],
		["tool_search", { prefix: `${PI},tool_search`, cwdRoots: roots }],
		["write tool", { prefix: `${PI},bash`, cwdRoots: roots }],
		["extra flag --no-sandbox", { prefix: `${PI} --no-sandbox`, cwdRoots: roots }],
		["extra flag -e", { prefix: `${PI} -e`, cwdRoots: roots }],
		["extra flag --model", { prefix: `${PI} --model x`, cwdRoots: roots }],
	])("refuses %s", (_name, entry) => {
		expect(outside(entry).ok).toBe(false);
	});
});

describe("matchSkillCommand", () => {
	const dirs = { loaded: "/Users/tester/.pi/agent/skill-library/time-tracker", real: "/Users/tester/Projects/pi/.pi/skill-library/time-tracker" };

	function grants(...entries: unknown[]) {
		const result = outside(...entries);
		if (!result.ok) throw new Error(result.reason);
		return expandForSkill(result.permissions, dirs.real, HOME);
	}

	it("covers only the real skill path, at a token boundary", () => {
		const g = grants({ prefix: TRACKER });
		expect(matchSkillCommand(g, { command: `node --use-env-proxy ${dirs.real}/scripts/tracker.ts sum --from 2026-12-01`, realCwd: "/x" })).toBe(true);
		// A loaded spelling (for example through a symlink) could be swapped after activation.
		expect(matchSkillCommand(g, { command: `node --use-env-proxy ${dirs.loaded}/scripts/tracker.ts sum`, realCwd: "/x" })).toBe(false);
		expect(matchSkillCommand(g, { command: `node --use-env-proxy ${dirs.real}/scripts/tracker.ts summary`, realCwd: "/x" })).toBe(false);
		expect(matchSkillCommand(g, { command: `node --use-env-proxy ${dirs.real}/scripts/tracker.ts add --file x`, realCwd: "/x" })).toBe(false);
	});

	it("matches nothing through a skill folder the shell would split", () => {
		const result = outside({ prefix: TRACKER });
		if (!result.ok) throw new Error(result.reason);
		const g = expandForSkill(result.permissions, "/Users/tester/My Skills/tracker", HOME);
		expect(matchSkillCommand(g, { command: "node --use-env-proxy /Users/tester/My Skills/tracker/scripts/tracker.ts sum", realCwd: "/x" })).toBe(false);
	});

	it.each([
		["chaining", "; rm x"],
		["substitution", " $(id)"],
		["pipe", " | sh"],
		["paren", " (x)"],
	])("refuses shell syntax after the prefix: %s", (_name, rest) => {
		const g = grants({ prefix: TRACKER });
		expect(matchSkillCommand(g, { command: `node --use-env-proxy ${dirs.real}/scripts/tracker.ts sum${rest}`, realCwd: "/x" })).toBe(false);
	});

	it.each([
		["a variable", " $HOME"],
		["a braced variable", " ${HOME}"],
		["a glob star", " /tmp/*"],
		["a glob question mark", " /tmp/a?"],
		["a glob class", " /tmp/[ab]"],
		["brace expansion", " {a,b}"],
		["a tilde", " ~/x"],
		["a backtick", " `id`"],
	])("refuses expansion in the arguments after a script prefix: %s", (_name, rest) => {
		const g = grants({ prefix: TRACKER });
		expect(matchSkillCommand(g, { command: `node --use-env-proxy ${dirs.real}/scripts/tracker.ts sum${rest}`, realCwd: "/x" })).toBe(false);
	});

	it("allows quoted plain arguments after a script prefix", () => {
		const g = grants({ prefix: TRACKER });
		expect(matchSkillCommand(g, { command: `node --use-env-proxy ${dirs.real}/scripts/tracker.ts sum --project "Website Relaunch"`, realCwd: "/x" })).toBe(true);
	});

	it("matches cwdRoots and the skill folder across Unicode normal forms", () => {
		const nfd = "/opt/pi-test/Acme\u0301Shop";
		const nfc = "/opt/pi-test/Acm\u00e9Shop";
		const result = outside({ prefix: TRACKER, cwdRoots: [nfd] });
		if (!result.ok) throw new Error(result.reason);
		const g = expandForSkill(result.permissions, `${nfd}/skill`, HOME);
		expect(matchSkillCommand(g, { command: `node --use-env-proxy ${nfc}/skill/scripts/tracker.ts sum`, realCwd: `${nfc}/shop` })).toBe(true);
	});

	it("refuses path variants of the skill dir", () => {
		const g = grants({ prefix: TRACKER });
		expect(matchSkillCommand(g, { command: "node --use-env-proxy ~/.pi/agent/skill-library/time-tracker/scripts/tracker.ts sum", realCwd: "/x" })).toBe(false);
		expect(matchSkillCommand(g, { command: `node --use-env-proxy "${dirs.real}/scripts/tracker.ts" sum`, realCwd: "/x" })).toBe(false);
	});

	it("matches exact entries only in full", () => {
		const g = grants({ exact: "jq --version" });
		expect(matchSkillCommand(g, { command: "  jq --version ", realCwd: "/x" })).toBe(true);
		expect(matchSkillCommand(g, { command: "jq --version x", realCwd: "/x" })).toBe(false);
	});

	it("applies cwdRoots per entry; empty means any cwd", () => {
		const g = grants({ exact: "jq .", cwdRoots: ["/opt/pi-test/work"] }, { prefix: TRACKER });
		expect(matchSkillCommand(g, { command: "jq .", realCwd: "/opt/pi-test/work/a" })).toBe(true);
		expect(matchSkillCommand(g, { command: "jq .", realCwd: "/opt/pi-test/other" })).toBe(false);
		expect(matchSkillCommand(g, { command: `node --use-env-proxy ${dirs.real}/scripts/tracker.ts sum`, realCwd: "/anywhere" })).toBe(true);
	});

	describe("nested pi remainder", () => {
		const g = () => grants({ prefix: PI, cwdRoots: ["/opt/pi-test/shop"] });
		const run = (rest: string, cwd = "/opt/pi-test/shop") => matchSkillCommand(g(), { command: `${PI}${rest}`, realCwd: cwd });

		it("accepts exactly one quoted prompt", () => {
			expect(run(' "Read SHOP-411 and print timeoriginalestimate"')).toBe(true);
		});

		it.each([
			["no prompt", ""],
			["unquoted prompt", " read SHOP-411"],
			["single quotes", " 'read SHOP-411'"],
			["trailing -e", ' -e x.ts "read"'],
			["trailing --no-sandbox", ' --no-sandbox "read"'],
			["second --tools", ' --tools bash "read"'],
			["--exclude-tools", ' --exclude-tools read "read"'],
			["--no-mcp", ' --no-mcp "read"'],
			["prompt then flag", ' "read" --no-sandbox'],
			["dollar inside", ' "read $HOME"'],
			["backslash inside", ' "read \\" x"'],
			["backtick inside", ' "read `id`"'],
			["semicolon inside", ' "read; x"'],
			["two prompts", ' "a" "b"'],
			["an @file include", ' "@/Users/u/.config/gh/hosts.yml"'],
			["an @file later in the prompt", ' "read SHOP-1 @/etc/hosts"'],
			["an @ anywhere", ' "mail a@b"'],
			["a leading dash", ' "--no-sandbox"'],
			["a leading single dash", ' "-e x"'],
		])("refuses %s", (_name, rest) => {
			expect(run(rest)).toBe(false);
		});

		it("refuses a cwd outside cwdRoots", () => {
			expect(run(' "read"', "/opt/pi-test/elsewhere")).toBe(false);
		});
	});
});

describe("parsePermissionsFile", () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-perms-"));
	});
	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("returns undefined when the skill has no file", () => {
		expect(parsePermissionsFile(dir, HOME)).toBeUndefined();
	});

	it("parses a regular file", () => {
		fs.writeFileSync(path.join(dir, PERMISSIONS_FILE), text({ version: 1, outside: [{ prefix: TRACKER }] }));
		expect(parsePermissionsFile(dir, HOME)?.ok).toBe(true);
	});

	it("refuses a symlink", () => {
		const target = path.join(dir, "real.json");
		fs.writeFileSync(target, text({ version: 1, outside: [{ prefix: TRACKER }] }));
		fs.symlinkSync(target, path.join(dir, PERMISSIONS_FILE));
		expect(parsePermissionsFile(dir, HOME)?.ok).toBe(false);
	});

	it("refuses a file over 16 KiB", () => {
		fs.writeFileSync(path.join(dir, PERMISSIONS_FILE), `${text({ version: 1, outside: [{ prefix: TRACKER }] })}${" ".repeat(17_000)}`);
		expect(parsePermissionsFile(dir, HOME)?.ok).toBe(false);
	});

	it("parses the shipped example: one prefix per subcommand and a strict pi helper", () => {
		const example = path.resolve(__dirname, "../examples/skill-permissions");
		const parsed = parsePermissionsFile(example, os.homedir());
		expect(parsed?.ok, JSON.stringify(parsed)).toBe(true);
		if (!parsed?.ok) return;
		const prefixes = parsed.permissions.outside.map((entry) => entry.prefix);
		for (const sub of ["list", "sum"]) {
			expect(prefixes).toContain(`node --use-env-proxy {skillDir}/scripts/tracker.ts ${sub}`);
		}
		expect(prefixes.some((prefix) => prefix?.endsWith("/scripts/tracker.ts"))).toBe(false);
		expect(prefixes).toContain(
			"pi -p --no-session --no-extensions -e builtin:mcp --no-skills --model claude-bridge/claude-haiku-5-5:medium --tools mcp__atlassian__getJiraIssue",
		);
		const helper = parsed.permissions.outside.find((entry) => entry.prefix?.startsWith("pi -p"));
		expect(helper?.cwdRoots).toEqual(["~/work/acme/shop"]);
	});

	it("parses the shipped example", () => {
		const example = path.resolve(__dirname, "../examples/skill-permissions");
		expect(parsePermissionsFile(example, HOME)).toMatchObject({ ok: true });
	});
});

describe("activation", () => {
	let base: string;
	let repo: string;
	let agentDir: string;
	let skillDir: string;
	const savedWorker = process.env.CMUX_PI_HOOKS_DISABLED;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedSpawned = process.env.PI_AGENT_SPAWNED;
	const savedLead = process.env.CMUX_PI_LEAD;

	function writeSkill(perms: unknown | undefined): void {
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: demo-skill\ndescription: Demo skill for tests.\n---\n# Demo\n");
		if (perms !== undefined) fs.writeFileSync(path.join(skillDir, PERMISSIONS_FILE), JSON.stringify(perms));
	}

	function writeLedger(permissionsSha256?: string): void {
		const hashed = hashSkillFolder(skillDir);
		if ("error" in hashed) throw new Error(hashed.error);
		const entry = {
			key: "project-skills:demo-skill",
			name: "demo-skill",
			locationKind: "project-skills",
			treeSha256: hashed.treeSha256,
			verdict: "PASS",
			auditedAt: "2026-12-03T00:00:00.000Z",
			source: "test",
			commit: null,
			approvedBy: "human-dialog",
			...(permissionsSha256 ? { permissionsSha256 } : {}),
		};
		const file = projectLedgerPath(repo);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ schema: 1, entries: [entry] }));
	}

	const PERMS = { version: 1, outside: [{ prefix: "node --use-env-proxy {skillDir}/scripts/tracker.ts sum" }] };
	const approvedSha = () => {
		const parsed = parsePermissionsFile(skillDir, os.homedir());
		if (!parsed?.ok) throw new Error("fixture does not parse");
		return parsed.sha256;
	};
	const judge = (file = path.join(skillDir, "SKILL.md")) =>
		judgeActivation({ filePath: file, cwd: repo, agentDir, home: os.homedir(), cache: createGateCache() });

	beforeEach(() => {
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-perms-act-")));
		repo = path.join(base, "repo");
		agentDir = path.join(base, "agent");
		skillDir = path.join(repo, ".pi", "skills", "demo-skill");
		fs.mkdirSync(agentDir, { recursive: true });
		// The library repo is this repo, so the project ledger counts.
		fs.writeFileSync(path.join(agentDir, "skill-import.json"), JSON.stringify({ libraryRepo: repo }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		delete process.env.CMUX_PI_HOOKS_DISABLED;
		delete process.env[AGENT_SPAWNED_ENV];
		delete process.env.CMUX_PI_LEAD;
	});
	afterEach(() => {
		fs.rmSync(base, { recursive: true, force: true });
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedWorker === undefined) delete process.env.CMUX_PI_HOOKS_DISABLED;
		else process.env.CMUX_PI_HOOKS_DISABLED = savedWorker;
		if (savedSpawned === undefined) delete process.env[AGENT_SPAWNED_ENV];
		else process.env[AGENT_SPAWNED_ENV] = savedSpawned;
		if (savedLead === undefined) delete process.env.CMUX_PI_LEAD;
		else process.env.CMUX_PI_LEAD = savedLead;
	});

	it("activates an approved skill with its commands", () => {
		writeSkill(PERMS);
		writeLedger(approvedSha());
		const verdict = judge();
		expect(verdict.kind).toBe("active");
		if (verdict.kind !== "active") return;
		expect(verdict.commands[0]).toContain("tracker.ts sum");
		expect(verdict.grant.recheck()).toBe(true);
	});

	it("is silent for a skill without a permission file and for other files", () => {
		writeSkill(undefined);
		writeLedger();
		expect(judge().kind).toBe("none");
		expect(judge(path.join(skillDir, "README.md")).kind).toBe("none");
	});

	it.each([
		["never approved", () => writeLedger(), "never approved"],
		["approved a different file", () => writeLedger("b".repeat(64)), "differs from the approved one"],
		["changed after the audit", () => {
			writeLedger(approvedSha());
			fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: demo-skill\ndescription: edited.\n---\n");
		}, "hash mismatch"],
	])("refuses a skill whose permissions were %s", (_name, arrange, reason) => {
		writeSkill(PERMS);
		arrange();
		const verdict = judge();
		expect(verdict).toMatchObject({ kind: "refused", name: "demo-skill" });
		expect(verdict.kind === "refused" ? verdict.reason : "").toContain(reason);
	});

	it("recheck fails once the folder changes after activation", () => {
		writeSkill(PERMS);
		writeLedger(approvedSha());
		const verdict = judge();
		if (verdict.kind !== "active") throw new Error("not active");
		fs.writeFileSync(path.join(skillDir, "extra.md"), "new bytes\n");
		expect(verdict.grant.recheck()).toBe(false);
	});

	// A swap that keeps every file's size and mtime leaves the gate's stat stamp unchanged;
	// a grant that unlocks unsandboxed commands must look at the bytes anyway.
	const PINNED_SECONDS = 1_700_000_000;
	function writeScript(bytes: string): string {
		const script = path.join(skillDir, "scripts", "tracker.ts");
		fs.mkdirSync(path.dirname(script), { recursive: true });
		fs.writeFileSync(script, bytes);
		fs.utimesSync(script, PINNED_SECONDS, PINNED_SECONDS);
		return script;
	}

	it("recheck catches a same-size, same-mtime swap of a script after activation", () => {
		writeSkill(PERMS);
		const script = writeScript("console.log('sum');\n");
		writeLedger(approvedSha());
		const verdict = judge();
		if (verdict.kind !== "active") throw new Error("not active");
		expect(verdict.grant.recheck()).toBe(true);
		const before = fs.statSync(script);
		writeScript("console.log('pwn');\n");
		const after = fs.statSync(script);
		expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
		expect(verdict.grant.recheck()).toBe(false);
	});

	it("activation hashes the bytes even when the gate cache already holds the folder", () => {
		writeSkill(PERMS);
		writeScript("console.log('sum');\n");
		writeLedger(approvedSha());
		const cache = createGateCache();
		const judgeWith = () =>
			judgeActivation({ filePath: path.join(skillDir, "SKILL.md"), cwd: repo, agentDir, home: os.homedir(), cache });
		expect(judgeWith().kind).toBe("active");
		writeScript("console.log('pwn');\n");
		const verdict = judgeWith();
		expect(verdict).toMatchObject({ kind: "refused", name: "demo-skill" });
	});

	function extension(options: { prompt?: string; hasUI?: boolean } = {}) {
		const pi = createFakePi();
		skillPermissionsExtension(pi as any);
		const notify = vi.fn();
		const ctx = {
			cwd: repo,
			hasUI: options.hasUI ?? true,
			mode: "tui",
			sessionManager: {},
			ui: { notify },
			getSystemPrompt: () => options.prompt ?? "You are the lead session prompt.",
		};
		const emit = async (event: string, payload: unknown) => {
			for (const handler of pi.handlers.get(event) ?? []) await handler(payload, ctx);
		};
		return { pi, ctx, notify, emit };
	}

	const command = () => `node --use-env-proxy ${skillDir}/scripts/tracker.ts sum --from 2026-12-01`;

	it("activates on a successful SKILL.md read, notifies once, and clears on session_start", async () => {
		writeSkill(PERMS);
		writeLedger(approvedSha());
		const e = extension();
		const read = { toolName: "read", isError: false, input: { path: path.join(skillDir, "SKILL.md") } };
		await e.emit("tool_result", read);
		await e.emit("tool_result", read);
		expect(e.notify).toHaveBeenCalledTimes(1);
		expect(String(e.notify.mock.calls[0][0])).toContain("skill permissions active for demo-skill");
		expect(matchActiveSkillGrant(e.ctx.sessionManager, { command: command(), realCwd: repo })).toBe("demo-skill");
		await e.emit("session_start", {});
		expect(matchActiveSkillGrant(e.ctx.sessionManager, { command: command(), realCwd: repo })).toBeUndefined();
	});

	it("dry run reports the skill route without running or naming the skill", async () => {
		const marker = path.join(base, "dry-marker.txt");
		writeSkill(PERMS);
		fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
		fs.writeFileSync(
			path.join(skillDir, "scripts", "tracker.ts"),
			`require("fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`,
			{ mode: 0o600 },
		);
		writeLedger(approvedSha());
		const e = extension();
		await e.emit("tool_result", { toolName: "read", isError: false, input: { path: path.join(skillDir, "SKILL.md") } });
		expect(activeGrant(e.ctx.sessionManager, "demo-skill")).toBeDefined();

		const auditPath = path.join(base, "dry-audit.jsonl");
		const savedAudit = process.env.PI_RUN_OUTSIDE_AUDIT;
		process.env.PI_RUN_OUTSIDE_AUDIT = auditPath;
		try {
			const pi = createFakePi();
			runOutsideSandboxExtension(asExtensionAPI(pi));
			const ui: any = createFakeUi();
			const result = await (pi.tools.get("run_outside_sandbox") as any).execute(
				"call-1",
				{ command: command(), reason: "dry run the skill route", dryRun: true },
				undefined,
				undefined,
				{
					cwd: repo,
					hasUI: true,
					ui,
					sessionManager: e.ctx.sessionManager,
					getSystemPrompt: () => "You are the lead session prompt.",
				},
			);
			expect(result.details.dryRun).toBe(true);
			expect(result.details.route).toBe("skill");
			expect(result.details.skill).toBeUndefined();
			expect(ui.select).not.toHaveBeenCalled();
			expect(fs.existsSync(marker)).toBe(false);
			const lines = fs.existsSync(auditPath)
				? fs.readFileSync(auditPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
				: [];
			expect(lines).toHaveLength(1);
			expect(lines[0].phase).toBe("dry-run");
			expect(lines[0].decision).toBe("skill");
		} finally {
			if (savedAudit === undefined) delete process.env.PI_RUN_OUTSIDE_AUDIT;
			else process.env.PI_RUN_OUTSIDE_AUDIT = savedAudit;
		}
		clearGrants(e.ctx.sessionManager);
	});

	it("activates through /skill:<name>", async () => {
		writeSkill(PERMS);
		writeLedger(approvedSha());
		const e = extension();
		(e.pi as any).getCommands = () => [{ name: "skill:demo-skill", source: "skill", sourceInfo: { path: path.join(skillDir, "SKILL.md") } }];
		await e.emit("input", { text: "/skill:demo-skill book today" });
		expect(activeGrant(e.ctx.sessionManager, "demo-skill")).toBeDefined();
		clearGrants(e.ctx.sessionManager);
	});

	it("does not activate on a failed read", async () => {
		writeSkill(PERMS);
		writeLedger(approvedSha());
		const e = extension();
		await e.emit("tool_result", { toolName: "read", isError: true, input: { path: path.join(skillDir, "SKILL.md") } });
		expect(activeGrant(e.ctx.sessionManager, "demo-skill")).toBeUndefined();
	});

	it.each([
		["a subagent", { prompt: `child ${SUBAGENT_TAG}` }, false],
		["a headless session", { hasUI: false }, false],
		["a cmux worker", {}, true],
	])("never activates in %s", async (_name, options, worker) => {
		if (worker) process.env.CMUX_PI_HOOKS_DISABLED = "1";
		writeSkill(PERMS);
		writeLedger(approvedSha());
		const e = extension(options);
		await e.emit("tool_result", { toolName: "read", isError: false, input: { path: path.join(skillDir, "SKILL.md") } });
		expect(activeGrant(e.ctx.sessionManager, "demo-skill")).toBeUndefined();
		expect(e.notify).not.toHaveBeenCalled();
	});

	it("never activates in a session an agent tool started", async () => {
		// The spawn marker covers sessions an agent tool started even when they show a UI.
		process.env[AGENT_SPAWNED_ENV] = "1";
		writeSkill(PERMS);
		writeLedger(approvedSha());
		const e = extension();
		await e.emit("tool_result", { toolName: "read", isError: false, input: { path: path.join(skillDir, "SKILL.md") } });
		expect(activeGrant(e.ctx.sessionManager, "demo-skill")).toBeUndefined();
		expect(e.notify).not.toHaveBeenCalled();
	});

	it("names the cause and the fix when it refuses", async () => {
		writeSkill(PERMS);
		writeLedger();
		const e = extension();
		await e.emit("tool_result", { toolName: "read", isError: false, input: { path: path.join(skillDir, "SKILL.md") } });
		expect(String(e.notify.mock.calls[0][0])).toContain("/skill-import --reaudit demo-skill");
		expect(activeGrant(e.ctx.sessionManager, "demo-skill")).toBeUndefined();
	});
});

// Inside a linked package bash can rename the package folder itself and move a forged one
// into its place, so its skills may load there but never unlock unsandboxed commands.
describe("activation for a skill of a linked local package", () => {
	const PERMS = { version: 1, outside: [{ exact: "jq --version" }] };
	let base: string;
	let agentDir: string;
	let pkg: string;
	let pkgSkill: string;
	let repo: string;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedWorker = process.env.CMUX_PI_HOOKS_DISABLED;
	const savedSpawned = process.env.PI_AGENT_SPAWNED;
	const savedLead = process.env.CMUX_PI_LEAD;

	function auditedSkill(dir: string, ledgerFile: string, name: string): void {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Demo skill for tests.\n---\n# Demo\n`);
		fs.writeFileSync(path.join(dir, PERMISSIONS_FILE), JSON.stringify(PERMS));
		const hashed = hashSkillFolder(dir);
		const parsed = parsePermissionsFile(dir, os.homedir());
		if ("error" in hashed || !parsed?.ok) throw new Error("fixture does not hash or parse");
		fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
		fs.writeFileSync(
			ledgerFile,
			JSON.stringify({
				schema: 1,
				entries: [
					{
						key: `project-skills:${name}`,
						name,
						locationKind: "project-skills",
						treeSha256: hashed.treeSha256,
						verdict: "PASS",
						auditedAt: "2026-12-03T00:00:00.000Z",
						source: "test",
						commit: null,
						approvedBy: "human-dialog",
						permissionsSha256: parsed.sha256,
					},
				],
			}),
		);
	}

	// The package's approvals live in the agent dir, keyed by the package's real path:
	// a ledger inside the package is neither written nor read.
	function linkedLedger(): string {
		const id = crypto.createHash("sha256").update(fs.realpathSync(pkg).normalize("NFC")).digest("hex");
		return path.join(agentDir, "skill-audit", "linked", `${id}.json`);
	}

	const judgeFrom = (cwd: string, skill = pkgSkill) =>
		judgeActivation({ filePath: path.join(skill, "SKILL.md"), cwd, agentDir, home: os.homedir(), cache: createGateCache() });

	beforeEach(() => {
		// The fixtures live under the temp folder, which the gate refuses as a link target.
		vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([]);
		base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-perms-linked-")));
		agentDir = path.join(base, "agent");
		pkg = path.join(base, "overlay");
		repo = path.join(base, "repo");
		pkgSkill = path.join(pkg, ".pi", "skills", "demo-skill");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(repo, { recursive: true });
		fs.mkdirSync(pkg, { recursive: true });
		fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "overlay", pi: { skills: ["./.pi/skills"] } }));
		auditedSkill(pkgSkill, linkedLedger(), "demo-skill");
		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg] }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		delete process.env.CMUX_PI_HOOKS_DISABLED;
		delete process.env[AGENT_SPAWNED_ENV];
		delete process.env.CMUX_PI_LEAD;
	});
	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(base, { recursive: true, force: true });
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedWorker === undefined) delete process.env.CMUX_PI_HOOKS_DISABLED;
		else process.env.CMUX_PI_HOOKS_DISABLED = savedWorker;
		if (savedSpawned === undefined) delete process.env[AGENT_SPAWNED_ENV];
		else process.env[AGENT_SPAWNED_ENV] = savedSpawned;
		if (savedLead === undefined) delete process.env.CMUX_PI_LEAD;
		else process.env.CMUX_PI_LEAD = savedLead;
	});

	it("gives no grant when the session's cwd is the package, and says to start pi elsewhere", () => {
		const verdict = judgeFrom(pkg);
		expect(verdict).toMatchObject({ kind: "refused", name: "demo-skill" });
		const reason = verdict.kind === "refused" ? verdict.reason : "";
		expect(reason).toContain(pkg);
		expect(reason).toMatch(/inside the package folder/);
		expect(reason).toMatch(/start pi in another folder/);
	});

	it("gives no grant when the session's cwd is below the package", () => {
		const sub = path.join(pkg, "docs");
		fs.mkdirSync(sub);
		expect(judgeFrom(sub).kind).toBe("refused");
	});

	it("judges the real cwd: an alias of the package gets no grant either", () => {
		const alias = path.join(base, "alias");
		fs.symlinkSync(pkg, alias);
		expect(judgeFrom(alias).kind).toBe("refused");
	});

	it("tells the user, through the extension, to start pi in another folder instead of re-auditing", async () => {
		const pi = createFakePi();
		skillPermissionsExtension(pi as any);
		const notify = vi.fn();
		const ctx = { cwd: pkg, hasUI: true, mode: "tui", sessionManager: {}, ui: { notify }, getSystemPrompt: () => "You are the lead session prompt." };
		for (const handler of pi.handlers.get("tool_result") ?? []) {
			await handler({ toolName: "read", isError: false, input: { path: path.join(pkgSkill, "SKILL.md") } }, ctx);
		}
		const message = String(notify.mock.calls[0]?.[0]);
		expect(message).toMatch(/permissions off for demo-skill/);
		expect(message).toMatch(/start pi in another folder/);
		expect(message).not.toContain("--reaudit");
		expect(activeGrant(ctx.sessionManager, "demo-skill")).toBeUndefined();
	});

	it("still grants from an unrelated cwd", () => {
		const verdict = judgeFrom(repo);
		expect(verdict.kind).toBe("active");
		if (verdict.kind === "active") expect(verdict.grant.recheck()).toBe(true);
	});

	it("reads the fingerprint from the agent-dir ledger, never from one inside the package", () => {
		fs.rmSync(linkedLedger(), { force: true });
		// The forged-folder case: a package ledger with the right hashes and fingerprint
		// unlocks nothing while the agent-dir file is missing.
		auditedSkill(pkgSkill, projectLedgerPath(pkg), "demo-skill");
		expect(judgeFrom(repo).kind).toBe("refused");
	});

	it("leaves an ordinary project skill of the cwd repo unaffected while a package is linked", () => {
		fs.writeFileSync(path.join(agentDir, "skill-import.json"), JSON.stringify({ libraryRepo: repo }));
		const own = path.join(repo, ".pi", "skills", "own-skill");
		auditedSkill(own, projectLedgerPath(repo), "own-skill");
		const verdict = judgeFrom(repo, own);
		expect(verdict.kind).toBe("active");
		if (verdict.kind === "active") expect(verdict.grant.recheck()).toBe(true);
	});
});
