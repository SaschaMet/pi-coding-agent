import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import zaiUsageExtension from "../.pi/extensions/zai-usage.ts";
import { asExtensionAPI, createFakePi, createFakeUi } from "./helpers/fake-pi.ts";
import {
    buildSnapshot,
    formatUsage,
    isBusinessFailure,
    isZaiModel,
    loadSnapshot,
    parseQuota,
    parseTeamSeat,
    SNAPSHOT_SCHEMA,
    type ZaiUsage,
} from "../.pi/extensions/lib/zai-usage.ts";

type Fake = ReturnType<typeof createFakePi>;

// Real quota payload from a verified 2026-11-29 run of
// GET https://api.z.ai/api/monitor/usage/quota/limit (Lite plan): errors arrive
// as HTTP 200 with success:false, percentages in the body are rounded and can
// disagree with remaining, and windows are identified by (unit, number).
const VERIFIED_PAYLOAD = {
    code: 200,
    msg: "Operation successful",
    success: true,
    data: {
        level: "lite",
        limits: [
            {
                type: "CREDIT_LIMIT",
                unit: 3,
                number: 5,
                usage: 2000,
                currentValue: 271,
                remaining: 1728,
                percentage: 13,
                nextResetTime: 1795989661525,
            },
            {
                type: "CREDIT_LIMIT",
                unit: 6,
                number: 1,
                usage: 10000,
                currentValue: 965,
                remaining: 9034,
                percentage: 9,
                nextResetTime: 1796519274984,
            },
        ],
    },
};

const NOW = 1795989600000;

describe("parseQuota", () => {
    it("maps the verified payload to both windows, percent from credits", () => {
        expect(parseQuota(VERIFIED_PAYLOAD)).toEqual({
            level: "lite",
            fiveHour: { percent: 14, used: 271, total: 2000, resetAt: 1795989661525 },
            sevenDay: { percent: 10, used: 965, total: 10000, resetAt: 1796519274984 },
        });
    });

    it("rejects error bodies that arrive with HTTP 200", () => {
        expect(parseQuota({ code: 1001, msg: "Authentication parameter not received", success: false })).toBeUndefined();
        expect(parseQuota({ code: 401, msg: "token expired or incorrect", success: false })).toBeUndefined();
    });

    it("rejects bodies without data, limits, or object shape", () => {
        expect(parseQuota(undefined)).toBeUndefined();
        expect(parseQuota("ok")).toBeUndefined();
        expect(parseQuota({ code: 200, success: true })).toBeUndefined();
        expect(parseQuota({ code: 200, success: true, data: { level: "lite" } })).toBeUndefined();
        expect(parseQuota({ code: 200, success: true, data: { limits: [] } })).toBeUndefined();
    });

    it("ignores legacy and unknown limit entries, keeps the known ones", () => {
        const body = {
            success: true,
            data: {
                limits: [
                    {
                        type: "TIME_LIMIT",
                        unit: 4,
                        number: 30,
                        usage: 300,
                        currentValue: 12,
                        nextResetTime: NOW + 1,
                    },
                    VERIFIED_PAYLOAD.data.limits[0],
                ],
            },
        };
        expect(parseQuota(body)).toEqual({
            fiveHour: { percent: 14, used: 271, total: 2000, resetAt: 1795989661525 },
        });
    });

    it("clamps the percent and skips windows without a positive total", () => {
        const window = (currentValue: number, usage: number) => ({
            success: true,
            data: { limits: [{ type: "CREDIT_LIMIT", unit: 3, number: 5, usage, currentValue }] },
        });
        expect(parseQuota(window(3000, 2000))?.fiveHour?.percent).toBe(100);
        expect(parseQuota(window(-5, 2000))?.fiveHour?.percent).toBe(0);
        expect(parseQuota(window(100, 0))).toBeUndefined();
        expect(parseQuota(window(Number.NaN, 2000))).toBeUndefined();
    });

    it("keeps a window whose reset is missing but drops a non-numeric one", () => {
        const window = (nextResetTime: unknown) => ({
            success: true,
            data: {
                limits: [
                    { type: "CREDIT_LIMIT", unit: 6, number: 1, usage: 10000, currentValue: 965, nextResetTime },
                ],
            },
        });
        expect(parseQuota(window(undefined))?.sevenDay?.resetAt).toBeNull();
        expect(parseQuota(window("soon"))?.sevenDay?.resetAt).toBeNull();
        expect(parseQuota(window(0))?.sevenDay?.resetAt).toBeNull();
        expect(parseQuota(window(1796519274984))?.sevenDay?.resetAt).toBe(1796519274984);
    });
});

