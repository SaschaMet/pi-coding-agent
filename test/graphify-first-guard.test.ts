import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import graphifyFirstGuard from "../.pi/extensions/graphify-first-guard.ts";
import {
    graphExists,
    hasBypassMarker,
    isGraphifyUse,
    isTextSearchCommand,
} from "../.pi/extensions/lib/graphify-first.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

/** Byte-exact contract: the block reason is static text and redirects to `graphify query`. */
const BLOCK_REASON =
    '[GRAPHIFY-FIRST] graphify-out/graph.json exists. SYSTEM.md step 1: run `graphify query "<question>"` as the first research action of the session, then re-run this search if you still need it. To search without the graph, append `# no-graphify` to the command (bash) and declare the skip in your reply.';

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
