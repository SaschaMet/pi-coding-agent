/**
 * The /plan and /p commands: open Plannotator on the latest plan/spec or the
 * current code changes. The command only dispatches a fixed prompt to the
 * session agent; the agent owns the file search and the tool call.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";

const PLAN_REVIEW_REGISTERED = Symbol.for("pi.extensions.plan-review.registered");

const PLAN_REVIEW_PROMPT = `Open Plannotator for review of the latest plan/spec or the current code changes. Steps: 1) Run \`git status --porcelain\` in the current directory. If the output is non-empty, call the plannotator tool with action 'review' on the current repository. 2) Otherwise, find the most recently modified markdown file under docs/specs/ and docs/plans/ (for example: find docs/specs docs/plans -name '*.md' -type f -exec stat -f '%m %N' {} + | sort -rn | head -1) and call the plannotator tool with action 'annotate' on that file with gate: true. 3) If neither exists, tell the user there is nothing to review.`;

export default function planReviewExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[PLAN_REVIEW_REGISTERED]) return;
    guardPi[PLAN_REVIEW_REGISTERED] = true;

    const dispatchReview = async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
        // A send without a delivery mode is rejected while the agent streams, so a
        // busy session queues the review instead of reading as dispatched and failing.
        const busy = !ctx.isIdle();
        pi.sendUserMessage(PLAN_REVIEW_PROMPT, busy ? { deliverAs: "followUp" } : undefined);
        ctx.ui.notify(
            busy ? "Queued the Plannotator review after the current run" : "Dispatched the agent to open Plannotator for review",
            "info",
        );
    };

    pi.registerCommand("plan", {
        description: "Open Plannotator on the latest plan/spec or the current code changes",
        handler: dispatchReview,
    });
    pi.registerCommand("p", {
        description: "Open Plannotator on the latest plan/spec or the current code changes",
        handler: dispatchReview,
    });
}
