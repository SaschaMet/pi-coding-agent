import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import graphifyFirstGuard, { GRAPHIFY_USED_TYPE } from "../.pi/extensions/graphify-first-guard.ts";
import {
    graphExists,
    hasBypassMarker,
    isGraphifyUse,
    isRepoToolSearch,
    isTextSearchCommand,
} from "../.pi/extensions/lib/graphify-first.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

/** Byte-exact contract: the block reason is static text and redirects to `graphify query`. */
const BLOCK_REASON =
    '[GRAPHIFY-FIRST] graphify-out/graph.json exists. SYSTEM.md step 1: run `graphify query "<question>"` as the first research action of the session, then re-run this search if you still need it. Defaults (BFS depth 2, ~2000-token budget) can return noisy start nodes: for a how-does-X-work question prefer `graphify explain "<symbol>"` or a query that names the symbol. To search without the graph, append `# no-graphify` to the command (bash) and declare the skip in your reply.';

let tmpDir: string;

const originalTmpdir = process.env.TMPDIR;

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-graphify-first-"));
    // `$TMPDIR` operands must expand deterministically on every platform.
    process.env.TMPDIR = os.tmpdir();
});

afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (originalTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmpdir;
});

/** The fixture the guard exists for: a built graphify graph in the working directory. */
function withGraph(): string {
    fs.mkdirSync(path.join(tmpDir, "graphify-out"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "graphify-out", "graph.json"), "{}");
    return tmpDir;
}

function setup() {
    const pi = createFakePi();
    graphifyFirstGuard(asExtensionAPI(pi));
    const ctx = { cwd: tmpDir, hasUI: false };

    async function fire(event: string, payload: unknown) {
        for (const handler of pi.handlers.get(event) ?? []) {
            const result = await handler(payload, ctx);
            if (result) return result;
        }
        return undefined;
    }

    function bash(command: unknown) {
        return fire("tool_call", { toolCallId: "c", toolName: "bash", input: { command } });
    }

    function tool(toolName: string, input: Record<string, unknown> = {}) {
        return fire("tool_call", { toolCallId: "c", toolName, input });
    }

    return { pi, fire, bash, tool };
}