describe("formatUsage", () => {
    it("renders both windows as the GLM footer segment", () => {
        const usage = parseQuota(VERIFIED_PAYLOAD)!;
        expect(formatUsage(usage)).toBe("GLM 5h 14% · 7d 10%");
    });

    it("renders one window, and nothing when none is known", () => {
        expect(formatUsage({ fiveHour: { percent: 8, used: 1, total: 2, resetAt: null } })).toBe("GLM 5h 8%");
        expect(formatUsage({})).toBeUndefined();
    });
});

describe("snapshot round-trip", () => {
    it("buildSnapshot → JSON → loadSnapshot preserves the windows", () => {
        const usage = parseQuota(VERIFIED_PAYLOAD)!;
        const snapshot = buildSnapshot(usage, NOW);
        expect(snapshot.schema).toBe(SNAPSHOT_SCHEMA);
        const restored = loadSnapshot(JSON.parse(JSON.stringify(snapshot)), NOW + 1);
        expect(restored).toEqual(usage);
    });

    it("writes null for missing windows and reads them back as missing", () => {
        const snapshot = buildSnapshot({ level: "lite" }, NOW);
        expect(snapshot).toEqual({
            schema: SNAPSHOT_SCHEMA,
            updatedAt: NOW,
            level: "lite",
            fiveHour: null,
            sevenDay: null,
            fiveHourResetAt: null,
            sevenDayResetAt: null,
            fiveHourUsed: null,
            fiveHourTotal: null,
            sevenDayUsed: null,
            sevenDayTotal: null,
        });
        expect(loadSnapshot(snapshot, NOW)).toEqual({ level: "lite" });
    });

    it("drops a window whose reset has passed and keeps reset-free windows", () => {
        const expired: ZaiUsage = {
            fiveHour: { percent: 14, used: 271, total: 2000, resetAt: NOW - 1 },
            sevenDay: { percent: 10, used: 965, total: 10000, resetAt: NOW + 1 },
        };
        const restored = loadSnapshot(buildSnapshot(expired, NOW - 60_000), NOW);
        expect(restored).toEqual({ sevenDay: expired.sevenDay });
        const noReset = loadSnapshot(
            { schema: SNAPSHOT_SCHEMA, sevenDay: 10 },
            NOW,
        );
        expect(noReset).toEqual({ sevenDay: { percent: 10, used: 0, total: 0, resetAt: null } });
    });

    it("returns {} for a wrong schema or an unreadable snapshot", () => {
        expect(loadSnapshot({ schema: 2, fiveHour: 10 }, NOW)).toEqual({});
        expect(loadSnapshot("junk", NOW)).toEqual({});
        expect(loadSnapshot({ schema: SNAPSHOT_SCHEMA, fiveHour: "high" }, NOW)).toEqual({});
    });
});

describe("isZaiModel", () => {
    it("matches the provider ids and z.ai hosts, not lookalikes", () => {
        expect(isZaiModel({ provider: "zai" })).toBe(true);
        expect(isZaiModel({ provider: "zai-coding-cn" })).toBe(true);
        expect(isZaiModel({ provider: "custom", baseUrl: "https://api.z.ai/api/coding/paas/v4" })).toBe(true);
        expect(isZaiModel({ provider: "custom", baseUrl: "https://open.bigmodel.cn/api/anthropic" })).toBe(true);
        expect(isZaiModel({ provider: "openai", baseUrl: "https://api.openai.com/v1" })).toBe(false);
        expect(isZaiModel({ provider: "custom", baseUrl: "https://api.z.ai.example.com/v1" })).toBe(false);
        expect(isZaiModel({ provider: "custom", baseUrl: "not a url" })).toBe(false);
        expect(isZaiModel(undefined)).toBe(false);
    });
});

