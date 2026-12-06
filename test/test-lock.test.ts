import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    acquireTestLock,
    defaultLockDir,
    isFullSuiteRun,
    type LockOptions,
    type LockOwner,
} from "../scripts/test-lock.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HOLDER_SCRIPT = path.join(REPO_ROOT, "test", "fixtures", "test-lock-holder.ts");

// Every case locks a folder under its own temp root, so no test can touch the real lock folder.
const tmpRoots: string[] = [];

afterEach(() => {
    for (const root of tmpRoots) {
        fs.rmSync(root, { recursive: true, force: true });
    }
    tmpRoots.length = 0;
});

function tempLockRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-lock-"));
    tmpRoots.push(root);
    return root;
}

function lockDirIn(root: string): string {
    return path.join(root, "full-suite.lock");
}

function writeOwner(dir: string, owner: LockOwner): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(owner));
}

function readOwner(dir: string): LockOwner {
    return JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8")) as LockOwner;
}

function holderOwner(pid: number, startedAt: number, token = "tok-holder"): LockOwner {
    return { pid, host: os.hostname(), startedAt, cwd: "/projects/holder", token };
}

interface LockHarness {
    options: LockOptions;
    lines: string[];
    clock: { now(): number; advance(ms: number): void };
    dir: string;
    root: string;
}

// The fake clock starts at the real epoch so folder-mtime age math stays consistent,
// and the sleep stub advances only the fake clock: wait-cap and notice math becomes
// deterministic, and a test can release the holder from inside the stub.
function makeOptions(overrides: Partial<LockOptions> = {}): LockHarness {
    const root = tempLockRoot();
    const dir = lockDirIn(root);
    const lines: string[] = [];
    let t = Date.now();
    const clock = {
        now: (): number => t,
        advance: (ms: number): void => {
            t += ms;
        },
    };
    const options: LockOptions = {
        dir,
        maxWaitMs: 10_000,
        maxHoldMs: 30 * 60_000,
        pollMs: 20,
        noticeEveryMs: 60,
        now: clock.now,
        sleep: (ms: number) => {
            t += ms;
            return Promise.resolve();
        },
        isAlive: () => true,
        log: (line: string) => lines.push(line),
        ...overrides,
    };
    return { options, lines, clock, dir, root };
}