describe("graphify-first-guard: wiring (cases a-k)", () => {
    it("(a) blocks the session's first grep while the graph exists and is unused", async () => {
        withGraph();
        const { bash } = setup();
        const verdict = await bash("grep -rn x src/");
        expect(verdict?.block).toBe(true);
        expect(verdict?.reason).toBe(BLOCK_REASON);
    });

    it("names the explain route and the traversal default in its block reason", async () => {
        withGraph();
        const { bash } = setup();
        const verdict = await bash("grep -rn x src/");
        expect(verdict?.reason).toContain('graphify explain "<symbol>"');
        expect(verdict?.reason).toContain("~2000-token budget");
    });

    it("(b) lifts the guard after one real graphify query", async () => {
        withGraph();
        const { bash } = setup();
        expect(await bash('graphify query "how do the guards block calls?"')).toBeUndefined();
        expect(await bash("grep -rn x src/")).toBeUndefined();
    });

    it("(c) allows the first grep when no graph exists", async () => {
        const { bash } = setup();
        expect(await bash("grep -rn x src/")).toBeUndefined();
    });

    it("(d) allows a grep that declares the skip with # no-graphify", async () => {
        withGraph();
        const { bash } = setup();
        expect(await bash("grep -rn x src/ # no-graphify")).toBeUndefined();
    });

    it("(e) allows non-search bash commands", async () => {
        withGraph();
        const { bash } = setup();
        for (const command of ["ls", "npm test", "cat file.md"]) {
            expect(await bash(command)).toBeUndefined();
        }
    });

    it("(f) blocks the native grep and find tools until graphify runs, then allows both", async () => {
        withGraph();
        const { bash, tool } = setup();
        expect(await tool("grep", { pattern: "x", path: "src/" })).toEqual({ block: true, reason: BLOCK_REASON });
        expect(await tool("find", { pattern: "*.ts" })).toEqual({ block: true, reason: BLOCK_REASON });
        expect(await bash('graphify query "entry points"')).toBeUndefined();
        expect(await tool("grep", { pattern: "x", path: "src/" })).toBeUndefined();
        expect(await tool("find", { pattern: "*.ts" })).toBeUndefined();
    });

    it("(g) never blocks the read tool, whatever the guard state", async () => {
        withGraph();
        const { bash, tool } = setup();
        expect(await tool("read", { path: "src/main.ts" })).toBeUndefined();
        await bash('graphify query "x"');
        expect(await tool("read", { path: "src/main.ts" })).toBeUndefined();
    });

    it("(h) lets version and help probes run without lifting the guard; an update lifts it", async () => {
        withGraph();
        const { bash } = setup();
        expect(await bash("which graphify")).toBeUndefined();
        expect((await bash("grep -rn x src/"))?.block).toBe(true);
        expect(await bash("graphify --version")).toBeUndefined();
        expect((await bash("grep -rn x src/"))?.block).toBe(true);
        expect(await bash("graphify . --update")).toBeUndefined();
        expect(await bash("grep -rn x src/")).toBeUndefined();
    });

    it("(i) fails closed on a bash command that is missing or not a string", async () => {
        withGraph();
        const { bash, fire } = setup();
        for (const input of [{}, { command: 42 }, { cmd: null }]) {
            const verdict = await fire("tool_call", { toolCallId: "c", toolName: "bash", input });
            expect(verdict?.block).toBe(true);
        }
        await bash('graphify query "x"');
        expect(await fire("tool_call", { toolCallId: "c", toolName: "bash", input: {} })).toBeUndefined();
    });

    it("(j) re-arms the guard when a new session starts", async () => {
        withGraph();
        const { bash, fire } = setup();
        await bash('graphify query "x"');
        expect(await bash("grep -rn x src/")).toBeUndefined();
        await fire("session_start", { type: "session_start" });
        expect((await bash("grep -rn x src/"))?.block).toBe(true);
    });

    it("lets the lead session's real commands run while the graph exists, still blocking real searches", async () => {
        withGraph();
        const { bash } = setup();
        const plumbing = [
            "cat ~/.pi/agent/x.json; cmux close-surface --surface s:1 2>&1 | grep -v Sentry | head -2",
            'for i in $(seq 1 90); do grep -qE \'DONE|FAILED\' "$TMPDIR/pi-reports/x.md" 2>/dev/null && break; sleep 2; done; tail -c 1500 "$TMPDIR/pi-reports/x.md"',
            "cd /repo/.worktrees/pr4; git log --oneline a..HEAD; git status --short | grep -v '^?? .pi/npm$' | head",
        ];
        for (const command of plumbing) {
            expect(await bash(command)).toBeUndefined();
        }
        expect((await bash("grep -rn x src/"))?.block).toBe(true);
    });

    it("(k) blocks git grep and rg like a plain grep", async () => {
        withGraph();
        const { bash } = setup();
        expect((await bash("git grep foo"))?.block).toBe(true);
        expect((await bash("rg foo"))?.block).toBe(true);
    });

    it("reads the command from the legacy cmd key", async () => {
        withGraph();
        const { fire } = setup();
        const verdict = await fire("tool_call", {
            toolCallId: "c",
            toolName: "bash",
            input: { cmd: "grep -rn x src/" },
        });
        expect(verdict?.block).toBe(true);
    });

    it("(AC13) registers once per pi object and keeps the state in the first closure", async () => {
        withGraph();
        const pi = createFakePi();
        graphifyFirstGuard(asExtensionAPI(pi));
        graphifyFirstGuard(asExtensionAPI(pi));
        expect(pi.handlers.get("tool_call")).toHaveLength(1);
        expect(pi.handlers.get("session_start")).toHaveLength(1);

        const ctx = { cwd: tmpDir, hasUI: false };
        async function fire(event: string, payload: unknown) {
            for (const handler of pi.handlers.get(event) ?? []) {
                const result = await handler(payload, ctx);
                if (result) return result;
            }
            return undefined;
        }
        const bash = (command: string) =>
            fire("tool_call", { toolCallId: "c", toolName: "bash", input: { command } });

        expect((await bash("grep -rn x src/"))?.block).toBe(true);
        await bash('graphify query "x"');
        expect(await bash("grep -rn x src/")).toBeUndefined();
        await fire("session_start", { type: "session_start" });
        expect((await bash("grep -rn x src/"))?.block).toBe(true);
    });
});

