import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { systemTempRoots } from "../.pi/extensions/lib/extension-helpers.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";
import * as agentPolicy from "../.pi/extensions/lib/agent-policy.ts";
import configWriteGuard from "../.pi/extensions/config-write-guard.ts";
import {
    asExtensionAPI,
    createFakePi,
    createFakeUi,
    type FakePi,
} from "./helpers/fake-pi.ts";

// A human-authored delegation pre-approves exact hits under its edit paths. All
// fixtures live under ~/.pi-sandbox/<random>/ (0700 dirs, 0600 files): outside the
// temp roots, so a .pi shape there is live protected config, and outside the
// session cwd. The library ignores files under ~/.pi-sandbox by design, so
// agentWritableRoots is spied down to the temp roots: the fixture folder then
// counts as human-owned and the dir, uid and mode checks still apply.
let base: string;
let cwd: string;
let agentDir: string;
let delegationsDirPath: string;
let target: string;
let previousAgentDir: string | undefined;
let previousDelegationsDir: string | undefined;
let previousHooksDisabled: string | undefined;
let previousSpawnMarker: string | undefined;
let previousLeadMarker: string | undefined;

type Ctx = Record<string, unknown>;

function makeCtx(overrides: Ctx = {}): Ctx {
    return {
        cwd,
        hasUI: false,
        sessionManager: { getBranch: () => [] },
        // The delegation coverage check reads the system prompt and treats an
        // unreadable or missing one as a subagent (fail closed); these fixtures
        // are lead sessions, so they carry a readable lead prompt.
        getSystemPrompt: () => "You are the lead session prompt.",
        ...overrides,
    };
}

function guard() {
    const pi = createFakePi();
    configWriteGuard(asExtensionAPI(pi));
    return pi;
}

async function toolCall(
    pi: FakePi & Record<string, any>,
    toolName: string,
    input: Record<string, unknown>,
    ctx: Ctx = makeCtx(),
    event: Record<string, unknown> = {},
) {
    for (const handler of pi.handlers.get("tool_call") ?? []) {
        const result = await handler({ toolName, input, ...event }, ctx);
        if (result) return result;
    }
    return undefined;
}

/**
 * A UI whose select answers from a queue; once the queue runs dry it answers
 * undefined, so a dialog the test did not plan for fails the call instead of
 * silently passing.
 */
function answeringUi(...answers: Array<string | undefined>) {
    const queue = [...answers];
    const select = vi.fn(async () => queue.shift());
    return { ...createFakeUi(), select };
}

function selectCalls(ui: { select: unknown }) {
    return (ui.select as unknown as { mock: { calls: unknown[][] } }).mock.calls;
}

// chmod, not the mode option: creation modes are filtered by the umask, and the
// delegation loader checks the exact bits.
function writeEntry(name: string, raw: unknown): void {
    fs.writeFileSync(path.join(delegationsDirPath, name), `${JSON.stringify(raw)}\n`, { mode: 0o600 });
    fs.chmodSync(path.join(delegationsDirPath, name), 0o600);
}

const validEntry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "wt-edits",
    expires: new Date(Date.now() + 86_400_000).toISOString(),
    editPaths: [path.join(base, "wt", ".pi", "extensions")],
    ...overrides,
});

const projectProtected = () => path.join(cwd, ".pi", "extensions", "a.ts");

beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.homedir(), ".pi-sandbox", "cfg-write-guard-deleg-"));
    fs.chmodSync(base, 0o700);
    // mkdirSync without recursive returns undefined, so paths are joined explicitly.
    cwd = path.join(base, "repo");
    agentDir = path.join(base, "agent");
    delegationsDirPath = path.join(base, "delegations");
    fs.mkdirSync(cwd, { mode: 0o700 });
    fs.mkdirSync(agentDir, { mode: 0o700 });
    fs.mkdirSync(delegationsDirPath, { mode: 0o700 });
    target = path.join(base, "wt", ".pi", "extensions", "x.ts");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "// worktree ext\n", { mode: 0o600 });
    fs.mkdirSync(path.join(cwd, ".pi", "extensions"), { recursive: true });
    fs.writeFileSync(projectProtected(), "// ext\n", { mode: 0o600 });

    // The guard must key its agent-dir rule off the configured agent dir, never the
    // developer's real one, and read the delegation dir from the env override, never
    // the real ~/.config.
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    previousDelegationsDir = process.env.PI_DELEGATIONS_DIR;
    process.env.PI_DELEGATIONS_DIR = delegationsDirPath;

    // The guard reads the agent-started markers from the live env: the suite must not see an
    // ambient marker (a cmux lead's own shell holds them), or every fake session looks like
    // an agent-started one and never reaches a dialog.
    previousHooksDisabled = process.env.CMUX_PI_HOOKS_DISABLED;
    delete process.env.CMUX_PI_HOOKS_DISABLED;
    previousSpawnMarker = process.env.PI_AGENT_SPAWNED;
    delete process.env.PI_AGENT_SPAWNED;
    previousLeadMarker = process.env.CMUX_PI_LEAD;
    delete process.env.CMUX_PI_LEAD;

    vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([...systemTempRoots()]);
});

