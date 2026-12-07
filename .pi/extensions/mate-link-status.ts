/**
 * Footer note for repos linked to a Mate companion while Mate is not loaded.
 *
 * A loaded Mate answers the status request synchronously and shows its own
 * footer. Only when nobody answers and the repo has a `.mate/companion` link
 * does this extension show "mate: linked · off". It never touches Mate's claim
 * channel: a listener there would make Mate back off.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { isMateLinked, LINKED_OFF_TEXT, MATE_STATUS_CHANNEL, MATE_STATUS_KEY } from "./lib/mate-link-status.ts";

export default function mateLinkStatusExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;

    pi.on("session_start", async (_event, ctx) => {
        // Subagent sessions bind extensions in print mode; only the interactive session owns the footer.
        if (ctx.mode !== "tui") return;
        const probe: { mate?: string } = {};
        pi.events.emit(MATE_STATUS_CHANNEL, probe);
        if (probe.mate) return;
        if (await isMateLinked(ctx.cwd)) ctx.ui.setStatus(MATE_STATUS_KEY, LINKED_OFF_TEXT);
    });

    pi.on("session_shutdown", (_event, ctx) => {
        if (ctx.mode !== "tui") return;
        ctx.ui.setStatus(MATE_STATUS_KEY, undefined);
    });
}