describe("isBusinessFailure", () => {
    it("recognizes HTTP-200 business failures and nothing else", () => {
        expect(isBusinessFailure({ code: 500, msg: "no plan", success: false })).toBe(true);
        expect(isBusinessFailure({ code: 401, success: false })).toBe(true);
        expect(isBusinessFailure(VERIFIED_PAYLOAD)).toBe(false);
        expect(isBusinessFailure(undefined)).toBe(false);
        expect(isBusinessFailure("nope")).toBe(false);
    });
});

describe("parseTeamSeat", () => {
    const customerInfo = (projects: object[], organizationId = "org-abc123") => ({
        success: true,
        code: 0,
        data: { organizations: [{ organizationId, projects }] },
    });
    const teamProject = (projectId: string, extra: Record<string, unknown> = {}) => ({
        projectId,
        organizationId: "org-abc123",
        projectType: 2,
        status: "active",
        ...extra,
    });

    it("picks the account's single active team project", () => {
        expect(parseTeamSeat(customerInfo([teamProject("proj-def456")]))).toEqual({
            organizationId: "org-abc123",
            projectId: "proj-def456",
        });
    });

    it("falls back to the organization id and keeps status-free projects", () => {
        const withoutOrg = { projectId: "proj-1", projectType: 2 };
        expect(parseTeamSeat(customerInfo([withoutOrg]))).toEqual({ organizationId: "org-abc123", projectId: "proj-1" });
        expect(parseTeamSeat(customerInfo([teamProject("proj-2", { status: "Active" })]))).toMatchObject({
            projectId: "proj-2",
        });
    });

    it("skips non-team, inactive, and malformed projects", () => {
        expect(parseTeamSeat(customerInfo([{ projectId: "p", projectType: 1 }]))).toBeUndefined();
        expect(parseTeamSeat(customerInfo([teamProject("p", { status: "disabled" })]))).toBeUndefined();
        expect(parseTeamSeat(customerInfo([teamProject("has space")]))).toBeUndefined();
    });

    it("reports ambiguity instead of guessing between seats", () => {
        expect(parseTeamSeat(customerInfo([teamProject("proj-1"), teamProject("proj-2")]))).toBe("ambiguous");
        // The same seat listed twice is one seat.
        expect(parseTeamSeat(customerInfo([teamProject("proj-1"), teamProject("proj-1")]))).toMatchObject({
            projectId: "proj-1",
        });
    });

    it("returns undefined for unusable envelopes", () => {
        expect(parseTeamSeat({ success: false, code: 500 })).toBeUndefined();
        expect(parseTeamSeat({ success: true, code: 401, data: {} })).toBeUndefined();
        expect(parseTeamSeat({ success: true })).toBeUndefined();
        expect(parseTeamSeat("junk")).toBeUndefined();
    });
});

