import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface LockOwner {
    pid: number;
    host: string;
    startedAt: number;
    cwd: string;
    token: string;
}

export interface LockOptions {
    dir: string;
    maxWaitMs: number;
    maxHoldMs: number;
    pollMs: number;
    noticeEveryMs: number;
    now(): number;
    sleep(ms: number): Promise<void>;
    isAlive(pid: number): boolean;
    log(line: string): void;
    /** Ends the wait early, so Ctrl-C does not sit out a poll loop. */
    abort?: AbortSignal;
}

export class TestLockTimeout extends Error {
    constructor(message: string) {
        super(message);
        this.name = "TestLockTimeout";
    }
}

export class TestLockAborted extends Error {
    constructor() {
        super("waiting for the full-suite test lock was aborted");
        this.name = "TestLockAborted";
    }
}

const OWNER_FILE = "owner.json";
// A crash between mkdir and the owner write leaves a bare folder; a live writer
// finishes that gap in milliseconds, so a minute of silence means it is abandoned.
const NO_OWNER_GRACE_MS = 60_000;

// Vitest options that take their value as the next argument. An unlisted one would
// make its value look like a file filter; the docs tell callers to use --flag=value.
const VALUE_OPTIONS = new Set([
    "-t",
    "--testNamePattern",
    "-c",
    "--config",
    "-r",
    "--root",
    "--dir",
    "--reporter",
    "--outputFile",
    "--project",
    "--shard",
    "--maxWorkers",
    "--minWorkers",
    "--pool",
    "--environment",
    "--mode",
    "--exclude",
    "--bail",
    "--retry",
    "--testTimeout",
    "--hookTimeout",
    "--sequence.seed",
    "--coverage.reporter",
    "--coverage.include",
    "--coverage.exclude",
]);

export function isFullSuiteRun(args: string[]): boolean {
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg.startsWith("-")) {
            // `--flag=value` carries its value inline; a listed bare flag swallows the next argument
            if (!arg.includes("=") && VALUE_OPTIONS.has(arg)) {
                i += 1;
            }
            continue;
        }
        return false;
    }
    return true;
}

export function defaultLockDir(): string {
    return process.env.PI_TEST_LOCK_DIR || path.join(os.tmpdir(), "pi-coding-agent-full-suite.lock");
}

function readOwner(dir: string): LockOwner | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), "utf8")) as Partial<LockOwner>;
        if (
            typeof parsed.pid === "number" &&
            typeof parsed.host === "string" &&
            typeof parsed.startedAt === "number" &&
            typeof parsed.cwd === "string" &&
            typeof parsed.token === "string"
        ) {
            return parsed as LockOwner;
        }
    } catch {
        // missing or half-written record: the caller treats it as "no owner yet"
    }
    return null;
}

function writeOwner(dir: string, owner: LockOwner): void {
    // Write beside the target, then rename: a reader sees no record or the whole one.
    const temp = path.join(dir, `.${OWNER_FILE}.${process.pid}.tmp`);
    fs.writeFileSync(temp, JSON.stringify(owner));
    fs.renameSync(temp, path.join(dir, OWNER_FILE));
}

function describeHolder(owner: LockOwner | null, now: number): string {
    if (!owner) {
        return "an unknown holder (lock folder without an owner record)";
    }
    const ageSeconds = Math.max(0, Math.round((now - owner.startedAt) / 1000));
    return `pid ${owner.pid} in ${owner.cwd} (held for ${ageSeconds}s)`;
}

type Staleness = { stale: false } | { stale: true; reason: string };

function judgeStale(options: LockOptions, owner: LockOwner | null): Staleness {
    const now = options.now();
    if (!owner) {
        let mtimeMs: number;
        try {
            mtimeMs = fs.statSync(options.dir).mtimeMs;
        } catch {
            return { stale: false }; // gone meanwhile: the next mkdir decides
        }
        return now - mtimeMs > NO_OWNER_GRACE_MS
            ? { stale: true, reason: "no owner record for over a minute" }
            : { stale: false };
    }
    // A pid on another host says nothing about that host's processes, so only age applies there.
    if (owner.host === os.hostname() && !options.isAlive(owner.pid)) {
        return { stale: true, reason: `holder pid ${owner.pid} is dead` };
    }
    if (now - owner.startedAt > options.maxHoldMs) {
        return { stale: true, reason: `held for over ${Math.round(options.maxHoldMs / 60_000)} min` };
    }
    return { stale: false };
}

// Two waiters can judge the same lock stale; the rename lets only one of them win, and
// the token re-read catches a winner that grabbed a fresh lock the other waiter had
// just created in the gap between judging and renaming.
function takeOver(options: LockOptions, judged: LockOwner | null, reason: string): boolean {
    const aside = `${options.dir}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
        fs.renameSync(options.dir, aside);
    } catch {
        return false; // someone else took it or released it first
    }
    const found = readOwner(aside);
    if ((found?.token ?? null) !== (judged?.token ?? null)) {
        // Not the lock we judged. Put it back unless the name is taken again; then it stays aside.
        if (!fs.existsSync(options.dir)) {
            try {
                fs.renameSync(aside, options.dir);
            } catch {
                // lost the race for the name; the aside folder is harmless
            }
        }
        return false;
    }
    fs.rmSync(aside, { recursive: true, force: true });
    options.log(`[test-lock] took over a stale lock (${reason}): ${describeHolder(judged, options.now())}`);
    return true;
}

export async function acquireTestLock(options: LockOptions): Promise<{ release(): void }> {
    const start = options.now();
    let lastNotice: number | null = null;
    fs.mkdirSync(path.dirname(options.dir), { recursive: true });

    for (;;) {
        if (options.abort?.aborted) {
            throw new TestLockAborted();
        }
        try {
            fs.mkdirSync(options.dir);
            const owner: LockOwner = {
                pid: process.pid,
                host: os.hostname(),
                startedAt: options.now(),
                cwd: process.cwd(),
                token: randomUUID(),
            };
            try {
                writeOwner(options.dir, owner);
            } catch (error) {
                fs.rmSync(options.dir, { recursive: true, force: true });
                throw error;
            }
            let released = false;
            return {
                release(): void {
                    if (released) {
                        return;
                    }
                    released = true;
                    // Only our own folder goes: a takeover may have replaced the lock under us.
                    if (readOwner(options.dir)?.token === owner.token) {
                        fs.rmSync(options.dir, { recursive: true, force: true });
                    }
                },
            };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                throw error;
            }
        }

        const owner = readOwner(options.dir);
        const verdict = judgeStale(options, owner);
        if (verdict.stale) {
            if (takeOver(options, owner, verdict.reason)) {
                continue;
            }
        }

        const now = options.now();
        if (now - start >= options.maxWaitMs) {
            throw new TestLockTimeout(
                `[test-lock] gave up after ${Math.round(options.maxWaitMs / 1000)}s waiting for the full-suite test lock held by ` +
                    `${describeHolder(owner, now)}; wait longer, or skip the lock with PI_TEST_LOCK=off`,
            );
        }
        if (lastNotice === null || now - lastNotice >= options.noticeEveryMs) {
            lastNotice = now;
            options.log(`[test-lock] waiting for the full-suite test lock held by ${describeHolder(owner, now)}`);
        }
        await options.sleep(options.pollMs);
    }
}
