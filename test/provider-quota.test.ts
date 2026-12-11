import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import providerQuotaExtension from "../.pi/extensions/provider-quota.ts";
import * as providerQuotaModule from "../.pi/extensions/lib/provider-quota.ts";
import {
    QUOTA_SUGGEST_ABOVE,
    STALE_AFTER_MS,
    claudeSuggestions,
    formatUtc,
    quotaSection,
    quotaStamp,
    readQuotaReadings,
    toReadings,
} from "../.pi/extensions/lib/provider-quota.ts";
import { MAX_SNAPSHOT_BYTES } from "../.pi/extensions/lib/usage-bar.ts";
import type { RoleDescription, RoleOption, ThinkingLevel } from "../.pi/extensions/lib/model-roles.ts";
import { asExtensionAPI, createFakePi, createFakeUi, type RegisteredCommand } from "./helpers/fake-pi.ts";

// The reset times are absolute dates, so the clock is pinned and every expected
// string is a UTC instant rather than a relative age.
const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const CLAUDE_5H_RESET = NOW + 2 * 60 * 60 * 1000; // 2026-12-07 14:00 UTC
const CLAUDE_7D_RESET = NOW + 69 * 60 * 60 * 1000; // 2026-12-10 09:00 UTC
const ZAI_5H_RESET = NOW + 3 * 60 * 60 * 1000; // 2026-12-07 15:00 UTC
const ZAI_7D_RESET = NOW + 36 * 60 * 60 * 1000; // 2026-12-09 00:00 UTC
const HOUR = 60 * 60 * 1000;

const ENV_VARS = ["AGENT_USAGE_BAR_SNAPSHOT", "PI_CODING_AGENT_DIR", "PI_MODEL_ROLES_LOCAL", "CLAUDE_CONFIG_DIR", "CMUX_SURFACE_ID", "CMUX_SOCKET_PATH"] as const;
const saved: Record<string, string | undefined> = {};

let dir: string;
let agentDir: string;
let snapshotFile: string;
let zaiFile: string;

const claudeSnapshot = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    schema: 1,
    updatedAt: NOW - 60 * 1000,
    fiveHour: 93,
    sevenDay: 41,
    fiveHourResetAt: CLAUDE_5H_RESET,
    sevenDayResetAt: CLAUDE_7D_RESET,
    ...overrides,
});

const zaiSnapshot = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    schema: 1,
    updatedAt: NOW - 60 * 1000,
    level: "coding-plan",
    fiveHour: 20,
    sevenDay: 88,
    fiveHourResetAt: ZAI_5H_RESET,
    sevenDayResetAt: ZAI_7D_RESET,
    fiveHourUsed: 20,
    fiveHourTotal: 100,
    sevenDayUsed: 88,
    sevenDayTotal: 100,
    ...overrides,
});

const writeClaude = (data: unknown): void => {
    fs.writeFileSync(snapshotFile, typeof data === "string" ? data : JSON.stringify(data));
};

const writeZai = (data: unknown): void => {
    fs.writeFileSync(zaiFile, typeof data === "string" ? data : JSON.stringify(data));
};

const option = (model: string, thinking: ThinkingLevel = "medium"): RoleOption => ({ model, thinking, levels: [thinking] });

const role = (name: string, model: string, alternatives: RoleOption[] = []): RoleDescription => ({
    role: name,
    model,
    thinking: "medium",
    levels: ["medium"],
    alternatives,
});

// One Claude-default role with one z.ai alternative: the only line a suggestion
// could produce, so an empty result is unambiguous.
const singleClaudeRole = (): RoleDescription[] => [role("lead", "claude-bridge/claude-opus-5-5", [option("zai/glm-5.4")])];

// The section floors every printed percent into a bucket (QUOTA_RENDER_BUCKET):
// a digit that moves re-sends the section and re-bills the cached prompt prefix.
const CLAUDE_LINE = "- Claude (anthropic, claude-bridge): 5h 0% left, resets 2026-12-07 14:00 UTC; 7d 50% left, resets 2026-12-10 09:00 UTC.";
const ZAI_LINE = "- z.ai (zai, zai-coding-cn): 5h 80% left, resets 2026-12-07 15:00 UTC; 7d 10% left, resets 2026-12-09 00:00 UTC.";
// The /quota report keeps exact numbers: it goes to a notification, never model context.
const CLAUDE_REPORT_LINE = "- Claude (anthropic, claude-bridge): 5h 7% left, resets 2026-12-07 14:00 UTC; 7d 59% left, resets 2026-12-10 09:00 UTC.";
const ZAI_REPORT_LINE = "- z.ai (zai, zai-coding-cn): 5h 80% left, resets 2026-12-07 15:00 UTC; 7d 12% left, resets 2026-12-09 00:00 UTC.";