describe("zai-usage extension", () => {
    const STATUS_KEY = "zai-usage";
    const ZAI_MODEL = {
        provider: "zai",
        api: "openai-completions",
        baseUrl: "https://api.z.ai/api/coding/paas/v4",
    };
    const OTHER_MODEL = { provider: "openai", api: "openai-responses" };
    const MONITOR_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
    // The verified 5h window resets 661525 ms after START, so it is live during a test run.
    const START = 1795989000000;

    let dir: string;
    let zaiFile: string;
    const fetchMock = vi.fn();

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "zai-usage-"));
        process.env.AGENT_USAGE_BAR_SNAPSHOT = path.join(dir, "usage.json");
        zaiFile = path.join(dir, "zai.json");
        vi.setSystemTime(START);
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
        delete process.env.AGENT_USAGE_BAR_SNAPSHOT;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const makeCtx = (
        model: object,
        auth: { apiKey?: string; baseUrl?: string } | undefined,
        mode = "tui",
    ) => {
        const ui = createFakeUi();
        return {
            mode,
            hasUI: true,
            ui,
            model,
            modelRegistry: {
                getProviderAuth: vi.fn(async () => (auth === undefined ? undefined : { auth })),
            },
        };
    };

    const register = () => {
        const pi = createFakePi();
        zaiUsageExtension(asExtensionAPI(pi));
        return pi;
    };

    const fire = async (pi: Fake, event: string, ctx: object, payload: Record<string, unknown> = {}) => {
        const handlers = pi.handlers.get(event) ?? [];
        expect(handlers.length).toBe(1);
        await handlers[0]({ type: event, ...payload }, ctx);
    };

    /** Lets the fire-and-forget fetch chain settle; the handler itself never waits. */
    const settle = async () => {
        for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    };

    const okResponse = () => ({ ok: true, json: async () => VERIFIED_PAYLOAD });

    const readZai = (): Record<string, unknown> =>
        fs.existsSync(zaiFile) ? JSON.parse(fs.readFileSync(zaiFile, "utf8")) : {};

    it("AC6 fetches on session_start with a stale snapshot, writes zai.json, and draws the footer", async () => {
        fetchMock.mockResolvedValue(okResponse());
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, { apiKey: "test-key", baseUrl: "https://api.z.ai/api/coding/paas/v4" });
        await fire(pi, "session_start", ctx);
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            MONITOR_URL,
            expect.objectContaining({
                headers: expect.objectContaining({ Authorization: "test-key", "Accept-Language": "en-US,en" }),
            }),
        );
        const snapshot = readZai();
        expect(snapshot).toMatchObject({
            schema: SNAPSHOT_SCHEMA,
            level: "lite",
            fiveHour: 14,
            sevenDay: 10,
            fiveHourUsed: 271,
            fiveHourTotal: 2000,
            sevenDayUsed: 965,
            sevenDayTotal: 10000,
        });
        expect(ctx.ui.setStatus).toHaveBeenCalledWith(STATUS_KEY, "GLM 5h 14% · 7d 10%");
    });

    it("AC6 falls back to the built-in z.ai host when auth carries no baseUrl", async () => {
        fetchMock.mockResolvedValue(okResponse());
        const pi = register();
        await fire(pi, "session_start", makeCtx(ZAI_MODEL, { apiKey: "test-key" }));
        await settle();
        expect(fetchMock).toHaveBeenCalledWith(MONITOR_URL, expect.anything());
    });

    it("AC6 writes the snapshot in print mode but never draws the footer", async () => {
        fetchMock.mockResolvedValue(okResponse());
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, { apiKey: "test-key" }, "print");
        await fire(pi, "session_start", ctx);
        await settle();
        expect(readZai().fiveHour).toBe(14);
        expect(ctx.ui.setStatus).not.toHaveBeenCalled();
    });

    it("AC7 a rejected fetch keeps the old snapshot, draws nothing, and never throws", async () => {
        fs.writeFileSync(zaiFile, JSON.stringify(buildSnapshot({ level: "pro" }, START - 60_000)));
        fetchMock.mockRejectedValue(new Error("network down"));
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, { apiKey: "test-key" });
        await expect(fire(pi, "session_start", ctx)).resolves.toBeUndefined();
        await settle();
        expect(readZai()).toMatchObject({ level: "pro", fiveHour: null });
        // The restore may clear the segment (undefined), but no usage value is drawn.
        expect(ctx.ui.setStatus.mock.calls.filter((call) => call[1] !== undefined)).toHaveLength(0);
    });

    it("AC7 an error body (HTTP 200, success false) is a failure, not a window", async () => {
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({ code: 401, success: false, msg: "bad token" }) });
        const pi = register();
        await fire(pi, "session_start", makeCtx(ZAI_MODEL, { apiKey: "test-key" }));
        await settle();
        expect(readZai()).toEqual({});
    });

    it("AC7 no auth means no fetch and no footer", async () => {
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, undefined);
        await fire(pi, "session_start", ctx);
        await settle();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(ctx.ui.setStatus.mock.calls.filter((call) => call[1] !== undefined)).toHaveLength(0);
    });

    it("AC8 a fresh snapshot blocks the fetch and restores the footer", async () => {
        const usage = parseQuota(VERIFIED_PAYLOAD)!;
        fs.writeFileSync(zaiFile, JSON.stringify(buildSnapshot(usage, START - 30_000)));
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, { apiKey: "test-key" });
        await fire(pi, "session_start", ctx);
        await settle();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(ctx.ui.setStatus).toHaveBeenCalledWith(STATUS_KEY, "GLM 5h 14% · 7d 10%");
    });

    it("AC8 restores the footer from an expired-dropped snapshot only on z.ai models", async () => {
        fs.writeFileSync(
            zaiFile,
            JSON.stringify(
                buildSnapshot(
                    {
                        level: "lite",
                        fiveHour: { percent: 14, used: 271, total: 2000, resetAt: START - 1 },
                        sevenDay: { percent: 10, used: 965, total: 10000, resetAt: START + 1 },
                    },
                    START - 30_000,
                ),
            ),
        );
        const pi = register();
        const zaiCtx = makeCtx(ZAI_MODEL, { apiKey: "test-key" });
        await fire(pi, "session_start", zaiCtx);
        expect(zaiCtx.ui.setStatus).toHaveBeenCalledWith(STATUS_KEY, "GLM 7d 10%");
        // A session on another provider restores nothing and fetches nothing.
        const otherCtx = makeCtx(OTHER_MODEL, { apiKey: "test-key" });
        await fire(pi, "session_start", otherCtx);
        await settle();
        expect(otherCtx.ui.setStatus).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("AC15 a failed attempt is not retried within 120 s, and the handler never blocks", async () => {
        fetchMock.mockResolvedValue(okResponse());
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, { apiKey: "test-key" });
        await fire(pi, "after_provider_response", ctx, { status: 200, headers: {} });
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        // The shared file exists now; a second response must not fetch again.
        await fire(pi, "after_provider_response", ctx, { status: 200, headers: {} });
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        // A failing endpoint keeps the 120 s last-attempt gate even without a new snapshot.
        fs.rmSync(zaiFile);
        fetchMock.mockRejectedValue(new Error("down"));
        vi.setSystemTime(START + 60_000);
        await fire(pi, "after_provider_response", ctx, { status: 200, headers: {} });
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        vi.setSystemTime(START + 130_000);
        await fire(pi, "after_provider_response", ctx, { status: 200, headers: {} });
        await settle();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("AC9 model_select clears the footer when the new model is not z.ai", async () => {
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, { apiKey: "test-key" });
        await fire(pi, "model_select", ctx, { model: OTHER_MODEL });
        expect(ctx.ui.setStatus).toHaveBeenCalledWith(STATUS_KEY, undefined);
    });

    it("AC9 a fetch that settles after a model switch does not redraw the footer", async () => {
        let release!: (response: unknown) => void;
        fetchMock.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, { apiKey: "test-key" });
        await fire(pi, "session_start", ctx);
        await fire(pi, "model_select", ctx, { model: OTHER_MODEL });
        release({ ok: true, json: async () => VERIFIED_PAYLOAD });
        await settle();
        // The snapshot is written (the quota data is not wasted), but the footer stays off.
        expect(readZai().fiveHour).toBe(14);
        expect(ctx.ui.setStatus.mock.calls.filter((call) => call[1] !== undefined)).toHaveLength(0);
    });

    it("AC8 restores the footer on a switch back to z.ai and on a gated response", async () => {
        const usage = parseQuota(VERIFIED_PAYLOAD)!;
        fs.writeFileSync(zaiFile, JSON.stringify(buildSnapshot(usage, START - 30_000)));
        fetchMock.mockResolvedValue(okResponse());
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, { apiKey: "test-key" });
        await fire(pi, "session_start", ctx);
        expect(fetchMock).not.toHaveBeenCalled();
        await fire(pi, "model_select", ctx, { model: OTHER_MODEL });
        expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(STATUS_KEY, undefined);
        await fire(pi, "model_select", ctx, { model: ZAI_MODEL });
        expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(STATUS_KEY, "GLM 5h 14% · 7d 10%");
        // A z.ai response with a still-fresh snapshot restores the footer without fetching.
        await fire(pi, "after_provider_response", ctx, { status: 200, headers: {} });
        await settle();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(ctx.ui.setStatus).toHaveBeenLastCalledWith(STATUS_KEY, "GLM 5h 14% · 7d 10%");
    });

    it("non-z.ai responses never trigger a fetch", async () => {
        const pi = register();
        const ctx = makeCtx(OTHER_MODEL, { apiKey: "test-key" });
        await fire(pi, "after_provider_response", ctx, { status: 200, headers: {} });
        await settle();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    // A team-seat key: the personal quota endpoint answers a business failure;
    // the seat is discovered via getCustomerInfo and read with ?type=2.
    const NO_PLAN = { code: 500, msg: "当前用户不存在coding plan", success: false };
    const CUSTOMER_INFO_URL = "https://api.z.ai/api/biz/customer/getCustomerInfo";
    const TEAM_URL = `${MONITOR_URL}?type=2`;
    const teamCustomerInfo = (projects: object[]) => ({
        success: true,
        code: 0,
        data: { organizations: [{ organizationId: "org-abc123", projects }] },
    });
    const TEAM_PROJECT = { projectId: "proj-def456", organizationId: "org-abc123", projectType: 2, status: "active" };

    it("AC6 discovers a team seat on a business failure and writes the snapshot", async () => {
        fetchMock.mockImplementation(async (url: string) => {
            if (url === MONITOR_URL) return { ok: true, json: async () => NO_PLAN };
            if (url === CUSTOMER_INFO_URL) return { ok: true, json: async () => teamCustomerInfo([TEAM_PROJECT]) };
            if (url === TEAM_URL) return okResponse();
            throw new Error(`unexpected url ${url}`);
        });
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, { apiKey: "test-key" });
        await fire(pi, "session_start", ctx);
        await settle();
        expect(fetchMock).toHaveBeenCalledWith(
            TEAM_URL,
            expect.objectContaining({
                headers: expect.objectContaining({
                    Authorization: "test-key",
                    "bigmodel-organization": "org-abc123",
                    "bigmodel-project": "proj-def456",
                }),
            }),
        );
        expect(readZai()).toMatchObject({ schema: SNAPSHOT_SCHEMA, fiveHour: 14, sevenDay: 10 });
        expect(ctx.ui.setStatus).toHaveBeenCalledWith(STATUS_KEY, "GLM 5h 14% · 7d 10%");
    });

    it("a remembered seat goes straight to the team quota on later refreshes", async () => {
        fetchMock.mockImplementation(async (url: string) => {
            if (url === MONITOR_URL) return { ok: true, json: async () => NO_PLAN };
            if (url === CUSTOMER_INFO_URL) return { ok: true, json: async () => teamCustomerInfo([TEAM_PROJECT]) };
            if (url === TEAM_URL) return okResponse();
            throw new Error(`unexpected url ${url}`);
        });
        const pi = register();
        const ctx = makeCtx(ZAI_MODEL, { apiKey: "test-key" });
        await fire(pi, "session_start", ctx);
        await settle();
        vi.setSystemTime(START + 130_000);
        await fire(pi, "after_provider_response", ctx, { status: 200, headers: {} });
        await settle();
        const urls = fetchMock.mock.calls.map((call) => call[0]);
        expect(urls.filter((url) => url === MONITOR_URL)).toHaveLength(1);
        expect(urls.filter((url) => url === CUSTOMER_INFO_URL)).toHaveLength(1);
        expect(urls.filter((url) => url === TEAM_URL)).toHaveLength(2);
    });

    it("an ambiguous account keeps the original failure and writes nothing", async () => {
        fetchMock.mockImplementation(async (url: string) => {
            if (url === MONITOR_URL) return { ok: true, json: async () => NO_PLAN };
            if (url === CUSTOMER_INFO_URL) {
                return {
                    ok: true,
                    json: async () =>
                        teamCustomerInfo([TEAM_PROJECT, { ...TEAM_PROJECT, projectId: "proj-other" }]),
                };
            }
            throw new Error(`unexpected url ${url}`);
        });
        const pi = register();
        await fire(pi, "session_start", makeCtx(ZAI_MODEL, { apiKey: "test-key" }));
        await settle();
        expect(fetchMock.mock.calls.map((call) => call[0])).not.toContain(TEAM_URL);
        expect(readZai()).toEqual({});
    });

    it("a personal-only account writes nothing after discovery", async () => {
        fetchMock.mockImplementation(async (url: string) => {
            if (url === MONITOR_URL) return { ok: true, json: async () => NO_PLAN };
            if (url === CUSTOMER_INFO_URL) {
                return { ok: true, json: async () => teamCustomerInfo([{ projectId: "p", projectType: 1 }]) };
            }
            throw new Error(`unexpected url ${url}`);
        });
        const pi = register();
        await fire(pi, "session_start", makeCtx(ZAI_MODEL, { apiKey: "test-key" }));
        await settle();
        expect(fetchMock.mock.calls.map((call) => call[0])).not.toContain(TEAM_URL);
        expect(readZai()).toEqual({});
    });
});
