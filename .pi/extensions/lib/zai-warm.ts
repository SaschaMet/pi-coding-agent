/**
 * Decision for forcing pi's cache warmer on z.ai models.
 *
 * Pi's warmer weighs dollars: a refresh costs `warmCost`, a cache miss costs
 * `missCost`, and for z.ai that always comes out as "stop". z.ai bills plan
 * credits, not dollars, and a cold re-read of a large prompt burns far more
 * credits than the cheap refresh, so a big prompt is worth keeping warm.
 *
 * The flash model has no server-side cache, so a refresh would only spend
 * credits for nothing. The 100k floor keeps small sessions, whose miss is cheap,
 * from paying for refreshes.
 */
export const ZAI_WARM_MIN_PROMPT_TOKENS = 100_000;

export function zaiWarmDecision(input: {
    provider?: string;
    modelId?: string;
    promptTokens: number;
    action: string;
}): { action: "warm" } | undefined {
    if (input.action !== "stop") return undefined;
    if (input.provider !== "zai" && input.provider !== "zai-coding-cn") return undefined;
    if ((input.modelId ?? "").includes("flash")) return undefined; // no server-side cache to keep warm
    if (input.promptTokens < ZAI_WARM_MIN_PROMPT_TOKENS) return undefined;
    return { action: "warm" };
}
