/**
 * Shared location and writer for the files the agent-usage-bar menu-bar app
 * reads: `usage.json` (Claude), `zai.json` (z.ai) and the `cache.d/` shards.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The Claude snapshot file; `$AGENT_USAGE_BAR_SNAPSHOT` overrides it and moves the whole folder. */
export const usageSnapshotPath = (): string => {
    const override = process.env.AGENT_USAGE_BAR_SNAPSHOT?.trim();
    if (override) return path.resolve(override);
    const configDir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
    return path.join(configDir, "usage-bar", "usage.json");
};

/** Folder that holds every file the app reads. */
export const usageBarDir = (): string => path.dirname(usageSnapshotPath());

/**
 * Writes `data` as JSON through a dot-prefixed temp file and a rename, so the
 * app never reads a half-written file. Mode 0600 in a 0700 folder; never throws.
 */
export function writeJsonAtomic(target: string, tempName: string, data: unknown): void {
    try {
        const dir = path.dirname(target);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const temp = path.join(dir, tempName);
        fs.writeFileSync(temp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
        fs.renameSync(temp, target);
    } catch {
        // A failed write must never fail the turn; the bar just keeps its last reading.
    }
}
