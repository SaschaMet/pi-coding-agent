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

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-graphify-first-"));
});

afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
        ["git log | grep fix", true],
        ["ls", false],
        ["npm test", false],
        ["cat file.md", false],
        ["echo grip ackward", false],
        ["git checkout main", false],
    ];

    it.each(searchCases)("isTextSearchCommand(%j)", (command, expected) => {
        expect(isTextSearchCommand(command)).toBe(expected);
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
