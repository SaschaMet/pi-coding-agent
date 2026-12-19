import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as agentPolicy from "../.pi/extensions/lib/agent-policy.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";

// The agent policy file loader: the owner gauntlet before the parse, the
// checked read, the strict section-3 format, the env override, and the three
// adapters (mandate mapping, delegation entries). Every fixture lives under
// os.tmpdir() with a temp home, and PI_AGENT_POLICY points into it, so no test
// ever reads or writes the real ~/.config/pi. os.tmpdir() is an
// agent-writable root in production, so every load passes an explicit
// agentWritableRoots list that excludes the fixtures (a sibling temp folder):
// the loader must treat that passed list, not the machine's real roots, as the
// agent's write reach. The one test that lets the loader fill the roots itself
// spies delegations.agentWritableRoots to the same shape.

const DEFAULT_POLICY = path.join(os.homedir(), ".config", "pi", "agent-policy.json");

// The value the shared setup file (test/setup/isolate-agent-dir.ts) left in
// the env when this file was imported: it must never be the developer's real
// policy, and it must never exist.
const SETUP_POLICY_ENV = process.env.PI_AGENT_POLICY;

// The documented example shape with example- names, as one exact text: the
// sha256 of these bytes is what a loaded policy must report. `~` entries
// expand against the temp home the tests pass in, never the real one.
const EXAMPLE_TEXT = `{
  "version": 1,
  "note": "Agent policy example.",
  "defaults": {
    "mandate": {
      "enabled": true,
      "limits": { "perHour": 30, "perSession": 200 },
      "deny": ["delete", "merged-cleanup", "pr-merge"],
      "securityLabels": ["security"],
      "securityPaths": ["infra/"]
    }
  },
  "projects": {
    "~/Projects": {},
    "~/Projects/example-repo": {
      "github": "example-org/example-repo",
      "allow": ["pr-merge", "merged-cleanup"],
      "subagents": false,
      "commands": {
        "exact": ["git worktree prune", "git worktree list"],
        "prefixes": [],
        "expires": "2099-01-01T00:00:00Z"
      },
      "editPaths": ["~/Projects/example-repo/.worktrees"],
      "note": "example"
    }
  }
}
`;

const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

let base: string;
let home: string;
let policyPath: string;
let agentDir: string;
// An agent-writable root that contains none of the fixtures, so the location
// rule passes for every well-formed file below.
let elsewhere: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-policy-"));
    elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-policy-elsewhere-")));
    home = path.join(base, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    home = fs.realpathSync(home);
    // The default location shape under the temp home, plus the project folders
    // the example names (including the editPath folder), so no rejection below
    // fires for existence.
    fs.mkdirSync(path.join(home, ".config", "pi"), { mode: 0o700, recursive: true });
    fs.mkdirSync(path.join(home, "Projects", "example-repo", ".worktrees"), { mode: 0o700, recursive: true });
    agentDir = path.join(base, "agent");
    fs.mkdirSync(agentDir, { mode: 0o700 });
    agentDir = fs.realpathSync(agentDir);
    policyPath = path.join(home, ".config", "pi", "agent-policy.json");
    savedEnv.PI_AGENT_POLICY = process.env.PI_AGENT_POLICY;
    process.env.PI_AGENT_POLICY = policyPath;
});

afterEach(() => {
    vi.restoreAllMocks();
    if (savedEnv.PI_AGENT_POLICY === undefined) delete process.env.PI_AGENT_POLICY;
    else process.env.PI_AGENT_POLICY = savedEnv.PI_AGENT_POLICY;
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
});

// chmod after the write: creation modes are filtered by the umask, and the
// group/other-write cases need the exact bits.
function writePolicyText(target: string, text: string, mode = 0o600): string {
    fs.writeFileSync(target, text, { mode });
    fs.chmodSync(target, mode);
    return target;
}

// Every load below passes the same shape: the temp home for ~ expansion, the
// temp agent dir for the editPath rule, and an agent-writable-roots list that
// excludes the fixtures.
const load = (file: string | undefined): any =>
    agentPolicy.loadAgentPolicy(file, { home, agentDir, agentWritableRoots: [elsewhere] });

