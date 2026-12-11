import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHindsightRepo } from "../.pi/extensions/hindsight-repo.ts";
import * as hindsightRepoModule from "../.pi/extensions/hindsight-repo.ts";
import { asExtensionAPI, createFakePi, type FakePi } from "./helpers/fake-pi.ts";

type Recorder = { loads: unknown[]; calls: string[] };
const RECORDER = "__hindsightRepoFakeRuntime";

// A stand-in for the official runtime: same shape (sync default export taking the API), records what ran.
const FAKE_RUNTIME = `
export default function (pi) {
    const rec = globalThis.${RECORDER};
    rec.loads.push(pi);
    pi.on("session_start", () => { rec.calls.push("session_start"); });
    pi.on("before_agent_start", () => {
        rec.calls.push("before_agent_start");
        return { message: { customType: "hindsight", content: "memory", display: false } };
    });
    pi.on("agent_end", () => { rec.calls.push("agent_end"); });
    pi.registerTool({
        name: "hindsight_recall",
        label: "Recall",
        description: "recall",
        parameters: {},
        execute: async () => {
            rec.calls.push("tool");
            return { content: [{ type: "text", text: "recalled" }], details: null };
        },
    });
}
`;

const ENV_KEYS = ["HINDSIGHT_OPT_IN_ONLY", "HINDSIGHT_OPT_IN_PATHS", "HINDSIGHT_BANK_ID", "HINDSIGHT_API_URL", "HINDSIGHT_SERVER_MODE", "HINDSIGHT_PAGE_REFRESH_EVERY_TURNS", "HINDSIGHT_PAGE_SEARCH_LIMIT", "HINDSIGHT_REFLECT_BUDGET"];

const hindsightEnv = () => Object.keys(process.env).filter((key) => key.startsWith("HINDSIGHT_"));
const expectedBank = (mainRoot: string) =>
    `coding-agent::${basename(mainRoot)}-${createHash("sha256").update(mainRoot).digest("hex").slice(0, 8)}`;

const interactive = { mode: "tui", hasUI: true, isProjectTrusted: () => true };
const blockedSessions = [
    ["print mode", { mode: "print", hasUI: false, isProjectTrusted: () => true }],
    ["tui without a UI", { mode: "tui", hasUI: false, isProjectTrusted: () => true }],
    ["untrusted project", { mode: "tui", hasUI: true, isProjectTrusted: () => false }],
] as const;

