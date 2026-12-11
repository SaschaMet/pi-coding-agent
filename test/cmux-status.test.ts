import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cmuxStatusExtension from "../.pi/extensions/cmux-status.ts";
import * as cmuxStatusModule from "../.pi/extensions/cmux-status.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

const SURFACE_ID = "TEST-SURFACE-1";
const OK_EXEC = { stdout: "", stderr: "", code: 0, killed: false };
const ENV_KEYS = [
    "CMUX_SURFACE_ID",
    "CMUX_SOCKET_PATH",
    "CMUX_WORKSPACE_ID",
    "CMUX_PI_ROLE",
    "CMUX_PI_HOOKS_DISABLED",
    "CMUX_PI_LEAD",
] as const;
const saved: Record<string, string | undefined> = {};
let tmpDir = "";

/** Live cmux terminal without a workspace id, so no tab-names refresh joins the calls. */
function enterCmux(): void {
    const socket = path.join(tmpDir, "sock");
    fs.writeFileSync(socket, "");
    process.env.CMUX_SOCKET_PATH = socket;
    process.env.CMUX_SURFACE_ID = SURFACE_ID;
}

type Fake = ReturnType<typeof createFakePi>;

/** Register the extension on a fresh fake pi carrying a live event bus. */
function register(): Fake {
    const pi = createFakePi();
    // The fake ships a no-op `events` stub; the subagent lifecycle channels
    // need a bus the test can emit on.
    const handlers = new Map<string, Array<(data: unknown) => void>>();
    pi.events = {
        on: (channel: string, handler: (data: unknown) => void) => {
            handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
        },
        off: () => undefined,
        emit: (channel: string, data: unknown) => {
            for (const handler of handlers.get(channel) ?? []) handler(data);
        },
    };
    cmuxStatusExtension(asExtensionAPI(pi));
    return pi;
}

