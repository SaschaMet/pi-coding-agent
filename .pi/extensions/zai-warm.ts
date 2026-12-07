/**
 * Z.ai cache-warming override.
 *
 * Before each idle refresh, pi fires `cache_warming_decision`; this handler
 * answers "warm" for z.ai models with a big prompt, where pi's dollar maths
 * would say "stop". z.ai is billed in plan credits, so letting a large prompt's
 * cache expire costs more than the refresh.
 *
 * Stateless: no timers, no module state, and no prompt text is read or logged.
 * An unknown token count (for example right after compaction) leaves pi's own
 * decision alone, and any error does the same. Kill-switch: delete this file.
 */
import type { CacheWarmingDecisionEvent, CacheWarmingDecisionEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { zaiWarmDecision } from "./lib/zai-warm.ts";

const ZAI_WARM_REGISTERED = Symbol.for("pi.extensions.zai-warm.registered");

export default function zaiWarmExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[ZAI_WARM_REGISTERED]) return;
    guardPi[ZAI_WARM_REGISTERED] = true;

    pi.on(
        "cache_warming_decision",
        (event: CacheWarmingDecisionEvent, ctx: ExtensionContext): CacheWarmingDecisionEventResult | undefined => {
            try {
                const tokens = ctx.getContextUsage()?.tokens;
                if (typeof tokens !== "number" || !Number.isFinite(tokens)) return undefined;
                return zaiWarmDecision({
                    provider: ctx.model?.provider,
                    modelId: ctx.model?.id,
                    promptTokens: tokens,
                    action: event.action,
                });
            } catch {
                // Best-effort: never throw into the warmer.
                return undefined;
            }
        },
    );
}
