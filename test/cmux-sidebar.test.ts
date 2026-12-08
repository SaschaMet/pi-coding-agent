import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cmuxStatusExtension from "../.pi/extensions/cmux-status.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

const SURFACE_ID = "TEST-SURFACE-1";
const WORKSPACE_ID = "TEST-WORKSPACE-1";
const STATE_KEY = `pi-${SURFACE_ID}`;
const OK_EXEC = { stdout: "", stderr: "", code: 0, killed: false };
const OPTS = { timeout: 3000 };
const ENV_KEYS = ["CMUX_SURFACE_ID", "CMUX_SOCKET_PATH", "CMUX_WORKSPACE_ID", "CMUX_PI_ROLE", "CMUX_PI_HOOKS_DISABLED", "CMUX_PI_LEAD"] as const;

const WORKING_ARGS = ["set-status", STATE_KEY, "working", "--icon", "sparkle", "--color", "#ff9500"];
const NEEDS_INPUT_ARGS = ["set-status", STATE_KEY, "needs input", "--icon", "bell.fill", "--color", "#ff3b30"];
const IDLE_ARGS = ["set-status", STATE_KEY, "idle", "--icon", "moon.zzz", "--color", "#8e8e93"];
const DONE_ARGS = ["set-status", STATE_KEY, "done", "--icon", "checkmark.circle.fill", "--color", "#34c759"];
const TREE_ARGS = ["tree", "--workspace", WORKSPACE_ID, "--json"];
const tabsArgs = (text: string): string[] => [
    "set-status",
    "pi-tabs",
    text,
    "--icon",
    "rectangle.stack",
    "--workspace",
    WORKSPACE_ID,
];

type Fake = ReturnType<typeof createFakePi>;
type EventName =
    | "session_start"
    | "agent_start"
    | "ui_prompt_start"
    | "ui_prompt_end"
    | "agent_end"
    | "session_info_changed"
    | "input"
    | "session_shutdown";
const ALL_EVENTS: EventName[] = [
    "session_start",
    "agent_start",
    "ui_prompt_start",
    "ui_prompt_end",
    "agent_end",
    "session_info_changed",
    "input",
    "session_shutdown",
];

const saved: Record<string, string | undefined> = {};
let tmpDir = "";

/** Live cmux terminal: surface and workspace ids plus an existing socket file. */
function enterCmux(): void {
    const socket = path.join(tmpDir, "sock");
    fs.writeFileSync(socket, "");
    process.env.CMUX_SOCKET_PATH = socket;
    process.env.CMUX_SURFACE_ID = SURFACE_ID;
    process.env.CMUX_WORKSPACE_ID = WORKSPACE_ID;
}

function register(): Fake {
    const pi = createFakePi();
    cmuxStatusExtension(asExtensionAPI(pi));
    return pi;
}

// Mocked execs resolve in microtasks; a few macrotask turns drain the serial queue.
const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function handlerFor(pi: Fake, event: EventName): (event: unknown, ctx: unknown) => unknown {
    const handlers = pi.handlers.get(event) ?? [];
    expect(handlers.length).toBe(1);
    return handlers[0];
}

async function fire(pi: Fake, event: EventName, mode = "tui", payload: Record<string, unknown> = {}): Promise<void> {
    await handlerFor(pi, event)({ type: event, ...payload }, { mode, hasUI: false });
    await flush();
}

/** `windows[].workspaces[].panes[].surfaces[].title`, plus a foreign workspace that must be ignored. */
const treeJson = (panes: Array<Array<string | undefined>>): string =>
    JSON.stringify({
        windows: [
            {
                workspaces: [
                    { id: "OTHER", panes: [{ surfaces: [{ title: "foreign" }] }] },
                    {
                        id: WORKSPACE_ID,
                        panes: panes.map((titles) => ({
                            surface_count: titles.length,
                            surfaces: titles.map((title) => (title === undefined ? {} : { title })),
                        })),
                    },
                ],
            },
        ],
    });

