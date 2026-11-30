/**
 * Links a cached node_modules into a fresh git worktree at session start, so
 * the agent skips a 20k-file install (endpoint antivirus scans every file
 * written). The work lives in the global `wt-deps` tool; this only calls its
 * `--hook` mode, which links on a cache hit, never installs, and exits 0.
 * Any output is handed to the agent once so it knows what happened.
 * `WT_DEPS_DISABLE=1` turns it off.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";

const HOOK_TIMEOUT_MS = 20_000;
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
            const result = spawnSync(bin, ["--hook"], {
                cwd: ctx.cwd,
                encoding: "utf8",
                timeout: HOOK_TIMEOUT_MS,
            });
            const text = (result.stdout ?? "").trim();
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
