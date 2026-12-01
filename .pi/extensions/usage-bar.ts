/**
 * Usage-bar extension: feeds the agent-usage-bar menu-bar app and the footer.
 *
 * Claude plan usage: reads the 5-hour and 7-day utilization that the Anthropic
 * API sends as `anthropic-ratelimit-unified-*` response headers on
 * `after_provider_response` (native `anthropic` subscription OAuth, or the
 * `claude-bridge` provider, which forwards the same header names), shows it in
 * the footer, and writes it to `usage.json`. The API only sends a reading when
 * a usage window changes, so the footer is restored from the snapshot at
 * session start and any parse or write failure hides data rather than showing
 * wrong numbers.
 *
 * Cache statistics: Pi gives extensions no cache-hit totals, so each assistant
 * message's `usage` is summed per local day into one shard file per process in
 * `cache.d/`; the app sums the shards of today. Only counters are stored,
 * never prompt text or model output.
 *
 * Every session mode writes both files (subagent sessions spend the same
 * quota and tokens); only the TUI session draws the footer.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { usageBarDir, usageSnapshotPath, writeJsonAtomic } from "./lib/usage-bar.ts";

const USAGE_BAR_REGISTERED = Symbol.for("pi.extensions.usage-bar.registered");

// The pre-merge files. Until the owner syncs, the global folder may still hold
// them; running beside them would count every token twice and set the footer twice.
const LEGACY_TWINS = ["cache-stats.ts", "claude-usage.ts"] as const;

const STATUS_KEY = "claude-usage";
const CLAUDE_PROVIDERS = new Set(["anthropic", "claude-bridge"]);
const HEADER_PREFIX = "anthropic-ratelimit-unified-";
const SNAPSHOT_SCHEMA = 1;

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

const finiteNumber = (value: string | undefined): number | undefined => {
    if (value === undefined || value.trim() === "") return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
};

const parseWindow = (headers: Record<string, string>, abbreviation: string): UsageWindow | undefined => {
    const utilization = finiteNumber(headers[`${HEADER_PREFIX}${abbreviation}-utilization`]);
    if (utilization === undefined) return undefined;
    const reset = finiteNumber(headers[`${HEADER_PREFIX}${abbreviation}-reset`]);
    return {
        percent: Math.min(100, Math.max(0, Math.round(utilization * 100))),
        resetAt: reset === undefined ? null : reset * 1000,
    };
};

/** Windows carried by one response's headers, or undefined when it carries none. */
export function parseUsageHeaders(headers: Record<string, string>): Usage | undefined {
    const lowered = Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
    );
    const fiveHour = parseWindow(lowered, "5h");
    const sevenDay = parseWindow(lowered, "7d");
    if (!fiveHour && !sevenDay) return undefined;
    return { ...(fiveHour && { fiveHour }), ...(sevenDay && { sevenDay }) };
}

const stillCurrent = (window: UsageWindow | undefined, now: number): UsageWindow | undefined =>
    window && (window.resetAt === null || window.resetAt > now) ? window : undefined;

/** An event may carry one window only: keep the other from before, unless its reset time has passed. */
export function mergeUsage(previous: Usage, incoming: Usage, now: number): Usage {
    const fiveHour = incoming.fiveHour ?? stillCurrent(previous.fiveHour, now);
    const sevenDay = incoming.sevenDay ?? stillCurrent(previous.sevenDay, now);
    return { ...(fiveHour && { fiveHour }), ...(sevenDay && { sevenDay }) };
}

/**
 * Rate-limit notice for one response, or undefined when it was served.
 * claude-bridge always answers 200 (overage can still serve a request), so a
 * "rejected" unified status counts as rate-limited too.
 */
export function rateLimit(status: number, headers: Record<string, string>): string | undefined {
    const lowered = Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
    );
    if (status !== 429 && lowered[`${HEADER_PREFIX}status`] !== "rejected") return undefined;
    const seconds = finiteNumber(lowered["retry-after"]);
    return seconds === undefined ? "rate-limited" : `rate-limited · retry ${Math.ceil(seconds)}s`;
}

/** Footer with an optional rate-limit notice ahead of the usage windows. */
export function footerText(usage: Usage, limit: string | undefined): string | undefined {
    const windows = formatUsage(usage);
    if (!limit) return windows;
    return windows ? `Claude ${limit} · ${windows.slice("Claude ".length)}` : `Claude ${limit}`;
}

/** Footer text, or undefined when no window is known. */
export function formatUsage(usage: Usage): string | undefined {
    const parts = [
        usage.fiveHour && `5h ${usage.fiveHour.percent}%`,
        usage.sevenDay && `7d ${usage.sevenDay.percent}%`,
    ].filter(Boolean);
    return parts.length > 0 ? `Claude ${parts.join(" · ")}` : undefined;
}

/** Same shape and permissions as agent-usage-bar's own writer; never throws. */
function writeSnapshot(usage: Usage, now: number): void {
    writeJsonAtomic(usageSnapshotPath(), `.usage.${process.pid}.tmp`, {
        schema: SNAPSHOT_SCHEMA,
        updatedAt: now,
        fiveHour: usage.fiveHour?.percent ?? null,
        sevenDay: usage.sevenDay?.percent ?? null,
        fiveHourResetAt: usage.fiveHour?.resetAt ?? null,
        sevenDayResetAt: usage.sevenDay?.resetAt ?? null,
    });
}

