import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { allowedModels, defaultModelRolesPath, loadModelRoles } from "./lib/model-roles.ts";

const MODEL_ROLES_GUARD_REGISTERED = Symbol.for("pi.extensions.model-roles-guard.registered");

export default function modelRolesGuard(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[MODEL_ROLES_GUARD_REGISTERED]) return;
    guardPi[MODEL_ROLES_GUARD_REGISTERED] = true;

    pi.on(
        "tool_call",
        async (event: ToolCallEvent): Promise<ToolCallEventResult | undefined> => {
            if (event.toolName !== "Agent") return undefined;
            const asked = (event.input as { model?: unknown }).model;
            // No model means the subagent inherits the parent's, which the
            // session's own model selection already vetted.
            if (asked === undefined || asked === "") return undefined;

            // Read at call time, not import time: the file can be fixed while
            // the session runs, and tests swap the fixture per case.
            let allowed: string[];
            try {
                allowed = allowedModels(loadModelRoles(defaultModelRolesPath()));
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return {
                    block: true,
                    reason: `Agent: ~/.pi/agent/model-roles.json is invalid (${message}): fix it, or run \`npm run pi:sync-global\` in the pi-coding-agent repo, before spawning. If the sync already ran, restart this session: a session keeps the validator it loaded at start.`,
                };
            }
            // Exact ids only: a fuzzy name would silently pick a model the
            // roles never intended.
            if (typeof asked === "string" && allowed.includes(asked)) return undefined;
            return {
                block: true,
                reason: `Agent: model ${String(asked)} is not in ~/.pi/agent/model-roles.json; use one of ${allowed.join(", ")} (~/.pi/agent/bin/model-role -- <role>).`,
            };
        },
    );
}
