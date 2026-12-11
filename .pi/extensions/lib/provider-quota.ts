/**
 * Pure provider-quota logic: turns the two cached snapshot files into readings,
 * renders the agent-facing provider_quota section and the /quota report, and
 * computes the Claude 5h suggestion. No fetch, no socket, no child process:
 * the only I/O is readQuotaReadings, which reads the two snapshots through
 * lib/usage-bar.ts. A number that did not come from a valid, unexpired,
 * in-range window never reaches a decision or a rendered line.
 */
import {
    CLAUDE_PROVIDERS,
    parseClaudeSnapshot,
    readJsonFile,
    snapshotUpdatedAt,
    usageSnapshotPath,
    zaiSnapshotPath,
    type Usage,
} from "./usage-bar.ts";
import { ZAI_PROVIDER_IDS, loadSnapshot } from "./zai-usage.ts";
import {
    defaultModelRolesPath,
    describeRoles,
    loadModelRoles,
    type RoleDescription,
} from "./model-roles.ts";

/** Percent used above which the Claude 5h rule fires; the rule needs strictly more. */
export const QUOTA_SUGGEST_ABOVE = 90;

/** A reading older than this is marked stale; stale readings still count for the rule. */
export const STALE_AFTER_MS = 60 * 60 * 1000;

/**
 * The section's printed percentages are floored to a multiple of this many points.
 * The section lives in the system prompt, the cached prefix of every request: a
 * digit that moves rewrites the prompt and makes the provider re-bill the whole
 * conversation. Only the printed text is bucketed — the rule, the suggestions
 * and the /quota report keep the exact percent. Flooring, never rounding up: a
 * printed figure must never overstate the quota that is left.
 */
export const QUOTA_RENDER_BUCKET = 10;

const bucketPercent = (percent: number): number =>
    Math.floor(percent / QUOTA_RENDER_BUCKET) * QUOTA_RENDER_BUCKET;

/** The one stable line a quota failure falls back to: a silent failure reads as "no problem". */
export const QUOTA_UNAVAILABLE = "Provider quota unavailable — treat provider quota as unknown, not as free.";

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
// A reset this far out is not a reset time: the window would never expire, so
// its percent could not be trusted either. Date renders much further, so this
// is a sanity bound on the reading, not a limit of the formatter.
const RESET_HORIZON_MS = 400 * 365 * 24 * 60 * 60 * 1000;

// One source of truth for "is this a z.ai provider id": the same set the z.ai
// reader detects with, so the suggestion rule and /quota cannot drift apart.
const ZAI_PROVIDERS: readonly string[] = [...ZAI_PROVIDER_IDS];

// A write can land between the caller's clock read and this read, so a few
// seconds of "future" is a race between panes, not a corrupt timestamp. Dropping
// the provider over it would cost one prompt-section change for nothing.
const SNAPSHOT_SKEW_MS = 5000;

export interface QuotaWindow {
    label: "5h" | "7d";
    percent: number;
    resetAt: number | null;
}

export interface ProviderReading {
    name: "Claude" | "z.ai";
    providers: readonly string[];
    updatedAt: number;
    windows: QuotaWindow[];
}

export interface QuotaReadings {
    claude?: ProviderReading;
    zai?: ProviderReading;
}

/** The merged role file, or undefined when it is missing or invalid. One read, one try/catch. */
export function describeRolesSafely(): RoleDescription[] | undefined {
    try {
        return describeRoles(loadModelRoles(defaultModelRolesPath()));
    } catch {
        return undefined;
    }
}

const windowLength = (label: "5h" | "7d"): number => (label === "5h" ? FIVE_HOURS_MS : SEVEN_DAYS_MS);

/**
 * A parser window survives into a reading only when its percent is in 0-100,
 * it has not expired, and its reset is a finite instant inside
 * 0..now+400 years — or null and younger than the window's own length, since
 * a null reset never expires on its own. A dropped window is left out; a
 * fabricated number never replaces it.
 */
const validWindow = (
    label: "5h" | "7d",
    window: { percent: number; resetAt: number | null },
    now: number,
    updatedAt: number,
): QuotaWindow | undefined => {
    if (!Number.isFinite(window.percent) || window.percent < 0 || window.percent > 100) return undefined;
    if (window.resetAt === null) {
        return now - updatedAt > windowLength(label) ? undefined : { label, percent: window.percent, resetAt: null };
    }
    if (!Number.isFinite(window.resetAt) || window.resetAt < 0 || window.resetAt > now + RESET_HORIZON_MS) {
        return undefined;
    }
    if (window.resetAt <= now) return undefined;
    return { label, percent: window.percent, resetAt: window.resetAt };
};

const toQuotaWindows = (usage: Usage, now: number, updatedAt: number): QuotaWindow[] =>
    (
        [
            ["5h", usage.fiveHour],
            ["7d", usage.sevenDay],
        ] as const
    ).flatMap(([label, window]) => {
        const kept = window ? validWindow(label, window, now, updatedAt) : undefined;
        return kept ? [kept] : [];
    });