describe("acquireTestLock", () => {
    it("creates the lock folder with an owner record when the folder is free", async () => {
        const { options, dir, clock } = makeOptions();
        const startedBefore = clock.now();

        const lock = await acquireTestLock(options);

        expect(fs.existsSync(dir)).toBe(true);
        const owner = readOwner(dir);
        expect(owner.pid).toBe(process.pid);
        expect(owner.host).toBe(os.hostname());
        expect(owner.startedAt).toBe(startedBefore);
        expect(owner.cwd).toBe(process.cwd());
        expect(typeof owner.token).toBe("string");
        expect(owner.token.length).toBeGreaterThan(0);

        lock.release();
        expect(fs.existsSync(dir)).toBe(false);
    });

    it("waits while the holder lives, announcing it at once and per notice interval, then takes the lock after the holder releases", async () => {
        const { options, dir, lines, clock } = makeOptions({
            pollMs: 100,
            noticeEveryMs: 250,
        });
        writeOwner(dir, holderOwner(4321, clock.now() - 500));
        let polls = 0;
        options.sleep = (ms: number) => {
            polls += 1;
            if (polls === 1) {
                // the first announcement must precede the first poll: one line at once
                expect(lines).toHaveLength(1);
            }
            if (polls === 4) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
            clock.advance(ms);
            return Promise.resolve();
        };

        const lock = await acquireTestLock(options);

        expect(lines).toHaveLength(2);
        for (const line of lines) {
            expect(line).toContain("4321");
            expect(line).toContain("/projects/holder");
        }
        expect(readOwner(dir).pid).toBe(process.pid);
        lock.release();
        expect(fs.existsSync(dir)).toBe(false);
    });

    it("gives up at the wait cap with an error naming the holder and the escape hatch", async () => {
        const { options, dir } = makeOptions({ maxWaitMs: 200, noticeEveryMs: 60_000 });
        writeOwner(dir, holderOwner(4321, options.now() - 1_000));

        let caught: unknown;
        await acquireTestLock(options).catch((error: unknown) => {
            caught = error;
        });

        expect(caught).toBeInstanceOf(Error);
        const message = (caught as Error).message;
        expect(message).toContain("4321");
        expect(message).toContain("/projects/holder");
        expect(message).toContain("PI_TEST_LOCK=off");
        expect(fs.existsSync(dir)).toBe(true);
    });

    it("takes over a lock whose holder pid is dead on this host", async () => {
        const { options, dir, root, lines } = makeOptions();
        writeOwner(dir, holderOwner(9999, options.now() - 1_000, "tok-dead"));
        options.isAlive = (pid: number) => pid !== 9999;

        const lock = await acquireTestLock(options);

        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("9999");
        const owner = readOwner(dir);
        expect(owner.pid).toBe(process.pid);
        expect(owner.token).not.toBe("tok-dead");
        await vi.waitFor(() => {
            // the renamed-away stale folder is removed, not left beside the lock
            expect(fs.readdirSync(root)).toEqual([path.basename(dir)]);
        });
        lock.release();
        expect(fs.existsSync(dir)).toBe(false);
    });

    it("takes over a lock older than the max hold age, whatever the holder's host", async () => {
        const { options, dir, lines } = makeOptions();
        const stale = holderOwner(1234, options.now() - options.maxHoldMs - 1, "tok-old");
        stale.host = "other.example";
        writeOwner(dir, stale);

        const lock = await acquireTestLock(options);

        expect(lines).toHaveLength(1);
        expect(readOwner(dir).pid).toBe(process.pid);
        lock.release();
        expect(fs.existsSync(dir)).toBe(false);
    });

    it("takes over a folder with no owner record once it is a minute old", async () => {
        const { options, dir, lines } = makeOptions();
        fs.mkdirSync(dir, { recursive: true });
        // backdate the folder so its age passes the no-owner grace window
        const old = new Date(options.now() - 61_000);
        fs.utimesSync(dir, old, old);

        const lock = await acquireTestLock(options);

        expect(lines).toHaveLength(1);
        expect(readOwner(dir).pid).toBe(process.pid);
        lock.release();
        expect(fs.existsSync(dir)).toBe(false);
    });

    it("keeps waiting on a fresh folder with no owner record instead of taking it over", async () => {
        const { options, dir } = makeOptions({ maxWaitMs: 200, noticeEveryMs: 60_000 });
        fs.mkdirSync(dir, { recursive: true });

        await expect(acquireTestLock(options)).rejects.toThrow();
        expect(fs.existsSync(dir)).toBe(true);
        expect(fs.existsSync(path.join(dir, "owner.json"))).toBe(false);
    });

    it("leaves a lock folder in place when release finds another token in it", async () => {
        const { options, dir } = makeOptions();
        const lock = await acquireTestLock(options);
        // a takeover replaced our record while we still held the handle
        writeOwner(dir, { ...readOwner(dir), pid: 4242, token: "tok-other" });

        lock.release();

        expect(fs.existsSync(dir)).toBe(true);
        expect(readOwner(dir).token).toBe("tok-other");
    });
});

describe("defaultLockDir", () => {
    it("honours PI_TEST_LOCK_DIR and falls back to the per-user temp folder", () => {
        const saved = process.env.PI_TEST_LOCK_DIR;
        const custom = path.join(os.tmpdir(), "custom-demo.lock");
        try {
            process.env.PI_TEST_LOCK_DIR = custom;
            expect(defaultLockDir()).toBe(custom);

            delete process.env.PI_TEST_LOCK_DIR;
            expect(defaultLockDir()).toBe(
                path.join(os.tmpdir(), "pi-coding-agent-full-suite.lock"),
            );
        } finally {
            if (saved === undefined) {
                delete process.env.PI_TEST_LOCK_DIR;
            } else {
                process.env.PI_TEST_LOCK_DIR = saved;
            }
        }
    });
});

