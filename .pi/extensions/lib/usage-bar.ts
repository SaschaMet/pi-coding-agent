/**
 * Shared location, snapshot parser and writer for the files the agent-usage-bar
 * menu-bar app reads: `usage.json` (Claude), `zai.json` (z.ai) and the `cache.d/`
 * shards. The Claude parser and the reader live here too, so the footer and the
 * quota view can never disagree about what a snapshot means.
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

/** The z.ai snapshot file, next to the Claude one. */
export const zaiSnapshotPath = (): string => path.join(usageBarDir(), "zai.json");

/** The Claude provider ids that share the one snapshot file. */
export const CLAUDE_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "claude-bridge"]);

/** Schema version of the Claude snapshot; a different version is not readable. */
export const CLAUDE_SNAPSHOT_SCHEMA = 1;

/** A file larger than this is not a snapshot; readJsonFile refuses it before parsing. */
export const MAX_SNAPSHOT_BYTES = 64 * 1024;

export interface UsageWindow {
    /** Used share of the window, 0-100. */
    percent: number;
    /** Reset time in epoch ms, or null when the event carried none. */
    resetAt: number | null;
}

export interface Usage {
    fiveHour?: UsageWindow;
    sevenDay?: UsageWindow;
}

/** One snapshot window: dropped when the percent is outside 0-100 (a clamped
 * value is a wrong number) or the reset time has passed. */
const readClaudeWindow = (
    snapshot: Record<string, unknown>,
    percentKey: string,
    resetKey: string,
    now: number,
): UsageWindow | undefined => {
    const percent = snapshot[percentKey];
    const reset = snapshot[resetKey];
    if (
        typeof percent !== "number" ||
        !Number.isFinite(percent) ||
        percent < 0 ||
        percent > 100 ||
        (reset != null && (typeof reset !== "number" || reset <= now))
    ) {
        return undefined;
    }
    return { percent: Math.round(percent), resetAt: typeof reset === "number" ? reset : null };
};

/**
 * Claude snapshot → usage windows, dropping expired ones. A percent outside
 * 0-100 drops the window instead of clamping it: a clamped value is a wrong
 * number, and wrong numbers are worse than none.
 */
export function parseClaudeSnapshot(data: unknown, now: number): Usage {
    const snapshot = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : undefined;
    if (snapshot?.schema !== CLAUDE_SNAPSHOT_SCHEMA) return {};
    const fiveHour = readClaudeWindow(snapshot, "fiveHour", "fiveHourResetAt", now);
    const sevenDay = readClaudeWindow(snapshot, "sevenDay", "sevenDayResetAt", now);
    return { ...(fiveHour && { fiveHour }), ...(sevenDay && { sevenDay }) };
}

/**
 * Parsed JSON, or undefined on any read or parse error; never throws. It runs
 * on every turn, so a FIFO or a huge file at the path must not block the turn:
 * only a regular file up to MAX_SNAPSHOT_BYTES is ever opened.
 */
export function readJsonFile(target: string): unknown {
    try {
        const stat = fs.statSync(target);
        if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) return undefined;
        return JSON.parse(fs.readFileSync(target, "utf8"));
    } catch {
        return undefined;
    }
}

/** A finite, positive `updatedAt`, else undefined: no age means no claim. */
export function snapshotUpdatedAt(data: unknown): number | undefined {
    const updatedAt =
        typeof data === "object" && data !== null ? (data as Record<string, unknown>).updatedAt : undefined;
    return typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : undefined;
}

/** Same shape and permissions as agent-usage-bar's own writer; never throws. */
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
