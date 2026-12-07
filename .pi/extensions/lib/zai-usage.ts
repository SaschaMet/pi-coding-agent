/**
 * Pure z.ai GLM Coding Plan logic: provider detection shared by the cache clock
 * and the usage extension, plus quota parsing, footer text, and the snapshot
 * shape. No pi imports, no fetch, no fs, so it is testable alone.
 */

export interface ZaiWindow {
    /** Used share of the window, 0-100, computed from credits (never the rounded payload field). */
    percent: number;
    /** Credits used in this window. */
    used: number;
    /** Total credits of the window. */
    total: number;
    /** Reset time in epoch ms, or null when the event carried none. */
    resetAt: number | null;
}

export interface ZaiUsage {
    level?: string;
    fiveHour?: ZaiWindow;
    sevenDay?: ZaiWindow;
}

export const SNAPSHOT_SCHEMA = 1;

export const ZAI_PROVIDER_IDS = new Set(["zai", "zai-coding-cn"]);
const ZAI_HOSTS = /(^|\.)api\.z\.ai$|(^|\.)bigmodel\.cn$/i;

/** A team seat: the two IDs z.ai's own client sends as seat headers. */
export interface TeamSeat {
    organizationId: string;
    projectId: string;
}

const TEAM_PROJECT_TYPE = 2;
const TEAM_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_ORGANIZATIONS = 64;
const MAX_PROJECTS = 64;

const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

/**
 * HTTP-200 business failure (`success:false`): the only reply that justifies
 * looking for a team seat. Transport, auth, and malformed replies do not.
 */
export function isBusinessFailure(body: unknown): boolean {
    const envelope = record(body);
    return Boolean(envelope && envelope.success === false);
}

/**
 * getCustomerInfo reply → the account's single active team project
 * (`projectType: 2`). "ambiguous" when several (or over the scan caps) exist;
 * undefined when none or the reply is unusable. Only the two IDs are read;
 * names and contact details are ignored. Mirrors z.ai's own desktop client.
 */
export function parseTeamSeat(body: unknown): TeamSeat | "ambiguous" | undefined {
    const envelope = record(body);
    if (!envelope || envelope.success === false) return undefined;
    if (envelope.code !== undefined && ![0, 200, "0", "200"].includes(envelope.code as number | string)) {
        return undefined;
    }
    const organizations = record(envelope.data)?.organizations;
    if (!Array.isArray(organizations)) return undefined;
    const found = new Map<string, TeamSeat>();
    let overCap = organizations.length > MAX_ORGANIZATIONS;
    for (const rawOrganization of organizations.slice(0, MAX_ORGANIZATIONS)) {
        const organization = record(rawOrganization);
        if (!organization || !Array.isArray(organization.projects)) continue;
        if (organization.projects.length > MAX_PROJECTS) overCap = true;
        for (const rawProject of organization.projects.slice(0, MAX_PROJECTS)) {
            const project = record(rawProject);
            if (!project || project.projectType !== TEAM_PROJECT_TYPE) continue;
            const status = project.status;
            if (status !== undefined && (typeof status !== "string" || status.toLowerCase() !== "active")) continue;
            const projectOrg = typeof project.organizationId === "string" ? project.organizationId.trim() : "";
            const organizationId =
                projectOrg || (typeof organization.organizationId === "string" ? organization.organizationId.trim() : "");
            const projectId = typeof project.projectId === "string" ? project.projectId.trim() : "";
            if (!TEAM_ID_PATTERN.test(organizationId) || !TEAM_ID_PATTERN.test(projectId)) continue;
            found.set(`${organizationId}\n${projectId}`, { organizationId, projectId });
        }
    }
    if (found.size === 0) return overCap ? "ambiguous" : undefined;
    return found.size === 1 && !overCap ? [...found.values()][0] : "ambiguous";
}

