import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { SUBAGENT_TAG } from "./lib/sandbox-bash.ts";
import { ROLE_NAME_PATTERN } from "./lib/model-roles.ts";
import { refusalPrompt, rolePromptContext, rolePromptDecision, workerRole, type RolePromptDecision } from "./lib/role-system-prompt.ts";

const SUBAGENT_RULES_REGISTERED = Symbol.for("pi.extensions.subagent-rules-injection.registered");
const SUBAGENT_RULES_INJECTED = Symbol.for("pi.extensions.subagent-rules-injection.injected");

// Subagents start with noContextFiles, so replace-mode agents see none of these unless
// injected; append-mode agents carry SYSTEM.md and AGENTS.md in the copied parent prompt
// but never SUBAGENT.md. SUBAGENT.md comes last because it overrides SYSTEM.md.
// Candidates are tried in order; the global SUBAGENT.md covers projects without one.
const INSTRUCTION_FILES: Array<{ paths: (base: string) => string[]; heading: string }> = [
    { paths: (base) => [join(base, ".pi", "SYSTEM.md")], heading: "The project's durable rules (.pi/SYSTEM.md) — follow them:" },
    { paths: (base) => [join(base, "AGENTS.md")], heading: "The project's instructions (AGENTS.md) — follow them:" },
    {
        paths: (base) => [join(base, ".pi", "SUBAGENT.md"), join(getAgentDir(), "SUBAGENT.md")],
        heading: "The subagent rules (SUBAGENT.md) — they override the durable rules where they conflict; follow them:",
    },
];

// Fail-safe: a missing, unreadable, or empty file must never break the child
// session's boot — it is simply left out.
function readOptional(filePath: string): string | undefined {
    try {
        return readFileSync(filePath, "utf8").trim() || undefined;
    } catch {
        return undefined;
    }
}

// The cheap prefilter: the role name from the subagent tag, or from the cmux worker
// marker. No tag and no marker means no file or roles-file I/O on any parent turn.
// The tag name is lowercased before the role lookup: a capitalised tag must not
// skip the role rule.
function subagentTagRole(systemPrompt: string): string | undefined {
    const start = systemPrompt.indexOf(SUBAGENT_TAG);
    if (start === -1) return undefined;
    const rest = systemPrompt.slice(start + SUBAGENT_TAG.length);
    const end = rest.indexOf('"');
    if (end === -1) return undefined;
    const name = rest.slice(0, end).toLowerCase();
    return ROLE_NAME_PATTERN.test(name) ? name : undefined;
}

export default function subagentRulesInjection(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[SUBAGENT_RULES_REGISTERED]) return;
    guardPi[SUBAGENT_RULES_REGISTERED] = true;

    pi.on("before_agent_start", async (event, ctx) => {
        const systemPrompt = (event as { systemPrompt?: string }).systemPrompt ?? "";
        // Cheap prefilter first: no tag and no worker marker means no file or
        // roles-file I/O on any parent turn.
        const maybeRole = subagentTagRole(systemPrompt) ?? workerRole(process.env);
        if (maybeRole !== undefined) {
            // Fail closed on our own errors: pi keeps going when a handler throws,
            // so the decision never throws out of here — a throw refuses the run.
            let role: RolePromptDecision;
            try {
                role = rolePromptDecision({
                    basePrompt: systemPrompt,
                    role: maybeRole,
                    env: process.env,
                    cwd: ctx?.cwd || process.cwd(),
                    ctx: rolePromptContext(),
                });
            } catch {
                // A subagent refusal keeps the tag's first line as the lead so the
                // session still counts as a subagent.
                let lead: string | undefined;
                if (systemPrompt.startsWith(SUBAGENT_TAG)) {
                    const newline = systemPrompt.indexOf("\n");
                    lead = newline === -1 ? systemPrompt : systemPrompt.slice(0, newline);
                }
                role = { kind: "refuse", text: refusalPrompt(maybeRole, "the role-prompt decision failed", lead) };
            }
            if (role.kind === "prompt") return { systemPrompt: role.text };
            if (role.kind === "refuse") {
                // Fail closed: tools emptied for this run, a forced stop prompt; never
                // the engineering prompt for a role that has its own.
                (event as { systemPromptOptions: { selectedTools: string[] } }).systemPromptOptions.selectedTools = [];
                return { systemPrompt: role.text };
            }
        }
        // Parent session: no subagent tag, nothing to do.
        if (!systemPrompt.includes(SUBAGENT_TAG)) return { action: "continue" };
        // Same session already injected (steer / resubmitted prompt).
        if (guardPi[SUBAGENT_RULES_INJECTED]) return { action: "continue" };

        // A worktree or cwd-override subagent works in its own checkout, so its files win.
        const base = ctx?.cwd || process.cwd();
        // Append-mode subagents embed both files verbatim in the parent prompt. Matching
        // each file's own text keeps the check right however often the files are edited.
        const sections = INSTRUCTION_FILES.flatMap(({ paths, heading }) => {
            const text = paths(base).map(readOptional).find((t) => t !== undefined);
            return text && !systemPrompt.includes(text) ? [`${heading}\n${text}`] : [];
        });
        if (sections.length === 0) return { action: "continue" };

        guardPi[SUBAGENT_RULES_INJECTED] = true;
        return {
            message: {
                customType: "subagent-rules-injection",
                display: false,
                content: sections.join("\n\n"),
            },
        };
    });
}
