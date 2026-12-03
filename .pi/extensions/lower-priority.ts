/**
 * Lowers this Pi process to nice 10 at session start. Child processes (language
 * servers, test runners, shells) inherit it, so several parallel agents cannot
 * starve the desktop. Plain nice, not `taskpolicy -b`: background QoS pins work
 * to efficiency cores and makes agents very slow. `PI_NICE=0` turns it off.
 * Also sets TEST_WORKERS=8 unless already set (same goal: cap session load; 8 of 16
 * cores leaves room for other agents testing at the same time).
 */
import os from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const NICE_VALUE = 10;

export default function lowerPriorityExtension(pi: ExtensionAPI): void {
    pi.on("session_start", async () => {
        // Repos read TEST_WORKERS in their test scripts; children inherit it. Set
        // before the PI_NICE check so opting out of renice keeps the worker cap.
        process.env.TEST_WORKERS ??= "8";
        if (process.env.PI_NICE === "0") return;
        try {
            // Never raise priority: an already-lower process stays as it is.
            if (os.getPriority(0) >= NICE_VALUE) return;
            os.setPriority(0, NICE_VALUE);
        } catch {
            // Best effort: a failed renice must never block a session.
        }
    });
}