describe("hindsight repo wrapper", () => {
    let scratch: string;
    let savedEnv: Record<string, string | undefined>;
    let recorder: Recorder;

    beforeEach(() => {
        // realpath: macOS temp dirs sit behind a /var -> /private/var symlink, and the bank hash is path-exact.
        scratch = realpathSync(mkdtempSync(join(tmpdir(), "hindsight-repo-")));
        savedEnv = Object.fromEntries(hindsightEnv().map((key) => [key, process.env[key]]));
        for (const key of hindsightEnv()) delete process.env[key];
        recorder = { loads: [], calls: [] };
        (globalThis as Record<string, unknown>)[RECORDER] = recorder;
    });

    afterEach(() => {
        for (const key of hindsightEnv()) delete process.env[key];
        for (const [key, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[key] = value;
        delete (globalThis as Record<string, unknown>)[RECORDER];
        rmSync(scratch, { recursive: true, force: true });
    });

    // Each test gets its own runtime file: the module cache would otherwise return the first import.
    function runtimeFile(): string {
        const file = join(scratch, "runtime", "pi.mjs");
        mkdirSync(join(scratch, "runtime"), { recursive: true });
        writeFileSync(file, FAKE_RUNTIME);
        return file;
    }

    function repo(name: string, settings?: string): string {
        const root = join(scratch, name);
        mkdirSync(join(root, ".git"), { recursive: true });
        if (settings !== undefined) writeFileSync(join(root, "piSettings.json"), settings);
        return root;
    }

    // A linked worktree: its `.git` is a file pointing into the main checkout's `.git/worktrees/<name>`.
    function worktree(mainRoot: string, name: string, settings?: string): string {
        const root = join(scratch, name);
        mkdirSync(join(mainRoot, ".git", "worktrees", name), { recursive: true });
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, ".git"), `gitdir: ${join(mainRoot, ".git", "worktrees", name)}\n`);
        if (settings !== undefined) writeFileSync(join(root, "piSettings.json"), settings);
        return root;
    }

    async function load(cwd: string, runtimePath = runtimeFile()) {
        const pi = createFakePi();
        await createHindsightRepo(runtimePath, () => cwd)(asExtensionAPI(pi));
        return pi;
    }

    const ON = '{ "useMemory": true }';

    it("loads the runtime and sets the opt-in path to the git root when useMemory is true", async () => {
        const root = repo("proj", ON);
        const pi = await load(root);

        expect(recorder.loads).toHaveLength(1);
        expect(recorder.loads[0]).not.toBe(pi);
        // The wrapped API still carries every other method of the real one.
        expect((recorder.loads[0] as Record<string, unknown>).sendMessage).toBe(pi.sendMessage);
        expect(process.env.HINDSIGHT_OPT_IN_ONLY).toBe("true");
        expect(process.env.HINDSIGHT_OPT_IN_PATHS).toBe(root);
        expect(pi.tools.has("hindsight_recall")).toBe(true);
    });

    it("finds piSettings.json at the git root when the session starts in a subdirectory", async () => {
        const root = repo("proj", ON);
        const sub = join(root, "src", "deep");
        mkdirSync(sub, { recursive: true });
        await load(sub);

        expect(recorder.loads).toHaveLength(1);
        expect(process.env.HINDSIGHT_OPT_IN_PATHS).toBe(root);
    });

    it("loads nothing and sets no variable when the file is missing", async () => {
        await load(repo("proj"));

        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);
    });

    it.each([
        ["false", '{ "useMemory": false }'],
        ["a string", '{ "useMemory": "true" }'],
        ["absent", "{}"],
        ["a bare boolean", "true"],
    ])("loads nothing when useMemory is %s", async (_label, settings) => {
        await load(repo("proj", settings));

        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);
    });

    it("loads nothing when the file is not valid JSON", async () => {
        await load(repo("proj", "{ useMemory: true"));

        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);
    });

    // No `.git` anywhere above: the start folder is its own root, only through its own file.
    function plainFolder(name: string, settings?: string): string {
        const root = join(scratch, name);
        mkdirSync(root);
        if (settings !== undefined) writeFileSync(join(root, "piSettings.json"), settings);
        return root;
    }

    it("treats a folder outside any git repository as its own root through its own file", async () => {
        await load(plainFolder("bare"));
        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);

        const own = plainFolder("own", ON);
        await load(own);
        expect(recorder.loads).toHaveLength(1);
        expect(process.env.HINDSIGHT_OPT_IN_ONLY).toBe("true");
        expect(process.env.HINDSIGHT_OPT_IN_PATHS).toBe(own);
        expect(process.env.HINDSIGHT_BANK_ID).toBe(expectedBank(own));
    });

    it("never walks up past a missing .git: a parent's file does not opt a plain folder in", async () => {
        const parent = plainFolder("outer", ON);
        const child = join(parent, "inner");
        mkdirSync(child);
        await load(child);

        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);
    });

    const invalidOwnFiles: [string, (folder: string) => void][] = [
        ["a string", (folder) => writeFileSync(join(folder, "piSettings.json"), '{ "useMemory": "true" }')],
        [
            "a symlink",
            (folder) => {
                const target = join(scratch, "elsewhere.json");
                writeFileSync(target, ON);
                symlinkSync(target, join(folder, "piSettings.json"));
            },
        ],
        ["a file over 4 KB", (folder) => writeFileSync(join(folder, "piSettings.json"), JSON.stringify({ useMemory: true, pad: "x".repeat(4096) }))],
        ["a directory", (folder) => mkdirSync(join(folder, "piSettings.json"))],
    ];
    it.each(invalidOwnFiles)("loads nothing for a plain folder whose own file is %s", async (_label, spoil) => {
        const folder = plainFolder("invalid");
        spoil(folder);
        await load(folder);

        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);
    });

    it("loads nothing for a plain folder whose path contains a comma", async () => {
        await load(plainFolder("a,b", ON));

        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);
    });

    it("does not throw when the runtime file is missing", async () => {
        const root = repo("proj", ON);
        const pi = await load(root, join(scratch, "absent", "pi.js"));

        expect(recorder.loads).toHaveLength(0);
        expect(pi.tools.size).toBe(0);
    });

    it("sets HINDSIGHT_BANK_ID from the main checkout path, the same for a linked worktree", async () => {
        const main = repo("proj", ON);
        await load(main);
        const mainBank = process.env.HINDSIGHT_BANK_ID;
        expect(mainBank).toBe(expectedBank(main));

        for (const key of hindsightEnv()) delete process.env[key];
        const wt = worktree(main, "proj-feature", ON);
        await load(wt);

        expect(process.env.HINDSIGHT_BANK_ID).toBe(mainBank);
        expect(process.env.HINDSIGHT_OPT_IN_PATHS).toBe(wt);
    });

    it("gives two repos with the same folder name different banks", async () => {
        mkdirSync(join(scratch, "client-a"));
        mkdirSync(join(scratch, "client-b"));
        await load(repo(join("client-a", "api"), ON));
        const first = process.env.HINDSIGHT_BANK_ID;
        for (const key of hindsightEnv()) delete process.env[key];
        await load(repo(join("client-b", "api"), ON));

        expect(first).toMatch(/^coding-agent::api-[0-9a-f]{8}$/);
        expect(process.env.HINDSIGHT_BANK_ID).toMatch(/^coding-agent::api-[0-9a-f]{8}$/);
        expect(process.env.HINDSIGHT_BANK_ID).not.toBe(first);
    });

    it("falls back to the main checkout's opt-in when a linked worktree has no own file", async () => {
        const main = repo("proj", ON);
        const fallback = worktree(main, "proj-off");
        await load(fallback);
        expect(recorder.loads).toHaveLength(1);
        expect(process.env.HINDSIGHT_OPT_IN_PATHS).toBe(fallback);
        expect(process.env.HINDSIGHT_BANK_ID).toBe(expectedBank(main));

        for (const key of hindsightEnv()) delete process.env[key];
        const plainMain = repo("other");
        await load(worktree(plainMain, "other-off"));
        expect(recorder.loads).toHaveLength(1);
        expect(hindsightEnv()).toEqual([]);
    });

    it("reads a linked worktree's own file first, whatever the main checkout says", async () => {
        const main = repo("proj", ON);
        const ownOn = worktree(main, "own-on", ON);
        await load(ownOn);
        expect(recorder.loads).toHaveLength(1);
        expect(process.env.HINDSIGHT_OPT_IN_PATHS).toBe(ownOn);

        for (const key of hindsightEnv()) delete process.env[key];
        await load(worktree(main, "own-off", '{ "useMemory": false }'));
        expect(recorder.loads).toHaveLength(1);
        expect(hindsightEnv()).toEqual([]);

        const absentMain = repo("plain");
        await load(worktree(absentMain, "own-only", ON));
        expect(recorder.loads).toHaveLength(2);
        expect(process.env.HINDSIGHT_OPT_IN_PATHS).toBe(join(scratch, "own-only"));
    });

    it("loads nothing when a linked worktree's own file is invalid, even with the main checkout on", async () => {
        const main = repo("proj", ON);
        const linked = worktree(main, "wt-symlink");
        const target = join(scratch, "elsewhere.json");
        writeFileSync(target, ON);
        symlinkSync(target, join(linked, "piSettings.json"));
        await load(linked);
        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);

        const badMain = repo("bad-main", "{ useMemory: true");
        await load(worktree(badMain, "bad-main-wt"));
        expect(recorder.loads).toHaveLength(0);
    });

    it("loads nothing when the worktree root or the main checkout path contains a comma", async () => {
        const main = repo("proj", ON);
        await load(worktree(main, "a,b"));
        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);

        const commaMain = repo("c,m", ON);
        await load(worktree(commaMain, "comma-main-wt"));
        expect(recorder.loads).toHaveLength(0);
    });

    it.each(blockedSessions)("skips memory injection and write-back in a non-interactive or untrusted session: %s", async (_label, ctx) => {
        const pi = await load(repo("proj", ON));
        const before = pi.handlers.get("before_agent_start") ?? [];
        const end = pi.handlers.get("agent_end") ?? [];
        expect(before).toHaveLength(1);
        expect(end).toHaveLength(1);

        expect(await before[0]({ type: "before_agent_start", prompt: "hi" }, ctx)).toBeUndefined();
        await end[0]({ type: "agent_end", messages: [] }, ctx);
        // Events outside injection and write-back pass through unchanged.
        await pi.handlers.get("session_start")?.[0]({ type: "session_start" }, ctx);

        expect(recorder.calls).toEqual(["session_start"]);
    });

    it("runs memory injection and write-back in an interactive trusted session", async () => {
        const pi = await load(repo("proj", ON));
        const result = await pi.handlers.get("before_agent_start")?.[0]({ type: "before_agent_start", prompt: "hi" }, interactive);
        await pi.handlers.get("agent_end")?.[0]({ type: "agent_end", messages: [] }, interactive);

        expect(result?.message?.content).toBe("memory");
        expect(recorder.calls).toEqual(["before_agent_start", "agent_end"]);
    });

    it.each(blockedSessions)("returns a not-available text from a runtime tool in a non-interactive or untrusted session: %s", async (_label, ctx) => {
        const pi = await load(repo("proj", ON));
        const result = await pi.tools.get("hindsight_recall")?.execute("id", {}, undefined, undefined, ctx);

        expect(recorder.calls).toEqual([]);
        expect(result.content[0].text).toMatch(/not available/i);
    });

    it("runs a runtime tool in an interactive trusted session", async () => {
        const pi = await load(repo("proj", ON));
        const result = await pi.tools.get("hindsight_recall")?.execute("id", {}, undefined, undefined, interactive);

        expect(result.content[0].text).toBe("recalled");
        expect(recorder.calls).toEqual(["tool"]);
    });

    it("sets the API URL and server mode only when they are unset", async () => {
        await load(repo("proj", ON));
        expect(process.env.HINDSIGHT_API_URL).toBe("http://127.0.0.1:8888");
        expect(process.env.HINDSIGHT_SERVER_MODE).toBe("self-hosted");

        process.env.HINDSIGHT_API_URL = "http://127.0.0.1:7777";
        process.env.HINDSIGHT_SERVER_MODE = "custom";
        await load(repo("proj2", ON));
        expect(process.env.HINDSIGHT_API_URL).toBe("http://127.0.0.1:7777");
        expect(process.env.HINDSIGHT_SERVER_MODE).toBe("custom");
    });

    it("sets the page-refresh interval to 10 turns only when it is unset", async () => {
        await load(repo("proj", ON));
        expect(process.env.HINDSIGHT_PAGE_REFRESH_EVERY_TURNS).toBe("10");

        process.env.HINDSIGHT_PAGE_REFRESH_EVERY_TURNS = "3";
        await load(repo("proj2", ON));
        expect(process.env.HINDSIGHT_PAGE_REFRESH_EVERY_TURNS).toBe("3");
    });

    // AC49: the wrapper sets the page-search limit and the reflect budget to the
    // module's own exported defaults, only when the environment does not set them.
    it("sets the page-search limit and reflect budget to the module defaults only when unset (AC49)", async () => {
        await load(repo("proj", ON));
        const mod = hindsightRepoModule as unknown as { PAGE_SEARCH_LIMIT_DEFAULT?: string; REFLECT_BUDGET_DEFAULT?: string };
        expect(mod.PAGE_SEARCH_LIMIT_DEFAULT).toBeDefined();
        expect(mod.REFLECT_BUDGET_DEFAULT).toBeDefined();
        expect(process.env.HINDSIGHT_PAGE_SEARCH_LIMIT).toBe(mod.PAGE_SEARCH_LIMIT_DEFAULT);
        expect(process.env.HINDSIGHT_REFLECT_BUDGET).toBe(mod.REFLECT_BUDGET_DEFAULT);

        // A value already in the environment wins: the wrapper leaves it unchanged.
        process.env.HINDSIGHT_PAGE_SEARCH_LIMIT = "7";
        process.env.HINDSIGHT_REFLECT_BUDGET = "low";
        await load(repo("proj2", ON));
        expect(process.env.HINDSIGHT_PAGE_SEARCH_LIMIT).toBe("7");
        expect(process.env.HINDSIGHT_REFLECT_BUDGET).toBe("low");
    });

    it("sets neither search-limit default in a repo that is not opted in", async () => {
        await load(repo("proj"));
        expect(process.env.HINDSIGHT_PAGE_SEARCH_LIMIT).toBeUndefined();
        expect(process.env.HINDSIGHT_REFLECT_BUDGET).toBeUndefined();
    });

    it("loads nothing when piSettings.json is a symlink, not a regular file, or larger than 4 KB", async () => {
        const target = join(scratch, "elsewhere.json");
        writeFileSync(target, ON);
        const linked = repo("linked");
        symlinkSync(target, join(linked, "piSettings.json"));
        await load(linked);

        const dir = repo("dir");
        mkdirSync(join(dir, "piSettings.json"));
        await load(dir);

        const big = repo("big", JSON.stringify({ useMemory: true, pad: "x".repeat(4096) }));
        await load(big);

        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);
    });

    it("loads nothing when the git root contains a comma", async () => {
        await load(repo("a,b", ON));

        expect(recorder.loads).toHaveLength(0);
        expect(hindsightEnv()).toEqual([]);
    });

    it("keeps every HINDSIGHT_ variable it sets within the known set", async () => {
        await load(repo("proj", ON));

        expect(hindsightEnv().sort()).toEqual([...ENV_KEYS].sort());
    });

    // A silent outage is the failure mode that motivated the probe: tools listed, calls failing,
    // nothing at session start saying the memory server is down. The warning must not fire for
    // a session that has no memory (blocked) or a server that answers on the retry.
    describe("session-start down warning", () => {
        beforeEach(() => {
            // The single retry lands 10 s after the first failure; fake timers drive it without a real wait.
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.unstubAllGlobals();
            vi.useRealTimers();
        });

        // Every session_start handler runs: the wrapper registers its probe after the runtime's
        // own handler, so the probe is exercised without pinning the registration order.
        async function startSession(pi: FakePi & Record<string, any>, ctx: unknown): Promise<void> {
            for (const handler of pi.handlers.get("session_start") ?? []) {
                await handler({ type: "session_start" }, ctx);
            }
        }

        it("warns once, at warning level, when the health probe fails twice", async () => {
            const fetchMock = vi.fn(async () => new Response("down", { status: 503 }));
            vi.stubGlobal("fetch", fetchMock);
            const pi = await load(repo("warn-down", ON));
            const notify = vi.fn();
            await startSession(pi, { ...interactive, ui: { notify } });

            await vi.advanceTimersByTimeAsync(1);
            // The first probe has run: one fetch, and no warning before the retry.
            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(notify).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(10_000);
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(fetchMock).toHaveBeenNthCalledWith(
                1,
                "http://127.0.0.1:8888/health",
                { signal: expect.any(AbortSignal) },
            );
            expect(fetchMock).toHaveBeenNthCalledWith(
                2,
                "http://127.0.0.1:8888/health",
                { signal: expect.any(AbortSignal) },
            );
            expect(notify).toHaveBeenCalledTimes(1);
            const [text, level] = notify.mock.calls[0];
            expect(text).toMatch(/^Hindsight memory is down/);
            expect(text).toContain("http://127.0.0.1:8888/health");
            expect(text).toContain("gave HTTP 503");
            expect(text).toContain("docker ps --filter name=hindsight");
            expect(level).toBe("warning");

            // One warning per session: no further probe or repeat after both attempts failed.
            await vi.advanceTimersByTimeAsync(30_000);
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(notify).toHaveBeenCalledTimes(1);
        });

        it("stays silent when the retry after 10 s answers 200", async () => {
            const fetchMock = vi.fn()
                .mockResolvedValueOnce(new Response("down", { status: 503 }))
                .mockResolvedValueOnce(new Response(null, { status: 200 }));
            vi.stubGlobal("fetch", fetchMock);
            const pi = await load(repo("warn-recovered", ON));
            const notify = vi.fn();
            await startSession(pi, { ...interactive, ui: { notify } });

            await vi.advanceTimersByTimeAsync(30_000);
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(notify).not.toHaveBeenCalled();
        });

        it("probes once, silently, when the server answers 200 at once", async () => {
            const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
            vi.stubGlobal("fetch", fetchMock);
            const pi = await load(repo("warn-up", ON));
            const notify = vi.fn();
            await startSession(pi, { ...interactive, ui: { notify } });

            await vi.advanceTimersByTimeAsync(30_000);
            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(notify).not.toHaveBeenCalled();
        });

        it.each(blockedSessions)(
            "fetches nothing in a non-interactive or untrusted session: %s",
            async (_label, ctx) => {
                const fetchMock = vi.fn();
                vi.stubGlobal("fetch", fetchMock);
                const pi = await load(repo("warn-blocked", ON));
                await startSession(pi, ctx);

                await vi.advanceTimersByTimeAsync(30_000);
                expect(fetchMock).not.toHaveBeenCalled();
            },
        );

        it("never throws into the session when the probe itself throws", async () => {
            const fetchMock = vi.fn(() => Promise.reject(new Error("connection refused")));
            vi.stubGlobal("fetch", fetchMock);
            const pi = await load(repo("warn-error", ON));
            const notify = vi.fn();
            await startSession(pi, { ...interactive, ui: { notify } });

            await vi.advanceTimersByTimeAsync(30_000);
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(notify).toHaveBeenCalledTimes(1);
            const [text, level] = notify.mock.calls[0];
            expect(text).toContain("gave no answer");
            expect(level).toBe("warning");
        });
    });

    // One documented location per setting: the wrapper's variables and the test-only overrides.
    it("documents HINDSIGHT_PAGE_REFRESH_EVERY_TURNS and the test-only overrides in the reference docs", () => {
        const docs = join(process.cwd(), "docs", "reference");
        const configuration = readFileSync(join(docs, "configuration.md"), "utf8");
        const hindsight = readFileSync(join(docs, "hindsight.md"), "utf8");

        expect(hindsight).toContain("HINDSIGHT_PAGE_REFRESH_EVERY_TURNS");
        expect(configuration).toMatch(
            /\| `HINDSIGHT_PAGE_REFRESH_EVERY_TURNS` \| set by `hindsight-repo\.ts` \|[^|]*\| `10` \|/,
        );
        for (const name of ["SMOKE_EXPECT_DRIFT", "PI_DELEGATIONS_DIR", "PI_RUN_OUTSIDE_AUDIT"]) {
            const rows = configuration.split("\n").filter((line) => line.startsWith(`| \`${name}\``));
            expect(rows, name).toHaveLength(1);
            expect(rows[0], name).toContain("gates-and-guards.md");
        }
    });
});
