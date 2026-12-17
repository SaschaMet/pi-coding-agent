import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isInsideCmux, isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { defaultModelRolesPath, type RoleDescription, type RoleOption } from "./lib/model-roles.ts";
import { QUOTA_UNAVAILABLE, describeRolesSafely, quotaSection, readQuotaReadings } from "./lib/provider-quota.ts";

const DELEGATION_POLICY_REGISTERED = Symbol.for("pi.extensions.subagent-delegation-policy.registered");

function normalizeExplicitDelegation(text: string): string | null {
    const match = text.match(
        /spawn\s+(?:a\s+)?sub-?agent\s+for\s+(.+?)\s+and\s+another\s+(?:one\s+)?for\s+(.+)/i,
    );
    if (!match) return null;

    const firstTask = match[1]?.trim();
    const secondTask = match[2]?.trim();
    if (!firstTask || !secondTask) return null;

    return [
        "Use the `Agent` tool from `@tintinweb/pi-subagents` for this explicit delegation request.",
        "Run the first delegated step in foreground:",
        `Agent({ subagent_type: "research", description: "First delegated step", prompt: ${JSON.stringify(firstTask)} })`,
        "Then run the second delegated step after the first result is available:",
        `Agent({ subagent_type: "research", description: "Second delegated step", prompt: ${JSON.stringify(`${secondTask}. Use the prior agent result as context.`)} })`,
    ].join("\n");
}

// Subagent sessions bind extensions in "print" mode; only the interactive
// session should steer toward panes.
const inCmuxTui = (ctx: { mode?: string }): boolean => ctx.mode === "tui" && isInsideCmux();

const CMUX_RULE =
    "- Running in cmux: work the user should watch (parallel workers, long research, reviews) goes to a cmux pane worker per `$cmux-orchestration`, not an inline `Agent`. Research for your own context and skill-mandated dispatch keep `Agent`.";

/**
 * Fail-safe bullet: with no valid role file there is no model this policy
 * could safely name, so it forbids spawning until one exists. The sentence
 * names the synced default; the parenthetical is the configured path this
 * session actually read, which PI_CODING_AGENT_DIR can move off it.
 */
const doNotSpawnRoles = (file: string): string =>
    `- Do not spawn subagents until ~/.pi/agent/model-roles.json is valid; run \`npm run pi:sync-global\` in the pi-coding-agent repo to install it. (this session reads ${file})`;

/** One model option as the policy shows it: the id plus the levels it may run at. */
const optionText = (option: Pick<RoleOption, "model" | "levels">): string =>
    `\`${option.model}\` ${option.levels.join("|")}`;

/** One role line: description (when the file has one), the default, the alternatives, and the own-prompt marker. */
function roleLine(described: RoleDescription): string {
    const intro = described.description === undefined ? "" : ` ${described.description}`;
    const tail =
        described.alternatives.length === 0
            ? "no alternatives."
            : `alternatives ${described.alternatives.map(optionText).join(", ")}.`;
    // The marker tells callers what they spawn; the file path never reaches the model-facing text.
    const own =
        described.systemPrompt === undefined
            ? ""
            : " Own system prompt: its agents get only that prompt, not SYSTEM.md, AGENTS.md or SUBAGENT.md.";
    return `  - ${described.role}:${intro} Default ${optionText(described)}; ${tail}${own}`;
}

/**
 * The model-role bullets, with every id, level and description read from the role
 * file at render time: the policy must show what `model-role` resolves now, not
 * what an earlier session hard-coded. `described` comes from one shared read per
 * turn; undefined means the role file is missing or invalid.
 */
