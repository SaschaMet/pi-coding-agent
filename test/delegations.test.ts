import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { systemTempRoots } from "../.pi/extensions/lib/extension-helpers.ts";
import { isCmuxWorker } from "../.pi/extensions/lib/sandbox-bash.ts";
import * as delegations from "../.pi/extensions/lib/delegations.ts";

// One JSON file per entry in the (spied) delegations dir. Fixtures live under
// os.tmpdir() with mode 0700 dirs and 0600 files; the load context lists only
// ~/.pi-sandbox as an agent-writable root, so a temp fixture is outside every
// ignored root and counts as human-owned (the dir, uid, and mode checks still
// apply to it). The one test that lets the library fill the roots itself spies
// agentWritableRoots() to the same list, so the temp fixture stays valid there.

const PI_SANDBOX = path.join(os.homedir(), ".pi-sandbox");
const DEFAULT_DIR = path.join(os.homedir(), ".config", "pi", "delegations");
const DEFAULT_AUDIT = path.join(os.homedir(), ".config", "pi", "audit", "run-outside-sandbox.jsonl");
const FAR_FUTURE = "2099-01-01T00:00:00.000Z";

let base: string;
let dir: string;
const extras: string[] = [];

beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "delegations-"));
    dir = path.join(base, "cfg");
    fs.mkdirSync(dir, { mode: 0o700 });
});

afterEach(() => {
    vi.restoreAllMocks();
    for (const extra of [base, ...extras]) fs.rmSync(extra, { recursive: true, force: true });
    extras.length = 0;
});

// chmod, not the mode option: creation modes are filtered by the umask, and the
// group-write cases need the exact bits.
function writeEntry(target: string, raw: unknown, mode = 0o600): string {
    fs.writeFileSync(target, `${JSON.stringify(raw)}\n`, { mode });
    fs.chmodSync(target, mode);
    return target;
}

const validRaw = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "w1",
    expires: FAR_FUTURE,
    exactCommands: ["npm run typecheck"],
    ...overrides,
});

const loadContext = (
    overrides: Partial<delegations.DelegationLoadContext> = {},
): delegations.DelegationLoadContext => {
    // recursive: several tests build more than one context (or pre-create the
    // agent dir) against the same base, and a second mkdir would throw EEXIST.
    fs.mkdirSync(path.join(base, "agent"), { mode: 0o700, recursive: true });
    fs.mkdirSync(path.join(base, "repo"), { mode: 0o700, recursive: true });
    return {
        dir,
        agentDir: fs.realpathSync(path.join(base, "agent")),
        realCwd: fs.realpathSync(path.join(base, "repo")),
        agentWritableRoots: [PI_SANDBOX],
        now: 0,
        ...overrides,
    };
};

const parseEntry = (raw: unknown): delegations.DelegationEntry => {
    const parsed = delegations.parseDelegationEntry(raw, "/human/delegations/entry.json");
    if (!("entry" in parsed)) throw new Error(`expected a valid entry, got: ${parsed.error}`);
    return parsed.entry;
};

