import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
    acquireTestLock,
    defaultLockDir,
    isFullSuiteRun,
    TestLockAborted,
    type LockOptions,
} from "./test-lock.ts";

export interface ChildLike extends EventEmitter {
    kill(signal?: NodeJS.Signals): void;
}

export interface RunDeps {
    spawn(command: string, args: string[], options: { stdio: "inherit"; env?: NodeJS.ProcessEnv }): ChildLike;
    env: Record<string, string | undefined>;
    lockOptions: LockOptions;
    log(line: string): void;
    /** Receives SIGINT/SIGTERM/SIGHUP, and "exit" as the last-chance release. */
    signals: EventEmitter;
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
// Resolved from this file, not the cwd: a linked worktree links node_modules, so the same path works there.
const VITEST = path.join(SCRIPT_DIR, "..", "node_modules", ".bin", "vitest");
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function signalExitCode(signal: string): number {
    const number = (os.constants.signals as Record<string, number | undefined>)[signal];
    return 128 + (number ?? 0);
}

// The spawn options for vitest. A plain full-suite run gates the sandbox-only tests by setting
// PI_TEST_SANDBOX_GATE=1, which vitest.config.ts reads; the caller opts a run in with
// PI_TEST_SANDBOX=1. Coverage runs and targeted runs never gate, so they always see every test.
function vitestSpawnOptions(
    args: string[],
    fullSuite: boolean,
    env: Record<string, string | undefined>,
): { stdio: "inherit"; env?: NodeJS.ProcessEnv } {
    const options: { stdio: "inherit"; env?: NodeJS.ProcessEnv } = { stdio: "inherit" };
    const wantsCoverage = args.some((a) => a === "--coverage" || a.startsWith("--coverage."));
    if (fullSuite && !wantsCoverage && env.PI_TEST_SANDBOX !== "1") {
        options.env = { ...env, PI_TEST_SANDBOX_GATE: "1" };
    }
    return options;
}

export async function runTests(args: string[], deps: RunDeps): Promise<number> {
    const fullSuite = isFullSuiteRun(args);
    let lock: { release(): void } | null = null;
    let child: ChildLike | null = null;
    let pendingSignal: NodeJS.Signals | null = null;
    const abort = new AbortController();

    const onSignal = (signal: NodeJS.Signals): void => {
        pendingSignal = signal;
        if (child) {
            child.kill(signal);
        } else {
            abort.abort();
        }
    };
    const handlers = FORWARDED_SIGNALS.map((signal) => {
        const handler = (): void => onSignal(signal);
        deps.signals.on(signal, handler);
        return { signal, handler };
    });
    // Synchronous backstop: a crash of the wrapper itself must not leave the lock behind.
    const onExit = (): void => lock?.release();
    deps.signals.on("exit", onExit);

    const cleanup = (): void => {
        lock?.release();
        for (const { signal, handler } of handlers) {
            deps.signals.off(signal, handler);
        }
        deps.signals.off("exit", onExit);
    };

    try {
        if (fullSuite) {
            if (deps.env.PI_TEST_LOCK === "off") {
                deps.log("[test-lock] full-suite lock skipped (PI_TEST_LOCK=off)");
            } else {
                try {
                    lock = await acquireTestLock({ ...deps.lockOptions, abort: abort.signal });
                } catch (error) {
                    if (error instanceof TestLockAborted && pendingSignal) {
                        return signalExitCode(pendingSignal);
                    }
                    // Fail closed: a lock that cannot be taken never turns into an unlocked full run.
                    deps.log(error instanceof Error ? error.message : String(error));
                    return 1;
                }
            }
        }

        return await new Promise<number>((resolve) => {
            const started = deps.spawn(VITEST, ["run", "--configLoader", "runner", ...args], vitestSpawnOptions(args, fullSuite, deps.env));
            child = started;
            let settled = false;
            const finish = (code: number): void => {
                if (!settled) {
                    settled = true;
                    resolve(code);
                }
            };
            started.on("error", (error: Error) => {
                deps.log(`[test-run] could not start vitest: ${error.message}`);
                finish(1);
            });
            const onEnd = (code: number | null, signal: string | null): void => {
                if (signal) {
                    finish(signalExitCode(signal));
                } else {
                    finish(code ?? 1);
                }
            };
            started.on("close", onEnd);
            started.on("exit", onEnd);
            // A signal that landed between the lock and the spawn still reaches the child.
            if (pendingSignal) {
                started.kill(pendingSignal);
            }
        });
    } finally {
        cleanup();
    }
}

function main(): void {
    const deps: RunDeps = {
        spawn: (command, args, options) => spawn(command, args, options),
        env: process.env,
        lockOptions: {
            dir: defaultLockDir(),
            maxWaitMs: 20 * 60_000,
            maxHoldMs: 30 * 60_000,
            pollMs: 1000,
            noticeEveryMs: 60_000,
            now: () => Date.now(),
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            isAlive: (pid) => {
                try {
                    process.kill(pid, 0);
                    return true;
                } catch (error) {
                    // EPERM: the process exists but the sandbox forbids signalling it
                    return (error as NodeJS.ErrnoException).code === "EPERM";
                }
            },
            log: (line) => console.error(line),
        },
        log: (line) => console.error(line),
        signals: process,
    };
    runTests(process.argv.slice(2), deps).then(
        (code) => process.exit(code),
        (error: unknown) => {
            console.error(error);
            process.exit(1);
        },
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main();
}