afterEach(() => {
    vi.restoreAllMocks();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousDelegationsDir === undefined) delete process.env.PI_DELEGATIONS_DIR;
    else process.env.PI_DELEGATIONS_DIR = previousDelegationsDir;
    if (previousHooksDisabled === undefined) delete process.env.CMUX_PI_HOOKS_DISABLED;
    else process.env.CMUX_PI_HOOKS_DISABLED = previousHooksDisabled;
    if (previousSpawnMarker === undefined) delete process.env.PI_AGENT_SPAWNED;
    else process.env.PI_AGENT_SPAWNED = previousSpawnMarker;
    if (previousLeadMarker === undefined) delete process.env.CMUX_PI_LEAD;
    else process.env.CMUX_PI_LEAD = previousLeadMarker;
    fs.rmSync(base, { recursive: true, force: true });
});

describe("config write guard with a delegation file", () => {
    it("a valid entry covering the exact hit lets write pass with no dialog and no UI", async () => {
        writeEntry("wt-edits.json", validEntry());
        const pi = guard();

        // No UI: a delegation is a pre-approval, so nothing needs asking.
        expect(await toolCall(pi, "write", { path: target }, makeCtx({ hasUI: false }))).toBeUndefined();

        // With a UI the delegation still wins over the dialog: select is never called.
        const ui = answeringUi("No");
        expect(
            await toolCall(pi, "edit", { path: target, edits: [{ oldText: "a", newText: "b" }] }, makeCtx({ hasUI: true, ui })),
        ).toBeUndefined();
        expect(ui.select).not.toHaveBeenCalled();
    });

    it("an expired entry blocks with NEEDS_HUMAN", async () => {
        writeEntry("wt-edits.json", validEntry({ expires: new Date(Date.now() - 86_400_000).toISOString() }));
        const pi = guard();

        const result = await toolCall(pi, "write", { path: target }, makeCtx({ hasUI: false }));

        expect(result?.block).toBe(true);
        expect(result?.reason).toContain("NEEDS_HUMAN");
    });

    it("a scope hit from ast_grep_replace is never covered", async () => {
        writeEntry("wt-edits.json", validEntry());
        const pi = guard();

        // A directory that contains protected config: the replace rewrites across
        // it, so the hit is a scope, not an exact file, and a delegation (which
        // covers only exact hits) can never cover it.
        const result = await toolCall(
            pi,
            "ast_grep_replace",
            { pattern: "a", rewrite: "b", lang: "typescript", paths: [path.join(base, "wt")], apply: true },
            makeCtx({ hasUI: false }),
        );

        expect(result?.block).toBe(true);
    });

    it("an entry whose editPaths cover the agent dir is ignored and the write is blocked", async () => {
        writeEntry(
            "wt-edits.json",
            validEntry({ editPaths: [agentDir, path.join(base, "wt", ".pi", "extensions")] }),
        );
        const pi = guard();

        const result = await toolCall(pi, "write", { path: target }, makeCtx({ hasUI: false }));

        expect(result?.block).toBe(true);
    });

    it("no delegation dir blocks", async () => {
        process.env.PI_DELEGATIONS_DIR = path.join(base, "missing");
        const pi = guard();

        const result = await toolCall(pi, "write", { path: target }, makeCtx({ hasUI: false }));

        expect(result?.block).toBe(true);
    });

    it("the repo's own .pi still asks", async () => {
        writeEntry("wt-edits.json", validEntry());
        const pi = guard();
        const ui = answeringUi("No");

        // Not under the entry's edit paths: the dialog is the only path to a pass.
        const result = await toolCall(pi, "write", { path: projectProtected() }, makeCtx({ hasUI: true, ui }));
        expect(ui.select).toHaveBeenCalledTimes(1);
        expect(result?.block).toBe(true);
        expect(result?.reason).toContain("declined");

        // And without a UI the same write blocks outright.
        const blocked = await toolCall(pi, "write", { path: projectProtected() }, makeCtx({ hasUI: false, ui }));
        expect(blocked?.block).toBe(true);
        expect(blocked?.reason).toContain("NEEDS_HUMAN");
        expect(selectCalls(ui)).toHaveLength(1);
    });

    it("editPaths never cover a subagent caller unless the entry says subagents true", async () => {
        writeEntry("lead-only.json", validEntry());
        const pi = guard();
        // The shape of a pi-subagents session prompt: the tag marks the caller a subagent.
        const subagentCtx = makeCtx({
            hasUI: false,
            getSystemPrompt: () => 'You are a worker. <active_agent name="x"> subagent mode.',
        });

        // A lead-only entry covers nothing for a subagent caller: the write blocks.
        const blocked = await toolCall(pi, "write", { path: target }, subagentCtx);
        expect(blocked?.block).toBe(true);
        expect(blocked?.reason).toContain("NEEDS_HUMAN");

        // The same caller is covered again once an entry opts in with subagents true.
        writeEntry("sub-ok.json", validEntry({ id: "sub-ok", subagents: true }));
        const allowed = await toolCall(pi, "write", { path: target }, subagentCtx);
        expect(allowed).toBeUndefined();
    });
});

