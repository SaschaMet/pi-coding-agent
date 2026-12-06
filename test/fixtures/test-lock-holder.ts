import process from "node:process";
import { acquireTestLock, type LockOptions } from "../../scripts/test-lock.ts";

// A real second process for cross-process lock tests: it takes the lock whose dir
// arrives as argv[2], prints HELD once it holds it, then sits until its stdin
// closes (the parent's go-ahead to finish) or until it is killed outright. A kill
// leaves the lock behind on purpose: that is the case the parent takes over.

const dir = process.argv[2];
if (!dir) {
    console.error("usage: tsx test/fixtures/test-lock-holder.ts <lockDir>");
    process.exit(2);
}

const options: LockOptions = {
    dir,
    maxWaitMs: 10_000,
    maxHoldMs: 30 * 60_000,
    pollMs: 20,
    noticeEveryMs: 60_000,
    now: () => Date.now(),
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    isAlive: (pid: number) => {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            // a live pid we may not signal still counts as alive
            return (error as NodeJS.ErrnoException).code === "EPERM";
        }
    },
    log: (line: string) => console.log(line),
};

function releaseAndExit(lock: { release(): void }): void {
    lock.release();
    process.exit(0);
}

async function main(): Promise<void> {
    const lock = await acquireTestLock(options);
    process.stdout.write("HELD\n");
    process.stdin.resume();
    // stdin closing is the parent's signal that the hold is over
    process.stdin.on("end", () => releaseAndExit(lock));
    process.stdin.on("close", () => releaseAndExit(lock));
}

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