const cacheDir = (): string => path.join(usageBarDir(), "cache.d");

/** Last known windows from the snapshot, dropping expired ones; {} when unreadable. */
function loadSnapshot(now: number): Usage {
    try {
        const data = JSON.parse(fs.readFileSync(usageSnapshotPath(), "utf8"));
        if (data?.schema !== SNAPSHOT_SCHEMA) return {};
        const usage: Usage = {};
        if (typeof data.fiveHour === "number" && (data.fiveHourResetAt == null || data.fiveHourResetAt > now)) {
            usage.fiveHour = {
                percent: Math.min(100, Math.max(0, Math.round(data.fiveHour))),
                resetAt: data.fiveHourResetAt ?? null,
            };
        }
        if (typeof data.sevenDay === "number" && (data.sevenDayResetAt == null || data.sevenDayResetAt > now)) {
            usage.sevenDay = {
                percent: Math.min(100, Math.max(0, Math.round(data.sevenDay))),
                resetAt: data.sevenDayResetAt ?? null,
            };
        }
        return usage;
    } catch {
        return {};
    }
}

const SHARD_SCHEMA = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

interface Counters {
    requests: number;
    hitRequests: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
}

const emptyCounters = (): Counters => ({ requests: 0, hitRequests: 0, input: 0, cacheRead: 0, cacheWrite: 0 });

const localDay = (ms: number): string => {
    const date = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

// Token counts are whole numbers; anything else would poison the shard the menu bar sums.
const count = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : 0);

/** Removes shards of days before yesterday; never touches files that are not `*.json`. */
function pruneShards(dir: string, now: number): void {
    try {
        const yesterday = localDay(now - DAY_MS);
        for (const name of fs.readdirSync(dir)) {
            if (!name.endsWith(".json")) continue;
            try {
                const file = path.join(dir, name);
                let day: unknown;
                try {
                    day = JSON.parse(fs.readFileSync(file, "utf8"))?.day;
                } catch {
                    day = undefined;
                }
                const stale =
                    typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)
                        ? day < yesterday
                        : fs.statSync(file).mtimeMs < now - 2 * DAY_MS;
                if (stale) fs.rmSync(file, { force: true });
            } catch {
                // One unreadable shard must not stop the rest.
            }
        }
    } catch {
        // No directory yet, or unreadable: nothing to prune.
    }
}

export default function usageBarExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url, LEGACY_TWINS)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[USAGE_BAR_REGISTERED]) return;
    guardPi[USAGE_BAR_REGISTERED] = true;

    let latest: Usage = {};
    const shardName = `${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`;
    let day = "";
    let counters = emptyCounters();

    const clearFooter = (ctx: ExtensionContext): void => {
        ctx.ui.setStatus(STATUS_KEY, undefined);
    };

    const writeShard = (now: number): void => {
        writeJsonAtomic(path.join(cacheDir(), shardName), `.${shardName}.tmp`, {
            schema: SHARD_SCHEMA,
            day,
            updatedAt: now,
            ...counters,
        });
    };

    pi.on("session_start", (_event, ctx) => {
        pruneShards(cacheDir(), Date.now());
        latest = loadSnapshot(Date.now());
        if (ctx.mode !== "tui") return;
        ctx.ui.setStatus(STATUS_KEY, formatUsage(latest));
    });

    pi.on("model_select", (event, ctx) => {
        if (ctx.mode !== "tui") return;
        if (!CLAUDE_PROVIDERS.has(event.model.provider)) clearFooter(ctx);
    });

    pi.on("after_provider_response", (event, ctx) => {
        const incoming = parseUsageHeaders(event.headers);
        if (incoming) {
            const now = Date.now();
            latest = mergeUsage(latest, incoming, now);
            // Every session writes: subagent sessions spend the same quota.
            writeSnapshot(latest, now);
        }
        // Subagent sessions bind extensions in "print" mode; only the
        // interactive session owns the footer.
        if (ctx.mode !== "tui") return;
        if (ctx.model !== undefined && CLAUDE_PROVIDERS.has(ctx.model.provider)) {
            // Recomputed on every response, so a later normal response clears the warning.
            ctx.ui.setStatus(STATUS_KEY, footerText(latest, rateLimit(event.status, event.headers)));
        } else if (incoming) {
            ctx.ui.setStatus(STATUS_KEY, formatUsage(latest));
        }
    });

    pi.on("message_end", (event) => {
        try {
            const message = (event as { message?: { role?: string; usage?: Record<string, unknown> } }).message;
            if (message?.role !== "assistant" || !message.usage || typeof message.usage !== "object") return;
            const now = Date.now();
            const today = localDay(now);
            if (today !== day) {
                day = today;
                counters = emptyCounters();
            }
            const cacheRead = count(message.usage.cacheRead);
            counters.requests += 1;
            if (cacheRead > 0) counters.hitRequests += 1;
            counters.input += count(message.usage.input);
            counters.cacheRead += cacheRead;
            counters.cacheWrite += count(message.usage.cacheWrite);
            writeShard(now);
        } catch {
            // Never throw into the agent loop.
        }
    });
}