describe("lib/graphify-first: unit (AC12)", () => {
    const searchCases: Array<[string, boolean]> = [
        ["grep -rn x src/", true],
        ["git grep foo", true],
        ["rg foo", true],
        ["ag pattern", true],
        ["ack pattern", true],
        ["find . -name '*.ts'", true],
        ["git log | grep fix", false],
        ["ls", false],
        ["npm test", false],
        ["cat file.md", false],
        ["echo grip ackward", false],
        ["git checkout main", false],
    ];

    it.each(searchCases)("isTextSearchCommand(%j)", (command, expected) => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(expected);
    });

    const graphifyCases: Array<[string, boolean]> = [
        ['graphify query "how do guards block?"', true],
        ["graphify path src/main.ts", true],
        ["graphify explain node 12", true],
        ["graphify add notes.md", true],
        ["graphify . --update", true],
        ["graphify --version", false],
        ["graphify --help", false],
        ["which graphify", false],
        ["command -v graphify", false],
        ["ls", false],
    ];

    it.each(graphifyCases)("isGraphifyUse(%j)", (command, expected) => {
        expect(isGraphifyUse(command)).toBe(expected);
    });

    const bypassCases: Array<[string, boolean]> = [
        ["grep -rn x src/ # no-graphify", true],
        ["# no-graphify", true],
        ["grep -rn x src/", false],
        ["no-graphify", false],
    ];

    it.each(bypassCases)("hasBypassMarker(%j)", (command, expected) => {
        expect(hasBypassMarker(command)).toBe(expected);
    });

    it("graphExists checks graphify-out/graph.json under the cwd", () => {
        expect(graphExists(tmpDir)).toBe(false);
        withGraph();
        expect(graphExists(tmpDir)).toBe(true);
    });
});

describe("lib/graphify-first: commands from a real lead session", () => {
    it("passes pipe filters, outside-cwd greps, and command substitutions that are not searches", () => {
        const plumbing = [
            "cat ~/.pi/agent/x.json; cmux close-surface --surface s:1 2>&1 | grep -v Sentry | head -2",
            'for i in $(seq 1 90); do grep -qE \'DONE|FAILED\' "$TMPDIR/pi-reports/x.md" 2>/dev/null && break; sleep 2; done; tail -c 1500 "$TMPDIR/pi-reports/x.md"',
            "cd /repo/.worktrees/pr4; git log --oneline a..HEAD; git status --short | grep -v '^?? .pi/npm$' | head",
        ];
        for (const command of plumbing) {
            expect(isTextSearchCommand(command, tmpDir)).toBe(false);
        }
    });

    it("passes the raw matcher's false positives", () => {
        const plumbing = [
            "git diff --find-renames",
            "cmux find-window",
            'echo "find it"',
            'git commit -m "grep fix"',
            "git log --grep=fix",
            "git log --oneline --grep fix",
        ];
        for (const command of plumbing) {
            expect(isTextSearchCommand(command, tmpDir)).toBe(false);
        }
    });

    it("skips heredoc bodies that are not shell code", () => {
        const plumbing = [
            "cat > script.sh <<'EOF'\ngrep -rn x src/\nfind . -name y\nEOF",
            "cat notes.txt <<-DELIM\nbody with grep and find words\nDELIM",
        ];
        for (const command of plumbing) {
            expect(isTextSearchCommand(command, tmpDir)).toBe(false);
        }
    });

    it("still blocks real searches, wrappers, and unparseable commands", () => {
        const searches = [
            "rg foo",
            "grep -rn foo .",
            "grep -rn foo src/",
            "git grep foo",
            "find . -name x",
            "cat a | rg foo src/",
            "echo $(grep -r x .)",
            "echo `grep -r x .`",
            "sudo grep -rn x src/",
            "FOO=1 grep x src/",
            "grep -rn x 'src/",
        ];
        for (const command of searches) {
            expect(isTextSearchCommand(command, tmpDir)).toBe(true);
        }
    });
});