describe("agent-policy library", () => {
    describe("agentPolicyFile", () => {
        it("reads its env override per call and falls back to the default path", () => {
            const custom = path.join(base, "custom-policy.json");
            process.env.PI_AGENT_POLICY = custom;
            expect(agentPolicy.agentPolicyFile()).toBe(custom);
            // Read per call: a new value shows up without any reload.
            const other = path.join(base, "other-policy.json");
            process.env.PI_AGENT_POLICY = other;
            expect(agentPolicy.agentPolicyFile()).toBe(other);
            delete process.env.PI_AGENT_POLICY;
            expect(agentPolicy.agentPolicyFile()).toBe(DEFAULT_POLICY);
        });

        it("the test setup never points at the real policy", () => {
            // The shared setup file must leave PI_AGENT_POLICY at a missing
            // file inside the per-file temp dir, so no suite reads the
            // developer's real ~/.config/pi/agent-policy.json.
            expect(SETUP_POLICY_ENV).toBeDefined();
            expect(SETUP_POLICY_ENV).not.toBe(DEFAULT_POLICY);
            expect(fs.existsSync(SETUP_POLICY_ENV as string)).toBe(false);
        });
    });

    describe("loadAgentPolicy", () => {
        it("reports 'no file' for a missing policy file", () => {
            // AC1: the missing file is the silent off state, by explicit path
            // and by the env default.
            const viaPath = load(policyPath);
            expect(viaPath.ok).toBe(false);
            if (viaPath.ok) throw new Error("expected the policy off");
            expect(viaPath.reason).toBe("no file");

            const viaEnv = load(undefined);
            expect(viaEnv.ok).toBe(false);
            if (viaEnv.ok) throw new Error("expected the policy off");
            expect(viaEnv.reason).toBe("no file");
        });

        it("reads the human-owned file and parses it, reporting the sha256 of its bytes", () => {
            writePolicyText(policyPath, EXAMPLE_TEXT);
            const loaded = load(policyPath);
            expect(loaded.ok).toBe(true);
            if (!loaded.ok) throw new Error(loaded.reason);
            expect(loaded.sha256).toBe(sha256(EXAMPLE_TEXT));
            expect(loaded.policy.version).toBe(1);
        });

        it("accepts a mode-644 file", () => {
            // The gauntlet names chmod 600, but the rule is "no group or other
            // write": 644 is strict enough to pass.
            const file = writePolicyText(path.join(base, "loose-ok.json"), EXAMPLE_TEXT, 0o644);
            const loaded = load(file);
            expect(loaded.ok).toBe(true);
            if (!loaded.ok) throw new Error(loaded.reason);
            expect(loaded.sha256).toBe(sha256(EXAMPLE_TEXT));
        });

        it("turns off for a symlinked file and names the problem", () => {
            const target = writePolicyText(path.join(base, "target.json"), EXAMPLE_TEXT);
            fs.symlinkSync(target, path.join(base, "link.json"));
            const loaded = load(path.join(base, "link.json"));
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("symlink");
        });

        it("turns off for a file owned by another uid and names the problem", () => {
            const file = writePolicyText(path.join(base, "foreign.json"), EXAMPLE_TEXT);
            // The ownership check reads the caller's uid, so a raised uid fakes
            // a foreign owner without needing root to create one.
            const realUid = process.getuid?.() ?? 0;
            const getuid = vi.spyOn(process, "getuid").mockReturnValue(realUid + 1);
            const loaded = load(file);
            getuid.mockRestore();
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("uid");
        });

        it("turns off for a group-writable file and names the problem", () => {
            const file = writePolicyText(path.join(base, "group.json"), EXAMPLE_TEXT, 0o660);
            const loaded = load(file);
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("chmod 600");
        });

        it("turns off for an other-writable file and names the problem", () => {
            const file = writePolicyText(path.join(base, "other.json"), EXAMPLE_TEXT, 0o602);
            const loaded = load(file);
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("chmod 600");
        });

        it("turns off for a group-writable parent folder and names the problem", () => {
            writePolicyText(policyPath, EXAMPLE_TEXT);
            // The folder the file sits in is as decisive as the file itself:
            // whoever can write the folder can swap what gets read.
            fs.chmodSync(path.join(home, ".config", "pi"), 0o777);
            const loaded = load(policyPath);
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("chmod go-w");
        });

        it("turns off for a file under a passed-in agent-writable root and names the problem", () => {
            writePolicyText(policyPath, EXAMPLE_TEXT);
            // os.tmpdir() is agent-writable in production; a loader that honors
            // the passed root list must turn a file under it off.
            const loaded = agentPolicy.loadAgentPolicy(policyPath, {
                home,
                agentDir,
                agentWritableRoots: [fs.realpathSync(os.tmpdir())],
            });
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("agent-writable root");
        });

        it("turns off for a file under the session cwd and names the problem", () => {
            writePolicyText(policyPath, EXAMPLE_TEXT);
            // The session cwd is agent-writable even when no root lists it.
            const loaded = agentPolicy.loadAgentPolicy(policyPath, {
                home,
                agentDir,
                agentWritableRoots: [elsewhere],
                realCwd: base,
            });
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("session cwd");
        });

        it("reads the agent-writable roots per call when none are passed", () => {
            writePolicyText(policyPath, EXAMPLE_TEXT);
            // The loader fills the roots itself from the delegations namespace;
            // the spy keeps the machine's real roots out of the list, so the
            // passed-in tmp root is the only one that can fire.
            vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([fs.realpathSync(os.tmpdir())]);
            const loaded = agentPolicy.loadAgentPolicy(policyPath, { home, agentDir });
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("agent-writable root");
        });

        it("applies the human-owned checks before the parse", () => {
            // A file that is both loose and unparseable must report the file
            // problem: the ownership and mode gauntlet runs first, so a tampered
            // file never gets far enough for its content to matter.
            const file = writePolicyText(path.join(base, "both.json"), "{ not json\n", 0o666);
            const loaded = load(file);
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("chmod 600");
        });

        it("turns off when a lookup the parse needs throws", () => {
            writePolicyText(policyPath, EXAMPLE_TEXT);
            // The agent-writable roots are read per call, before the parse. A
            // lookup that throws must turn the policy off like any other error,
            // never escape as a crash that skips the checks.
            vi.spyOn(delegations, "agentWritableRoots").mockImplementation(() => {
                throw new Error("roots unavailable");
            });
            const loaded = agentPolicy.loadAgentPolicy(policyPath, { home, agentDir });
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("policy error");
            expect(loaded.reason).toContain("roots unavailable");
        });

        it("turns off when the opened file is not the checked one", () => {
            // The checked read compares the open fd with the gauntlet's stat: a
            // file swapped between the check and the read turns the policy off
            // instead of feeding the parser the swapped bytes.
            writePolicyText(policyPath, EXAMPLE_TEXT);
            const realFstat = fs.fstatSync.bind(fs);
            vi.spyOn(fs, "fstatSync").mockImplementation(((target: unknown) => {
                const stat = realFstat(target as never);
                return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + 1 });
            }) as typeof fs.fstatSync);
            const loaded = load(policyPath);
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toContain("changed while it was being read");
        });

        it("turns off when a symlink is swapped in after the gauntlet", () => {
            // The inode spy alone passes a loader without O_NOFOLLOW: this case
            // swaps a symlink in between the gauntlet and the open, so a loader
            // that re-opens without O_NOFOLLOW would read the target's bytes
            // and parse them fine.
            const file = writePolicyText(policyPath, EXAMPLE_TEXT);
            const target = writePolicyText(path.join(base, "swap-target.json"), EXAMPLE_TEXT);
            const realOpen = fs.openSync.bind(fs);
            let swapped = false;
            vi.spyOn(fs, "openSync").mockImplementation(((target2: never, flags?: unknown, mode?: unknown) => {
                if (!swapped && String(target2) === file) {
                    swapped = true;
                    fs.unlinkSync(file);
                    fs.symlinkSync(target, file);
                }
                return realOpen(target2, flags as never, mode as never);
            }) as typeof fs.openSync);
            const loaded = load(policyPath);
            expect(loaded.ok).toBe(false);
            if (loaded.ok) throw new Error("expected the policy off");
            expect(loaded.reason).toMatch(/symlink|cannot read|ELOOP/);
        });
    });

    describe("parseAgentPolicy", () => {
        // The closed key sets and value rules of section 3: every row that can
        // fail invalidates the whole file, and each case pins the reason
        // substring, so a case failing for the wrong reason cannot pass.
        type Mutate = (raw: Record<string, unknown>, ctx: { home: string; agentDir: string }) => unknown;
        const basePolicy = (): Record<string, unknown> => ({
            version: 1,
            defaults: {
                mandate: {
                    enabled: true,
                    limits: { perHour: 30, perSession: 200 },
                    deny: ["delete", "merged-cleanup", "pr-merge"],
                    securityLabels: ["security"],
                    securityPaths: ["infra/"],
                },
            },
            projects: {
                "~/Projects": {},
                "~/Projects/example-repo": {
                    github: "example-org/example-repo",
                    allow: ["pr-merge"],
                    commands: { exact: ["git worktree list"], prefixes: [], expires: "2099-01-01T00:00:00Z" },
                },
            },
        });
        const exampleRepo = (raw: Record<string, unknown>): Record<string, any> =>
            (raw.projects as Record<string, any>)["~/Projects/example-repo"];

        const cases = [
            ["invalid JSON", (): unknown => "{ not json", "JSON"],
            ["an unknown top-level key", (r: Record<string, unknown>) => { r.extra = true; return r; }, "not an allowed field"],
            ["an unknown key inside defaults", (r: Record<string, unknown>) => { (r.defaults as Record<string, unknown>).extra = 1; return r; }, "not an allowed field"],
            ["an unknown key inside a project", (r: Record<string, unknown>) => { exampleRepo(r).extra = 1; return r; }, "not an allowed field"],
            ["an unknown key inside commands", (r: Record<string, unknown>) => { exampleRepo(r).commands.extra = 1; return r; }, "not an allowed field"],
            ["version 2", (r: Record<string, unknown>) => { r.version = 2; return r; }, "version"],
            ["version as a string", (r: Record<string, unknown>) => { r.version = "1"; return r; }, "version"],
            ["a project key outside the home", (r: Record<string, unknown>) => { (r.projects as Record<string, unknown>)["/tmp"] = {}; return r; }, "home"],
            ["a project key that equals the home", (r: Record<string, unknown>) => { (r.projects as Record<string, unknown>)["~"] = {}; return r; }, "home"],
            ["two project keys resolving to the same real path", (r: Record<string, unknown>) => { (r.projects as Record<string, unknown>)["~/./Projects"] = {}; return r; }, "duplicate"],
            ["an editPath outside its project", (r: Record<string, unknown>) => { exampleRepo(r).editPaths = ["~/Elsewhere/scratch"]; return r; }, "inside"],
            ["an editPath reaching the agent dir", (_r: Record<string, unknown>, ctx: { home: string; agentDir: string }) => {
                const raw = basePolicy();
                exampleRepo(raw).editPaths = [ctx.agentDir];
                return raw;
            }, "agent dir"],
            ["commands without expires", (r: Record<string, unknown>) => { delete exampleRepo(r).commands.expires; return r; }, "expires"],
            ["commands with a non-ISO expires", (r: Record<string, unknown>) => { exampleRepo(r).commands.expires = "2099-01-01"; return r; }, "expires"],
            ["commands with both lists empty", (r: Record<string, unknown>) => { exampleRepo(r).commands.exact = []; exampleRepo(r).commands.prefixes = []; return r; }, "non-empty"],
            ["a note over 200 characters", (r: Record<string, unknown>) => { r.note = "x".repeat(201); return r; }, "200"],
            ["a missing projects object", (r: Record<string, unknown>) => { delete r.projects; return r; }, "projects"],
            ["a command entry that is only spaces", (r: Record<string, unknown>) => { exampleRepo(r).commands.exact = ["   "]; return r; }, "empty strings"],
        ] as [string, Mutate, string][];

        it.each(cases)("%s turns the policy off with a reason", (_label, mutate, expected) => {
            const raw = mutate(basePolicy(), { home, agentDir });
            const text = typeof raw === "string" ? raw : JSON.stringify(raw);
            const parsed = agentPolicy.parseAgentPolicy(text, { home, agentDir });
            expect(parsed.ok).toBe(false);
            if (parsed.ok) throw new Error("expected the policy off");
            expect(parsed.reason).toContain(expected);
        });

        it("loads a file written before the mandate was removed: the removed keys are accepted and ignored", () => {
            // The old shape is invalid for the mandate parser on purpose
            // (enabled is not a boolean): the block is ignored, so the file
            // still loads and its commands and editPaths stay on.
            const text = JSON.stringify({
                version: 1,
                defaults: { mandate: { enabled: "yes" } },
                projects: {
                    "~/Projects/example-repo": {
                        github: "example-org/example-repo",
                        allow: ["pr-merge"],
                        commands: { exact: ["git worktree list"], prefixes: [], expires: "2099-01-01T00:00:00Z" },
                        editPaths: ["~/Projects/example-repo/.worktrees"],
                    },
                },
            });
            const parsed = agentPolicy.parseAgentPolicy(text, { home, agentDir });
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error(parsed.reason);
            // commands and editPaths take effect: the same accessors the other
            // tests use.
            const built = agentPolicy.policyEntries(parsed.policy, { now: 0, sourceFile: "/human/agent-policy.json" });
            const key = fs.realpathSync(path.join(home, "Projects", "example-repo"));
            const commandsEntry = built.entries.find((entry: delegations.DelegationEntry) => entry.exactCommands.length > 0);
            expect(commandsEntry?.exactCommands).toEqual(["git worktree list"]);
            expect(commandsEntry?.cwdRoots).toEqual([key]);
            const editEntry = built.entries.find((entry: delegations.DelegationEntry) => entry.editPaths.length > 0);
            expect(editEntry?.editPaths).toEqual([path.join(key, ".worktrees")]);
            // The problems name each ignored key by its key token.
            expect(parsed.problems.some((problem: string) => problem.includes("defaults.mandate"))).toBe(true);
            expect(parsed.problems.some((problem: string) => problem.includes("github"))).toBe(true);
            expect(parsed.problems.some((problem: string) => problem.includes("allow"))).toBe(true);
        });

        it("still fails closed for an unknown key beside the ignored ones", () => {
            // The ignored keys open no hole: any other unknown key keeps the
            // whole file off.
            const text = JSON.stringify({
                version: 1,
                defaults: { mandate: { enabled: true }, extra: 1 },
                projects: {
                    "~/Projects/example-repo": { github: "example-org/example-repo", allow: ["pr-merge"], extra: 2 },
                },
            });
            const parsed = agentPolicy.parseAgentPolicy(text, { home, agentDir });
            expect(parsed.ok).toBe(false);
            if (parsed.ok) throw new Error("expected the policy off");
            expect(parsed.reason).toContain("not an allowed field");
        });

        it("loads a project whose allow pairs with no github", () => {
            // The pairing check is gone: allow is ignored, so a project that
            // today fails on it loads.
            const text = JSON.stringify({
                version: 1,
                projects: { "~/Projects/example-repo": { allow: ["pr-merge"] } },
            });
            const parsed = agentPolicy.parseAgentPolicy(text, { home, agentDir });
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error(parsed.reason);
        });

        it("drops a project key whose folder does not exist with a reported problem, not a whole-file failure", () => {
            // Section 3 (grill #4): merged-cleanup removes worktrees, and a key
            // that no longer exists would otherwise brick mandate, commands and
            // editPaths together. Dropping only narrows — a missing folder
            // cannot be a cwd.
            const missingKey = `~/agent-policy-missing-${Date.now()}`;
            writePolicyText(policyPath, JSON.stringify({ version: 1, projects: { [missingKey]: {} } }));
            vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([elsewhere]);
            const session = agentPolicy.policyForSession({ cwd: elsewhere });
            expect(session.loaded.ok).toBe(true);
            if (!session.loaded.ok) throw new Error(session.loaded.reason);
            expect(session.problems).toHaveLength(1);
            expect(session.problems[0]).toMatch(/does not exist|missing/);
            expect(Object.keys(session.loaded.policy.projects)).not.toContain(missingKey);
        });

        it("reports a dropped project's own errors instead of hiding them", () => {
            // A key whose folder is gone is skipped as a grant, but its content is
            // still judged: an error hidden until the folder returns would turn a
            // readable problem into a file that stops working all at once.
            const missingKey = `~/agent-policy-stale-${Date.now()}`;
            const text = JSON.stringify({ version: 1, projects: { [missingKey]: { extra: 1 } } });
            const parsed = agentPolicy.parseAgentPolicy(text, { home, agentDir });
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error(parsed.reason);
            expect(parsed.problems).toHaveLength(2);
            expect(parsed.problems[0]).toMatch(/does not exist/);
            expect(parsed.problems[1]).toContain("not an allowed field");
            expect(parsed.problems[1]).toContain(missingKey);
        });
    });

    describe("policyEntries", () => {
        it("builds delegation entries from commands and editPaths", () => {
            const parsed = agentPolicy.parseAgentPolicy(EXAMPLE_TEXT, { home, agentDir });
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error(parsed.reason);
            const built = agentPolicy.policyEntries(parsed.policy, { now: 0, sourceFile: "/human/agent-policy.json" });
            expect(built.problems).toEqual([]);
            const key = fs.realpathSync(path.join(home, "Projects", "example-repo"));
            // "~/Projects" carries no commands and no editPaths: no entry.
            expect(built.entries).toHaveLength(2);

            const commandsEntry = built.entries.find((entry: delegations.DelegationEntry) => entry.exactCommands.length > 0);
            expect(commandsEntry).toBeDefined();
            expect(commandsEntry!.id).toBe(`agent-policy:${key}`);
            expect(commandsEntry!.exactCommands).toEqual(["git worktree prune", "git worktree list"]);
            expect(commandsEntry!.commandPrefixes).toEqual([]);
            expect(commandsEntry!.cwdRoots).toEqual([key]);
            expect(commandsEntry!.editPaths).toEqual([]);
            expect(commandsEntry!.subagents).toBe(false);
            expect(commandsEntry!.expires).toBe(Date.parse("2099-01-01T00:00:00Z"));
            expect(commandsEntry!.sourceFile).toBe("/human/agent-policy.json");

            // The editPaths entry is standing: no expiry, no commands.
            const editEntry = built.entries.find((entry: delegations.DelegationEntry) => entry.editPaths.length > 0);
            expect(editEntry).toBeDefined();
            expect(editEntry!.id).toBe(`agent-policy:${key}`);
            expect(editEntry!.exactCommands).toEqual([]);
            expect(editEntry!.commandPrefixes).toEqual([]);
            expect(editEntry!.cwdRoots).toEqual([key]);
            expect(editEntry!.editPaths).toEqual([
                fs.realpathSync(path.join(home, "Projects", "example-repo", ".worktrees")),
            ]);
            expect(editEntry!.subagents).toBe(false);
            expect(editEntry!.expires).toBe(Number.POSITIVE_INFINITY);
        });

        it("carries the subagents flag from the project", () => {
            const raw = {
                version: 1,
                projects: {
                    "~/Projects/example-repo": {
                        subagents: true,
                        commands: { exact: ["git worktree list"], prefixes: [], expires: "2099-01-01T00:00:00Z" },
                        editPaths: ["~/Projects/example-repo/.worktrees"],
                    },
                },
            };
            const parsed = agentPolicy.parseAgentPolicy(JSON.stringify(raw), { home, agentDir });
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error(parsed.reason);
            const built = agentPolicy.policyEntries(parsed.policy, { now: 0, sourceFile: "/x.json" });
            expect(built.entries).toHaveLength(2);
            for (const entry of built.entries) expect(entry.subagents).toBe(true);
        });

        it("stores command entries trimmed, like a delegation file's", () => {
            // The policy's command lists go through the delegation parser's rule,
            // so a stray space in the file cannot widen or narrow what an entry
            // covers.
            const raw = {
                version: 1,
                projects: {
                    "~/Projects/example-repo": {
                        commands: { exact: ["  git worktree list  "], prefixes: [], expires: "2099-01-01T00:00:00Z" },
                    },
                },
            };
            const parsed = agentPolicy.parseAgentPolicy(JSON.stringify(raw), { home, agentDir });
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error(parsed.reason);
            const project = parsed.policy.projects[fs.realpathSync(path.join(home, "Projects", "example-repo"))];
            expect(project.commands?.exact).toEqual(["git worktree list"]);
        });

        it("drops expired commands with a problem and keeps the rest of the file", () => {
            const raw = {
                version: 1,
                projects: {
                    "~/Projects/example-repo": {
                        commands: { exact: ["git worktree list"], prefixes: [], expires: "2000-01-01T00:00:00Z" },
                        editPaths: ["~/Projects/example-repo/.worktrees"],
                    },
                },
            };
            const parsed = agentPolicy.parseAgentPolicy(JSON.stringify(raw), { home, agentDir });
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) throw new Error(parsed.reason);
            const built = agentPolicy.policyEntries(parsed.policy, {
                now: Date.parse("2001-01-01T00:00:00Z"),
                sourceFile: "/x.json",
            });
            // The expired commands entry drops out; the standing editPaths
            // entry stays.
            expect(built.entries).toHaveLength(1);
            expect(built.entries[0].editPaths).toHaveLength(1);
            expect(built.entries[0].exactCommands).toEqual([]);
            expect(built.problems).toHaveLength(1);
            expect(built.problems[0]).toContain("expired");
        });

        it("keeps a standing editPaths entry when the commands entry cannot be built", () => {
            // Defence in depth: the delegation parser cannot reject data the file
            // parse already validated, so this hand-built policy reaches a path a
            // loaded file never can. The failure names the commands entry only —
            // no rule in it says anything about the project's editPaths, so a bad
            // commands entry must not drop a standing grant the human wrote.
            const key = fs.realpathSync(path.join(home, "Projects", "example-repo"));
            const policy = {
                version: 1 as const,
                projects: {
                    [key]: {
                        subagents: false,
                        commands: { exact: ["git worktree list"], prefixes: [], expires: "not-an-iso-date" },
                        editPaths: [path.join(key, ".worktrees")],
                    },
                },
            };
            const built = agentPolicy.policyEntries(policy, { now: 0, sourceFile: "/x.json" });
            expect(built.problems).toHaveLength(1);
            expect(built.problems[0]).toContain("expires");
            expect(built.entries).toHaveLength(1);
            expect(built.entries[0].exactCommands).toEqual([]);
            expect(built.entries[0].editPaths).toHaveLength(1);
            expect(built.entries[0].expires).toBe(Number.POSITIVE_INFINITY);
        });
    });

    describe("policyForSession", () => {
        it("judges the agent dir the caller passes", () => {
            // The config write guard passes the agent dir it resolved itself, so
            // the policy and the guard cannot judge "reaches the agent dir"
            // against two different folders.
            const nested = path.join(home, "Projects", "example-repo", ".worktrees", "nested");
            fs.mkdirSync(nested, { recursive: true });
            writePolicyText(
                policyPath,
                JSON.stringify({
                    version: 1,
                    projects: {
                        "~/Projects/example-repo": { editPaths: ["~/Projects/example-repo/.worktrees/nested"] },
                    },
                }),
            );
            vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([elsewhere]);
            // The session load resolves `~` against the machine's home; the spy
            // points it at the temp home the fixtures live in.
            vi.spyOn(os, "homedir").mockReturnValue(home);

            const withDir = agentPolicy.policyForSession({ cwd: elsewhere, agentDir: fs.realpathSync(nested) });
            expect(withDir.loaded.ok).toBe(false);
            if (withDir.loaded.ok) throw new Error("expected the policy off");
            expect(withDir.loaded.reason).toContain("agent dir");

            // The same file is valid without a passed dir: the rule judged the dir
            // the caller named, not the loader's own default.
            const withoutDir = agentPolicy.policyForSession({ cwd: elsewhere });
            expect(withoutDir.loaded.ok).toBe(true);
            if (!withoutDir.loaded.ok) throw new Error(withoutDir.loaded.reason);
            expect(withoutDir.problems).toEqual([]);
        });
    });

    describe("project overlays key", () => {
        // The new closed key `overlays` on a project entry: a list of overlay
        // folders, each ~-expanded against the file's home, resolved with the
        // real-ancestor call, and dropped with a reported problem when it is
        // missing, inside the session cwd, inside an agent-writable root, the
        // agent dir, or a trust store. An overlay link grants no mandate, no
        // command and no edit path, so the drop narrows only the key.
        const real = (p: string): string => fs.realpathSync(p);

        it("parses a project's overlays list", () => {
            // AC 1: a valid overlays list comes back as real paths, problems empty.
            const overlay = path.join(home, "Projects", "my-overlay");
            fs.mkdirSync(overlay, { mode: 0o700, recursive: true });
            writePolicyText(
                policyPath,
                JSON.stringify({
                    version: 1,
                    projects: { "~/Projects/example-repo": { overlays: ["~/Projects/my-overlay"] } },
                }),
            );
            const loaded = load(policyPath);
            expect(loaded.ok).toBe(true);
            if (!loaded.ok) throw new Error(loaded.reason);
            const project = loaded.policy.projects[real(path.join(home, "Projects", "example-repo"))];
            expect(project.overlays).toEqual([real(overlay)]);
            expect(loaded.problems).toEqual([]);
        });

        it("drops a missing overlay folder and keeps the rest of the project", () => {
            // AC 2: an entry naming a folder that does not exist is dropped and
            // named; the project's other grants survive.
            writePolicyText(
                policyPath,
                JSON.stringify({
                    version: 1,
                    projects: {
                        "~/Projects/example-repo": {
                            commands: { exact: ["git worktree list"], prefixes: [], expires: "2099-01-01T00:00:00Z" },
                            overlays: ["~/Projects/no-such-overlay"],
                        },
                    },
                }),
            );
            const loaded = load(policyPath);
            expect(loaded.ok).toBe(true);
            if (!loaded.ok) throw new Error(loaded.reason);
            expect(loaded.problems).toHaveLength(1);
            expect(loaded.problems[0]).toMatch(/no-such-overlay|does not exist/);
            const project = loaded.policy.projects[real(path.join(home, "Projects", "example-repo"))];
            expect(project.commands?.exact).toEqual(["git worktree list"]);
            expect(project.overlays ?? []).toEqual([]);
        });

        it("drops an overlay folder the session can write", () => {
            // AC 3: an entry inside a root the session can write is dropped and
            // named; the loader treats the passed root list as the write reach.
            const writableOverlay = path.join(elsewhere, "writable-overlay");
            fs.mkdirSync(writableOverlay, { mode: 0o700, recursive: true });
            writePolicyText(
                policyPath,
                JSON.stringify({
                    version: 1,
                    projects: {
                        "~/Projects/example-repo": { overlays: [writableOverlay] },
                    },
                }),
            );
            const loaded = load(policyPath);
            expect(loaded.ok).toBe(true);
            if (!loaded.ok) throw new Error(loaded.reason);
            expect(loaded.problems).toHaveLength(1);
            expect(loaded.problems[0]).toMatch(/writable|writable-overlay/);
            const project = loaded.policy.projects[real(path.join(home, "Projects", "example-repo"))];
            expect(project.overlays ?? []).toEqual([]);
        });

        it("drops an overlay folder inside the session cwd", () => {
            // AC 4: an entry inside the session cwd is dropped and named. The
            // cwd folder holds the overlay but not the policy file, so the file
            // itself still passes the gauntlet.
            const cwdDir = path.join(base, "cwd-repo");
            fs.mkdirSync(cwdDir, { mode: 0o700, recursive: true });
            const inner = path.join(cwdDir, "overlay");
            fs.mkdirSync(inner, { mode: 0o700, recursive: true });
            writePolicyText(
                policyPath,
                JSON.stringify({
                    version: 1,
                    projects: { "~/Projects/example-repo": { overlays: [inner] } },
                }),
            );
            // Typed as any like the file's `load` helper: the `overlays` key is
            // not on AgentPolicyProject yet, and the runtime assertions below
            // are the point.
            const loaded: any = agentPolicy.loadAgentPolicy(policyPath, {
                home,
                agentDir,
                agentWritableRoots: [elsewhere],
                realCwd: cwdDir,
            });
            expect(loaded.ok).toBe(true);
            if (!loaded.ok) throw new Error(loaded.reason);
            expect(loaded.problems).toHaveLength(1);
            expect(loaded.problems[0]).toMatch(/cwd|overlay/);
            const project = loaded.policy.projects[real(path.join(home, "Projects", "example-repo"))];
            expect(project.overlays ?? []).toEqual([]);
        });

        it("stores the resolved overlay path", () => {
            // AC 5: an entry spelled through a symlink stores the resolved real
            // path, so a later symlink change cannot redirect it silently.
            const realOverlay = path.join(home, "Projects", "real-overlay");
            fs.mkdirSync(realOverlay, { mode: 0o700, recursive: true });
            const alias = path.join(home, "Projects", "alias-overlay");
            fs.symlinkSync(realOverlay, alias);
            writePolicyText(
                policyPath,
                JSON.stringify({
                    version: 1,
                    projects: { "~/Projects/example-repo": { overlays: ["~/Projects/alias-overlay"] } },
                }),
            );
            const loaded = load(policyPath);
            expect(loaded.ok).toBe(true);
            if (!loaded.ok) throw new Error(loaded.reason);
            const project = loaded.policy.projects[real(path.join(home, "Projects", "example-repo"))];
            expect(project.overlays).toEqual([real(realOverlay)]);
        });

        it("drops an overlay folder whose spelling differs in case", () => {
            // AC 52: a macOS disk treats two spellings of a folder as the same
            // folder, so the containment test is the case-insensitive `within`,
            // not `isWithinRoot`: an entry spelled with different case than the
            // real folder is still dropped by the cwd and writable-root rules.
            const realOverlay = path.join(home, "Projects", "my-overlay");
            fs.mkdirSync(realOverlay, { mode: 0o700, recursive: true });
            writePolicyText(
                policyPath,
                JSON.stringify({
                    version: 1,
                    projects: { "~/Projects/example-repo": { overlays: ["~/Projects/MY-OVERLAY"] } },
                }),
            );
            // The cwd rule: the session cwd is the folder that contains the
            // overlay, so the differently-spelled entry is dropped and named.
            const loaded: any = agentPolicy.loadAgentPolicy(policyPath, {
                home,
                agentDir,
                agentWritableRoots: [elsewhere],
                realCwd: path.join(home, "Projects"),
            });
            expect(loaded.ok).toBe(true);
            if (!loaded.ok) throw new Error(loaded.reason);
            expect(loaded.problems).toHaveLength(1);
            expect(loaded.problems[0]).toMatch(/MY-OVERLAY/);
            expect(loaded.problems[0]).toMatch(/lies inside the session cwd/);
            const project = loaded.policy.projects[real(path.join(home, "Projects", "example-repo"))];
            expect(project.overlays ?? []).toEqual([]);

            // The writable-root rule: the same case difference cannot smuggle an
            // overlay past a root the session can write.
            const writableOverlay = path.join(elsewhere, "writable-overlay");
            fs.mkdirSync(writableOverlay, { mode: 0o700, recursive: true });
            writePolicyText(
                policyPath,
                JSON.stringify({
                    version: 1,
                    projects: { "~/Projects/example-repo": { overlays: [path.join(elsewhere, "WRITABLE-OVERLAY")] } },
                }),
            );
            const loadedWritable: any = agentPolicy.loadAgentPolicy(policyPath, {
                home,
                agentDir,
                agentWritableRoots: [elsewhere],
            });
            expect(loadedWritable.ok).toBe(true);
            if (!loadedWritable.ok) throw new Error(loadedWritable.reason);
            expect(loadedWritable.problems).toHaveLength(1);
            expect(loadedWritable.problems[0]).toMatch(/WRITABLE-OVERLAY/);
            expect(loadedWritable.problems[0]).toMatch(/lies inside a folder the session can write/);
            const writableProject = loadedWritable.policy.projects[real(path.join(home, "Projects", "example-repo"))];
            expect(writableProject.overlays ?? []).toEqual([]);
        });

        it("drops an overlay entry inside a trust store", () => {
            // The trust-store drop checks the HOME's stores — the same list
            // parseProjectKey uses. Checking the agent dir's folders instead
            // would never fire, and a hand-edited entry inside a real trust
            // store would load.
            const storeOverlay = path.join(home, ".ssh", "overlay");
            fs.mkdirSync(storeOverlay, { mode: 0o700, recursive: true });
            writePolicyText(
                policyPath,
                JSON.stringify({
                    version: 1,
                    projects: { "~/Projects/example-repo": { overlays: ["~/.ssh/overlay"] } },
                }),
            );
            const loaded = load(policyPath);
            expect(loaded.ok).toBe(true);
            if (!loaded.ok) throw new Error(loaded.reason);
            expect(loaded.problems).toHaveLength(1);
            expect(loaded.problems[0]).toMatch(/\.ssh\/overlay|trust store/);
            expect(loaded.problems[0]).toMatch(/trust store/);
            const project = loaded.policy.projects[real(path.join(home, "Projects", "example-repo"))];
            expect(project.overlays ?? []).toEqual([]);
        });
    });
});