/** A reading exists only with a usable, not-future `updatedAt` and at least one surviving window. */
const toReading = (
    raw: unknown,
    name: "Claude" | "z.ai",
    providers: readonly string[],
    now: number,
    parse: (data: unknown, now: number) => Usage,
): ProviderReading | undefined => {
    const updatedAt = snapshotUpdatedAt(raw);
    if (updatedAt === undefined || updatedAt > now + SNAPSHOT_SKEW_MS) return undefined;
    const windows = toQuotaWindows(parse(raw, now), now, updatedAt);
    if (windows.length === 0) return undefined;
    return { name, providers, updatedAt, windows };
};

export function toReadings(claudeRaw: unknown, zaiRaw: unknown, now: number): QuotaReadings {
    const readings: QuotaReadings = {};
    const claude = toReading(claudeRaw, "Claude", [...CLAUDE_PROVIDERS], now, parseClaudeSnapshot);
    if (claude) readings.claude = claude;
    const zai = toReading(zaiRaw, "z.ai", ZAI_PROVIDERS, now, loadSnapshot);
    if (zai) readings.zai = zai;
    return readings;
}

/** The only I/O in this module: the two snapshot files, nothing else. */
export function readQuotaReadings(now: number): QuotaReadings {
    return toReadings(readJsonFile(usageSnapshotPath()), readJsonFile(zaiSnapshotPath()), now);
}

/** A model id's provider: the text before the first `/`. */
const providerOf = (model: string): string => model.split("/")[0] ?? model;

const readingFor = (readings: QuotaReadings, provider: string): ProviderReading | undefined => {
    if (readings.zai?.providers.includes(provider)) return readings.zai;
    if (readings.claude?.providers.includes(provider)) return readings.claude;
    return undefined;
};

/** A provider is exhausted when a current reading shows any window above the threshold. Unknown is not exhausted. */
const exhausted = (readings: QuotaReadings, provider: string): boolean => {
    const reading = readingFor(readings, provider);
    return reading !== undefined && reading.windows.some((window) => window.percent > QUOTA_SUGGEST_ABOVE);
};

/** "2026-12-07 14:05 UTC", or "unknown" for anything it cannot render. Total: never throws. */
export function formatUtc(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) return "unknown";
    try {
        return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    } catch {
        return "unknown";
    }
}

/**
 * The stamp line for the readings section, hour precision only. A
 * minute-precise stamp would rewrite the prompt every call and re-bill the
 * cached prefix, so the stamp names only the UTC hour of `now`. Total:
 * never throws; an unusable clock renders an empty stamp.
 */
export function quotaStamp(now: number): string {
    if (!Number.isFinite(now) || now < 0) return "";
    try {
        return `Readings as of ${new Date(now).toISOString().slice(0, 13)}:00 UTC`;
    } catch {
        return "";
    }
}

/**
 * One line per Claude-default role, in role-file order: the first alternative
 * whose provider is neither Claude nor exhausted, or the explicit reason the
 * role stays on its default. Roles whose default is not Claude get no line,
 * and an invalid role file (undefined) yields no lines at all.
 */
export function claudeSuggestions(readings: QuotaReadings, roles: RoleDescription[] | undefined): string[] {
    if (roles === undefined) return [];
    const fiveHour = readings.claude?.windows.find((window) => window.label === "5h");
    if (fiveHour === undefined || fiveHour.percent <= QUOTA_SUGGEST_ABOVE) return [];
    const lines: string[] = [];
    for (const described of roles) {
        if (!CLAUDE_PROVIDERS.has(providerOf(described.model))) continue;
        const chosen = described.alternatives.findIndex(
            (alternative) =>
                !CLAUDE_PROVIDERS.has(providerOf(alternative.model)) &&
                !exhausted(readings, providerOf(alternative.model)),
        );
        if (chosen >= 0) {
            const n = chosen + 1;
            lines.push(
                `  - ${described.role}: \`${described.alternatives[chosen]!.model}\` (alternative ${n}: pass it as \`model\`, or \`model-role -- ${described.role} --fallback ${n}\`).`,
            );
            continue;
        }
        // Silence would read as "no problem", so the failing condition is named.
        const hasNonClaude = described.alternatives.some(
            (alternative) => !CLAUDE_PROVIDERS.has(providerOf(alternative.model)),
        );
        const reason = hasNonClaude ? "every non-Claude alternative is above the threshold" : "no non-Claude alternative";
        const reset =
            fiveHour.resetAt === null
                ? "until the 5h window resets"
                : `until the 5h window resets at ${formatUtc(fiveHour.resetAt)}`;
        lines.push(`  - ${described.role}: ${reason}; it stays on its default ${reset}.`);
    }
    return lines;
}