const finite = (value: unknown): number | undefined => {
    if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
    if (typeof value === "string") {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
};

const percentOf = (used: number, total: number): number =>
    Math.min(100, Math.max(0, Math.round((100 * used) / total)));

interface LimitEntry {
    type?: unknown;
    unit?: unknown;
    number?: unknown;
    usage?: unknown;
    currentValue?: unknown;
    nextResetTime?: unknown;
}

/** One limits[] entry → a window, or undefined when it is not the wanted kind. */
const parseWindow = (entry: LimitEntry, unit: number, windowNumber: number): ZaiWindow | undefined => {
    if (entry.type !== "CREDIT_LIMIT") return undefined;
    if (entry.unit !== unit || entry.number !== windowNumber) return undefined;
    const total = finite(entry.usage);
    const used = finite(entry.currentValue);
    if (!total || total <= 0 || used === undefined) return undefined;
    const clampedUsed = Math.max(0, used);
    const reset = finite(entry.nextResetTime);
    return {
        percent: percentOf(clampedUsed, total),
        used: clampedUsed,
        total,
        resetAt: reset && reset > 0 ? reset : null,
    };
};

const collectWindows = (limits: unknown[]): ZaiUsage => {
    const usage: ZaiUsage = {};
    for (const raw of limits) {
        if (typeof raw !== "object" || raw === null) continue;
        const entry = raw as LimitEntry;
        usage.fiveHour ??= parseWindow(entry, 3, 5);
        usage.sevenDay ??= parseWindow(entry, 6, 1);
    }
    return usage;
};

/**
 * Quota payload → windows. The endpoint answers errors as HTTP 200 with
 * success:false, so the body — not a status code — decides. Percent comes from
 * currentValue/usage; the payload's rounded percentage field can disagree with
 * remaining. Unknown and legacy (TIME_LIMIT) entries are ignored. Undefined
 * when nothing usable is in the body.
 */
export function parseQuota(body: unknown): ZaiUsage | undefined {
    if (typeof body !== "object" || body === null) return undefined;
    const envelope = body as { success?: unknown; data?: { level?: unknown; limits?: unknown } };
    if (envelope.success !== true) return undefined;
    const data = envelope.data;
    if (typeof data !== "object" || data === null || !Array.isArray(data.limits)) return undefined;
    const usage = collectWindows(data.limits);
    if (typeof data.level === "string" && data.level.length > 0) usage.level = data.level;
    return usage.fiveHour || usage.sevenDay ? usage : undefined;
}

/** Footer text, or undefined when no window is known. */
export function formatUsage(usage: ZaiUsage): string | undefined {
    const parts = [
        usage.fiveHour && `5h ${usage.fiveHour.percent}%`,
        usage.sevenDay && `7d ${usage.sevenDay.percent}%`,
    ].filter(Boolean);
    return parts.length > 0 ? `GLM ${parts.join(" · ")}` : undefined;
}

/** Snapshot object for zai.json: percentages, credits, resets, level — never a key. */
export function buildSnapshot(usage: ZaiUsage, now: number): Record<string, unknown> {
    return {
        schema: SNAPSHOT_SCHEMA,
        updatedAt: now,
        level: usage.level ?? null,
        fiveHour: usage.fiveHour?.percent ?? null,
        sevenDay: usage.sevenDay?.percent ?? null,
        fiveHourResetAt: usage.fiveHour?.resetAt ?? null,
        sevenDayResetAt: usage.sevenDay?.resetAt ?? null,
        fiveHourUsed: usage.fiveHour?.used ?? null,
        fiveHourTotal: usage.fiveHour?.total ?? null,
        sevenDayUsed: usage.sevenDay?.used ?? null,
        sevenDayTotal: usage.sevenDay?.total ?? null,
    };
}

const readSnapshotWindow = (
    percent: unknown,
    used: unknown,
    total: unknown,
    resetAt: unknown,
    now: number,
): ZaiWindow | undefined => {
    const percentValue = finite(percent);
    // Outside 0-100 the value is wrong, not clamped: a clamped number would
    // read as a full window left and steer a decision the wrong way.
    if (percentValue === undefined || percentValue < 0 || percentValue > 100) return undefined;
    const reset = finite(resetAt);
    // A reset field that is present but unusable marks a corrupt window, not a
    // window with no reset: keeping it would hold its percent for the whole length.
    if (resetAt != null && reset === undefined) return undefined;
    if (reset !== undefined && reset <= now) return undefined;
    const usedValue = finite(used) ?? 0;
    const totalValue = finite(total) ?? 0;
    return {
        percent: Math.min(100, Math.max(0, Math.round(percentValue))),
        used: usedValue,
        total: totalValue,
        resetAt: reset && reset > 0 ? reset : null,
    };
};

/** Last known windows from a snapshot; expired windows dropped; {} when unreadable. */
export function loadSnapshot(data: unknown, now: number): ZaiUsage {
    if (typeof data !== "object" || data === null) return {};
    const snapshot = data as Record<string, unknown>;
    if (snapshot.schema !== SNAPSHOT_SCHEMA) return {};
    const fiveHour = readSnapshotWindow(
        snapshot.fiveHour,
        snapshot.fiveHourUsed,
        snapshot.fiveHourTotal,
        snapshot.fiveHourResetAt,
        now,
    );
    const sevenDay = readSnapshotWindow(
        snapshot.sevenDay,
        snapshot.sevenDayUsed,
        snapshot.sevenDayTotal,
        snapshot.sevenDayResetAt,
        now,
    );
    const usage: ZaiUsage = { ...(fiveHour && { fiveHour }), ...(sevenDay && { sevenDay }) };
    if (typeof snapshot.level === "string" && snapshot.level.length > 0) usage.level = snapshot.level;
    return usage;
}

/**
 * A model served by z.ai: the built-in provider ids, or any provider entry
 * whose base URL host is a z.ai coding-plan host. The host is parsed out of the
 * URL — a full-URL regex test never matches. A malformed URL is not z.ai.
 */
export function isZaiModel(
    model: { provider?: string; api?: string; baseUrl?: string } | undefined,
): boolean {
    if (model?.provider && ZAI_PROVIDER_IDS.has(model.provider)) return true;
    if (!model?.baseUrl) return false;
    try {
        return ZAI_HOSTS.test(new URL(model.baseUrl).hostname);
    } catch {
        return false;
    }
}
