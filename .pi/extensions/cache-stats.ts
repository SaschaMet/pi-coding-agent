/**
 * Prompt-cache statistics extension.
 *
 * Pi gives extensions no cache-hit totals, so this sums each assistant
 * message's `usage` per local day and writes the totals to one shard file
 * per process in `cache.d/`, next to the usage snapshot the agent-usage-bar
 * menu-bar app reads. The app sums the shards of today. Only counters are
 * stored, never prompt text or model output. Any failure hides data rather
 * than failing the turn.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";

const CACHE_STATS_REGISTERED = Symbol.for("pi.extensions.cache-stats.registered");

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

// Same location rule as claude-usage.ts, so the app finds both next to each other.
const cacheDir = (): string => {
    const override = process.env.AGENT_USAGE_BAR_SNAPSHOT?.trim();
    const usageFile = override
        ? path.resolve(override)
        : path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude"), "usage-bar", "usage.json");
    return path.join(path.dirname(usageFile), "cache.d");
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

export default function cacheStatsExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[CACHE_STATS_REGISTERED]) return;
    guardPi[CACHE_STATS_REGISTERED] = true;

    const shardName = `${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`;
    let day = "";
    let counters = emptyCounters();

    const write = (now: number): void => {
        try {
            const dir = cacheDir();
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            const temp = path.join(dir, `.${shardName}.tmp`);
            fs.writeFileSync(temp, JSON.stringify({ schema: SHARD_SCHEMA, day, updatedAt: now, ...counters }), {
                encoding: "utf8",
                mode: 0o600,
            });
            fs.renameSync(temp, path.join(dir, shardName));
        } catch {
            // A failed write must never fail the turn; the bar just keeps its last reading.
        }
    };

    pi.on("session_start", () => {
        pruneShards(cacheDir(), Date.now());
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
            write(now);
        } catch {
            // Never throw into the agent loop.
        }
    });
}