const providerLine = (
    reading: ProviderReading,
    now: number,
    render: (n: number) => number = (n) => n,
): string => {
    const windows = reading.windows
        .map(
            (window) =>
                `${window.label} ${render(100 - window.percent)}% left, resets ${window.resetAt === null ? "unknown" : formatUtc(window.resetAt)}`,
        )
        .join("; ");
    const stale = now - reading.updatedAt > STALE_AFTER_MS ? ", stale (over 1 h old)" : "";
    return `- ${reading.name} (${reading.providers.join(", ")}): ${windows}${stale}.`;
};

/** One provider's block for the report: its reading, or the path that would have held one. */
const providerBlock = (
    reading: ProviderReading | undefined,
    name: "Claude" | "z.ai",
    snapshotPath: string,
    now: number,
): string => (reading ? providerLine(reading, now) : `- ${name} — no cached reading (${snapshotPath})`);

/**
 * The agent-facing section, or undefined when neither provider has a reading.
 * It carries one hour-precise stamp of the readings (quotaStamp): a changed
 * section is re-sent in full and breaks the provider cache, so it renders only
 * what changes when a reading changes — and prints each percent floored to a
 * bucket, so a move inside one re-sends nothing. The stamp moves only when the
 * UTC hour moves, so a minute-level clock change re-sends nothing.
 */
export function quotaSection(
    readings: QuotaReadings,
    roles: RoleDescription[] | undefined,
    now: number,
): string | undefined {
    const providerLines = [readings.claude, readings.zai].flatMap((reading) =>
        reading ? [providerLine(reading, now, bucketPercent)] : [],
    );
    if (providerLines.length === 0) return undefined;
    const lines = [
        "[PROVIDER QUOTA]",
        quotaStamp(now),
        "- Cached readings, not a live check. Before dispatching long work, prefer a provider with quota left.",
        ...providerLines,
    ];
    // No suggestion can exist without a Claude 5h window, so the header is
    // rendered from the same window the suggestions were computed from.
    const fiveHour = readings.claude?.windows.find((window) => window.label === "5h");
    const suggestions = fiveHour ? claudeSuggestions(readings, roles) : [];
    if (fiveHour && suggestions.length > 0) {
        lines.push(
            `- Claude 5h window is above ${QUOTA_SUGGEST_ABOVE}% used: spawn these Claude-default roles on their first non-Claude alternative with quota left.`,
            ...suggestions,
        );
    }
    return lines.join("\n");
}

// With no valid role file the section carries no suggestion, so the firing line
// must not point at one.
const ruleLine = (readings: QuotaReadings, roles: RoleDescription[] | undefined): string => {
    const fiveHour = readings.claude?.windows.find((window) => window.label === "5h");
    if (fiveHour === undefined) return "Rule: no Claude 5h reading";
    if (fiveHour.percent > QUOTA_SUGGEST_ABOVE) {
        if (roles === undefined) {
            return `Rule: Claude 5h above ${QUOTA_SUGGEST_ABOVE}% used — no suggestion, role file invalid.`;
        }
        if (!roles.some((described) => CLAUDE_PROVIDERS.has(providerOf(described.model)))) {
            return `Rule: Claude 5h above ${QUOTA_SUGGEST_ABOVE}% used — no Claude-default role to move.`;
        }
        return `Rule: Claude 5h above ${QUOTA_SUGGEST_ABOVE}% used — see the provider_quota section for the suggestion.`;
    }
    return `Rule: Claude 5h at ${fiveHour.percent}% used — at or below the ${QUOTA_SUGGEST_ABOVE}% threshold.`;
};

/**
 * The /quota report: the same provider lines as the section (or "no cached
 * reading" with the path), the providers named in the role file that have no
 * reader, and the rule's current state. Verbose is fine here: it goes to a
 * notification, never the model context.
 */
export function quotaReport(
    readings: QuotaReadings,
    roles: RoleDescription[] | undefined,
    rolesFile: string,
): string {
    const now = Date.now();
    const lines = ["Provider quota — cached snapshots; /quota makes no network call."];
    lines.push(providerBlock(readings.claude, "Claude", usageSnapshotPath(), now));
    lines.push(providerBlock(readings.zai, "z.ai", zaiSnapshotPath(), now));
    if (roles === undefined) {
        lines.push(`No quota reader for: not listed — role file invalid (${rolesFile})`);
    } else {
        const others = [
            ...new Set(
                roles
                    .flatMap((described) => [described.model, ...described.alternatives.map((alternative) => alternative.model)])
                    .map(providerOf),
            ),
        ]
            .filter((provider) => !CLAUDE_PROVIDERS.has(provider) && !ZAI_PROVIDER_IDS.has(provider))
            .sort();
        if (others.length > 0) lines.push(`No quota reader for: ${others.join(", ")}.`);
    }
    lines.push(ruleLine(readings, roles));
    return lines.join("\n");
}
