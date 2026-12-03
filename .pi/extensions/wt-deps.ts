/**
 * Links a cached node_modules into a fresh git worktree at session start, so
 * the agent skips a 20k-file install (endpoint antivirus scans every file
 * written). The work lives in the global `wt-deps` tool; this only calls its
 * `--hook` mode, which links on a cache hit, never installs, and exits 0.
 * Any output is handed to the agent once so it knows what happened.
 * `WT_DEPS_DISABLE=1` turns it off. `WT_DEPS_HOOK_TIMEOUT_MS` is test-only: it can
 * shorten the 20 s wait (so the kill test is fast), never lengthen it. The tool runs
 * as an awaited async child, so the event loop (UI, other extensions) stays free; Pi awaits `session_start` handlers,
 * so the link still exists before the first turn.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";

export const HOOK_TIMEOUT_MS = 20_000;

// Read per call so a test can set it. Only a plain integer in 1..HOOK_TIMEOUT_MS counts:
// anything else keeps the default, so the knob can never make a session wait longer.
export function hookTimeoutMs(): number {
    const raw = process.env.WT_DEPS_HOOK_TIMEOUT_MS;
    if (!raw || !/^[0-9]+$/.test(raw)) return HOOK_TIMEOUT_MS;
    const value = Number(raw);
    return value >= 1 && value <= HOOK_TIMEOUT_MS ? value : HOOK_TIMEOUT_MS;
}

// Resolves with stdout; a failing, missing or timed-out tool yields what it printed so far
// (like the old synchronous call, which ignored the exit code).
function runHook(bin: string, cwd: string): Promise<string> {
    return new Promise((resolve) => {
        execFile(bin, ["--hook"], { cwd, encoding: "utf8", timeout: hookTimeoutMs() }, (_error, stdout) => {
            resolve(typeof stdout === "string" ? stdout : "");
        });
    });
}

const REGISTERED = Symbol.for("pi.extensions.wt-deps.registered");

export default function wtDepsExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[REGISTERED]) return;
    guardPi[REGISTERED] = true;

    pi.on("session_start", async (_event, ctx) => {
        if (process.env.WT_DEPS_DISABLE === "1") return;
        const bin = process.env.WT_DEPS_BIN ?? path.join(os.homedir(), ".local", "bin", "wt-deps");
        try {
            if (!fs.existsSync(bin)) return;
            const text = (await runHook(bin, ctx.cwd)).trim();
            if (text) {
                pi.sendMessage(
                    { customType: "wt-deps", display: true, content: text },
                    { deliverAs: "nextTurn" },
                );
            }
        } catch {
            // Best effort: a failed hook must never block a session.
        }
    });
}