/** exec mock that answers `cmux tree` with the current value of `tree()`. */
const mockExec = (pi: Fake, tree: () => string) =>
    vi.spyOn(pi, "exec").mockImplementation(async (_cmd: any, args: any) => ({
        ...OK_EXEC,
        stdout: args[0] === "tree" ? tree() : "",
    }));

const argsOf = (spy: { mock: { calls: unknown[][] } }): string[][] =>
    spy.mock.calls.map((call) => call[1] as string[]);
const tabCalls = (spy: { mock: { calls: unknown[][] } }): string[][] =>
    argsOf(spy).filter((a) => a[0] === "set-status" && a[1] === "pi-tabs");
const stateCalls = (spy: { mock: { calls: unknown[][] } }): string[][] =>
    argsOf(spy).filter((a) => a[1] === STATE_KEY);

describe("cmux sidebar pills", () => {
    beforeEach(() => {
        for (const k of ENV_KEYS) saved[k] = process.env[k];
        for (const k of ENV_KEYS) delete process.env[k];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmux-sidebar-"));
    });

    afterEach(async () => {
        await flush();
        for (const k of ENV_KEYS) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    describe("state pill", () => {
        it("AC1: session_start sets the idle state", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => "");
            await fire(pi, "session_start");
            expect(execSpy).toHaveBeenCalledWith("cmux", IDLE_ARGS, OPTS);
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS]);
        });

        it("AC1: agent_start sets the working state", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => "");
            await fire(pi, "agent_start");
            expect(stateCalls(execSpy)).toEqual([WORKING_ARGS]);
        });

        it("AC1: ui_prompt_start while running sets needs input, then flashes, then notifies", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => "");
            await fire(pi, "agent_start");
            execSpy.mockClear();
            await fire(pi, "ui_prompt_start");
            expect(argsOf(execSpy)).toEqual([
                NEEDS_INPUT_ARGS,
                ["trigger-flash"],
                ["notify", "--title", "π", "--body", "Needs input"],
            ]);
        });

        it("AC1: ui_prompt_end while running restores the working state", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => "");
            await fire(pi, "agent_start");
            await fire(pi, "ui_prompt_start");
            execSpy.mockClear();
            await fire(pi, "ui_prompt_end");
            expect(argsOf(execSpy)).toEqual([WORKING_ARGS]);
        });

        it("AC1: agent_end sets done via set-status and never clears the pill", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => "");
            await fire(pi, "session_start");
            await fire(pi, "agent_start");
            execSpy.mockClear();
            await fire(pi, "agent_end");
            expect(stateCalls(execSpy)).toEqual([DONE_ARGS]);
            expect(argsOf(execSpy).some((a) => a[0] === "clear-status")).toBe(false);
        });

        it("AC1: walks idle → working → needs input → working → done over one run", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => "");
            for (const event of ["session_start", "agent_start", "ui_prompt_start", "ui_prompt_end", "agent_end"] as const) {
                await fire(pi, event);
            }
            expect(stateCalls(execSpy).map((a) => a[2])).toEqual(["idle", "working", "needs input", "working", "done"]);
        });
    });

    describe("notification gating", () => {
        const NOTIFY_ARGS = ["notify", "--title", "π", "--body", "Needs input"];

        /** Runs one prompt-start in a pane carrying `env`, returns the exec calls. */
        const firePrompt = async (env: Record<string, string>): Promise<string[][]> => {
            enterCmux();
            for (const [k, v] of Object.entries(env)) process.env[k] = v;
            const pi = register();
            const execSpy = mockExec(pi, () => "");
            await fire(pi, "agent_start");
            execSpy.mockClear();
            await fire(pi, "ui_prompt_start");
            return argsOf(execSpy);
        };

        it("a plain worker sets the state and flashes but does not notify", async () => {
            const calls = await firePrompt({ CMUX_PI_HOOKS_DISABLED: "1" });
            expect(calls).toEqual([NEEDS_INPUT_ARGS, ["trigger-flash"]]);
        });

        it("a handsoff lead still notifies", async () => {
            const calls = await firePrompt({ CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_LEAD: "1" });
            expect(calls).toEqual([NEEDS_INPUT_ARGS, ["trigger-flash"], NOTIFY_ARGS]);
        });

        it("an orchestrator-role worker still notifies", async () => {
            const calls = await firePrompt({ CMUX_PI_HOOKS_DISABLED: "1", CMUX_PI_ROLE: "orchestrator" });
            expect(calls).toEqual([NEEDS_INPUT_ARGS, ["trigger-flash"], NOTIFY_ARGS]);
        });

        it("an unmarked human pane notifies", async () => {
            const calls = await firePrompt({});
            expect(calls).toEqual([NEEDS_INPUT_ARGS, ["trigger-flash"], NOTIFY_ARGS]);
        });
    });

    describe("shutdown", () => {
        it("AC2: session_shutdown clears the state pill and the tab pill", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => "");
            // The pill owner must exist: shutdown only cleans up an active session.
            await fire(pi, "session_start");
            await fire(pi, "session_shutdown");
            expect(execSpy).toHaveBeenCalledWith("cmux", ["clear-status", STATE_KEY], OPTS);
            expect(execSpy).toHaveBeenCalledWith(
                "cmux",
                ["clear-status", "pi-tabs", "--workspace", WORKSPACE_ID],
                OPTS,
            );
        });

        it("AC2: the session_shutdown promise resolves only after both clear-status calls ran", async () => {
            enterCmux();
            const pi = register();
            // The pill owner must exist: shutdown only cleans up an active session.
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start");
            execSpy.mockClear();
            const releases: Array<() => void> = [];
            execSpy.mockImplementation(
                () =>
                    new Promise((resolve) => {
                        releases.push(() => resolve(OK_EXEC));
                    }),
            );
            let settled = false;
            const done = Promise.resolve(handlerFor(pi, "session_shutdown")({ type: "session_shutdown" }, { mode: "tui", hasUI: false })).then(() => {
                settled = true;
            });
            try {
                await flush();
                expect(execSpy).toHaveBeenCalledTimes(1);
                expect(settled).toBe(false);
                releases[0]();
                await flush();
                expect(execSpy).toHaveBeenCalledTimes(2);
                expect(settled).toBe(false);
                releases[1]();
                await done;
                expect(settled).toBe(true);
                expect(argsOf(execSpy)).toEqual([
                    ["clear-status", STATE_KEY],
                    ["clear-status", "pi-tabs", "--workspace", WORKSPACE_ID],
                ]);
            } finally {
                // never leave the shared serial queue blocked for later tests
                for (const release of releases) release();
                execSpy.mockResolvedValue(OK_EXEC);
                await flush();
                for (const release of releases) release();
            }
        });
    });

    describe("tab-names pill", () => {
        it("AC3: session_start reads the workspace tree and sends the tab names", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a", "b"], ["c"]]));
            await fire(pi, "session_start");
            expect(execSpy).toHaveBeenCalledWith("cmux", TREE_ARGS, OPTS);
            expect(tabCalls(execSpy)).toEqual([tabsArgs("a · b · c")]);
        });

        it("AC3: agent_end refreshes the tab names", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a", "b"], ["c"]]));
            await fire(pi, "agent_start");
            await fire(pi, "agent_end");
            expect(execSpy).toHaveBeenCalledWith("cmux", TREE_ARGS, OPTS);
            expect(tabCalls(execSpy)).toEqual([tabsArgs("a · b · c")]);
        });

        it("AC3: session_start and set_pane_title send the tab pill only when its text changes", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a", "b"], ["c"]]));
            await fire(pi, "session_start");
            await pi.tools.get("set_pane_title")!.execute("id", { title: "a b" }, undefined, undefined, { mode: "tui" });
            await flush();
            expect(tabCalls(execSpy)).toEqual([tabsArgs("a · b · c")]);
        });

        it("AC3: agent_end re-sends an unchanged tab pill, restoring it after another session in the workspace cleared it", async () => {
            enterCmux();
            const pi = register();
            let tree = treeJson([["a", "b"], ["c"]]);
            const execSpy = mockExec(pi, () => tree);
            await fire(pi, "session_start");
            await fire(pi, "agent_start");
            await fire(pi, "agent_end");
            expect(tabCalls(execSpy)).toEqual([tabsArgs("a · b · c"), tabsArgs("a · b · c")]);

            tree = treeJson([["a", "renamed"], ["c"]]);
            await fire(pi, "agent_start");
            await fire(pi, "agent_end");
            expect(tabCalls(execSpy).at(-1)).toEqual(tabsArgs("a · renamed · c"));
        });

        it("AC3: set_pane_title refreshes the tab names after rename-tab", async () => {
            enterCmux();
            const pi = register();
            let tree = treeJson([["old"], ["c"]]);
            const execSpy = mockExec(pi, () => tree);
            await fire(pi, "session_start");
            const tool = pi.tools.get("set_pane_title");
            expect(tool).toBeDefined();
            tree = treeJson([["new title"], ["c"]]);
            execSpy.mockClear();
            await tool!.execute("id", { title: "new title" }, undefined, undefined, { mode: "tui" });
            await flush();
            const calls = argsOf(execSpy);
            const renameAt = calls.findIndex((a) => a[0] === "rename-tab");
            const lastTreeAt = calls.map((a) => a[0]).lastIndexOf("tree");
            const tabsAt = calls.findIndex((a) => a[0] === "set-status" && a[1] === "pi-tabs");
            expect(renameAt).toBeGreaterThanOrEqual(0);
            expect(lastTreeAt).toBeGreaterThan(renameAt);
            expect(tabsAt).toBeGreaterThan(lastTreeAt);
            expect(calls[tabsAt]).toEqual(tabsArgs("new title · c"));
        });

        it("AC3: skips empty titles, sanitizes control chars, and cuts names to 40 chars", async () => {
            enterCmux();
            const pi = register();
            const long = "z".repeat(60);
            const execSpy = mockExec(pi, () => treeJson([["a\u0007b", "", "   "], [undefined, "x\u202Ey", long]]));
            await fire(pi, "session_start");
            expect(tabCalls(execSpy)).toEqual([tabsArgs(`a b · xy · ${"z".repeat(40)}`)]);
        });

        it("AC3: a failing or unparsable tree call sends no tab pill", async () => {
            enterCmux();
            let pi = register();
            let execSpy = vi.spyOn(pi, "exec").mockImplementation(async (_cmd: any, args: any) => {
                if (args[0] === "tree") throw new Error("tree failed");
                return OK_EXEC;
            });
            await fire(pi, "session_start");
            expect(argsOf(execSpy).some((a) => a[0] === "tree")).toBe(true);
            expect(tabCalls(execSpy)).toEqual([]);

            pi = register();
            execSpy = mockExec(pi, () => "not json");
            await fire(pi, "session_start");
            expect(argsOf(execSpy).some((a) => a[0] === "tree")).toBe(true);
            expect(tabCalls(execSpy)).toEqual([]);
        });
    });

    describe("auto title", () => {
        const LONG_NAME = "Investigate manual read approval for subagent orchestrator";
        const renameCalls = (spy: { mock: { calls: unknown[][] } }): string[][] =>
            argsOf(spy).filter((a) => a[0] === "rename-tab");
        const renamedTo = (title: string): string[] => ["rename-tab", "--surface", SURFACE_ID, "--title", title];

        it("AC6: session_info_changed renames the tab to the short session name", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a"]]));
            await fire(pi, "session_start");
            await fire(pi, "session_info_changed", "tui", { name: LONG_NAME });
            expect(renameCalls(execSpy)).toEqual([renamedTo("Investigate manual read approval")]);
        });

        it("AC6: renames the workspace too when the pane is alone in it", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a"]]));
            await fire(pi, "session_info_changed", "tui", { name: LONG_NAME });
            expect(argsOf(execSpy)).toContainEqual([
                "workspace",
                "rename",
                WORKSPACE_ID,
                "--title",
                "Investigate manual read approval",
            ]);
        });

        it("AC6: the word rule caps at 4 words and stops before filler words", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a"], ["b"]]));
            const cases: Array<[string, string]> = [
                ["Integrate mate-cli into pi coding agent as optional extension", "Integrate mate-cli"],
                ["Review iqRouter model session log for improvements", "Review iqRouter model session"],
                ["For loop bug", "For loop bug"],
                ["Plan for cmux tab naming", "Plan cmux tab naming"],
                ["Review of the login flow", "Review the login flow"],
                ["Fix the flaky test.", "Fix the flaky test"],
                [
                    "Refactor authentication middleware configuration loader",
                    "Refactor authentication middleware",
                ],
            ];
            for (const [name, short] of cases) {
                execSpy.mockClear();
                await fire(pi, "session_info_changed", "tui", { name });
                expect(renameCalls(execSpy)).toEqual([renamedTo(short)]);
            }
        });

        it("AC6: session_start applies the short title of an already named session", async () => {
            enterCmux();
            const pi = register();
            pi.getSessionName = () => LONG_NAME;
            const execSpy = mockExec(pi, () => treeJson([["a"]]));
            await fire(pi, "session_start");
            expect(renameCalls(execSpy)).toEqual([renamedTo("Investigate manual read approval")]);
        });

        it("AC6: a reload keeps the current tab title", async () => {
            enterCmux();
            const pi = register();
            pi.getSessionName = () => LONG_NAME;
            const execSpy = mockExec(pi, () => treeJson([["a"]]));
            await fire(pi, "session_start", "tui", { reason: "reload" });
            expect(renameCalls(execSpy)).toEqual([]);
        });

        it("AC6: after set_pane_title, session_info_changed does not rename", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a"]]));
            await fire(pi, "session_start");
            await pi.tools.get("set_pane_title")!.execute("id", { title: "my title" }, undefined, undefined, { mode: "tui" });
            await flush();
            execSpy.mockClear();
            await fire(pi, "session_info_changed", "tui", { name: LONG_NAME });
            expect(renameCalls(execSpy)).toEqual([]);
        });

        it("AC6: a cleared name or print mode sends no rename", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a"]]));
            await fire(pi, "session_info_changed", "tui", { name: undefined });
            await fire(pi, "session_info_changed", "print", { name: LONG_NAME });
            expect(execSpy).not.toHaveBeenCalled();
        });
    });

    describe("ticket IDs in titles", () => {
        const renameCalls = (spy: { mock: { calls: unknown[][] } }): string[][] =>
            argsOf(spy).filter((a) => a[0] === "rename-tab");
        const renamedTo = (title: string): string[] => ["rename-tab", "--surface", SURFACE_ID, "--title", title];
        const GIT_ARGS = ["rev-parse", "--abbrev-ref", "HEAD"];

        /** exec mock: `git` answers with the branch (or fails), cmux `tree` with two panes. */
        const mockBranch = (pi: Fake, branch: string | { code: number } | Error = "main") =>
            vi.spyOn(pi, "exec").mockImplementation(async (cmd: any, args: any) => {
                if (cmd === "git") {
                    if (branch instanceof Error) throw branch;
                    if (typeof branch !== "string") return { ...OK_EXEC, code: branch.code };
                    return { ...OK_EXEC, stdout: `${branch}\n` };
                }
                return { ...OK_EXEC, stdout: args[0] === "tree" ? treeJson([["a"], ["b"]]) : "" };
            });
        const prompt = (pi: Fake, text: string, source = "interactive") => fire(pi, "input", "tui", { text, source });
        const named = (pi: Fake, name: string) => fire(pi, "session_info_changed", "tui", { name });
        const setTitle = async (pi: Fake, title: string) => {
            await pi.tools.get("set_pane_title")!.execute("id", { title }, undefined, undefined, { mode: "tui" });
            await flush();
        };

        it("puts a prompt's ticket ID in front of the subject once a subject exists", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockBranch(pi);
            await fire(pi, "session_start");
            await prompt(pi, "Fix ABC-123 please");
            expect(renameCalls(execSpy)).toEqual([]);
            await named(pi, "Fix login redirect");
            expect(renameCalls(execSpy)).toEqual([renamedTo("ABC-123 Fix login redirect")]);
        });

        it("takes the ID from the session name without repeating it", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockBranch(pi);
            await fire(pi, "session_start");
            await named(pi, "Fix ABC-123 login redirect");
            expect(renameCalls(execSpy)).toEqual([renamedTo("ABC-123 Fix login redirect")]);
        });

        it("reads the branch ID in the session folder, and a prompt ID wins over it", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockBranch(pi, "feature/XYZ-9-foo");
            await handlerFor(pi, "session_start")({ type: "session_start" }, { mode: "tui", hasUI: false, cwd: "/repo" });
            await flush();
            expect(execSpy).toHaveBeenCalledWith("git", GIT_ARGS, { timeout: 3000, cwd: "/repo" });
            await named(pi, "Fix login redirect");
            await prompt(pi, "see ABC-1");
            expect(renameCalls(execSpy)).toEqual([
                renamedTo("XYZ-9 Fix login redirect"),
                renamedTo("ABC-1 Fix login redirect"),
            ]);
        });

        it("keeps the first prompt ID and sends an unchanged title only once", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockBranch(pi);
            await fire(pi, "session_start");
            await prompt(pi, "Fix ABC-123");
            await named(pi, "Fix login redirect");
            await prompt(pi, "like ABC-99 did");
            await named(pi, "Fix login redirect");
            expect(renameCalls(execSpy)).toEqual([renamedTo("ABC-123 Fix login redirect")]);
        });

        it("keeps ID plus subject within 40 chars by dropping whole words", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockBranch(pi);
            await fire(pi, "session_start");
            await prompt(pi, "PROJ-12345");
            await named(pi, "Refactor authentication middleware configuration");
            expect(renameCalls(execSpy)).toEqual([renamedTo("PROJ-12345 Refactor authentication")]);
        });

        it("ignores version names, UUIDs, and messages from extensions", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockBranch(pi);
            await fire(pi, "session_start");
            await prompt(pi, "use UTF-8 and SHA-256");
            await prompt(pi, "surface DEADBEEF-0000-4000-8000-000000000001");
            await prompt(pi, "ABC-1", "extension");
            await named(pi, "Fix login redirect");
            expect(renameCalls(execSpy)).toEqual([renamedTo("Fix login redirect")]);
        });

        it("after a reload, renames nothing until a subject arrives", async () => {
            enterCmux();
            const pi = register();
            pi.getSessionName = () => "Fix login redirect";
            const execSpy = mockBranch(pi, "feature/XYZ-9-foo");
            await fire(pi, "session_start", "tui", { reason: "reload" });
            await prompt(pi, "Fix ABC-1");
            expect(renameCalls(execSpy)).toEqual([]);
        });

        it("set_pane_title refuses a one-word subject and sets or switches the ID", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockBranch(pi);
            await fire(pi, "session_start");
            execSpy.mockClear();
            await expect(setTitle(pi, "Plan")).rejects.toThrow(/2 words/);
            await expect(setTitle(pi, "ABC-123 Plan")).rejects.toThrow(/2 words/);
            expect(execSpy).not.toHaveBeenCalled();
            await setTitle(pi, "ABC-123 Fix login");
            await setTitle(pi, "XYZ-9 Fix login");
            expect(renameCalls(execSpy)).toEqual([renamedTo("ABC-123 Fix login"), renamedTo("XYZ-9 Fix login")]);
        });

        it("strips brackets and a colon around the ID", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockBranch(pi);
            await fire(pi, "session_start");
            await named(pi, "[ABC-123] Fix login redirect");
            await expect(setTitle(pi, "ABC-123: Plan")).rejects.toThrow(/2 words/);
            await setTitle(pi, "(ABC-123): Fix login");
            expect(renameCalls(execSpy)).toEqual([
                renamedTo("ABC-123 Fix login redirect"),
                renamedTo("ABC-123 Fix login"),
            ]);
        });

        it("treats an over-long number as no ID", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockBranch(pi);
            await fire(pi, "session_start");
            await prompt(pi, "see ABC-1234567890123456789");
            await named(pi, "Fix login redirect");
            expect(renameCalls(execSpy)).toEqual([renamedTo("Fix login redirect")]);
        });

        it("a new session drops the previous branch ID before its own git read returns", async () => {
            enterCmux();
            const pi = register();
            let answerGit: (branch: string) => void = () => {};
            let gitCalls = 0;
            const execSpy = vi.spyOn(pi, "exec").mockImplementation(async (cmd: any, args: any) => {
                if (cmd === "git") {
                    gitCalls++;
                    if (gitCalls === 1) return { ...OK_EXEC, stdout: "feature/XYZ-9-foo\n" };
                    return new Promise((resolve) => {
                        answerGit = (branch) => resolve({ ...OK_EXEC, stdout: `${branch}\n` });
                    });
                }
                return { ...OK_EXEC, stdout: args[0] === "tree" ? treeJson([["a"], ["b"]]) : "" };
            });
            await fire(pi, "session_start");
            pi.getSessionName = () => "Fix login redirect";
            execSpy.mockClear();
            await fire(pi, "session_start", "tui", { reason: "resume" });
            await prompt(pi, "hello");
            answerGit("main");
            await flush();
            expect(renameCalls(execSpy)).toEqual([renamedTo("Fix login redirect")]);
        });

        it("a failing git call gives no ID and still applies the subject", async () => {
            for (const failure of [{ code: 128 }, new Error("git missing")]) {
                enterCmux();
                const pi = register();
                pi.getSessionName = () => "Fix login redirect";
                const execSpy = mockBranch(pi, failure);
                await expect(fire(pi, "session_start")).resolves.toBeUndefined();
                expect(renameCalls(execSpy)).toEqual([renamedTo("Fix login redirect")]);
            }
        });
    });

    describe("stale pill cleanup", () => {
        const LIVE = "AAAAAAAA-0000-4000-8000-000000000001";
        const GONE = "BBBBBBBB-0000-4000-8000-000000000002";
        const SELF = "CCCCCCCC-0000-4000-8000-000000000003";
        const LIST_ARGS = ["list-status", "--workspace", WORKSPACE_ID];
        const UUID_TREE_ARGS = ["--id-format", "uuids", "tree", "--workspace", WORKSPACE_ID, "--json"];
        const STATUS = [
            "program_status=pi · task icon=bolt.fill priority=2",
            "pi=Running icon=bolt.fill color=#4C8DFF",
            `pi-${SELF}=idle icon=moon.zzz color=#8e8e93`,
            `pi-${LIVE}=working icon=sparkle color=#ff9500`,
            `pi-${GONE}=running icon=sparkle color=#ff9500`,
            `cache-clock-${GONE}=cache 60m icon=clock`,
            "pi-tabs=a · b icon=rectangle.stack",
        ].join("\n");
        const uuidTree = (ids: string[]): string =>
            JSON.stringify({
                windows: [{ workspaces: [{ id: WORKSPACE_ID, panes: [{ surfaces: ids.map((id) => ({ id })) }] }] }],
            });
        const mockCleanup = (pi: Fake, answers: { status?: string; tree?: string; failList?: boolean }) =>
            vi.spyOn(pi, "exec").mockImplementation(async (_cmd: any, args: any) => {
                if (args[0] === "list-status") {
                    if (answers.failList) throw new Error("list failed");
                    return { ...OK_EXEC, stdout: answers.status ?? "" };
                }
                if (args[0] === "--id-format") return { ...OK_EXEC, stdout: answers.tree ?? "" };
                return OK_EXEC;
            });
        const clearCalls = (spy: { mock: { calls: unknown[][] } }): string[][] =>
            argsOf(spy).filter((a) => a[0] === "clear-status");

        it("AC7: session_start clears pi-<uuid> pills whose tab is gone and keeps everything else", async () => {
            enterCmux();
            process.env.CMUX_SURFACE_ID = SELF;
            const pi = register();
            const execSpy = mockCleanup(pi, { status: STATUS, tree: uuidTree([SELF, LIVE]) });
            await fire(pi, "session_start");
            expect(execSpy).toHaveBeenCalledWith("cmux", LIST_ARGS, OPTS);
            expect(execSpy).toHaveBeenCalledWith("cmux", UUID_TREE_ARGS, OPTS);
            expect(clearCalls(execSpy)).toEqual([["clear-status", `pi-${GONE}`, "--workspace", WORKSPACE_ID]]);
        });

        it("AC7: clears nothing when the tree does not list the caller's own tab", async () => {
            enterCmux();
            process.env.CMUX_SURFACE_ID = SELF;
            const pi = register();
            const execSpy = mockCleanup(pi, { status: STATUS, tree: uuidTree([LIVE]) });
            await fire(pi, "session_start");
            expect(clearCalls(execSpy)).toEqual([]);
        });

        it("AC7: an unparsable tree or a failing list-status clears nothing", async () => {
            enterCmux();
            process.env.CMUX_SURFACE_ID = SELF;
            let pi = register();
            let execSpy = mockCleanup(pi, { status: STATUS, tree: "not json" });
            await fire(pi, "session_start");
            expect(clearCalls(execSpy)).toEqual([]);

            pi = register();
            execSpy = mockCleanup(pi, { failList: true, tree: uuidTree([SELF]) });
            await fire(pi, "session_start");
            expect(clearCalls(execSpy)).toEqual([]);
        });
    });

    describe("cmux gate", () => {
        const fireAll = async (pi: Fake, mode = "tui"): Promise<void> => {
            for (const event of ALL_EVENTS) await fire(pi, event, mode);
        };

        it("AC4: no CMUX_SOCKET_PATH → zero exec calls for every event", async () => {
            enterCmux();
            delete process.env.CMUX_SOCKET_PATH;
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a"]]));
            await fireAll(pi);
            expect(execSpy).not.toHaveBeenCalled();
        });

        it("AC4: socket file missing → zero exec calls for every event", async () => {
            enterCmux();
            process.env.CMUX_SOCKET_PATH = path.join(tmpDir, "missing-sock");
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a"]]));
            await fireAll(pi);
            expect(execSpy).not.toHaveBeenCalled();
        });

        it("AC4: print mode → zero exec calls for every event", async () => {
            enterCmux();
            const pi = register();
            const execSpy = mockExec(pi, () => treeJson([["a"]]));
            await fireAll(pi, "print");
            expect(execSpy).not.toHaveBeenCalled();
        });

        it("AC4: a rejecting exec never makes a handler throw", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockRejectedValue(new Error("no cmux socket"));
            for (const event of ALL_EVENTS) {
                await expect(fire(pi, event)).resolves.toBeUndefined();
            }
            expect(execSpy).toHaveBeenCalled();
            expect(argsOf(execSpy).some((a) => a[0] === "clear-status")).toBe(true);
        });
    });

    describe("sidebar config doc", () => {
        it("AC5: the reference doc's json block hides the message and the branch + path line", () => {
            const doc = fs.readFileSync(path.join(__dirname, "..", "docs", "reference", "cmux-sidebar.md"), "utf8");
            const match = doc.match(/```json\s*\n([\s\S]*?)```/);
            expect(match).not.toBeNull();
            const config = JSON.parse(match![1]) as { sidebar?: Record<string, unknown> };
            expect(config.sidebar?.showNotificationMessage).toBe(false);
            expect(config.sidebar?.showBranchDirectory).toBe(false);
            expect(config.sidebar?.pathLastSegmentOnly).toBe(true);
            expect(doc).toContain("showAgentActivity");
        });

        it("AC5: the pill table lists the subagent states and the count rule", () => {
            const doc = fs.readFileSync(path.join(__dirname, "..", "docs", "reference", "cmux-sidebar.md"), "utf8");
            expect(doc).toContain("| `pi-<surface id>` | `agents (N)` | `person.2.fill` | `#0a84ff` |");
            expect(doc).toContain("| `pi-<surface id>` | `done` | `checkmark.circle.fill` | `#34c759` |");
            expect(doc).toContain("| `pi-<surface id>` | `failed` | `xmark.circle.fill` | `#ff3b30` |");
            expect(doc).toMatch(/\| `idle` \| `moon\.zzz` \| `#8e8e93` \| Session start; your typed input/);
            expect(doc).toContain("counts running (not queued) agents");
            expect(doc).toContain("resets on session start or reload");
        });
    });
});