describe("config write guard with a policy file", () => {
    // The agent policy file (PI_AGENT_POLICY) grants editPaths like a delegation
    // entry. The project key is the fixture base (a real folder inside the home,
    // holding both the session cwd and the worktree); its editPaths cover the
    // worktree's protected extensions. The gauntlet passes: the file is 0600
    // under the 0700 fixture base, outside the spied agent-writable roots and
    // outside the session cwd.
    let policyFile: string;
    let previousPolicy: string | undefined;

    beforeEach(() => {
        policyFile = path.join(base, "agent-policy.json");
        previousPolicy = process.env.PI_AGENT_POLICY;
        process.env.PI_AGENT_POLICY = policyFile;
    });

    afterEach(() => {
        if (previousPolicy === undefined) delete process.env.PI_AGENT_POLICY;
        else process.env.PI_AGENT_POLICY = previousPolicy;
    });

    // chmod, not the mode option: creation modes are filtered by the umask, and
    // the policy loader checks the exact bits.
    function writePolicy(raw: unknown): void {
        fs.writeFileSync(policyFile, `${JSON.stringify(raw)}\n`, { mode: 0o600 });
        fs.chmodSync(policyFile, 0o600);
    }

    const policyWith = (project: Record<string, unknown>): Record<string, unknown> => ({
        version: 1,
        projects: {
            [base]: {
                editPaths: [path.join(base, "wt", ".pi", "extensions")],
                ...project,
            },
        },
    });

    it("a policy project's editPaths cover the exact hit with no dialog", async () => {
        writePolicy(policyWith({}));
        const pi = guard();

        // No UI: a policy grant is a pre-approval, so nothing needs asking.
        expect(await toolCall(pi, "write", { path: target }, makeCtx({ hasUI: false }))).toBeUndefined();

        // With a UI the grant still wins over the dialog: select is never called.
        const ui = answeringUi("No");
        expect(
            await toolCall(pi, "edit", { path: target, edits: [{ oldText: "a", newText: "b" }] }, makeCtx({ hasUI: true, ui })),
        ).toBeUndefined();
        expect(ui.select).not.toHaveBeenCalled();
    });

    it("a policy project's editPaths do not cover a subagent caller unless subagents true", async () => {
        writePolicy(policyWith({}));
        const pi = guard();
        // The shape of a pi-subagents session prompt: the tag marks the caller a subagent.
        const subagentCtx = makeCtx({
            hasUI: false,
            getSystemPrompt: () => 'You are a worker. <active_agent name="x"> subagent mode.',
        });

        // A project without subagents true covers nothing for a subagent caller.
        const blocked = await toolCall(pi, "write", { path: target }, subagentCtx);
        expect(blocked?.block).toBe(true);
        expect(blocked?.reason).toContain("NEEDS_HUMAN");

        // The same caller is covered again once the project opts in with subagents true.
        writePolicy(policyWith({ subagents: true }));
        const allowed = await toolCall(pi, "write", { path: target }, subagentCtx);
        expect(allowed).toBeUndefined();
    });

    it("an invalid policy covers nothing", async () => {
        // An editPath outside the project key invalidates the whole file.
        writePolicy({ version: 1, projects: { [base]: { editPaths: ["/somewhere/else"] } } });
        const pi = guard();

        const result = await toolCall(pi, "write", { path: target }, makeCtx({ hasUI: false }));

        expect(result?.block).toBe(true);
        expect(result?.reason).toContain("NEEDS_HUMAN");
    });

    it("the policy load judges the agent dir the guard itself uses", async () => {
        // The delegation judge and the policy parse must agree on which folder is
        // the agent dir, so the guard passes its own resolved agentDir into the
        // policy load instead of letting the loader fall back to its own default.
        const spy = vi.spyOn(agentPolicy, "policyForSession");
        writePolicy(policyWith({}));
        const pi = guard();

        expect(await toolCall(pi, "write", { path: target }, makeCtx({ hasUI: false }))).toBeUndefined();

        const loadArgs = spy.mock.calls.map((call) => call[0]);
        expect(loadArgs.length).toBeGreaterThan(0);
        for (const arg of loadArgs) {
            expect(arg?.agentDir).toBe(agentDir);
        }
    });
});