describe("delegations library", () => {
    it("parses a valid entry with every optional field and defaults subagents to false", () => {
        const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "deleg-fields-"));
        extras.push(workRoot);
        fs.mkdirSync(path.join(workRoot, ".worktrees"), { mode: 0o700 });
        const cwdRoot = fs.realpathSync(workRoot);
        const editRoot = fs.realpathSync(path.join(workRoot, ".worktrees"));

        const full = delegations.parseDelegationEntry(
            {
                id: "retro-workers",
                expires: "2030-01-02T03:04:05.000Z",
                note: "spec workers in handsoff worktrees",
                subagents: true,
                exactCommands: ["npm run pi:sync-global -- --dry-run"],
                commandPrefixes: ["git worktree"],
                cwdRoots: [cwdRoot],
                editPaths: [editRoot],
            },
            "/human/delegations/retro.json",
        );
        if (!("entry" in full)) throw new Error(`expected a parsed entry, got: ${full.error}`);
        expect(full.entry.id).toBe("retro-workers");
        expect(full.entry.expires).toBe(Date.parse("2030-01-02T03:04:05.000Z"));
        expect(full.entry.note).toBe("spec workers in handsoff worktrees");
        expect(full.entry.exactCommands).toEqual(["npm run pi:sync-global -- --dry-run"]);
        expect(full.entry.commandPrefixes).toEqual(["git worktree"]);
        expect(full.entry.cwdRoots).toEqual([cwdRoot]);
        expect(full.entry.editPaths).toEqual([editRoot]);
        expect(full.entry.subagents).toBe(true);
        expect(full.entry.sourceFile).toBe("/human/delegations/retro.json");

        const minimal = delegations.parseDelegationEntry(
            { id: "m1", expires: "2030-01-01T00:00:00Z", commandPrefixes: ["git status"] },
            "/human/delegations/m1.json",
        );
        if (!("entry" in minimal)) throw new Error(`expected a parsed entry, got: ${minimal.error}`);
        expect(minimal.entry.subagents).toBe(false);
        expect(minimal.entry.note).toBeUndefined();
        expect(minimal.entry.exactCommands).toEqual([]);
        expect(minimal.entry.cwdRoots).toEqual([]);
        expect(minimal.entry.editPaths).toEqual([]);
        expect(minimal.entry.sourceFile).toBe("/human/delegations/m1.json");
    });

    it("matches an exact command and a prefix only at a token boundary", () => {
        const entry = parseEntry(validRaw({ commandPrefixes: ["git"], exactCommands: ["npm run typecheck"] }));
        const request = (command: string, now = 0) => ({ command, realCwd: "/repo", subagent: false, now });

        expect(delegations.matchDelegationForCommand([entry], request("npm run typecheck"))).toBe(entry);
        expect(delegations.matchDelegationForCommand([entry], request("  npm run typecheck  "))).toBe(entry);
        expect(delegations.matchDelegationForCommand([entry], request("git status"))).toBe(entry);
        expect(delegations.matchDelegationForCommand([entry], request("git"))).toBe(entry);
        expect(delegations.matchDelegationForCommand([entry], request("  git status  "))).toBe(entry);
        // "git" must not swallow the next word's letters.
        expect(delegations.matchDelegationForCommand([entry], request("github x"))).toBeUndefined();
        expect(delegations.matchDelegationForCommand([entry], request("ls"))).toBeUndefined();
        // An entry at or past its expiry no longer matches, whatever the file said at load time.
        expect(delegations.matchDelegationForCommand([entry], request("git status", entry.expires))).toBeUndefined();
    });

    it("a delegated prefix never matches a command that chains or expands shell syntax", () => {
        const entry = parseEntry(validRaw({ commandPrefixes: ["git worktree"], exactCommands: [] }));
        const request = (command: string) => ({ command, realCwd: "/repo", subagent: false, now: 0 });

        // The command runs as `bash -c <text>`, so anything after the prefix that a
        // shell would read as control or expansion syntax turns the entry into a
        // license for arbitrary code; none of these may match.
        const chained = [
            "git worktree list; echo leaked",
            "git worktree list && echo leaked",
            "git worktree list || echo leaked",
            "git worktree list | sh",
            "git worktree list & echo leaked",
            "git worktree list\necho leaked",
            "git worktree list\recho leaked",
            "git worktree $(id)",
            "git worktree ${IFS}",
            "git worktree list > /tmp/leaked",
            "git worktree list < ~/.ssh/id_rsa",
            "git worktree `id`",
            "git worktree (cd /)",
            "git worktree list)",
            "git worktree list\\",
        ];
        for (const command of chained) {
            expect(delegations.matchDelegationForCommand([entry], request(command)), command).toBeUndefined();
        }

        // The prefix family itself still matches, and an exact command stays the
        // human's own full-string choice, chaining included.
        expect(delegations.matchDelegationForCommand([entry], request("git worktree"))).toBe(entry);
        expect(delegations.matchDelegationForCommand([entry], request("git worktree list"))).toBe(entry);
        expect(delegations.matchDelegationForCommand([entry], request("git worktree list --porcelain"))).toBe(entry);
        const chainedExact = parseEntry(validRaw({ id: "chained-exact", exactCommands: ["printf a; printf b"] }));
        expect(delegations.matchDelegationForCommand([chainedExact], request("printf a; printf b"))).toBe(chainedExact);
    });

    it("matches cwdRoots by containment and treats an empty list as any cwd", () => {
        const rootA = fs.mkdtempSync(path.join(os.tmpdir(), "deleg-cwd-"));
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "deleg-else-"));
        extras.push(rootA, elsewhere);
        const constrained = parseEntry(validRaw({ id: "a", exactCommands: ["git status"], cwdRoots: [fs.realpathSync(rootA)] }));
        const anyCwd = parseEntry(validRaw({ id: "b", exactCommands: ["git status"] }));
        const request = (realCwd: string) => ({ command: "git status", realCwd, subagent: false, now: 0 });

        expect(delegations.matchDelegationForCommand([constrained, anyCwd], request(fs.realpathSync(rootA)))).toBe(constrained);
        expect(delegations.matchDelegationForCommand([constrained, anyCwd], request(path.join(fs.realpathSync(rootA), "sub")))).toBe(constrained);
        expect(delegations.matchDelegationForCommand([constrained, anyCwd], request(fs.realpathSync(elsewhere)))).toBe(anyCwd);
        expect(delegations.matchDelegationForCommand([constrained], request(fs.realpathSync(elsewhere)))).toBeUndefined();
    });

    it("applies an entry to a subagent caller only with subagents true", () => {
        const plain = parseEntry(validRaw({ id: "p", exactCommands: ["npm test"] }));
        const delegated = parseEntry(validRaw({ id: "d", exactCommands: ["npm test"], subagents: true }));
        const request = (subagent: boolean) => ({ command: "npm test", realCwd: "/repo", subagent, now: 0 });

        expect(delegations.matchDelegationForCommand([plain], request(true))).toBeUndefined();
        expect(delegations.matchDelegationForCommand([delegated], request(true))).toBe(delegated);
        expect(delegations.matchDelegationForCommand([plain], request(false))).toBe(plain);
    });

    it.each([
        ["an unknown top-level key", { id: "u", expires: FAR_FUTURE, exactCommands: ["x"], extra: true }],
        ["a missing id", { expires: FAR_FUTURE, exactCommands: ["x"] }],
        ["a missing expires", { id: "m", exactCommands: ["x"] }],
        ["a non-ISO expires", { id: "n", expires: "2030-01-01", exactCommands: ["x"] }],
        ["a wrong field type", { id: 5, expires: FAR_FUTURE, exactCommands: ["x"] }],
        ["an empty string entry", { id: "e", expires: FAR_FUTURE, exactCommands: [""] }],
        ["a relative path", { id: "r", expires: FAR_FUTURE, cwdRoots: ["some/relative/path"] }],
        ["all four lists empty", { id: "a", expires: FAR_FUTURE, exactCommands: [], commandPrefixes: [], cwdRoots: [], editPaths: [] }],
    ] as [string, Record<string, unknown>][])("ignores an invalid file and names the cause", (_label, raw) => {
        writeEntry(path.join(dir, "invalid.json"), raw);
        const result = delegations.loadDelegations(loadContext());

        expect(result.entries).toHaveLength(0);
        expect(result.problems).toHaveLength(1);
        expect(result.problems[0]).toContain("invalid.json");
        // The problem line is "<file>: <cause>" with a non-empty cause.
        expect(result.problems[0]).toMatch(/: \S/);
    });

    it("ignores an expired entry", () => {
        writeEntry(path.join(dir, "expired.json"), validRaw({ expires: "2000-01-01T00:00:00.000Z" }));

        const past = delegations.loadDelegations(loadContext({ now: Date.parse("2001-01-01T00:00:00.000Z") }));
        expect(past.entries).toHaveLength(0);
        expect(past.problems).toHaveLength(1);
        expect(past.problems[0]).toContain("expired.json");
        expect(past.problems[0]).toContain("expired");

        // The expiry is inclusive: an entry valid only up to now is already gone.
        const boundary = delegations.loadDelegations(loadContext({ now: Date.parse("2000-01-01T00:00:00.000Z") }));
        expect(boundary.entries).toHaveLength(0);
        expect(boundary.problems).toHaveLength(1);
    });

    it("ignores both files of a duplicate id", () => {
        writeEntry(path.join(dir, "one.json"), validRaw({ id: "dup", exactCommands: ["a"] }));
        writeEntry(path.join(dir, "two.json"), validRaw({ id: "dup", exactCommands: ["b"] }));

        const result = delegations.loadDelegations(loadContext());
        expect(result.entries).toHaveLength(0);
        expect(result.problems).toHaveLength(2);
        expect(result.problems.join("\n")).toContain("one.json");
        expect(result.problems.join("\n")).toContain("two.json");
        expect(result.problems.every((problem) => problem.includes("duplicate"))).toBe(true);
    });

    it("ignores a file whose editPaths reach the agent dir", () => {
        fs.mkdirSync(path.join(base, "agent"), { mode: 0o700 });
        const agentDir = fs.realpathSync(path.join(base, "agent"));
        // One edit path covers the agent dir, one sits inside it: both reach it.
        writeEntry(path.join(dir, "covers.json"), validRaw({ id: "c1", editPaths: [agentDir] }));
        writeEntry(path.join(dir, "inside.json"), validRaw({ id: "c2", editPaths: [path.join(agentDir, "extensions")] }));

        const result = delegations.loadDelegations(loadContext({ agentDir }));
        expect(result.entries).toHaveLength(0);
        expect(result.problems).toHaveLength(2);
        expect(result.problems.join("\n")).toContain("covers.json");
        expect(result.problems.join("\n")).toContain("inside.json");
        expect(result.problems.every((problem) => problem.includes("agent dir"))).toBe(true);
    });

    it("ignores a file that is not a regular file or is a symlink", () => {
        fs.mkdirSync(path.join(dir, "folder.json"), { mode: 0o700 });
        const asFolder = delegations.loadDelegations(loadContext());
        expect(asFolder.entries).toHaveLength(0);
        expect(asFolder.problems).toHaveLength(1);
        expect(asFolder.problems[0]).toContain("folder.json");

        // Fresh view for the symlink case: only link.json is left to judge.
        fs.rmSync(path.join(dir, "folder.json"), { recursive: true });
        const target = writeEntry(path.join(base, "target.json"), validRaw());
        fs.symlinkSync(target, path.join(dir, "link.json"));
        const asSymlink = delegations.loadDelegations(loadContext());
        expect(asSymlink.entries).toHaveLength(0);
        expect(asSymlink.problems).toHaveLength(1);
        expect(asSymlink.problems[0]).toContain("link.json");
        expect(asSymlink.problems[0]).toContain("symlink");
    });

    it("ignores a file owned by another uid", () => {
        writeEntry(path.join(dir, "foreign.json"), validRaw());
        const realUid = process.getuid?.() ?? 0;
        const getuid = vi.spyOn(process, "getuid").mockReturnValue(realUid + 1);
        const result = delegations.loadDelegations(loadContext());
        getuid.mockRestore();

        expect(result.entries).toHaveLength(0);
        expect(result.problems).toHaveLength(1);
        expect(result.problems[0]).toContain("foreign.json");
        expect(result.problems[0]).toContain("uid");
    });

    it("ignores a file with group or other write bits", () => {
        writeEntry(path.join(dir, "loose.json"), validRaw(), 0o666);

        const result = delegations.loadDelegations(loadContext());
        expect(result.entries).toHaveLength(0);
        expect(result.problems).toHaveLength(1);
        expect(result.problems[0]).toContain("loose.json");
        expect(result.problems[0]).toContain("chmod 600");
    });

    it("ignores a file under a symlinked or group-writable directory", () => {
        const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "deleg-dirsym-"));
        extras.push(realDir);
        writeEntry(path.join(realDir, "a.json"), validRaw());
        fs.symlinkSync(realDir, path.join(base, "link-dir"));
        const viaSymlink = delegations.loadDelegations(loadContext({ dir: path.join(base, "link-dir") }));
        expect(viaSymlink.entries).toHaveLength(0);
        expect(viaSymlink.problems).toHaveLength(1);
        expect(viaSymlink.problems[0]).toContain("a.json");
        expect(viaSymlink.problems[0]).toContain("symlink");

        const looseDir = path.join(base, "loose-dir");
        fs.mkdirSync(looseDir, { mode: 0o700 });
        fs.chmodSync(looseDir, 0o777);
        writeEntry(path.join(looseDir, "b.json"), validRaw());
        const viaLoose = delegations.loadDelegations(loadContext({ dir: looseDir }));
        expect(viaLoose.entries).toHaveLength(0);
        expect(viaLoose.problems).toHaveLength(1);
        expect(viaLoose.problems[0]).toContain("b.json");
        expect(viaLoose.problems[0]).toContain("chmod go-w");
    });

    it("ignores a file under a temp root, ~/.pi-sandbox or the session cwd", () => {
        for (const root of systemTempRoots()) {
            const rootDir = fs.mkdtempSync(path.join(root, "deleg-root-"));
            extras.push(rootDir);
            writeEntry(path.join(rootDir, "in-root.json"), validRaw());

            const result = delegations.loadDelegations(loadContext({ dir: rootDir, agentWritableRoots: [root] }));
            expect(result.entries, root).toHaveLength(0);
            expect(result.problems).toHaveLength(1);
            expect(result.problems[0]).toContain("in-root.json");
        }

        // ~/.pi-sandbox: the one non-temp root a session can write.
        const sandboxDir = fs.mkdtempSync(path.join(PI_SANDBOX, "delegations-"));
        extras.push(sandboxDir);
        writeEntry(path.join(sandboxDir, "in-sandbox.json"), validRaw());
        const viaSandbox = delegations.loadDelegations(loadContext({ dir: sandboxDir, agentWritableRoots: [fs.realpathSync(PI_SANDBOX)] }));
        expect(viaSandbox.entries).toHaveLength(0);
        expect(viaSandbox.problems).toHaveLength(1);
        expect(viaSandbox.problems[0]).toContain("in-sandbox.json");

        // The session cwd: agent-writable even when no root lists it.
        const cwdCase = fs.mkdtempSync(path.join(os.tmpdir(), "deleg-cwdcase-"));
        extras.push(cwdCase);
        writeEntry(path.join(cwdCase, "in-cwd.json"), validRaw());
        const viaCwd = delegations.loadDelegations(loadContext({ dir: cwdCase, realCwd: fs.realpathSync(cwdCase) }));
        expect(viaCwd.entries).toHaveLength(0);
        expect(viaCwd.problems).toHaveLength(1);
        expect(viaCwd.problems[0]).toContain("in-cwd.json");
    });

    it("covers exact hits under editPaths and never the agent dir", () => {
        // The reduced ctx lets the library fill agentWritableRoots itself; the spy
        // keeps the temp roots out of that list so the tmpdir fixture stays
        // human-owned for this load.
        vi.spyOn(delegations, "agentWritableRoots").mockReturnValue([PI_SANDBOX]);
        fs.mkdirSync(path.join(base, "agent"), { mode: 0o700 });
        fs.mkdirSync(path.join(base, "worktree"), { mode: 0o700 });
        fs.mkdirSync(path.join(base, "repo"), { mode: 0o700 });
        const agentDir = fs.realpathSync(path.join(base, "agent"));
        const worktree = fs.realpathSync(path.join(base, "worktree"));
        const realCwd = fs.realpathSync(path.join(base, "repo"));
        writeEntry(path.join(dir, "valid.json"), validRaw({ id: "cover", editPaths: [worktree] }));
        // An entry claiming the agent dir never loads: it is ignored whole.
        writeEntry(path.join(dir, "agent-reach.json"), validRaw({ id: "reach", editPaths: [agentDir] }));
        const ctx = { dir, agentDir, realCwd };

        const extensionHit = { path: path.join(worktree, ".pi", "extensions", "a.ts"), exact: true };
        expect(delegations.coveredByDelegationEditPaths([extensionHit], ctx)).toBe(true);
        expect(
            delegations.coveredByDelegationEditPaths(
                [extensionHit, { path: path.join(worktree, ".pi", "settings.json"), exact: true }],
                ctx,
            ),
        ).toBe(true);
        // A scope hit is never covered, only exact file hits.
        expect(delegations.coveredByDelegationEditPaths([{ ...extensionHit, exact: false }], ctx)).toBe(false);
        // A hit outside every edit path is not covered.
        expect(delegations.coveredByDelegationEditPaths([{ path: path.join(base, "elsewhere", "x.ts"), exact: true }], ctx)).toBe(false);
        // The agent dir is unreachable by delegation, so any hit there fails.
        expect(delegations.coveredByDelegationEditPaths([{ path: path.join(agentDir, "settings.json"), exact: true }], ctx)).toBe(false);
        // A missing delegation dir is no delegation at all (fail closed).
        expect(
            delegations.coveredByDelegationEditPaths([extensionHit], { dir: path.join(base, "missing"), agentDir, realCwd }),
        ).toBe(false);
    });

    it("extraEntries obey the same editPath rules as loaded entries", () => {
        fs.mkdirSync(path.join(base, "agent"), { mode: 0o700 });
        fs.mkdirSync(path.join(base, "worktree"), { mode: 0o700 });
        fs.mkdirSync(path.join(base, "repo"), { mode: 0o700 });
        const agentDir = fs.realpathSync(path.join(base, "agent"));
        const worktree = fs.realpathSync(path.join(base, "worktree"));
        const realCwd = fs.realpathSync(path.join(base, "repo"));
        // A missing delegation dir: coverage can only come from the extra entries.
        const dir = path.join(base, "missing");
        const extraEntry = (overrides: Record<string, unknown> = {}): delegations.DelegationEntry =>
            parseEntry(validRaw({ id: "extra", editPaths: [worktree], ...overrides }));
        const extensionHit = { path: path.join(worktree, ".pi", "extensions", "a.ts"), exact: true };
        // The ctx is built as a variable, not a fresh literal at the call site.
        const ctxFor = (
            extraEntries: () => readonly delegations.DelegationEntry[],
            subagent = false,
        ) => ({ dir, agentDir, realCwd, subagent, extraEntries });

        // An exact hit under an extra entry's edit path is covered, like a loaded one.
        expect(delegations.coveredByDelegationEditPaths([extensionHit], ctxFor(() => [extraEntry()]))).toBe(true);
        // A hit outside every extra edit path is not covered.
        expect(
            delegations.coveredByDelegationEditPaths(
                [extensionHit],
                ctxFor(() => [extraEntry({ editPaths: [path.join(worktree, "other")] })]),
            ),
        ).toBe(false);
        // A scope hit is never covered, whatever the entries say.
        expect(
            delegations.coveredByDelegationEditPaths([{ ...extensionHit, exact: false }], ctxFor(() => [extraEntry()])),
        ).toBe(false);
        // The agent dir is never coverable, even by an extra entry that claims it.
        expect(
            delegations.coveredByDelegationEditPaths(
                [{ path: path.join(agentDir, "settings.json"), exact: true }],
                ctxFor(() => [extraEntry({ editPaths: [agentDir] })]),
            ),
        ).toBe(false);
        // A subagent caller is covered only when the entry says subagents true.
        expect(delegations.coveredByDelegationEditPaths([extensionHit], ctxFor(() => [extraEntry()], true))).toBe(false);
        expect(
            delegations.coveredByDelegationEditPaths([extensionHit], ctxFor(() => [extraEntry({ subagents: true })], true)),
        ).toBe(true);
    });

    it("the extraEntries provider is not called when the hits can never be covered", () => {
        fs.mkdirSync(path.join(base, "agent"), { mode: 0o700 });
        fs.mkdirSync(path.join(base, "worktree"), { mode: 0o700 });
        fs.mkdirSync(path.join(base, "repo"), { mode: 0o700 });
        const agentDir = fs.realpathSync(path.join(base, "agent"));
        const worktree = fs.realpathSync(path.join(base, "worktree"));
        const realCwd = fs.realpathSync(path.join(base, "repo"));
        const provider = vi.fn((): readonly delegations.DelegationEntry[] => []);
        const ctx = { dir: path.join(base, "missing"), agentDir, realCwd, extraEntries: provider };

        // No hits: nothing to cover, the provider never runs.
        expect(delegations.coveredByDelegationEditPaths([], ctx)).toBe(false);
        expect(provider).not.toHaveBeenCalled();
        // A scope hit can never be covered by any entry.
        expect(
            delegations.coveredByDelegationEditPaths(
                [{ path: path.join(worktree, ".pi", "extensions", "a.ts"), exact: false }],
                ctx,
            ),
        ).toBe(false);
        expect(provider).not.toHaveBeenCalled();
        // A hit inside the agent dir is never coverable.
        expect(delegations.coveredByDelegationEditPaths([{ path: path.join(agentDir, "settings.json"), exact: true }], ctx)).toBe(false);
        expect(provider).not.toHaveBeenCalled();
    });

    it("exports isPlainObject and errorMessage for the policy loader", () => {
        // Read through a record so the case compiles before the exports exist:
        // the red is the runtime miss, not a type error.
        const mod = delegations as unknown as Record<string, unknown>;
        expect(typeof mod.isPlainObject).toBe("function");
        const isPlainObject = mod.isPlainObject as (value: unknown) => boolean;
        expect(isPlainObject({})).toBe(true);
        expect(isPlainObject([])).toBe(false);
        expect(isPlainObject(null)).toBe(false);
        expect(typeof mod.errorMessage).toBe("function");
        const errorMessage = mod.errorMessage as (error: unknown) => string;
        expect(errorMessage(new Error("boom"))).toBe("boom");
        expect(errorMessage("plain")).toBe("plain");
    });

    it("isCmuxWorker reads the marker", () => {
        // The worker routes (config-write-guard, the command route) share this
        // one test of the boot marker: only CMUX_PI_HOOKS_DISABLED=1 is a worker.
        expect(isCmuxWorker({ CMUX_PI_HOOKS_DISABLED: "1" })).toBe(true);
        expect(isCmuxWorker({ CMUX_PI_HOOKS_DISABLED: "0" })).toBe(false);
        expect(isCmuxWorker({ WB_WORKER: "1" })).toBe(false);
        expect(isCmuxWorker({})).toBe(false);
        // The default reads the process env, per call.
        const saved = process.env.CMUX_PI_HOOKS_DISABLED;
        try {
            process.env.CMUX_PI_HOOKS_DISABLED = "1";
            expect(isCmuxWorker()).toBe(true);
        } finally {
            if (saved === undefined) delete process.env.CMUX_PI_HOOKS_DISABLED;
            else process.env.CMUX_PI_HOOKS_DISABLED = saved;
        }
    });

    it("delegationsDir and auditFile read their env override on every call", () => {
        const savedDir = process.env.PI_DELEGATIONS_DIR;
        const savedAudit = process.env.PI_RUN_OUTSIDE_AUDIT;
        try {
            process.env.PI_DELEGATIONS_DIR = "/custom/delegations";
            expect(delegations.delegationsDir()).toBe("/custom/delegations");
            // Read per call: a new value shows up without any reload.
            process.env.PI_DELEGATIONS_DIR = "/other/delegations";
            expect(delegations.delegationsDir()).toBe("/other/delegations");
            process.env.PI_DELEGATIONS_DIR = "   ";
            expect(delegations.delegationsDir()).toBe(DEFAULT_DIR);
            delete process.env.PI_DELEGATIONS_DIR;
            expect(delegations.delegationsDir()).toBe(DEFAULT_DIR);

            process.env.PI_RUN_OUTSIDE_AUDIT = "/custom/audit.jsonl";
            expect(delegations.auditFile()).toBe("/custom/audit.jsonl");
            process.env.PI_RUN_OUTSIDE_AUDIT = "/other/audit.jsonl";
            expect(delegations.auditFile()).toBe("/other/audit.jsonl");
            process.env.PI_RUN_OUTSIDE_AUDIT = "";
            expect(delegations.auditFile()).toBe(DEFAULT_AUDIT);
            delete process.env.PI_RUN_OUTSIDE_AUDIT;
            expect(delegations.auditFile()).toBe(DEFAULT_AUDIT);
        } finally {
            if (savedDir === undefined) delete process.env.PI_DELEGATIONS_DIR;
            else process.env.PI_DELEGATIONS_DIR = savedDir;
            if (savedAudit === undefined) delete process.env.PI_RUN_OUTSIDE_AUDIT;
            else process.env.PI_RUN_OUTSIDE_AUDIT = savedAudit;
        }
    });
});