describe("isFullSuiteRun", () => {
    // A positional argument that is not the value of a known option names test files;
    // flags and their values leave the run covering the whole suite.
    const fullSuiteRuns: string[][] = [
        [],
        ["--coverage"],
        ["--reporter", "json"],
        ["--reporter=json"],
        ["-t", "name"],
        ["--testNamePattern", "name"],
        ["-c", "vitest.config.ts"],
        ["--maxWorkers", "8"],
        ["--sequence.seed", "42"],
        ["--coverage.include", "src/**"],
        ["--shard", "1/2"],
        ["--testTimeout", "5000"],
    ];
    const filteredRuns: string[][] = [
        ["test/a.test.ts"],
        ["wt-deps"],
        ["--coverage", "test/a.test.ts"],
        ["test/a.test.ts", "--coverage"],
    ];

    // it.each spreads a case's elements into the callback parameters, so each
    // array row must be wrapped to arrive as one argument.
    it.each(fullSuiteRuns.map((row) => [row] as [string[]]))(
        "treats %j as a full-suite run",
        (args: string[]) => {
            expect(isFullSuiteRun(args)).toBe(true);
        },
    );

    it.each(filteredRuns.map((row) => [row] as [string[]]))(
        "treats %j as a run filtered to named files",
        (args: string[]) => {
            expect(isFullSuiteRun(args)).toBe(false);
        },
    );
});

describe("acquireTestLock against a real second process", () => {
    // Each case boots a tsx subprocess; the boot dominates the wall time, so the
    // cases get one generous timeout while the lock logic itself polls at 20 ms.
    const CROSS_PROCESS_TIMEOUT = 20_000;

    function realOptions(dir: string, lines: string[]): LockOptions {
        return {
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
            log: (line: string) => lines.push(line),
        };
    }

    function spawnHolder(dir: string): ChildProcess {
        // `node --import tsx` runs the holder in one process: child.pid is the pid
        // recorded in owner.json, so a SIGKILL on child.pid reaches the lock owner.
        // The tsx launcher would instead hide a node grandchild that survives it.
        return spawn(process.execPath, ["--import", "tsx", HOLDER_SCRIPT, dir], {
            cwd: REPO_ROOT,
            stdio: ["pipe", "pipe", "pipe"],
        });
    }

    async function waitUntilHeld(child: ChildProcess): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            let seen = "";
            const onData = (chunk: string): void => {
                seen += chunk;
                if (seen.includes("HELD")) {
                    detach();
                    resolve();
                }
            };
            const onExit = (code: number | null): void => {
                detach();
                reject(new Error(`holder exited with code ${code} before holding:\n${seen}`));
            };
            const detach = (): void => {
                child.stdout?.off("data", onData);
                child.off("exit", onExit);
            };
            child.stdout?.setEncoding("utf8").on("data", onData);
            child.on("exit", onExit);
        });
    }

    it("waits while the other process holds the lock and takes it after that process exits", { timeout: CROSS_PROCESS_TIMEOUT }, async () => {
        const root = tempLockRoot();
        const dir = lockDirIn(root);
        const child = spawnHolder(dir);
        await waitUntilHeld(child);

        const lines: string[] = [];
        let settled = false;
        const acquisition = acquireTestLock(realOptions(dir, lines)).then(
            (lock: { release(): void }) => {
                settled = true;
                return lock;
            },
        );
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(settled).toBe(false);

        child.stdin?.end();
        const [code] = (await once(child, "exit")) as [number | null, string | null];
        expect(code).toBe(0);

        const lock = await acquisition;
        expect(readOwner(dir).pid).toBe(process.pid);
        lock.release();
        expect(fs.existsSync(dir)).toBe(false);
    });

    it("takes over the lock of a holder killed with SIGKILL", { timeout: CROSS_PROCESS_TIMEOUT }, async () => {
        const root = tempLockRoot();
        const dir = lockDirIn(root);
        const child = spawnHolder(dir);
        await waitUntilHeld(child);

        // one process, so the pid about to be killed is the pid that owns the lock
        expect(readOwner(dir).pid).toBe(child.pid);
        child.kill("SIGKILL");
        await once(child, "exit");

        const lines: string[] = [];
        const lock = await acquireTestLock(realOptions(dir, lines));

        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(String(child.pid));
        expect(readOwner(dir).pid).toBe(process.pid);
        lock.release();
        expect(fs.existsSync(dir)).toBe(false);
    });
});
