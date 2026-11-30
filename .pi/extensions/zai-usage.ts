/**
 * Z.ai GLM Coding Plan usage extension.
 *
 * Polls the plan's quota endpoint (the same console API z.ai's own official
 * plugin reads), turns the 5-hour and weekly credit windows into a footer
 * segment (`GLM 5h N% · 7d M%`), and writes them to the snapshot file the
 * agent-usage-bar menu-bar app reads (`zai.json`, next to its `usage.json`).
 * The app itself stays offline: this extension is its only writer.
 *
 * Auth comes from pi's provider registry (`ctx.modelRegistry.getProviderAuth`),
 * which resolves `$ENV`, `!command`, auth.json, and models.json keys — the raw
 * models.json value is never read here. Fetches are fire-and-forget, so no turn
 * ever waits on the network, and an in-memory last-attempt timestamp paces
 * successes and failures alike to one attempt per 120 seconds; the shared
 * snapshot's mtime-equivalent (`updatedAt`) paces them across panes. Errors
 * arrive as HTTP 200 with `success:false`, and any failure — missing auth,
 * fetch, timeout, parse, write — keeps the last good snapshot and hides data
 * rather than failing the turn.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import {
    buildSnapshot,
    formatUsage,
    isBusinessFailure,
    isZaiModel,
    loadSnapshot,
    parseQuota,
    parseTeamSeat,
    type TeamSeat,
} from "./lib/zai-usage.ts";

const ZAI_USAGE_REGISTERED = Symbol.for("pi.extensions.zai-usage.registered");

const STATUS_KEY = "zai-usage";
const FETCH_TIMEOUT_MS = 5000;
/** One attempt per 120 s, gated on the last attempt — not the last success. */
const RETRY_MS = 120_000;
const MONITOR_PATH = "/api/monitor/usage/quota/limit";
const CUSTOMER_INFO_PATH = "/api/biz/customer/getCustomerInfo";
/** Coding-plan hosts per built-in provider id, used when auth carries no baseUrl. */
const DEFAULT_ORIGINS: Record<string, string> = {
    zai: "https://api.z.ai",
    "zai-coding-cn": "https://open.bigmodel.cn",
};

interface ProviderAuth {
    apiKey: string;
    baseUrl?: string;
    id: string;
}

/** The zai.json snapshot as stored on disk; loadSnapshot validates it. */
type SnapshotData = { updatedAt?: unknown } & Record<string, unknown>;

type ModelRef = { provider?: string; api?: string; baseUrl?: string } | undefined;

/** Same directory rule as claude-usage.ts, so the app finds both next to each other. */
const snapshotPath = (): string => {
    const override = process.env.AGENT_USAGE_BAR_SNAPSHOT?.trim();
    const usageFile = override
        ? path.resolve(override)
        : path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude"), "usage-bar", "usage.json");
    return path.join(path.dirname(usageFile), "zai.json");
};

const readSnapshotFile = (): SnapshotData | undefined => {
    try {
        return JSON.parse(fs.readFileSync(snapshotPath(), "utf8")) as SnapshotData;
    } catch {
        return undefined;
    }
};

const snapshotUpdatedAt = (raw: SnapshotData | undefined): number => {
    const updatedAt = raw?.updatedAt;
    return typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : 0;
};

/** Same shape and permissions as agent-usage-bar's own writer; never throws. */
function writeSnapshot(usage: Parameters<typeof buildSnapshot>[0], now: number): void {
    try {
        const target = snapshotPath();
        const dir = path.dirname(target);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const temp = path.join(dir, `.zai.${process.pid}.tmp`);
        fs.writeFileSync(temp, JSON.stringify(buildSnapshot(usage, now)), { encoding: "utf8", mode: 0o600 });
        fs.renameSync(temp, target);
    } catch {
        // A failed write must never fail the turn; the bar keeps its last reading.
    }
}

const authCandidateIds = (model: ModelRef): string[] => {
    const current = model?.provider;
    if (current === "zai") return ["zai", "zai-coding-cn"];
    if (current === "zai-coding-cn") return ["zai-coding-cn", "zai"];
    // A custom provider id that still points at z.ai hosts.
    if (current && isZaiModel(model)) return [current, "zai", "zai-coding-cn"];
    return ["zai", "zai-coding-cn"];
};

const resolveAuth = async (ctx: ExtensionContext): Promise<ProviderAuth | undefined> => {
    const registry = ctx.modelRegistry as
        | { getProviderAuth?: (id: string) => Promise<{ auth?: { apiKey?: string; baseUrl?: string } } | undefined> }
        | undefined;
    if (!registry?.getProviderAuth) return undefined;
    for (const id of authCandidateIds(ctx.model as ModelRef)) {
        try {
            const auth = await registry.getProviderAuth(id);
            if (auth?.auth?.apiKey) return { apiKey: auth.auth.apiKey, baseUrl: auth.auth.baseUrl, id };
        } catch {
            // Try the next candidate id.
        }
    }
    return undefined;
};

const monitorOrigin = (auth: ProviderAuth): string | undefined => {
    if (auth.baseUrl) {
        try {
            return new URL(auth.baseUrl).origin;
        } catch {
            // Fall through to the built-in host for the resolved provider id.
        }
    }
    return DEFAULT_ORIGINS[auth.id];
};