describe("readHumanOwnedFile", () => {
    // The per-file gauntlet leaves loadOne and becomes a reusable export, so the
    // human-owned config loaders can apply the same checks with the same problem texts. The
    // caller supplies what loadOne's caller supplies today: the folder's lstat,
    // the agent-writable roots, and the session cwd. The fixture under
    // os.tmpdir() counts as human-owned because the roots list passed in
    // excludes it; the tests that want a location rule to fire pass a root or a
    // cwd that contains the file. The reason carries no "<file>: " prefix:
    // loadOne adds that itself.

    beforeEach(() => {
        // The session cwd fixture: a folder that contains none of the files below.
        fs.mkdirSync(path.join(base, "repo"), { mode: 0o700, recursive: true });
    });

    const writeText = (target: string, mode = 0o600): string => {
        // chmod after the write: creation modes are filtered by the umask, and the
        // group/other-write cases need the exact bits.
        fs.writeFileSync(target, "human text\n", { mode });
        fs.chmodSync(target, mode);
        return target;
    };

    const read = (file: string, options: { dir?: string; roots?: readonly string[]; realCwd?: string } = {}) =>
        delegations.readHumanOwnedFile(file, {
            dirStat: fs.lstatSync(options.dir ?? dir),
            roots: options.roots ?? [PI_SANDBOX],
            realCwd: options.realCwd ?? fs.realpathSync(path.join(base, "repo")),
        });

    const off = (result: { ok: boolean; reason?: string }): string => {
        if (result.ok) throw new Error("expected a refusal");
        if (typeof result.reason !== "string") throw new Error("expected a reason");
        return result.reason;
    };

    it("passes a regular human-owned file and returns its stat, not its text", () => {
        const file = writeText(path.join(dir, "ok.json"));
        const result = read(file);
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error("expected ok");
        expect(result.stat.isFile()).toBe(true);
        expect(result.stat.size).toBe("human text\n".length);
    });

    it("refuses a symlinked file with a reason naming it and no file prefix", () => {
        const target = writeText(path.join(base, "target.json"));
        fs.symlinkSync(target, path.join(dir, "link.json"));
        const reason = off(read(path.join(dir, "link.json")));
        expect(reason).toContain("symlink");
        // loadOne adds the "<file>: " prefix itself, so the export's reason must
        // not carry it.
        expect(reason.startsWith(path.join(dir, "link.json"))).toBe(false);
    });

    it("refuses a group-writable file", () => {
        const file = writeText(path.join(dir, "group.json"), 0o660);
        expect(off(read(file))).toContain("chmod 600");
    });

    it("refuses an other-writable file", () => {
        const file = writeText(path.join(dir, "other.json"), 0o602);
        expect(off(read(file))).toContain("chmod 600");
    });

    it("refuses a file owned by another uid", () => {
        const file = writeText(path.join(dir, "foreign.json"));
        // The ownership check reads the caller's uid, so a raised uid fakes a
        // foreign owner without needing root to create one.
        const realUid = process.getuid?.() ?? 0;
        const getuid = vi.spyOn(process, "getuid").mockReturnValue(realUid + 1);
        const reason = off(read(file));
        getuid.mockRestore();
        expect(reason).toContain("uid");
    });

    it("refuses a file under an agent-writable root from the passed list", () => {
        const file = writeText(path.join(dir, "in-root.json"));
        // The root is passed in, exactly as loadOne gets it from its caller: no
        // dependence on which roots the machine really has.
        expect(off(read(file, { roots: [fs.realpathSync(dir)] }))).toContain("agent-writable root");
    });

    it("refuses a file under the session cwd", () => {
        const file = writeText(path.join(dir, "in-cwd.json"));
        expect(off(read(file, { realCwd: fs.realpathSync(dir) }))).toContain("session cwd");
    });

    it("refuses a group-writable folder", () => {
        const looseDir = path.join(base, "loose-dir");
        fs.mkdirSync(looseDir, { mode: 0o700 });
        fs.chmodSync(looseDir, 0o777);
        const file = writeText(path.join(looseDir, "a.json"));
        expect(off(read(file, { dir: looseDir }))).toContain("chmod go-w");
    });

    it("refuses a symlinked folder", () => {
        const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "deleg-rhof-"));
        extras.push(realDir);
        writeText(path.join(realDir, "a.json"));
        fs.symlinkSync(realDir, path.join(base, "link-dir"));
        const file = path.join(base, "link-dir", "a.json");
        expect(off(read(file, { dir: path.join(base, "link-dir") }))).toContain("symlink");
    });
});