function renderModelRoles(described: RoleDescription[] | undefined): string[] {
    if (described === undefined) {
        // Fail-safe: with no valid role file there is no model this policy
        // could safely name, so it forbids spawning until the file is fixed.
        return [doNotSpawnRoles(defaultModelRolesPath())];
    }

    return [
        "- Model roles (from the role file; `model-role -- --describe` prints this list; never type a model id from memory or task text):",
        ...described.map(roleLine),
        "- Choose by task: a level list lets you pick any listed level (first = default); a single level is fixed; an alternative with its own level pins it. If the chosen model is unavailable, try the alternatives in order, one attempt each, tell the user which ran, and stop and report when the list is used up (`model-role -- <role> --fallback <n> [--thinking <level>]`). The user, the repo's `AGENTS.md`, or the invoked skill may name another model only if it is in the role file.",
        "- Role subagents: pass the role as `subagent_type` — `research` for research and look-ups, `review` for reviews, `implementation` for edits, `ocr` to read an image (name the file; it returns the text). The `Agent` guard fills the role's default `model` and `thinking`; pass `model` only to pick one of that role's alternatives, and `thinking` only for a level that option allows. `model-role -- <role>` stays for cmux panes and other agent types.",
        "- Research and look-up subagents: thinking `medium` when it feeds a document.",
    ];
}

export default function subagentDelegationPolicy(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[DELEGATION_POLICY_REGISTERED]) return;
    guardPi[DELEGATION_POLICY_REGISTERED] = true;

    // Per instance, never module scope: subagent sessions load this extension
    // again inside the same process.
    let frozenQuota: string | undefined;

    pi.on("input", async (event, ctx) => {
        const raw = event.text.trim();
        if (raw.length === 0) return { action: "continue" };

        if (inCmuxTui(ctx)) return { action: "continue" };

        const explicitDelegation = normalizeExplicitDelegation(raw);
        if (explicitDelegation) {
            return { action: "transform", text: explicitDelegation };
        }

        return { action: "continue" };
    });

    pi.on("before_agent_start", async (event, ctx) => {
        // One read per turn, shared by the policy and the quota section.
        const described = describeRolesSafely();
        const policy = [
            "[DELEGATION POLICY]",
            "- Explicit user delegation request: must call `Agent` from `@tintinweb/pi-subagents`.",
            "- Retrieve background results with `get_subagent_result`; steer running agents with `steer_subagent`.",
            "- Skill execution requests stay in the current session unless the user explicitly asks for delegation.",
            "- Do not delegate implementation or edits by default. Inspect and edit the current project/repository directly for normal coding tasks.",
            ...renderModelRoles(described),
            "- When delegation is explicitly requested, use `research` for research/planning/summarization tasks and `review` for reviews.",
            "- When delegation is explicitly requested, use `implementation` (or built-in `general-purpose`) for implementation or file-modifying tasks. `generic-readonly` and `generic-worker` remain for skills that name them.",
            "- External-doc or web research task: keep it in-session unless the user explicitly asks for subagents.",
            "- Repository reconnaissance that feeds a research artifact: delegate the searching to `research` and keep only the returned summary in this context.",
            "- A skill may direct delegation for drafting a document (spec, research, review notes); follow the skill in that case. This is not implementation.",
            "- Keep trivial, localized tasks in-session unless user explicitly asks for delegation.",
            ...(inCmuxTui(ctx) ? [CMUX_RULE] : []),
        ].join("\n");
        // A section, not a forced prompt: the Claude bridge forwards sections, and an unchanged one is sent once.
        event.systemPromptOptions.sections.delegation_policy = policy;
        // Assigned before any quota work: a quota failure must never break the
        // turn or touch the policy above. Assigning nothing when there is
        // nothing to say is the whole removal mechanism — Pi re-copies the
        // sections every turn and emits the removal of a vanished one itself.
        const now = Date.now();
        // Frozen at the first successful render: the section sits in the cached
        // prefix, so a moved digit re-bills the whole conversation. A failed or
        // empty render freezes nothing; the next turn reads again.
        let quota = frozenQuota;
        if (quota === undefined) {
            try {
                quota = quotaSection(readQuotaReadings(now), described, now);
                frozenQuota = quota;
            } catch {
                // A silent failure would read as "no problem"; one stable line says it.
                quota = QUOTA_UNAVAILABLE;
            }
        }
        if (quota) event.systemPromptOptions.sections.provider_quota = quota;
    });
}