// A window-level assertion has to look at one provider's line: each provider's
// line carries its own "5h N% left", so a whole-section match would test the fixture.
const providerLineOf = (section: string | undefined, name: "Claude" | "z.ai"): string => {
    const line = section?.split("\n").find((entry) => entry.startsWith(`- ${name} (`));
    expect(line, `the ${name} line is present`).toBeDefined();
    return line as string;
};

// Every test reads the snapshot folder and the role file, so every test points
// them at a private temp folder: a missing override would read the developer's
// real ~/.claude snapshot and the real role file.
const isolateEnv = (): void => {
    for (const key of ENV_VARS) {
        saved[key] = process.env[key];
        delete process.env[key];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-quota-"));
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-quota-roles-"));
    snapshotFile = path.join(dir, "usage-bar", "usage.json");
    zaiFile = path.join(dir, "usage-bar", "zai.json");
    fs.mkdirSync(path.dirname(snapshotFile), { recursive: true });
    process.env.AGENT_USAGE_BAR_SNAPSHOT = snapshotFile;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_MODEL_ROLES_LOCAL = path.join(agentDir, "model-roles.local.json");
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, "claude-config");
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
};

const restoreEnv = (): void => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const key of ENV_VARS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(agentDir, { recursive: true, force: true });
};