describe("lib/graphify-first: review findings", () => {
    const ancestorCases: Array<[string, string]> = [
        ["grep -r x ..", os.tmpdir()],
        ["grep -r x ~", path.join(os.homedir(), "Projects", "repo")],
        ["find / -name foo", os.tmpdir()],
        ["rg foo ~/Projects", path.join(os.homedir(), "Projects", "repo")],
    ];

    it.each(ancestorCases)("blocks a path operand that contains the cwd: %j", (command, cwd) => {
        expect(isTextSearchCommand(command, cwd)).toBe(true);
    });

    it.each([
        ['bash -c "grep -r x ."'],
        ["sh -c 'rg x'"],
        ["zsh -c 'grep -rn foo src/'"],
        ['eval "rg x ."'],
    ] as Array<[string]>)("blocks searches inside shell -c strings and eval: %j", command => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(true);
    });

    it("allows a shell -c string without search words", () => {
        expect(isTextSearchCommand("bash -c 'echo done'", tmpDir)).toBe(false);
    });

    it.each([
        ["bash <<EOF\ngrep -r x .\nEOF"],
        ["bash <<EOF\necho hi\ngrep foo .\nEOF\n"],
        ["sh <<'EOF'\nrg foo\nEOF"],
    ] as Array<[string]>)("blocks shell code arriving through a heredoc: %j", command => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(true);
    });

    it.each([
        ["git ls-files | xargs grep foo"],
        ["git log | git grep foo"],
        ["echo | fd foo"],
    ] as Array<[string]>)("blocks wrappers that search files instead of filtering stdin: %j", command => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(true);
    });

    it.each([
        ["/usr/bin/grep -r x ."],
        ["/opt/homebrew/bin/rg x"],
    ] as Array<[string]>)("blocks absolute program paths: %j", command => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(true);
    });

    it.each([
        ["diff <(rg x)"],
        ["done < <(grep -r x .)"],
        ['grep -rn foo "$(pwd)/src"'],
        ["grep -rn foo $(pwd)/src"],
    ] as Array<[string]>)("blocks searches hidden in substitutions: %j", command => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(true);
    });

    it.each([
        ["cat x | grep -e foo src/"],
        ["cat x | grep -f pat src/"],
        ["cat x | grep --regexp foo src/"],
        ["cat x | grep --regexp=foo src/"],
    ] as Array<[string]>)("counts every positional as a path once a flag binds the pattern: %j", command => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(true);
    });

    it.each([
        ["cat x | grep -e foo /outside"],
        ["cat x | grep -e foo"],
    ] as Array<[string]>)("still allows outside paths and pure filters with a bound pattern: %j", command => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(false);
    });
});