async function fire(
    pi: Fake,
    event:
        | "session_start"
        | "session_info_changed"
        | "agent_start"
        | "agent_end"
        | "ui_prompt_start"
        | "ui_prompt_end"
        | "input",
    mode: string,
    payload: Record<string, unknown> = {},
): Promise<void> {
    const handlers = pi.handlers.get(event) ?? [];
    expect(handlers.length).toBe(1);
    await handlers[0]({ type: event, ...payload }, { mode, hasUI: false });
    // exec calls may be chained onto a serial queue; let it drain
    await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Emits one event on the fake's bus; the stub type erases the real signature. */
async function emitEvent(pi: Fake, channel: string, payload: Record<string, unknown>): Promise<void> {
    (pi.events as { emit: (channel: string, data: unknown) => void }).emit(channel, payload);
    await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Every set-status call for the state pill, in order. */
const stateCalls = (execSpy: { mock: { calls: readonly unknown[][] } }): string[][] =>
    execSpy.mock.calls
        .map(([, args]) => args as string[])
        .filter((args) => args[0] === "set-status" && args[1] === `pi-${SURFACE_ID}`);

const WORKING_ARGS = [
    "set-status",
    `pi-${SURFACE_ID}`,
    "working",
    "--icon",
    "sparkle",
    "--color",
    "#ff9500",
];
const NEEDS_INPUT_ARGS = [
    "set-status",
    `pi-${SURFACE_ID}`,
    "needs input",
    "--icon",
    "bell.fill",
    "--color",
    "#ff3b30",
];
const IDLE_ARGS = ["set-status", `pi-${SURFACE_ID}`, "idle", "--icon", "moon.zzz", "--color", "#8e8e93"];
const DONE_ARGS = ["set-status", `pi-${SURFACE_ID}`, "done", "--icon", "checkmark.circle.fill", "--color", "#34c759"];
const FAILED_ARGS = ["set-status", `pi-${SURFACE_ID}`, "failed", "--icon", "xmark.circle.fill", "--color", "#ff3b30"];
const agentsArgs = (count: number): string[] => [
    "set-status",
    `pi-${SURFACE_ID}`,
    `agents (${count})`,
    "--icon",
    "person.2.fill",
    "--color",
    "#0a84ff",
];
const OPTS = { timeout: 3000 };

describe("cmux-status extension", () => {
    beforeEach(() => {
        for (const k of ENV_KEYS) saved[k] = process.env[k];
        for (const k of ENV_KEYS) delete process.env[k];
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmux-status-"));
    });

    afterEach(() => {
        for (const k of ENV_KEYS) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
        tmpDir = "";
        vi.restoreAllMocks();
    });

    it("sets the per-pane working badge on agent_start in tui mode", async () => {
        enterCmux();
        const pi = register();
        const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
        await fire(pi, "agent_start", "tui");
        expect(execSpy).toHaveBeenCalledTimes(1);
        expect(execSpy).toHaveBeenCalledWith("cmux", WORKING_ARGS, { timeout: 3000 });
    });

    it("sets the per-pane badge to done on agent_end in tui mode", async () => {
        enterCmux();
        const pi = register();
        const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
        await fire(pi, "session_start", "tui");
        await fire(pi, "agent_end", "tui");
        expect(execSpy).toHaveBeenCalledWith("cmux", DONE_ARGS, { timeout: 3000 });
        expect(execSpy.mock.calls.some(([, a]) => (a as string[])[0] === "clear-status")).toBe(false);
    });

    it("makes no call when CMUX_SURFACE_ID is missing", async () => {
        enterCmux();
        delete process.env.CMUX_SURFACE_ID;
        const pi = register();
        const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
        await fire(pi, "agent_start", "tui");
        await fire(pi, "agent_end", "tui");
        expect(execSpy).not.toHaveBeenCalled();
    });

    it("stays silent in print mode (subagent sessions)", async () => {
        enterCmux();
        const pi = register();
        const execSpy = vi.spyOn(pi, "exec");
        await fire(pi, "agent_start", "print");
        await fire(pi, "agent_end", "print");
        expect(execSpy).not.toHaveBeenCalled();
    });

    it("survives a failing cmux exec without throwing", async () => {
        enterCmux();
        const pi = register();
        vi.spyOn(pi, "exec").mockRejectedValue(new Error("no cmux socket"));
        await expect(fire(pi, "agent_start", "tui")).resolves.toBeUndefined();
        await expect(fire(pi, "agent_end", "tui")).resolves.toBeUndefined();
    });

    it("registers the handlers only once per pi instance", () => {
        const pi = register();
        cmuxStatusExtension(asExtensionAPI(pi));
        expect(pi.handlers.get("agent_start")?.length).toBe(1);
        expect(pi.handlers.get("agent_end")?.length).toBe(1);
        expect(pi.handlers.get("session_shutdown")?.length).toBe(1);
    });

    describe("needs-input indicator", () => {
        it("runs set-status, trigger-flash, notify in order on ui_prompt_start", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "agent_start", "tui");
            execSpy.mockClear();
            await fire(pi, "ui_prompt_start", "tui");
            expect(execSpy).toHaveBeenCalledTimes(3);
            expect(execSpy).toHaveBeenNthCalledWith(1, "cmux", NEEDS_INPUT_ARGS, OPTS);
            expect(execSpy).toHaveBeenNthCalledWith(2, "cmux", ["trigger-flash"], OPTS);
            expect(execSpy).toHaveBeenNthCalledWith(
                3,
                "cmux",
                ["notify", "--title", "π", "--body", "Needs input"],
                OPTS,
            );
        });

        it("alerts on every prompt in one run", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "agent_start", "tui");
            await fire(pi, "ui_prompt_start", "tui");
            await fire(pi, "ui_prompt_end", "tui");
            await fire(pi, "ui_prompt_start", "tui");
            const cmds = execSpy.mock.calls.map((c) => (c[1] as string[])[0]);
            expect(cmds.filter((c) => c === "trigger-flash").length).toBe(2);
            expect(cmds.filter((c) => c === "notify").length).toBe(2);
        });

        it("ignores a late ui_prompt_start after agent_end", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "agent_start", "tui");
            await fire(pi, "agent_end", "tui");
            execSpy.mockClear();
            await fire(pi, "ui_prompt_start", "tui");
            expect(execSpy).not.toHaveBeenCalled();
        });

        it("keeps the working state on a repeated agent_start", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "agent_start", "tui");
            await fire(pi, "agent_start", "tui");
            execSpy.mockClear();
            await fire(pi, "ui_prompt_start", "tui");
            expect(execSpy).toHaveBeenCalledTimes(3);
        });

        it("makes no prompt calls when CMUX_SURFACE_ID is unset", async () => {
            enterCmux();
            delete process.env.CMUX_SURFACE_ID;
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "agent_start", "tui");
            await fire(pi, "ui_prompt_start", "tui");
            await fire(pi, "ui_prompt_end", "tui");
            expect(execSpy).not.toHaveBeenCalled();
        });

        it("survives a failing exec on the prompt events", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "agent_start", "tui");
            execSpy.mockClear();
            execSpy.mockRejectedValue(new Error("no cmux socket"));
            await expect(fire(pi, "ui_prompt_start", "tui")).resolves.toBeUndefined();
            await expect(fire(pi, "ui_prompt_end", "tui")).resolves.toBeUndefined();
            // behavior must exist, not just not throw
            expect(execSpy).toHaveBeenCalled();
        });

        it("runs execs serially: the second waits for the first", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            let release: (v: typeof OK_EXEC) => void = () => {};
            execSpy.mockImplementationOnce(
                () => new Promise<typeof OK_EXEC>((resolve) => (release = resolve)),
            );
            await fire(pi, "agent_start", "tui");
            await fire(pi, "agent_end", "tui");
            // session_start sent idle and read the branch; the working write hangs.
            expect(execSpy).toHaveBeenCalledTimes(3);
            release(OK_EXEC);
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(execSpy).toHaveBeenCalledTimes(4);
            expect(execSpy).toHaveBeenNthCalledWith(4, "cmux", DONE_ARGS, OPTS);
        });

        it("restores the working badge on ui_prompt_end", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "agent_start", "tui");
            await fire(pi, "ui_prompt_start", "tui");
            execSpy.mockClear();
            await fire(pi, "ui_prompt_end", "tui");
            expect(execSpy).toHaveBeenCalledTimes(1);
            expect(execSpy).toHaveBeenCalledWith("cmux", WORKING_ARGS, OPTS);
        });

        it("does nothing for prompt events while the agent is idle", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "ui_prompt_start", "tui");
            await fire(pi, "ui_prompt_end", "tui");
            expect(execSpy).not.toHaveBeenCalled();
        });

        it("ends done when agent_end precedes ui_prompt_end", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await fire(pi, "agent_start", "tui");
            await fire(pi, "ui_prompt_start", "tui");
            await fire(pi, "agent_end", "tui");
            await fire(pi, "ui_prompt_end", "tui");
            const badge = execSpy.mock.calls
                .map(([, a]) => a as string[])
                .filter((a) => a[1] === `pi-${SURFACE_ID}`);
            expect(badge[badge.length - 1]).toEqual(DONE_ARGS);
        });

        it("stays silent for prompt events in print mode", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "agent_start", "print");
            await fire(pi, "ui_prompt_start", "print");
            await fire(pi, "ui_prompt_end", "print");
            expect(execSpy).not.toHaveBeenCalled();
        });

        it("registers the prompt handlers only once per pi instance", () => {
            const pi = register();
            cmuxStatusExtension(asExtensionAPI(pi));
            expect(pi.handlers.get("ui_prompt_start")?.length).toBe(1);
            expect(pi.handlers.get("ui_prompt_end")?.length).toBe(1);
        });
    });

    describe("subagent pills", () => {
        it("shows agents (1) on agent_end while one subagent runs", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await fire(pi, "agent_start", "tui");
            await emitEvent(pi, "subagents:started", { id: "a" });
            await fire(pi, "agent_end", "tui");
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, WORKING_ARGS, agentsArgs(1)]);
        });

        it("counts every running subagent and waits for the last one", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await fire(pi, "agent_start", "tui");
            await emitEvent(pi, "subagents:started", { id: "a" });
            await emitEvent(pi, "subagents:started", { id: "b" });
            await fire(pi, "agent_end", "tui");
            await emitEvent(pi, "subagents:completed", { id: "a" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, WORKING_ARGS, agentsArgs(2), agentsArgs(1)]);
            await emitEvent(pi, "subagents:completed", { id: "b" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, WORKING_ARGS, agentsArgs(2), agentsArgs(1), DONE_ARGS]);
        });

        it("shows done when the last running subagent completes", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await fire(pi, "agent_start", "tui");
            await emitEvent(pi, "subagents:started", { id: "a" });
            await fire(pi, "agent_end", "tui");
            await emitEvent(pi, "subagents:completed", { id: "a" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, WORKING_ARGS, agentsArgs(1), DONE_ARGS]);
        });

        it("shows failed when the last running subagent fails", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await fire(pi, "agent_start", "tui");
            await emitEvent(pi, "subagents:started", { id: "a" });
            await fire(pi, "agent_end", "tui");
            await emitEvent(pi, "subagents:failed", { id: "a" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, WORKING_ARGS, agentsArgs(1), FAILED_ARGS]);
        });

        it("a typed reply turns done into idle", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await fire(pi, "agent_start", "tui");
            await fire(pi, "agent_end", "tui");
            await fire(pi, "input", "tui", { text: "thanks", source: "interactive" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, WORKING_ARGS, DONE_ARGS, IDLE_ARGS]);
        });

        it("a typed reply turns failed into idle and forgets the failure", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await emitEvent(pi, "subagents:started", { id: "a" });
            await emitEvent(pi, "subagents:failed", { id: "a" });
            await fire(pi, "input", "tui", { text: "retry", source: "interactive" });
            // The forgotten failure settles into done, not failed.
            await emitEvent(pi, "subagents:completed", { id: "unrelated" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, agentsArgs(1), FAILED_ARGS, IDLE_ARGS, DONE_ARGS]);
        });

        it("a typed reply forgets a failure while agents still run", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await fire(pi, "agent_start", "tui");
            await emitEvent(pi, "subagents:started", { id: "a" });
            await emitEvent(pi, "subagents:started", { id: "b" });
            await fire(pi, "agent_end", "tui");
            await emitEvent(pi, "subagents:failed", { id: "a" });
            await fire(pi, "input", "tui", { text: "ack", source: "interactive" });
            await emitEvent(pi, "subagents:completed", { id: "b" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, WORKING_ARGS, agentsArgs(2), agentsArgs(1), DONE_ARGS]);
        });

        it("extension-sourced input (the completion nudge) does not clear done", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await fire(pi, "agent_start", "tui");
            await emitEvent(pi, "subagents:started", { id: "a" });
            await fire(pi, "agent_end", "tui");
            await emitEvent(pi, "subagents:completed", { id: "a" });
            await fire(pi, "input", "tui", { text: "background agent finished", source: "extension" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, WORKING_ARGS, agentsArgs(1), DONE_ARGS]);
        });

        it("subagent events during a run do not overwrite working or needs input", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await fire(pi, "agent_start", "tui");
            await emitEvent(pi, "subagents:started", { id: "a" });
            await emitEvent(pi, "subagents:completed", { id: "a" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, WORKING_ARGS]);
            execSpy.mockClear();
            await fire(pi, "ui_prompt_start", "tui");
            await emitEvent(pi, "subagents:failed", { id: "a" });
            expect(stateCalls(execSpy)).toEqual([NEEDS_INPUT_ARGS]);
        });

        it("writes nothing in print mode (subagent child sessions)", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "print");
            await emitEvent(pi, "subagents:started", { id: "a" });
            await emitEvent(pi, "subagents:failed", { id: "a" });
            expect(execSpy).not.toHaveBeenCalled();
        });

        it("ignores subagents:created: queued agents are not counted", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await emitEvent(pi, "subagents:created", { id: "queued" });
            await fire(pi, "agent_end", "tui");
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, DONE_ARGS]);
        });

        it("ignores a subagent event without an id", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await emitEvent(pi, "subagents:started", {});
            await emitEvent(pi, "subagents:completed", {});
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, DONE_ARGS]);
        });

        it("settle sends no second write for an unchanged label", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await emitEvent(pi, "subagents:started", { id: "a" });
            // An end event for an unknown id leaves the count at one.
            await emitEvent(pi, "subagents:completed", { id: "unrelated" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, agentsArgs(1)]);
        });

        it("session_start resets the running set and the failure", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await emitEvent(pi, "subagents:started", { id: "a" });
            await emitEvent(pi, "subagents:failed", { id: "a" });
            await fire(pi, "session_start", "tui", { reason: "reload" });
            expect(stateCalls(execSpy)).toEqual([IDLE_ARGS, agentsArgs(1), FAILED_ARGS, IDLE_ARGS]);
            await fire(pi, "agent_end", "tui");
            expect(stateCalls(execSpy).at(-1)).toEqual(DONE_ARGS);
        });
    });

    describe("periodic re-assertion", () => {
        const REASSERT_MS = 30_000;

        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        /** Fires one handler, then drains the exec queue without real timers. */
        const fireEvent = async (
            pi: Fake,
            event: string,
            mode: string,
            payload: Record<string, unknown> = {},
        ): Promise<void> => {
            const handlers = pi.handlers.get(event) ?? [];
            expect(handlers.length).toBe(1);
            await handlers[0]({ type: event, ...payload }, { mode, hasUI: false });
            await vi.advanceTimersByTimeAsync(0);
        };

        /** Emits one subagent event on the fake's bus, then drains the queue. */
        const emitSubagent = async (pi: Fake, channel: string, payload: Record<string, unknown>): Promise<void> => {
            (pi.events as { emit: (channel: string, data: unknown) => void }).emit(channel, payload);
            await vi.advanceTimersByTimeAsync(0);
        };

        /** The state text of every set-status call, in order ("idle", "working", …). */
        const stateTexts = (execSpy: { mock: { calls: readonly unknown[][] } }): string[] =>
            execSpy.mock.calls
                .map(([, args]) => args as string[])
                .filter((args) => args[0] === "set-status")
                .map((args) => args[2]);

        it("re-sends the idle state every 30 seconds after session start", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "session_start", "tui");
            expect(stateTexts(execSpy)).toEqual(["idle"]);
            await vi.advanceTimersByTimeAsync(REASSERT_MS);
            expect(stateTexts(execSpy)).toEqual(["idle", "idle"]);
            await vi.advanceTimersByTimeAsync(REASSERT_MS);
            expect(stateTexts(execSpy)).toEqual(["idle", "idle", "idle"]);
        });

        it("re-sends the working state while the agent runs", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "session_start", "tui");
            await fireEvent(pi, "agent_start", "tui");
            await vi.advanceTimersByTimeAsync(REASSERT_MS);
            expect(stateTexts(execSpy)).toEqual(["idle", "working", "working"]);
        });

        it("re-sends the agents (N) state while subagents run", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "session_start", "tui");
            await emitSubagent(pi, "subagents:started", { id: "a" });
            await vi.advanceTimersByTimeAsync(REASSERT_MS);
            expect(stateTexts(execSpy)).toEqual(["idle", "agents (1)", "agents (1)"]);
        });

        it("stops re-asserting after session shutdown", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "session_start", "tui");
            await vi.advanceTimersByTimeAsync(REASSERT_MS);
            expect(stateTexts(execSpy)).toEqual(["idle", "idle"]);
            await fireEvent(pi, "session_shutdown", "tui");
            expect(execSpy.mock.calls.some(([, a]) => (a as string[])[0] === "clear-status")).toBe(true);
            execSpy.mockClear();
            await vi.advanceTimersByTimeAsync(3 * REASSERT_MS);
            expect(execSpy).not.toHaveBeenCalled();
        });

        it("a print-mode child's shutdown does not stop the owner's reassert", async () => {
            enterCmux();
            const piA = register();
            const execSpyA = vi.spyOn(piA, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(piA, "session_start", "tui");
            expect(stateTexts(execSpyA)).toEqual(["idle"]);
            // A subagent child session in the same process binds the cached
            // module in print mode and shuts down long after it ends.
            const piB = register();
            const execSpyB = vi.spyOn(piB, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(piB, "session_shutdown", "print");
            expect(execSpyB).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(REASSERT_MS);
            expect(stateTexts(execSpyA)).toEqual(["idle", "idle"]);
        });

        it("restarts a single tick on reload instead of doubling", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "session_start", "tui");
            await fireEvent(pi, "session_start", "tui", { reason: "reload" });
            await vi.advanceTimersByTimeAsync(REASSERT_MS);
            expect(stateTexts(execSpy)).toEqual(["idle", "idle", "idle"]);
        });

        it("never ticks outside cmux", async () => {
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "session_start", "tui");
            await vi.advanceTimersByTimeAsync(3 * REASSERT_MS);
            expect(execSpy).not.toHaveBeenCalled();
        });

        it("never ticks in print mode", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "session_start", "print");
            await vi.advanceTimersByTimeAsync(3 * REASSERT_MS);
            expect(execSpy).not.toHaveBeenCalled();
        });
    });

    describe("reminder while a question waits", () => {
        // The cadence and the cap are the module's own exports; the tests read
        // them instead of pinning values. The cast types them as numbers; the
        // beforeEach check fails the suite while the exports are missing.
        const INTERVAL = (cmuxStatusModule as { REMINDER_INTERVAL_MS?: number }).REMINDER_INTERVAL_MS as number;
        const LIMIT = (cmuxStatusModule as { REMINDER_LIMIT?: number }).REMINDER_LIMIT as number;

        beforeEach(() => {
            expect(INTERVAL).toBeTypeOf("number");
            expect(LIMIT).toBeTypeOf("number");
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        /** Fires one handler, then drains the exec queue without real timers. */
        const fireEvent = async (
            pi: Fake,
            event: string,
            mode: string,
            payload: Record<string, unknown> = {},
        ): Promise<void> => {
            const handlers = pi.handlers.get(event) ?? [];
            expect(handlers.length).toBe(1);
            await handlers[0]({ type: event, ...payload }, { mode, hasUI: false });
            await vi.advanceTimersByTimeAsync(0);
        };

        /** Counts the notify calls by their first argument. */
        const notifyCount = (execSpy: { mock: { calls: readonly unknown[][] } }): number =>
            execSpy.mock.calls.filter(([, args]) => (args as string[])[0] === "notify").length;

        it("notifies once at once, then repeats on the module's interval", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "agent_start", "tui");
            await fireEvent(pi, "ui_prompt_start", "tui");
            expect(notifyCount(execSpy)).toBe(1);
            await vi.advanceTimersByTimeAsync(INTERVAL - 1);
            expect(notifyCount(execSpy)).toBe(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(notifyCount(execSpy)).toBe(2);
            await vi.advanceTimersByTimeAsync(INTERVAL);
            expect(notifyCount(execSpy)).toBe(3);
        });

        it("stops after the immediate notify plus the module's limit of repeats", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "agent_start", "tui");
            await fireEvent(pi, "ui_prompt_start", "tui");
            await vi.advanceTimersByTimeAsync(INTERVAL * (LIMIT + 3));
            expect(notifyCount(execSpy)).toBe(1 + LIMIT);
        });

        it("stops on ui_prompt_end", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "agent_start", "tui");
            await fireEvent(pi, "ui_prompt_start", "tui");
            await fireEvent(pi, "ui_prompt_end", "tui");
            await vi.advanceTimersByTimeAsync(3 * INTERVAL);
            expect(notifyCount(execSpy)).toBe(1);
        });

        it("stops on ui_prompt_end even when agent_end came first", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "agent_start", "tui");
            await fireEvent(pi, "ui_prompt_start", "tui");
            await fireEvent(pi, "agent_end", "tui");
            await fireEvent(pi, "ui_prompt_end", "tui");
            await vi.advanceTimersByTimeAsync(3 * INTERVAL);
            expect(notifyCount(execSpy)).toBe(1);
        });

        it("stops on session_shutdown", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "session_start", "tui");
            await fireEvent(pi, "agent_start", "tui");
            await fireEvent(pi, "ui_prompt_start", "tui");
            await fireEvent(pi, "session_shutdown", "tui");
            await vi.advanceTimersByTimeAsync(3 * INTERVAL);
            expect(notifyCount(execSpy)).toBe(1);
        });

        it("stays silent for a worker pane", async () => {
            // A worker pane is driven by an agent: its prompts stay off the desktop.
            process.env.CMUX_PI_HOOKS_DISABLED = "1";
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "agent_start", "tui");
            await fireEvent(pi, "ui_prompt_start", "tui");
            await vi.advanceTimersByTimeAsync(3 * INTERVAL);
            expect(notifyCount(execSpy)).toBe(0);
        });

        it("reminds a handsoff lead pane", async () => {
            // CMUX_PI_LEAD=1 marks the human-driven pane: it gets the reminders.
            process.env.CMUX_PI_HOOKS_DISABLED = "1";
            process.env.CMUX_PI_LEAD = "1";
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "agent_start", "tui");
            await fireEvent(pi, "ui_prompt_start", "tui");
            expect(notifyCount(execSpy)).toBe(1);
            await vi.advanceTimersByTimeAsync(INTERVAL);
            expect(notifyCount(execSpy)).toBe(2);
        });

        it("stays silent in print mode", async () => {
            enterCmux();
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fireEvent(pi, "agent_start", "print");
            await fireEvent(pi, "ui_prompt_start", "print");
            await vi.advanceTimersByTimeAsync(3 * INTERVAL);
            expect(notifyCount(execSpy)).toBe(0);
        });
    });

    describe("set_pane_title tool", () => {
        const WORKSPACE_ID = "TEST-WORKSPACE-1";

        const treeJson = (surfaceCounts: number[]): string =>
            JSON.stringify({
                windows: [
                    {
                        workspaces: [
                            { id: "OTHER", panes: [{ surface_count: 5 }] },
                            { id: WORKSPACE_ID, panes: surfaceCounts.map((n) => ({ surface_count: n })) },
                        ],
                    },
                ],
            });

        const setupEnv = (): void => {
            enterCmux();
            process.env.CMUX_WORKSPACE_ID = WORKSPACE_ID;
        };

        /** Start a session, let its startup calls drain, and return the registered tool (or undefined). */
        const start = async (pi: Fake, mode = "tui") => {
            await pi.handlers.get("session_start")?.[0]({ type: "session_start" }, { mode, hasUI: false });
            await new Promise((resolve) => setTimeout(resolve, 0));
            return pi.tools.get("set_pane_title");
        };
        const call = async (tool: NonNullable<Awaited<ReturnType<typeof start>>>, title: string) => {
            const result = await tool.execute("id", { title }, undefined, undefined, { mode: "tui" });
            await new Promise((resolve) => setTimeout(resolve, 0));
            return result;
        };
        const mockExec = (pi: Fake, treeStdout: string) =>
            vi.spyOn(pi, "exec").mockImplementation(async (_cmd: any, args: any) => ({
                ...OK_EXEC,
                stdout: args[0] === "tree" ? treeStdout : "",
            }));

        it("registers no tool in print mode", async () => {
            setupEnv();
            const pi = register();
            expect(await start(pi, "print")).toBeUndefined();
        });

        it("registers no tool outside cmux", async () => {
            setupEnv();
            delete process.env.CMUX_SOCKET_PATH;
            const pi = register();
            expect(await start(pi)).toBeUndefined();
        });

        it("renames the tab via --title and the workspace when it is the only surface", async () => {
            setupEnv();
            const pi = register();
            const execSpy = mockExec(pi, treeJson([1]));
            const tool = await start(pi);
            await call(tool!, "fix sync push");
            expect(execSpy).toHaveBeenCalledWith(
                "cmux",
                ["rename-tab", "--surface", SURFACE_ID, "--title", "fix sync push"],
                OPTS,
            );
            expect(execSpy).toHaveBeenCalledWith(
                "cmux",
                ["workspace", "rename", WORKSPACE_ID, "--title", "fix sync push"],
                OPTS,
            );
        });

        it("skips the workspace rename when other surfaces share the workspace", async () => {
            setupEnv();
            const pi = register();
            const execSpy = mockExec(pi, treeJson([1, 1]));
            await call((await start(pi))!, "fix title");
            expect(execSpy.mock.calls.some(([, a]) => (a as string[])[0] === "workspace")).toBe(false);
            expect(execSpy.mock.calls.some(([, a]) => (a as string[])[0] === "rename-tab")).toBe(true);
        });

        it("skips the workspace rename without a workspace id or when the tree call fails", async () => {
            setupEnv();
            delete process.env.CMUX_WORKSPACE_ID;
            let pi = register();
            let execSpy = mockExec(pi, treeJson([1]));
            await call((await start(pi))!, "fix title");
            expect(execSpy.mock.calls.some(([, a]) => (a as string[])[0] === "workspace")).toBe(false);

            process.env.CMUX_WORKSPACE_ID = WORKSPACE_ID;
            pi = register();
            execSpy = mockExec(pi, "not json");
            await call((await start(pi))!, "fix title");
            expect(execSpy.mock.calls.some(([, a]) => (a as string[])[0] === "workspace")).toBe(false);
        });

        it("sanitizes the title", async () => {
            setupEnv();
            const pi = register();
            const execSpy = mockExec(pi, treeJson([2]));
            const tool = (await start(pi))!;
            const tabTitle = (): string => {
                const args = execSpy.mock.calls.map(([, a]) => a as string[]).filter((a) => a[0] === "rename-tab").pop()!;
                return args[args.length - 1];
            };
            await call(tool, "--surface surface:3 x");
            expect(tabTitle()).toBe("surface surface:3 x");
            await call(tool, "a\u202Eb\u0007c\n  d");
            expect(tabTitle()).toBe("ab c d");
            await call(tool, "😀x ".repeat(40));
            expect(Array.from(tabTitle())).toHaveLength(40);
        });

        it("throws on an empty title and makes no call", async () => {
            setupEnv();
            const pi = register();
            const execSpy = mockExec(pi, treeJson([1]));
            const tool = (await start(pi))!;
            execSpy.mockClear();
            await expect(call(tool, " \u202E-- ")).rejects.toThrow();
            expect(execSpy).not.toHaveBeenCalled();
        });
    });

    describe("role prefix (CMUX_PI_ROLE)", () => {
        const renamedTo = (title: string): string[] => ["rename-tab", "--surface", SURFACE_ID, "--title", title];
        const renameCalls = (execSpy: { mock: { calls: readonly unknown[][] } }): string[][] =>
            execSpy.mock.calls
                .map(([, args]) => args as string[])
                .filter((args) => args[0] === "rename-tab");

        /** Starts a session, then optionally sets the topic from the session name. */
        const startWithRole = async (pi: Fake, name?: string): Promise<void> => {
            await fire(pi, "session_start", "tui");
            if (name !== undefined) await fire(pi, "session_info_changed", "tui", { name });
        };

        it("renames the tab to the bare role at session start when no topic exists", async () => {
            enterCmux();
            process.env.CMUX_PI_ROLE = "review";
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await startWithRole(pi);
            expect(renameCalls(execSpy)).toEqual([renamedTo("review")]);
        });

        it("prefixes the auto title from the session name", async () => {
            enterCmux();
            process.env.CMUX_PI_ROLE = "review";
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await startWithRole(pi, "Fix login redirect");
            // The bare role lands at session start; the prefixed title follows once the name arrives.
            expect(renameCalls(execSpy)).toEqual([renamedTo("review"), renamedTo("review · Fix login redirect")]);
        });

        it("prefixes a set_pane_title title and shows the prefixed title in the tool reply", async () => {
            enterCmux();
            process.env.CMUX_PI_ROLE = "review";
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            const tool = pi.tools.get("set_pane_title");
            expect(tool).toBeDefined();
            const result = await tool!.execute("id", { title: "Overlay diff check" }, undefined, undefined, {
                mode: "tui",
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(renameCalls(execSpy)).toEqual([
                renamedTo("review"),
                renamedTo("review · Overlay diff check"),
            ]);
            expect(result.content[0].text).toBe("Title requested: review · Overlay diff check");
        });

        it("keeps the role whole and cuts the topic by whole words to at most 40 characters", async () => {
            enterCmux();
            process.env.CMUX_PI_ROLE = "implementation";
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await startWithRole(pi, "Refactor authentication middleware configuration");
            // The last rename carries the cut title; the first is the bare role.
            const title = renameCalls(execSpy).at(-1)?.at(-1);
            expect(title).toBe("implementation · Refactor authentication");
            expect(Array.from(title ?? "")).toHaveLength(40);
        });

        it("keeps the order role · TICKET-1 subject for a ticket-bearing title", async () => {
            enterCmux();
            process.env.CMUX_PI_ROLE = "review";
            const pi = register();
            const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
            await fire(pi, "session_start", "tui");
            await fire(pi, "input", "tui", { text: "see TICKET-1", source: "interactive" });
            await fire(pi, "session_info_changed", "tui", { name: "Fix login redirect" });
            expect(renameCalls(execSpy)).toEqual([
                renamedTo("review"),
                renamedTo("review · TICKET-1 Fix login redirect"),
            ]);
        });

        it("adds no prefix without the variable and for invalid values", async () => {
            // Caps, spaces, separators, over-long and empty values all fall back to today's titles.
            const cases: Array<string | undefined> = [undefined, "Review", "a b", "x;id", "a".repeat(33), ""];
            for (const value of cases) {
                enterCmux();
                if (value === undefined) delete process.env.CMUX_PI_ROLE;
                else process.env.CMUX_PI_ROLE = value;
                const pi = register();
                const execSpy = vi.spyOn(pi, "exec").mockResolvedValue(OK_EXEC);
                await startWithRole(pi, "Fix login redirect");
                expect(renameCalls(execSpy)).toEqual([renamedTo("Fix login redirect")]);
            }
        });
    });
});
