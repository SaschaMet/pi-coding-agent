import { beforeEach, describe, expect, it, vi } from "vitest";
import vscodeExtension from "../.pi/extensions/vscode.ts";
import { asExtensionAPI, createFakePi, type FakePi, type RegisteredCommand } from "./helpers/fake-pi.ts";

// The real `spawn` reports a missing binary as an async 'error' event; the mock offers
// both that shape (failAsync) and a synchronous throw (failSync), so the handler is
// pinned for every failure it can meet.
type RecordedSpawn = { command: string; args: string[]; options: unknown; unref: boolean };

const spawnState = vi.hoisted(() => ({
    calls: [] as Array<{ command: string; args: string[]; options: unknown; unref: boolean }>,
    failSync: new Set<string>(),
    failAsync: new Set<string>(),
}));

vi.mock("node:child_process", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:child_process")>();
    return {
        ...actual,
        spawn: (command: string, args: string[], options: unknown) => {
            const record: RecordedSpawn = { command, args, options, unref: false };
            spawnState.calls.push(record);
            if (spawnState.failSync.has(command)) {
                throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
            }
            const listeners = new Map<string, (error: Error) => void>();
            const child = {
                on: (event: "error", listener: (error: Error) => void) => {
                    listeners.set(event, listener);
                },
                unref: () => {
                    record.unref = true;
                },
            };
            if (spawnState.failAsync.has(command)) {
                process.nextTick(() =>
                    listeners.get("error")?.(Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" })),
                );
            }
            return child;
        },
    };
});

const CWD = "/tmp/vscode-demo-project";

type Notification = { message: string; level?: string };

const loadCommands = (): FakePi & Record<string, any> => {
    const pi = createFakePi();
    vscodeExtension(asExtensionAPI(pi));
    return pi;
};

const invoke = async (pi: FakePi & Record<string, any>, name: string): Promise<Notification[]> => {
    const notifications: Notification[] = [];
    const ctx = {
        cwd: CWD,
        ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
    };
    await (pi.commands.get(name) as RegisteredCommand).handler("", ctx);
    return notifications;
};

// process.platform is forced per test, so the macOS fallback is pinned on any host.
const withPlatform = async <T>(platform: string, run: () => Promise<T>): Promise<T> => {
    const real = process.platform;
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    try {
        return await run();
    } finally {
        Object.defineProperty(process, "platform", { value: real, configurable: true });
    }
};

describe("vscode extension /code and /c", () => {
    beforeEach(() => {
        spawnState.calls.length = 0;
        spawnState.failSync.clear();
        spawnState.failAsync.clear();
    });

    it("registers /code and /c with the same handler and description", () => {
        const pi = loadCommands();
        const code = pi.commands.get("code");
        const alias = pi.commands.get("c");
        expect(code).toBeDefined();
        expect(alias).toBeDefined();
        expect(alias!.handler).toBe(code!.handler);
        expect(alias!.description).toBe(code!.description);
        expect(code!.description).toContain("VS Code");
    });

    it("spawns a detached, unreffed `code` process in the session cwd and notifies", async () => {
        const notifications = await invoke(loadCommands(), "code");

        expect(spawnState.calls).toEqual([
            { command: "code", args: [CWD], options: { detached: true, stdio: "ignore" }, unref: true },
        ]);
        expect(notifications).toEqual([{ message: `Opening VS Code in ${CWD}`, level: "info" }]);
    });

    it("/c opens the same directory as /code", async () => {
        await invoke(loadCommands(), "c");

        expect(spawnState.calls.map((call) => call.command)).toEqual(["code"]);
        expect(spawnState.calls[0].args).toEqual([CWD]);
    });

    it("falls back to `open -a \"Visual Studio Code\"` when the `code` CLI cannot start", async () => {
        await withPlatform("darwin", async () => {
            // An async ENOENT event and a synchronous throw are the two failure shapes.
            for (const failing of [spawnState.failAsync, spawnState.failSync]) {
                spawnState.calls.length = 0;
                failing.add("code");
                const notifications = await invoke(loadCommands(), "code");

                expect(spawnState.calls.map((call) => call.command)).toEqual(["code", "open"]);
                expect(spawnState.calls[1].args).toEqual(["-a", "Visual Studio Code", CWD]);
                expect(spawnState.calls[1].unref).toBe(true);
                expect(notifications).toEqual([{ message: `Opening VS Code in ${CWD}`, level: "info" }]);
            }
        });
    });

    it("notifies instead of failing silently when no launcher works", async () => {
        await withPlatform("darwin", async () => {
            spawnState.failAsync.add("code");
            spawnState.failAsync.add("open");
            const notifications = await invoke(loadCommands(), "code");

            expect(notifications).toHaveLength(1);
            expect(notifications[0].message).toContain("Could not open VS Code");
            expect(notifications[0].message).toContain("spawn code ENOENT");
            expect(notifications[0].level).toBe("warning");
        });
    });

    it("on a non-macOS host reports the failure without trying `open`", async () => {
        await withPlatform("linux", async () => {
            spawnState.failAsync.add("code");
            const notifications = await invoke(loadCommands(), "code");

            expect(spawnState.calls.map((call) => call.command)).toEqual(["code"]);
            expect(notifications).toHaveLength(1);
            expect(notifications[0].message).toContain("Could not open VS Code");
            expect(notifications[0].level).toBe("warning");
        });
    });

    it("registers each command once when loaded twice", () => {
        const pi = createFakePi();
        const register = vi.spyOn(pi, "registerCommand");
        vscodeExtension(asExtensionAPI(pi));
        vscodeExtension(asExtensionAPI(pi));

        expect(register.mock.calls.map((call) => call[0])).toEqual(["code", "c"]);
    });
});