/** Team seats read their quota from the same endpoint with ?type=2. */
const teamUrl = (origin: string): string => `${origin}${MONITOR_PATH}?type=2`;

/** The two seat headers z.ai's own client sends. */
const seatHeaders = (seat: TeamSeat): Record<string, string> => ({
    "bigmodel-organization": seat.organizationId,
    "bigmodel-project": seat.projectId,
});

export default function zaiUsageExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[ZAI_USAGE_REGISTERED]) return;
    guardPi[ZAI_USAGE_REGISTERED] = true;

    // Whether the session's current model is a z.ai model. Updated on
    // session_start and model_select so a fetch that settles after a switch
    // cannot redraw the footer on a non-z.ai session.
    let modelIsZai = false;
    let footerText: string | undefined;
    let lastAttemptAt: number | undefined;

    const drawFooter = (ctx: ExtensionContext): void => {
        if (ctx.mode !== "tui" || !modelIsZai) return;
        const text = formatUsage(loadSnapshot(readSnapshotFile(), Date.now()));
        if (text === footerText) return;
        footerText = text;
        ctx.ui.setStatus(STATUS_KEY, text);
    };

    const clearFooter = (ctx: ExtensionContext): void => {
        footerText = undefined;
        ctx.ui.setStatus(STATUS_KEY, undefined);
    };

    // A team seat discovered via getCustomerInfo, reused until a lookup with
    // it fails (then the next refresh rediscovers). Memory only — never written.
    let teamSeat: TeamSeat | undefined;

    const fetchAndApply = async (ctx: ExtensionContext): Promise<void> => {
        const auth = await resolveAuth(ctx);
        if (!auth) return;
        const origin = monitorOrigin(auth);
        if (!origin) return;
        // One deadline covers the whole refresh, discovery included.
        const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
        // z.ai's official usage script sends the key without a Bearer prefix.
        const headers = {
            Authorization: auth.apiKey,
            "Accept-Language": "en-US,en",
            "Content-Type": "application/json",
        };
        const getJson = async (url: string, seat?: TeamSeat): Promise<unknown> => {
            const response = await fetch(url, {
                headers: { ...headers, ...(seat ? seatHeaders(seat) : {}) },
                signal,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return response.json().catch(() => undefined);
        };
        try {
            let body: unknown;
            if (teamSeat) {
                body = await getJson(teamUrl(origin), teamSeat);
            } else {
                body = await getJson(`${origin}${MONITOR_PATH}`);
            }
            let usage = parseQuota(body);
            // A key with no personal plan may sit on a team seat; z.ai's own
            // client resolves it the same way. Only an HTTP-200 business
            // failure (success:false) justifies discovery — never transport,
            // auth, or malformed replies.
            if (!usage && !teamSeat && isBusinessFailure(body)) {
                const info = await getJson(`${origin}${CUSTOMER_INFO_PATH}`);
                const seat = parseTeamSeat(info);
                // Zero projects or an ambiguous account: keep the original
                // failure, silently.
                if (seat === undefined || seat === "ambiguous") return;
                teamSeat = seat;
                body = await getJson(teamUrl(origin), seat);
                usage = parseQuota(body);
            }
            if (!usage) {
                // A remembered seat that stopped answering like a plan is dropped;
                // the next refresh rediscovers.
                if (teamSeat && isBusinessFailure(body)) teamSeat = undefined;
                return;
            }
            writeSnapshot(usage, Date.now());
            // Subagent sessions bind extensions in "print" mode; only the
            // interactive session owns the footer — and only while the current
            // model is still z.ai (a switch may have happened while we fetched).
            if (ctx.mode === "tui" && modelIsZai) {
                const text = formatUsage(usage);
                if (text !== footerText) {
                    footerText = text;
                    ctx.ui.setStatus(STATUS_KEY, text);
                }
            }
        } catch {
            // Network, timeout, or parse failure: the last snapshot stays; the
            // in-memory gate paces the retry.
        }
    };

    const maybeFetch = (ctx: ExtensionContext): void => {
        const now = Date.now();
        if (lastAttemptAt !== undefined && now - lastAttemptAt < RETRY_MS) return;
        if (now - snapshotUpdatedAt(readSnapshotFile()) < RETRY_MS) return;
        // Marked before the call so a failure starts its own backoff.
        lastAttemptAt = now;
        // Fire-and-forget: the turn never waits for the network.
        void fetchAndApply(ctx).catch(() => {});
    };

    pi.on("session_start", (_event, ctx) => {
        modelIsZai = isZaiModel(ctx.model as ModelRef);
        // The footer restores from the last snapshot (expired windows dropped);
        // every session mode may fetch and write, only TUI draws.
        drawFooter(ctx);
        if (modelIsZai) maybeFetch(ctx);
    });

    pi.on("after_provider_response", (_event, ctx) => {
        if (!isZaiModel(ctx.model as ModelRef)) return;
        // Whether or not the gate lets this response fetch, the footer shows
        // the freshest snapshot this pane knows (often another pane's write).
        maybeFetch(ctx);
        drawFooter(ctx);
    });

    pi.on("model_select", (event, ctx) => {
        if (ctx.mode !== "tui") return;
        modelIsZai = isZaiModel((event as { model?: ModelRef }).model);
        if (modelIsZai) {
            drawFooter(ctx);
        } else {
            clearFooter(ctx);
        }
    });
}
