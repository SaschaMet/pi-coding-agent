import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { runTests } from "../scripts/test-run.ts";
import type { LockOptions, LockOwner } from "../scripts/test-lock.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const VITEST = path.join(REPO_ROOT, "node_modules", ".bin", "vitest");

// Every case locks a folder under its own temp root, so no test can touch the real lock folder.
const tmpRoots: string[] = [];

afterEach(() => {
    for (const root of tmpRoots) {
        fs.rmSync(root, { recursive: true, force: true });
    }
    tmpRoots.length = 0;
});

// A child that quacks like a spawned process: exit/close events plus a kill spy
// the signal-forwarding cases inspect. Both events fire so either listener works.
class FakeChild extends EventEmitter {
    pid = 31_337;
    readonly kill = vi.fn();

    exitWith(code: number): void {
        this.emit("exit", code, null);
        this.emit("close", code, null);
    }

    killedBy(signal: string): void {
        this.emit("exit", null, signal);
        this.emit("close", null, signal);
    }
}

interface ChildLike extends EventEmitter {
    pid: number;
    kill(signal?: string): void;
}

// The wrapper's seams: an injected spawn, the env it reads, the lock options it
// forwards, its own log, and a process-like emitter for signals.
interface RunDeps {
    spawn(command: string, args: string[], options: { stdio: "inherit" }): ChildLike;
    env: Record<string, string | undefined>;
    lockOptions: LockOptions;
    log(line: string): void;
    signals: EventEmitter;
}

function makeDeps(
    child: FakeChild,
    config: {
        env?: Record<string, string | undefined>;
        lockOverrides?: Partial<LockOptions>;
    } = {},
): { deps: RunDeps; spawnSpy: Mock; lines: string[]; lockLines: string[]; dir: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-run-"));
    tmpRoots.push(root);
    const dir = path.join(root, "full-suite.lock");
    const lines: string[] = [];
    const lockLines: string[] = [];
    const spawnSpy: Mock = vi.fn(() => child);
    const deps: RunDeps = {
        spawn: spawnSpy,
        env: config.env ?? {},
        lockOptions: {
            dir,
            maxWaitMs: 10_000,
            maxHoldMs: 30 * 60_000,
            pollMs: 20,
            noticeEveryMs: 60_000,
            now: () => Date.now(),
            sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
            // ESRCH means dead; EPERM means alive but unsignalable, which must not count as dead
            isAlive: (pid: number) => {
                try {
                    process.kill(pid, 0);
                    return true;
                } catch (error) {
                    return (error as NodeJS.ErrnoException).code === "EPERM";
                }
            },
            log: (line: string) => lockLines.push(line),
            ...config.lockOverrides,
        },
        log: (line: string) => lines.push(line),
        signals: new EventEmitter(),
    };
    return { deps, spawnSpy, lines, lockLines, dir };
}

function holdForeignLock(dir: string): LockOwner {
    const owner: LockOwner = {
        // this test process is a live pid on this host, so no takeover rule fires
        pid: process.pid,
        host: os.hostname(),
        startedAt: Date.now(),
        cwd: "/projects/foreign-holder",
        token: "tok-foreign",
    };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(owner));
    return owner;
}

async function awaitSpawned(spawnSpy: Mock): Promise<void> {
    await vi.waitFor(() => {
        expect(spawnSpy).toHaveBeenCalledTimes(1);
    });
}

function readOwner(dir: string): LockOwner {
    return JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8")) as LockOwner;
}