describe("provider quota readings", () => {
    beforeEach(isolateEnv);

    afterEach(restoreEnv);

    it("renders both providers with remaining percent and reset time", () => {
        const readings = toReadings(claudeSnapshot(), zaiSnapshot(), NOW);
        const section = quotaSection(readings, undefined, NOW);

        expect(section).toContain("[PROVIDER QUOTA]");
        expect(section).toContain(CLAUDE_LINE);
        expect(section).toContain(ZAI_LINE);
        // The section carries one hour-precise stamp of the readings, read from
        // the module's own stamp function: a later clock inside the same hour
        // renders the same bytes, or every turn would re-send it.
        expect(section).toContain(quotaStamp(NOW));
        expect(quotaSection(readings, undefined, NOW + 60 * 1000)).toBe(section);
        expect(section).not.toContain(new Date(NOW).toISOString());
    });

    // AC26: the section carries a stamp of the readings, but only to hour
    // precision: a minute-precise stamp would rewrite the prompt every call and
    // re-bill the cached prefix.
    it("stamps the readings with the UTC hour of now, not the minute (AC26)", () => {
        const atFive = Date.parse("2026-12-07T12:05:00.000Z");
        const atFiftyFive = Date.parse("2026-12-07T12:55:00.000Z");
        const nextHour = Date.parse("2026-12-07T13:05:00.000Z");
        // The readings are fresh at atFive and exactly STALE_AFTER_MS old at
        // nextHour, which is not stale, so the only difference between the
        // renders below is the stamp.
        const readings = toReadings(
            claudeSnapshot({ updatedAt: atFive }),
            zaiSnapshot({ updatedAt: atFive }),
            atFive,
        );

        const early = quotaSection(readings, undefined, atFive);
        const late = quotaSection(readings, undefined, atFiftyFive);
        const later = quotaSection(readings, undefined, nextHour);

        // Same UTC hour: identical text, so the cached prefix survives.
        expect(early).toBe(late);
        // One hour later: the stamp moves, so the text differs.
        expect(early).not.toBe(later);

        // The stamp names the UTC hour of `now`, derived from the clock, not pinned.
        const hourToken = new Date(atFive).toISOString().slice(11, 13);
        expect(early).toContain(hourToken);

        // The stamp itself carries no minute precision: no hh:mm with mm != 00.
        const mod = providerQuotaModule as unknown as { quotaStamp?: (now: number) => string };
        const stamp = mod.quotaStamp!(atFive);
        expect(early).toContain(stamp);
        expect(stamp).not.toMatch(/\d{2}:(?!00)\d{2}/);
    });

    // AC30: the stamp must not grow the section by more than 40 bytes.
    it("keeps the stamp's growth within 40 bytes (AC30)", () => {
        const readings = toReadings(claudeSnapshot(), zaiSnapshot(), NOW);
        const section = quotaSection(readings, undefined, NOW)!;
        const mod = providerQuotaModule as unknown as { quotaStamp?: (now: number) => string };
        const stamp = mod.quotaStamp!(NOW);
        const withoutStamp = section.replace(`${stamp}\n`, "").replace(stamp, "");
        const growth = Buffer.byteLength(section, "utf8") - Buffer.byteLength(withoutStamp, "utf8");
        expect(growth).toBeLessThanOrEqual(40);
    });

    it("returns no section when neither snapshot exists", () => {
        expect(readQuotaReadings(NOW)).toEqual({});
        expect(quotaSection(readQuotaReadings(NOW), singleClaudeRole(), NOW)).toBeUndefined();
    });

    it("drops a provider whose snapshot is unreadable, oversized, of another schema, or timestamps in the future", () => {
        const cases: Array<{ name: string; apply: () => void }> = [
            { name: "corrupt JSON", apply: () => writeClaude("{ not json") },
            { name: "a directory", apply: () => { fs.mkdirSync(snapshotFile); } },
            { name: "over the size cap", apply: () => writeClaude({ ...claudeSnapshot(), padding: "x".repeat(MAX_SNAPSHOT_BYTES + 1) }) },
            { name: "another schema", apply: () => writeClaude(claudeSnapshot({ schema: 2 })) },
            { name: "no updatedAt", apply: () => writeClaude(claudeSnapshot({ updatedAt: undefined })) },
            { name: "a non-finite updatedAt", apply: () => writeClaude(claudeSnapshot({ updatedAt: "yesterday" })) },
            { name: "a future updatedAt", apply: () => writeClaude(claudeSnapshot({ updatedAt: NOW + HOUR })) },
        ];

        for (const testCase of cases) {
            testCase.apply();
            writeZai(zaiSnapshot());
            const section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
            expect(section, testCase.name).toContain(ZAI_LINE);
            expect(section, testCase.name).not.toContain("Claude (anthropic");
            fs.rmSync(snapshotFile, { recursive: true, force: true });
        }
    });

    it("drops an out-of-range percent or reset and never throws on formatting", () => {
        writeClaude(claudeSnapshot({ fiveHour: -7 }));
        writeZai(zaiSnapshot());
        let section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
        expect(section).toContain("- Claude (anthropic, claude-bridge): 7d 50% left, resets 2026-12-10 09:00 UTC.");
        // Bucketed, a leaked -7% window would print "100% left", so that is the leak text pinned here.
        expect(section).not.toContain("5h 100% left");

        writeClaude(claudeSnapshot({ fiveHour: 250 }));
        section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
        expect(section).toContain("7d 50% left");
        expect(providerLineOf(section, "Claude")).not.toMatch(/5h \d+% left/);

        writeClaude(claudeSnapshot({ fiveHourResetAt: 1e20 }));
        section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
        expect(section).toContain("7d 50% left");
        expect(providerLineOf(section, "Claude")).not.toMatch(/5h \d+% left/);

        // The z.ai parser rejects above 100 too, so a corrupt credit figure drops
        // only its own window instead of reading as a full window left.
        writeClaude(claudeSnapshot());
        writeZai(zaiSnapshot({ sevenDay: 250 }));
        section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
        expect(providerLineOf(section, "z.ai")).toContain("5h 80% left");
        expect(providerLineOf(section, "z.ai")).not.toMatch(/7d \d+% left/);

        // A present but unusable reset marks a corrupt window, not a window with
        // no reset: keeping it would hold its percent for the whole length.
        writeZai(zaiSnapshot({ sevenDayResetAt: "not-a-time" }));
        section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
        expect(providerLineOf(section, "z.ai")).toContain("5h 80% left");
        expect(providerLineOf(section, "z.ai")).not.toMatch(/7d \d+% left/);

        // A reset the formatter cannot render must answer "unknown" instead of throwing.
        for (const unusable of [1e20, NaN, Infinity, -Infinity]) {
            expect(() => formatUtc(unusable)).not.toThrow();
            expect(formatUtc(unusable)).toBe("unknown");
        }
        expect(formatUtc(CLAUDE_5H_RESET)).toBe("2026-12-07 14:00 UTC");
    });

    it("drops an expired window and a null-reset window older than its length", () => {
        writeClaude(claudeSnapshot({ fiveHourResetAt: NOW - 1000 }));
        writeZai(zaiSnapshot());
        let section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
        expect(section).toContain("7d 50% left");
        expect(providerLineOf(section, "Claude")).not.toMatch(/5h \d+% left/);

        // A null reset never expires on its own, so its own length is the limit.
        writeClaude(claudeSnapshot({ fiveHourResetAt: null, updatedAt: NOW - 4 * HOUR }));
        section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
        expect(section).toContain("5h 0% left");

        writeClaude(claudeSnapshot({ fiveHourResetAt: null, updatedAt: NOW - 6 * HOUR }));
        section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
        expect(section).toContain("7d 50% left");
        expect(providerLineOf(section, "Claude")).not.toMatch(/5h \d+% left/);

        // Both windows gone leaves the provider without a line at all.
        writeClaude(claudeSnapshot({ fiveHourResetAt: NOW - 1000, sevenDayResetAt: NOW - 1000 }));
        section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
        expect(section).not.toContain("Claude (anthropic");

        writeClaude(claudeSnapshot({ fiveHourResetAt: NOW - 1000, sevenDayResetAt: null, updatedAt: NOW - 8 * 24 * HOUR }));
        section = quotaSection(readQuotaReadings(NOW), undefined, NOW);
        expect(section).not.toContain("Claude (anthropic");
    });

    it("marks a reading older than STALE_AFTER_MS as stale", () => {
        writeClaude(claudeSnapshot({ updatedAt: NOW - STALE_AFTER_MS }));
        writeZai(zaiSnapshot());
        expect(quotaSection(readQuotaReadings(NOW), undefined, NOW)).not.toContain("stale");

        writeClaude(claudeSnapshot({ updatedAt: NOW - STALE_AFTER_MS - 1 }));
        expect(quotaSection(readQuotaReadings(NOW), undefined, NOW)).toContain(", stale (over 1 h old)");
    });

    it("keeps the section byte-identical when a rewrite changes no reading", () => {
        writeClaude(claudeSnapshot());
        writeZai(zaiSnapshot());
        const roles = singleClaudeRole();
        const first = quotaSection(readQuotaReadings(NOW), roles, NOW);

        // The z.ai writer rewrites every 120 s whether or not a percent moved.
        writeClaude(claudeSnapshot({ updatedAt: NOW }));
        writeZai(zaiSnapshot({ updatedAt: NOW }));
        expect(quotaSection(readQuotaReadings(NOW), roles, NOW)).toBe(first);

        // 84% used prints 16% left, which floors to a different bucket than the
        // fixture's 93% (7% left floors to 0), so the section must change. The
        // crossing also drops the suggestion header — 84 is below the threshold
        // the fixture's 93 clears — which only adds to the re-send.
        writeClaude(claudeSnapshot({ fiveHour: 84 }));
        expect(quotaSection(readQuotaReadings(NOW), roles, NOW)).not.toBe(first);
    });

    it("renders an identical section for readings inside one bucket", () => {
        writeClaude(claudeSnapshot());
        writeZai(zaiSnapshot());
        const before = quotaSection(readQuotaReadings(NOW), undefined, NOW);

        // 93% used prints 7% left and 95% used prints 5% left; both floor into
        // the same bucket, so the poll that moved the digit re-sends nothing.
        writeClaude(claudeSnapshot({ fiveHour: 95 }));
        const after = quotaSection(readQuotaReadings(NOW), undefined, NOW);

        expect(after).toBe(before);
    });

    it("suggests each Claude-default role's first non-Claude alternative with quota left", () => {
        const readings = toReadings(claudeSnapshot(), zaiSnapshot(), NOW);
        const roles = [
            role("lead", "claude-bridge/claude-opus-5-5", [option("zai/glm-5.4"), option("iqRouter/grunt", "high")]),
            role("review", "claude-bridge/claude-opus-5-5", [option("anthropic/claude-sonnet-5-5"), option("zai/glm-5.3", "high")]),
            role("research", "openrouter/z-ai/glm-5.3-flash", [option("claude-bridge/claude-haiku-5-5", "low")]),
        ];

        const suggestions = claudeSuggestions(readings, roles);
        expect(suggestions).toHaveLength(2);
        const lead = suggestions.find((line: string) => line.includes("lead:"));
        expect(lead).toContain("`zai/glm-5.4`");
        expect(lead).toContain("fallback 1");
        // A Claude alternative is skipped even though it is not the `claude-bridge/` prefix.
        const review = suggestions.find((line: string) => line.includes("review:"));
        expect(review).toContain("`zai/glm-5.3`");
        expect(review).toContain("fallback 2");
        expect(suggestions.join("\n")).not.toContain("research:");
        expect(suggestions.join("\n")).not.toContain("openrouter");

        // An exhausted provider is never suggested: z.ai at 99% of its 7d window.
        const exhausted = toReadings(claudeSnapshot(), zaiSnapshot({ sevenDay: 99 }), NOW);
        const skipped = claudeSuggestions(exhausted, roles);
        const leadSkipped = skipped.find((line: string) => line.includes("lead:"));
        expect(leadSkipped).toContain("`iqRouter/grunt`");
        expect(leadSkipped).toContain("fallback 2");
        expect(leadSkipped).not.toContain("`zai/glm-5.4`");
    });

    it("does not suggest at 90% or 89% 5h use and suggests at 91%", () => {
        const roles = singleClaudeRole();

        for (const used of [89, 90]) {
            const readings = toReadings(claudeSnapshot({ fiveHour: used }), zaiSnapshot(), NOW);
            expect(claudeSuggestions(readings, roles)).toEqual([]);
            const section = quotaSection(readings, roles, NOW);
            // 11% and 10% left floor into the same bucket, so one literal covers
            // both values; the threshold itself is pinned by the suggestions above.
            expect(section).toContain(
                "- Claude (anthropic, claude-bridge): 5h 10% left, resets 2026-12-07 14:00 UTC; 7d 50% left, resets 2026-12-10 09:00 UTC.",
            );
            expect(section).not.toContain("`zai/glm-5.4`");
            expect(section).not.toContain("--fallback");
        }

        const firing = toReadings(claudeSnapshot({ fiveHour: 91 }), zaiSnapshot(), NOW);
        expect(claudeSuggestions(firing, roles)).toHaveLength(1);
        expect(quotaSection(firing, roles, NOW)).toContain("--fallback");
    });

    it("ignores the 7d window and the z.ai reading for the rule", () => {
        const roles = singleClaudeRole();
        const sevenDayHigh = toReadings(claudeSnapshot({ fiveHour: 10, sevenDay: 99 }), zaiSnapshot(), NOW);
        expect(claudeSuggestions(sevenDayHigh, roles)).toEqual([]);

        const zaiHigh = toReadings(claudeSnapshot({ fiveHour: 10 }), zaiSnapshot({ fiveHour: 99 }), NOW);
        expect(claudeSuggestions(zaiHigh, roles)).toEqual([]);
    });

    it("names a Claude-default role with no alternative that qualifies and keeps its default", () => {
        const readings = toReadings(claudeSnapshot(), zaiSnapshot(), NOW);

        const none = claudeSuggestions(readings, [role("orchestrator", "claude-bridge/claude-fable-5-2")]);
        expect(none).toHaveLength(1);
        expect(none[0]).toContain("no non-Claude alternative");
        expect(none[0]).toContain("stays on its default");
        expect(none[0]).toContain("2026-12-07 14:00 UTC");

        const claudeOnly = claudeSuggestions(readings, [role("orchestrator", "claude-bridge/claude-fable-5-2", [option("anthropic/claude-sonnet-5-5")])]);
        expect(claudeOnly[0]).toContain("no non-Claude alternative");

        // Every non-Claude alternative above the threshold: the provider is exhausted.
        const exhaustedReadings = toReadings(claudeSnapshot(), zaiSnapshot({ sevenDay: 99 }), NOW);
        const exhausted = claudeSuggestions(exhaustedReadings, [role("orchestrator", "claude-bridge/claude-fable-5-2", [option("zai/glm-5.4")])]);
        expect(exhausted[0]).not.toContain("`zai/glm-5.4`");
        expect(exhausted[0]).toContain("stays on its default");
        expect(exhausted[0]).toContain("2026-12-07 14:00 UTC");

        // Without a reset time the line names no instant.
        const noReset = claudeSuggestions(toReadings(claudeSnapshot({ fiveHourResetAt: null }), zaiSnapshot(), NOW), [role("orchestrator", "claude-bridge/claude-fable-5-2")]);
        expect(noReset[0]).toContain("until the 5h window resets");
        expect(noReset[0]).not.toContain("UTC");
    });

    it("renders quota lines but no suggestion without a role list", () => {
        const readings = toReadings(claudeSnapshot(), zaiSnapshot(), NOW);
        const section = quotaSection(readings, undefined, NOW);

        expect(section).toContain(CLAUDE_LINE);
        expect(section).toContain(ZAI_LINE);
        expect(section).not.toContain("--fallback");
        // No line may name a model: `provider/id` is the only shape a model id takes.
        expect(section).not.toMatch(/`[A-Za-z0-9._-]+\/[^`]+`/);
    });
});

describe("provider quota /quota command", () => {
    let ui: ReturnType<typeof createFakeUi>;
    let ctx: Record<string, unknown>;

    const loadCommand = (): RegisteredCommand => {
        const pi = createFakePi();
        providerQuotaExtension(asExtensionAPI(pi));
        return pi.commands.get("quota")!;
    };

    // Every shared role the roles file defines must offer a claude-bridge/ model or
    // alternative, so a fixture without one is an invalid file and the loader
    // refuses it whole.
    const writeRoles = (): void => {
        fs.writeFileSync(
            path.join(agentDir, "model-roles.json"),
            JSON.stringify({
                roles: {
                    lead: { description: "Owns one brief end to end.", model: "claude-bridge/claude-opus-5-5", thinking: "medium", alternatives: [{ model: "zai/glm-5.4" }] },
                    review: { description: "Reviews with fresh eyes.", model: "iqRouter/grunt", thinking: "high", alternatives: [{ model: "claude-bridge/claude-opus-5-5" }] },
                    implementation: { description: "Writes the code.", model: "zai/glm-5.4", thinking: "medium", alternatives: [{ model: "claude-bridge/claude-sonnet-5-5" }] },
                    research: { description: "Reads and reports.", model: "openrouter/z-ai/glm-5.3-flash", thinking: "low", alternatives: [{ model: "claude-bridge/claude-haiku-5-5" }] },
                },
            }),
        );
    };

    const runQuota = async (): Promise<string> => {
        await loadCommand().handler("", ctx);
        expect(ui.notify).toHaveBeenCalledTimes(1);
        const call = ui.notify.mock.calls[0] as unknown as [string, string];
        expect(call[1]).toBe("info");
        return call[0];
    };

    beforeEach(() => {
        isolateEnv();
        ui = createFakeUi();
        ctx = { mode: "tui", hasUI: true, ui };
    });

    afterEach(restoreEnv);

    it("/quota reports both readers, providers without a reader, and the rule", async () => {
        writeClaude(claudeSnapshot());
        writeZai(zaiSnapshot());
        writeRoles();

        const text = await runQuota();
        expect(text).toContain("Provider quota — cached snapshots; /quota makes no network call.");
        expect(text).toContain(CLAUDE_REPORT_LINE);
        expect(text).toContain(ZAI_REPORT_LINE);

        const noReader = text.split("\n").find((line) => line.startsWith("No quota reader for:"));
        expect(noReader).toBeDefined();
        expect(noReader).toContain("iqRouter");
        expect(noReader).toContain("openrouter");
        expect(noReader!.indexOf("iqRouter")).toBeLessThan(noReader!.indexOf("openrouter"));

        expect(text.split("\n")).toContain(
            `Rule: Claude 5h above ${QUOTA_SUGGEST_ABOVE}% used — see the provider_quota section for the suggestion.`,
        );
    });

    it("/quota shows no cached reading and no percentage without snapshots", async () => {
        writeRoles();
        const text = await runQuota();

        expect(text).toContain("no cached reading");
        expect(text).toContain(zaiFile);
        expect(text).toContain(snapshotFile);
        expect(text).not.toContain("%");
        expect(text.split("\n")).toContain("Rule: no Claude 5h reading");
    });

    it("/quota makes no network call", async () => {
        writeClaude(claudeSnapshot());
        writeZai(zaiSnapshot());
        writeRoles();
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        await runQuota();

        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("registers /quota once when loaded twice", () => {
        const pi = createFakePi();
        const register = vi.spyOn(pi, "registerCommand");
        providerQuotaExtension(asExtensionAPI(pi));
        providerQuotaExtension(asExtensionAPI(pi));

        expect(register.mock.calls.map((call) => call[0])).toEqual(["quota"]);
    });
});