describe("graphify-first-guard: the lifted state lives in the session", () => {
    /** One session file shared by every guard instance, like a reloaded pi reading the same session. */
    function sessionWith(branch: Array<{ type: string; customType?: string; data?: unknown }>) {
        return { cwd: tmpDir, hasUI: false, sessionManager: { getBranch: () => branch } };
    }

    function guardOn(ctx: unknown) {
        const pi = createFakePi();
        graphifyFirstGuard(asExtensionAPI(pi));
        async function fire(event: string, payload: unknown) {
            for (const handler of pi.handlers.get(event) ?? []) {
                const result = await handler(payload, ctx);
                if (result) return result;
            }
            return undefined;
        }
        const bash = (command: string) => fire("tool_call", { toolCallId: "c", toolName: "bash", input: { command } });
        return { pi, fire, bash };
    }

    it("records one session entry for the first real graphify use", async () => {
        withGraph();
        const { pi, bash } = guardOn(sessionWith([]));
        await bash('graphify query "x"');
        await bash('graphify query "y"');
        expect(pi.entries).toEqual([{ type: "custom", customType: GRAPHIFY_USED_TYPE, data: { used: true } }]);
    });

    it("stays lifted after a reload re-runs session_start on the same session", async () => {
        withGraph();
        const branch: Array<{ type: string; customType?: string; data?: unknown }> = [];
        const first = guardOn(sessionWith(branch));
        await first.bash('graphify query "x"');
        branch.push(...first.pi.entries);

        await first.fire("session_start", { type: "session_start", reason: "reload" });
        expect(await first.bash("grep -rn x src/")).toBeUndefined();

        // A fresh extension instance (a reload re-imports extensions) reads the same session.
        const reloaded = guardOn(sessionWith(branch));
        await reloaded.fire("session_start", { type: "session_start", reason: "reload" });
        expect(await reloaded.bash("grep -rn x src/")).toBeUndefined();
        expect(await reloaded.bash("sleep 2; grep -aq SENTINEL src/report.md")).toBeUndefined();
        expect(reloaded.pi.entries).toEqual([]);
    });

    it("re-arms for a new session whose branch carries no entry", async () => {
        withGraph();
        const first = guardOn(sessionWith([]));
        await first.bash('graphify query "x"');
        const fresh = guardOn(sessionWith([]));
        await fresh.fire("session_start", { type: "session_start", reason: "new" });
        expect((await fresh.bash("grep -rn x src/"))?.block).toBe(true);
    });

    it("fails closed when the session cannot be read", async () => {
        withGraph();
        const broken = { cwd: tmpDir, hasUI: false, sessionManager: { getBranch: () => { throw new Error("gone"); } } };
        const { bash } = guardOn(broken);
        expect((await bash("grep -rn x src/"))?.block).toBe(true);
    });
});

describe("lib/graphify-first: temp-file polls inside compound commands", () => {
    it.each([
        ['F=$TMPDIR/run.log; sleep 5; grep -aq SENTINEL "$F"'],
        ['F="$TMPDIR/run.log"; until grep -aq DONE "$F"; do sleep 2; done'],
        ["export F=$TMPDIR/run.log; grep -q DONE $F"],
        ['D=$TMPDIR; F=$D/run.log; grep -q DONE "$F"'],
        ["F=/tmp/run.log 2>/dev/null; grep -q DONE ${F}"],
        ['while ! grep -q DONE "$TMPDIR/run.log"; do sleep 1; done'],
        ['if grep -q DONE "$TMPDIR/run.log"; then echo ok; fi'],
    ] as Array<[string]>)("allows a poll of a temp file: %j", command => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(false);
    });

    it.each([
        ["F=src; grep -rn foo $F"],
        ["F=$TMPDIR/x; F=src; grep -rn foo $F"],
        ["F=$TMPDIR/x; for F in src; do grep -rn foo $F; done"],
        ["F=$TMPDIR/x grep -rn foo $F"],
        ["echo hi | F=/tmp/y; grep -rn foo $F"],
        ["F=$TMPDIR/x; read F; grep -q DONE $F"],
        ["F=$TMPDIR/x; F+=/../src; grep -q DONE $F"],
        ["F=$(mktemp); grep -q DONE $F"],
        ["sleep 2; grep -aq SENTINEL report.md"],
        ["until grep -q DONE src/run.log; do sleep 1; done"],
        ["grep -q DONE $UNSET"],
        // The shell splits an unquoted value with whitespace into several paths.
        ['F="$TMPDIR/x ."; rg foo $F'],
        // Subshells: a `( … )` body, a pipe head, and a background job never set F for later commands.
        ["(F=$TMPDIR/x); rg foo $F"],
        ["F=$TMPDIR/x | cat; rg foo $F"],
        ["F=$TMPDIR/x & rg foo $F"],
        ["echo $(F=$TMPDIR/x); rg foo $F"],
        // Writes the assignment tracker cannot follow.
        ["F=$TMPDIR/x; unset F; rg foo $F"],
        ["F=$TMPDIR/x; eval F=.; rg foo $F"],
        ["F=$TMPDIR/x; printf -v F %s .; rg foo $F"],
        ["F=$TMPDIR/x; source ./env.sh; rg foo $F"],
        ["IFS=/; F=$TMPDIR/x; rg foo $F"],
    ] as Array<[string]>)("still blocks a repo search or an unresolvable path: %j", command => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(true);
    });

    it("keeps $TMPDIR unresolved when the pi process has no TMPDIR, like the shell it spawns", () => {
        delete process.env.TMPDIR;
        expect(isTextSearchCommand("rg foo $TMPDIR", tmpDir)).toBe(true);
    });

    it("still trusts an assignment joined by && in the current shell", () => {
        expect(isTextSearchCommand('F=$TMPDIR/run.log && grep -q DONE "$F"', tmpDir)).toBe(false);
    });
});