describe("reachable project field and reachableRoots", () => {
    // Three real project folders under the temp home: one marked reachable,
    // one marked not, one without the field. The parser stores real paths as
    // keys, so every comparison goes through realpathSync.
    let reachableFolder: string;
    let unreachableFolder: string;
    let plainFolder: string;

    beforeEach(() => {
        const makeFolder = (name: string): string => {
            const dir = path.join(home, "Projects", name);
            fs.mkdirSync(dir, { mode: 0o700, recursive: true });
            return fs.realpathSync(dir);
        };
        reachableFolder = makeFolder("reach-yes");
        unreachableFolder = makeFolder("reach-no");
        plainFolder = makeFolder("reach-plain");
    });

    afterEach(() => {
        for (const name of ["reach-yes", "reach-no", "reach-plain"]) {
            fs.rmSync(path.join(home, "Projects", name), { recursive: true, force: true });
        }
    });

    const parseProjects = (projects: Record<string, unknown>) =>
        agentPolicy.parseAgentPolicy(JSON.stringify({ version: 1, projects }), { home, agentDir });

    it("accepts reachable: true and reachable: false and keeps each value on the parsed project", () => {
        const parsed = parseProjects({
            "~/Projects/reach-yes": { reachable: true },
            "~/Projects/reach-no": { reachable: false },
        });
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) throw new Error(parsed.reason);
        expect(parsed.policy.projects[reachableFolder].reachable).toBe(true);
        expect(parsed.policy.projects[unreachableFolder].reachable).toBe(false);
    });

    it("fails the file closed when reachable is not a boolean", () => {
        // The same rule subagents follows: a non-boolean value fails the whole
        // file, never just the one project.
        const parsed = parseProjects({ "~/Projects/reach-yes": { reachable: "yes" } });
        expect(parsed.ok).toBe(false);
    });

    it("reachableRoots lists only the projects marked reachable", () => {
        const parsed = parseProjects({
            "~/Projects/reach-yes": { reachable: true },
            "~/Projects/reach-no": { reachable: false },
            "~/Projects/reach-plain": {},
        });
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) throw new Error(parsed.reason);
        // A project without the field is still valid, and not reachable.
        expect(parsed.policy.projects[plainFolder]).toBeDefined();
        expect(agentPolicy.reachableRoots(parsed.policy)).toEqual([reachableFolder]);
    });
});
