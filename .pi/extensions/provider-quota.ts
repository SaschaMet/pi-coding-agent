/**
 * The /quota command: shows each provider's cached remaining quota and reset
 * time from the snapshot files, with no network call. The report goes to a
 * notification, never the model context. Pure logic lives in lib/provider-quota.ts.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { defaultModelRolesPath } from "./lib/model-roles.ts";
import { describeRolesSafely, quotaReport, readQuotaReadings } from "./lib/provider-quota.ts";

const PROVIDER_QUOTA_REGISTERED = Symbol.for("pi.extensions.provider-quota.registered");

export default function providerQuotaExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[PROVIDER_QUOTA_REGISTERED]) return;
    guardPi[PROVIDER_QUOTA_REGISTERED] = true;

    pi.registerCommand("quota", {
        description: "Show cached provider quota readings and reset times (no network call)",
        handler: async (_args, ctx) => {
            try {
                const now = Date.now();
                const text = quotaReport(readQuotaReadings(now), describeRolesSafely(), defaultModelRolesPath());
                ctx.ui.notify(text, "info");
            } catch (error) {
                // A failure is stated, never silent: silence would read as "no problem".
                ctx.ui.notify(
                    `Provider quota unavailable: ${error instanceof Error ? error.message : String(error)}`,
                    "info",
                );
            }
        },
    });
}
