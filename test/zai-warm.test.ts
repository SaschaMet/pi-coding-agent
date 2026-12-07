import { describe, expect, it } from "vitest";
import zaiWarmExtension from "../.pi/extensions/zai-warm.ts";
import { ZAI_WARM_MIN_PROMPT_TOKENS, zaiWarmDecision } from "../.pi/extensions/lib/zai-warm.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

// A throwing `cache_warming_decision` handler is caught by pi itself, which then
// falls back to its own decision (pi's contract, cache-warmer.js:160). That path
// is documented here, not tested.

const run = (provider: string, id: string, tokens: number | null, action = "stop") => {
    const pi = createFakePi();
    zaiWarmExtension(asExtensionAPI(pi));
    const handlers = pi.handlers.get("cache_warming_decision") ?? [];
    expect(handlers).toHaveLength(1);
    const ctx = { model: { provider, id }, getContextUsage: () => ({ tokens }) };
    return handlers[0]({ type: "cache_warming_decision", action }, ctx);
};

describe("zai cache warming override", () => {
    it("forces warm for a big z.ai prompt through the registered handler", () => {
        expect(run("zai", "glm-5.3", 150_000)).toEqual({ action: "warm" });
        expect(run("zai-coding-cn", "glm-5.3", 150_000)).toEqual({ action: "warm" });
    });

    it("leaves flash models and unknown token counts alone through the handler", () => {
        expect(run("zai", "glm-5.3-flash", 150_000)).toBeUndefined();
        expect(run("zai", "glm-5.3", null)).toBeUndefined();
    });

    it("declines other providers, small prompts, and an already-warm action", () => {
        const base = { provider: "zai", modelId: "glm-5.3", promptTokens: 150_000, action: "stop" };
        expect(zaiWarmDecision({ ...base, provider: "claude-bridge" })).toBeUndefined();
        expect(zaiWarmDecision({ ...base, promptTokens: 99_999 })).toBeUndefined();
        expect(zaiWarmDecision({ ...base, action: "warm" })).toBeUndefined();
    });

    it("warms at exactly the threshold", () => {
        expect(
            zaiWarmDecision({ provider: "zai", modelId: "glm-5.3", promptTokens: ZAI_WARM_MIN_PROMPT_TOKENS, action: "stop" }),
        ).toEqual({ action: "warm" });
        expect(ZAI_WARM_MIN_PROMPT_TOKENS).toBe(100_000);
    });
});