describe("config write guard with a cmux worker", () => {
    // A cmux worker is a plain pi process marked by CMUX_PI_HOOKS_DISABLED=1;
    // its prompt carries no subagent tag, so isSubagentContext alone says
    // "lead". The worker rule (spec S2/S3) treats it like no UI: covered only
    // by entries with subagents true, and never by a dialog.
    let previousHooksDisabled: string | undefined;

    beforeEach(() => {
        previousHooksDisabled = process.env.CMUX_PI_HOOKS_DISABLED;
        process.env.CMUX_PI_HOOKS_DISABLED = "1";
    });

    afterEach(() => {
        if (previousHooksDisabled === undefined) delete process.env.CMUX_PI_HOOKS_DISABLED;
        else process.env.CMUX_PI_HOOKS_DISABLED = previousHooksDisabled;
    });

    it("a cmux worker is covered only by entries with subagents true", async () => {
        writeEntry("wt-edits.json", validEntry());
        const pi = guard();
        // Lead-style prompt: no subagent tag, so only the worker marker decides.
        const workerCtx = makeCtx({ hasUI: false });

        // An entry without subagents true covers nothing for the worker.
        const blocked = await toolCall(pi, "write", { path: target }, workerCtx);
        expect(blocked?.block).toBe(true);
        expect(blocked?.reason).toContain("NEEDS_HUMAN");

        // The same caller is covered once an entry opts in with subagents true.
        writeEntry("wt-sub.json", validEntry({ id: "wt-sub", subagents: true }));
        const allowed = await toolCall(pi, "write", { path: target }, workerCtx);
        expect(allowed).toBeUndefined();
    });

    it("a cmux worker with a UI gets no dialog and blocks with NEEDS_HUMAN", async () => {
        writeEntry("wt-edits.json", validEntry());
        const pi = guard();
        const ui = answeringUi("Allow once");

        const result = await toolCall(pi, "write", { path: target }, makeCtx({ hasUI: true, ui }));

        expect(result?.block).toBe(true);
        expect(result?.reason).toContain("NEEDS_HUMAN");
        expect(ui.select).not.toHaveBeenCalled();
    });
});

describe("config write guard with a marker session", () => {
    // A session carrying the spawn marker fails the human proof like a cmux worker: its
    // prompt carries no subagent tag, so the marker decides. It is covered only by entries
    // with subagents true, and never by a dialog.
    let previousSpawned: string | undefined;

    beforeEach(() => {
        previousSpawned = process.env.PI_AGENT_SPAWNED;
        process.env.PI_AGENT_SPAWNED = "1";
    });

    afterEach(() => {
        if (previousSpawned === undefined) delete process.env.PI_AGENT_SPAWNED;
        else process.env.PI_AGENT_SPAWNED = previousSpawned;
    });

    it("a marker session is covered only by entries with subagents true", async () => {
        writeEntry("mk-edits.json", validEntry());
        const pi = guard();
        const markerCtx = makeCtx({ hasUI: false });

        // An entry without subagents true covers nothing for the marker session.
        const blocked = await toolCall(pi, "write", { path: target }, markerCtx);
        expect(blocked?.block).toBe(true);
        expect(blocked?.reason).toContain("NEEDS_HUMAN");

        // The same caller is covered once an entry opts in with subagents true.
        writeEntry("mk-sub.json", validEntry({ id: "mk-sub", subagents: true }));
        const allowed = await toolCall(pi, "write", { path: target }, markerCtx);
        expect(allowed).toBeUndefined();
    });

    it("a marker session with a UI gets no dialog and blocks with NEEDS_HUMAN", async () => {
        writeEntry("mk-edits.json", validEntry());
        const pi = guard();
        const ui = answeringUi("Allow once");

        const result = await toolCall(pi, "write", { path: target }, makeCtx({ hasUI: true, ui }));

        expect(result?.block).toBe(true);
        expect(result?.reason).toContain("NEEDS_HUMAN");
        expect(ui.select).not.toHaveBeenCalled();
    });
});