describe("graphify-first-guard: tool calls aimed outside the repo", () => {
    let outsideDir: string;

    beforeEach(() => {
        outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-graphify-outside-"));
    });

    afterEach(() => {
        fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    it("does not block a grep or find tool whose path resolves outside the repo", async () => {
        withGraph();
        const { tool } = setup();
        expect(await tool("grep", { pattern: "x", path: outsideDir })).toBeUndefined();
        expect(await tool("find", { pattern: "*.ts", path: outsideDir })).toBeUndefined();
    });

    it("blocks a grep tool aimed inside the repo", async () => {
        withGraph();
        const { tool } = setup();
        expect(await tool("grep", { pattern: "x", path: "src/" })).toEqual({ block: true, reason: BLOCK_REASON });
        expect(await tool("grep", { pattern: "x", path: tmpDir })).toEqual({ block: true, reason: BLOCK_REASON });
    });

    it("blocks a grep or find tool whose path is missing, empty, an ancestor, or not a string", async () => {
        withGraph();
        const { tool } = setup();
        for (const input of [
            { pattern: "x" },
            { pattern: "x", path: "" },
            { pattern: "x", path: ".." },
            { pattern: "x", path: 42 },
            { pattern: "x", path: null },
        ]) {
            expect(await tool("grep", input)).toEqual({ block: true, reason: BLOCK_REASON });
        }
        expect(await tool("find", { pattern: "*.ts" })).toEqual({ block: true, reason: BLOCK_REASON });
    });

    it("blocks a tool whose path holds a variable, a home marker, or a leading at-sign", async () => {
        withGraph();
        const { tool } = setup();
        for (const input of [
            { pattern: "x", path: "$HOME/x" },
            { pattern: "x", path: "~/x" },
            { pattern: "x", path: "@../x" },
        ]) {
            expect(await tool("grep", input)).toEqual({ block: true, reason: BLOCK_REASON });
        }
    });
});

describe("graphify-first-guard: searches aimed at installed package code", () => {
    // The graph describes the repository's own files, so a search aimed at an installed
    // package is not a repo search. Resolving first is what keeps a path that walks back
    // out of node_modules counted as repo source.
    it("does not block a grep or find tool aimed at node_modules", async () => {
        withGraph();
        const { tool } = setup();
        expect(await tool("grep", { pattern: "x", path: "node_modules" })).toBeUndefined();
        expect(await tool("grep", { pattern: "x", path: ".pi/npm/node_modules" })).toBeUndefined();
        expect(await tool("find", { pattern: "*.ts", path: "node_modules" })).toBeUndefined();
    });

    it("does not block a bash search aimed at node_modules", () => {
        expect(isTextSearchCommand("grep -rn foo node_modules", tmpDir)).toBe(false);
        expect(isTextSearchCommand("find .pi/npm/node_modules -name '*.ts'", tmpDir)).toBe(false);
    });

    it("still blocks a repo search", async () => {
        withGraph();
        const { tool } = setup();
        expect(await tool("grep", { pattern: "x", path: "src/" })).toEqual({ block: true, reason: BLOCK_REASON });
        expect(isTextSearchCommand("grep -rn foo src", tmpDir)).toBe(true);
    });

    it("still blocks a path that walks out of node_modules back into source", async () => {
        withGraph();
        const { tool } = setup();
        const walkOut = ".pi/npm/node_modules/../../src/x.ts";
        expect(await tool("grep", { pattern: "x", path: walkOut })).toEqual({ block: true, reason: BLOCK_REASON });
        expect(isTextSearchCommand(`grep -rn foo ${walkOut}`, tmpDir)).toBe(true);
    });

    // A variable or a glob can expand into a path that walks back into source, so an
    // operand that is not literal stays a repo search and fails closed.
    it("still blocks an unresolved variable or glob after node_modules", () => {
        expect(isTextSearchCommand("D=x; D=..; grep -rn foo node_modules/$D/src", tmpDir)).toBe(true);
        expect(isTextSearchCommand("grep -rn foo node_modules/$UNSET_VAR/src", tmpDir)).toBe(true);
        expect(isTextSearchCommand("grep -rn foo node_modules/$(echo ..)/src", tmpDir)).toBe(true);
        expect(isTextSearchCommand("find node_modules/$D/src -name x", tmpDir)).toBe(true);
    });
});

describe("lib/graphify-first: isRepoToolSearch", () => {
    let outsideDir: string;

    beforeEach(() => {
        outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-graphify-toolpath-"));
    });

    afterEach(() => {
        fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    // The table is built inside the test: the working directory only exists once the
    // outer beforeEach has run, which is after vitest collects the cases.
    it("counts every path that cannot be located outside the working directory as a repo search", () => {
        const cases: Array<{ path: unknown; why: string }> = [
            { path: "src/", why: "an in-repo relative path" },
            { path: ".", why: "the working directory itself" },
            { path: path.join(tmpDir, "src"), why: "an in-repo absolute path" },
            { path: tmpDir, why: "the working directory as an absolute path" },
            { path: "..", why: "an ancestor of the working directory" },
            { path: "**/*.ts", why: "a glob the guard cannot resolve" },
            { path: "$HOME/x", why: "a path holding a variable" },
            { path: "~/x", why: "a path holding a home marker" },
            { path: "@../x", why: "a path holding a leading at-sign" },
            { path: "", why: "an empty path" },
            { path: 42, why: "a non-string path" },
            { path: null, why: "a null path" },
        ];
        for (const { path: value, why } of cases) {
            expect(isRepoToolSearch({ pattern: "x", path: value }, tmpDir), why).toBe(true);
        }
    });

    it("counts a missing path as a repo search", () => {
        expect(isRepoToolSearch({ pattern: "x" }, tmpDir)).toBe(true);
        expect(isRepoToolSearch({}, tmpDir)).toBe(true);
        expect(isRepoToolSearch(undefined, tmpDir)).toBe(true);
        expect(isRepoToolSearch(null, tmpDir)).toBe(true);
    });

    it("does not count a path that resolves outside the working directory", () => {
        expect(isRepoToolSearch({ pattern: "x", path: outsideDir }, tmpDir)).toBe(false);
        expect(isRepoToolSearch({ pattern: "x", path: "/etc" }, tmpDir)).toBe(false);
    });
});

describe("lib/graphify-first: the probe table from a real session", () => {
    let outsideDir: string;

    beforeEach(() => {
        outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-graphify-probe-"));
    });

    afterEach(() => {
        fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    it.each([
        "git status",
        "git status --short",
        "git log --oneline -5",
        "git diff main...HEAD --stat",
        "git commit -m 'find the thing'",
        "git worktree list",
        "git stash list",
        "gh pr list -R SaschaMet/pi-coding-agent",
        "gh pr view 78 --json number,title",
        "gh pr list --search 'fix guard'",
    ])("leaves the plumbing command free: %s", (command) => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(false);
    });

    it.each([
        "grep -rn foo .",
        "rg foo",
        "find . -name '*.ts'",
    ])("counts the repo search: %s", (command) => {
        expect(isTextSearchCommand(command, tmpDir)).toBe(true);
    });

    it("leaves searches aimed outside the repo free", () => {
        expect(isTextSearchCommand(`grep -rn foo ${outsideDir}`, tmpDir)).toBe(false);
        expect(isTextSearchCommand(`find ${outsideDir} -name '*.md'`, tmpDir)).toBe(false);
        expect(isTextSearchCommand("grep -rn foo ../sibling", tmpDir)).toBe(false);
    });
});