describe("runTests", () => {
    it("spawns the repo's vitest with the fixed prefix and the caller's arguments in order", async () => {
        const child = new FakeChild();
        const { deps, spawnSpy } = makeDeps(child, { env: { PI_TEST_LOCK: "off" } });

        const pending = runTests(["test/a.test.ts", "--coverage"], deps);
        await awaitSpawned(spawnSpy);
        child.exitWith(0);
        const code = await pending;

        expect(code).toBe(0);
        // vite's default config loader bundles the config into node_modules before
        // running, a write the sandbox denies in a linked worktree; the runner
        // loader skips that write, so vitest always starts with it.
        expect(spawnSpy).toHaveBeenCalledWith(
            VITEST,
            ["run", "--configLoader", "runner", "test/a.test.ts", "--coverage"],
            expect.objectContaining({ stdio: "inherit" }),
        );
    });

    it("passes the coverage flag alone through to vitest", async () => {
        const child = new FakeChild();
        const { deps, spawnSpy } = makeDeps(child, { env: { PI_TEST_LOCK: "off" } });

        const pending = runTests(["--coverage"], deps);
        await awaitSpawned(spawnSpy);
        child.exitWith(0);
        const code = await pending;

        expect(code).toBe(0);
        expect(spawnSpy).toHaveBeenCalledWith(
            VITEST,
            ["run", "--configLoader", "runner", "--coverage"],
            expect.objectContaining({ stdio: "inherit" }),
        );
    });

    it("takes the lock before vitest starts and releases it, exiting with vitest's code, when vitest fails", async () => {
        const child = new FakeChild();
        const { deps, spawnSpy, dir } = makeDeps(child);

        const pending = runTests([], deps);
        await awaitSpawned(spawnSpy);
        // a waiter must never see a free full-suite run, so the lock exists before vitest starts
        expect(fs.existsSync(path.join(dir, "owner.json"))).toBe(true);

        child.exitWith(1);
        const code = await pending;

        expect(code).toBe(1);
        expect(fs.existsSync(dir)).toBe(false);
    });

    it("releases the lock and exits 128+signal when vitest itself dies to a signal", async () => {
        const child = new FakeChild();
        const { deps, dir } = makeDeps(child);

        const pending = runTests([], deps);
        await vi.waitFor(() => {
            expect(deps.spawn).toHaveBeenCalledTimes(1);
        });

        child.killedBy("SIGTERM");
        const code = await pending;

        expect(code).toBe(143);
        expect(fs.existsSync(dir)).toBe(false);
    });

    it.each([
        { signal: "SIGINT", expectedCode: 130 },
        { signal: "SIGTERM", expectedCode: 143 },
        { signal: "SIGHUP", expectedCode: 129 },
    ] as const)(
        "forwards $signal to vitest, exits $expectedCode and releases the lock",
        async ({ signal, expectedCode }) => {
            const child = new FakeChild();
            const { deps, dir } = makeDeps(child);

            const pending = runTests([], deps);
            await vi.waitFor(() => {
                expect(deps.spawn).toHaveBeenCalledTimes(1);
            });

            deps.signals.emit(signal);
            expect(child.kill).toHaveBeenCalledWith(signal);

            child.killedBy(signal);
            const code = await pending;

            expect(code).toBe(expectedCode);
            expect(fs.existsSync(dir)).toBe(false);
        },
    );

    it("skips the lock entirely when the run names test files, even while another token holds it", async () => {
        const child = new FakeChild();
        // a short cap proves no waiting happened: waiting would fail the run instead
        const { deps, spawnSpy, dir } = makeDeps(child, {
            lockOverrides: { maxWaitMs: 200 },
        });
        const foreign = holdForeignLock(dir);

        const pending = runTests(["test/foo.test.ts"], deps);
        await awaitSpawned(spawnSpy);
        child.exitWith(0);
        const code = await pending;

        expect(code).toBe(0);
        expect(readOwner(dir)).toEqual(foreign);
    });

    it("skips the lock with one line when PI_TEST_LOCK is off, leaving a held lock untouched", async () => {
        const child = new FakeChild();
        const { deps, spawnSpy, lines, dir } = makeDeps(child, {
            env: { PI_TEST_LOCK: "off" },
            lockOverrides: { maxWaitMs: 200 },
        });
        const foreign = holdForeignLock(dir);

        const pending = runTests([], deps);
        await awaitSpawned(spawnSpy);
        child.exitWith(0);
        const code = await pending;

        expect(code).toBe(0);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/lock/i);
        expect(lines[0]).toMatch(/skip/i);
        expect(readOwner(dir)).toEqual(foreign);
    });

    it("fails closed with exit 1 and one holder line when the wait cap passes, never starting vitest", async () => {
        const child = new FakeChild();
        const { deps, spawnSpy, lines, dir } = makeDeps(child, {
            lockOverrides: { maxWaitMs: 200 },
        });
        holdForeignLock(dir);

        const code = await runTests([], deps);

        expect(code).toBe(1);
        expect(spawnSpy).not.toHaveBeenCalled();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(String(process.pid));
        expect(lines[0]).toContain("PI_TEST_LOCK=off");
        expect(fs.existsSync(path.join(dir, "owner.json"))).toBe(true);
    });
});
