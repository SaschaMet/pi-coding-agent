import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { getAgentDir } from "./lib/package-patches.ts";
import { loadRoleAgentDefinitions, rolePromptDefinitionProblem, rolePromptProblem } from "./lib/role-system-prompt.ts";
import {
    allowedLevels,
    allowedModels,
    defaultModelRolesPath,
    hasRole,
    loadModelRoles,
    REQUIRED_ROLE_NAMES,
    roleOptions,
    type ModelRoles,
    type ThinkingLevel,
} from "./lib/model-roles.ts";

const MODEL_ROLES_GUARD_REGISTERED = Symbol.for("pi.extensions.model-roles-guard.registered");
// The spawn-model dispatcher the patched package looks up per spawn. Installed
// first-writer-wins and never removed: child sessions re-run extension
// factories in the same process, and a plain assignment would let each child
// overwrite the hook (or a shutdown delete it mid-run).
const SPAWN_MODEL_KEY = Symbol.for("pi.extensions.model-roles-guard.spawn-model");

// A spawn naming one of these must never run unfilled: callers are told to spawn
// them by name, so with no readable roles file there is no model they may run —
// block instead of silently falling back to the parent model.
const CORE_ROLE_NAMES: readonly string[] = ["orchestrator", ...REQUIRED_ROLE_NAMES];

/** One Agent call's arguments, mutable in place: pi passes this exact object to execute. */
type AgentInput = {
    subagent_type?: unknown;
    model?: unknown;
    thinking?: unknown;
    isolated?: unknown;
    inherit_context?: unknown;
};

export type SpawnModelDecision =
    | { kind: "pass" }
    | { kind: "fill"; model: string; thinking: ThinkingLevel }
    | { kind: "block"; reason: string };

/**
 * One decision for every spawn route: the Agent tool, a workflow's agent() and
 * a programmatic spawn. Pure over the request and the roles file; each caller
 * maps the verdict to its own shape (an in-place mutation, an error envelope,
 * a gate refusal). `label` names the route in the messages.
 */
export function decideSpawnModel(
    req: { type?: unknown; model?: unknown; thinking?: unknown; isolated?: unknown; inherit_context?: unknown },
    label: string,
    load: () => ModelRoles = () => loadModelRoles(defaultModelRolesPath()),
    cwd: string = process.cwd(),
): SpawnModelDecision {
    // pi-subagents trims and case-folds the subagent type before it dispatches,
    // so the guard normalises the same way: a padded or capitalised role name
    // must not skip the role rule. The caller's value itself stays untouched.
    const asked = req.model === "" ? undefined : req.model;
    const type = typeof req.type === "string" ? req.type.trim().toLowerCase() : undefined;
    const coreRole = type !== undefined && CORE_ROLE_NAMES.includes(type);
    // `isolated` loads no extensions, so neither the security guard nor the bash
    // sandbox would run in that agent, on any provider. Checked before every pass.
    // Truthy, not `=== true`: the runner treats any truthy value as isolated, and
    // the programmatic route forwards the value untyped.
    if (req.isolated) {
        return { kind: "block", reason: `${label}: isolated: true loads no extensions, so no security guard and no bash sandbox would run in that agent — drop it.` };
    }
    // No model and no agent type means the subagent inherits the parent's,
    // which the session's own model selection already vetted.
    if (asked === undefined && type === undefined) return { kind: "pass" };

    // Read at call time, not import time: the file can be fixed while
    // the session runs, and tests swap the fixture per case.
    let roles: ModelRoles;
    try {
        roles = load();
    } catch (error) {
        // Fail closed only where a model was named (as always) or a core
        // role needs filling; any other no-model spawn keeps inheriting
        // the parent model.
        if (asked === undefined && !coreRole) return { kind: "pass" };
        const message = error instanceof Error ? error.message : String(error);
        return {
            kind: "block",
            reason: `${label}: ~/.pi/agent/model-roles.json is invalid (${message}): fix it, or run \`npm run pi:sync-global\` in the pi-coding-agent repo, before spawning. If the sync already ran, restart this session: a session keeps the validator it loaded at start.`,
        };
    }
    // A role-named spawn is checked against its own role's options, not
    // the union across roles: the caller named the role, so only that
    // role's models and levels apply.
    if (type !== undefined && hasRole(roles, type))
        return decideRoleSpawn(roles, type, asked, req.thinking, req.inherit_context, label, cwd);
    if (asked === undefined) return { kind: "pass" };
    // Exact ids only: a fuzzy name would silently pick a model the
    // roles never intended.
    const allowed = allowedModels(roles);
    if (typeof asked !== "string" || !allowed.includes(asked)) {
        return {
            kind: "block",
            reason: `${label}: model ${String(asked)} is not in ~/.pi/agent/model-roles.json; use one of ${allowed.join(", ")} (~/.pi/agent/bin/model-role -- <role>).`,
        };
    }
    // No thinking means the agent definition's own level applies; a named
    // level must be one the file allows for that exact id, or the file is
    // not the boundary it claims to be.
    const level = req.thinking;
    if (level === undefined) return { kind: "pass" };
    const levels = allowedLevels(roles, asked);
    if (typeof level === "string" && levels.includes(level as ThinkingLevel)) return { kind: "pass" };
    return {
        kind: "block",
        reason: `${label}: thinking ${String(level)} is not allowed for ${asked}; allowed: ${levels.join(", ")} (~/.pi/agent/bin/model-role -- --describe).`,
    };
}

/**
 * Fill or block a role-named spawn. The verdict carries the values a fill
 * writes; the Agent tool maps it to the in-place mutation pi hands to the tool,
 * so only values read from the validated roles file are ever written back.
 */
function decideRoleSpawn(
    roles: ModelRoles,
    role: string,
    named: unknown,
    thinking: unknown,
    inheritContext: unknown,
    label: string,
    cwd: string,
): SpawnModelDecision {
    // A role with its own system prompt must not lose it or the guards behind it:
    // `inherit_context` forks the engineering conversation into the role agent, a
    // bad prompt file leaves nothing to load, and a definition that sets `isolated`
    // or skips the rules-injection extension would run the role prompt with no
    // guard behind it. Every route forwards the flag it was given — the Agent tool
    // from the call parameters, the workflow and programmatic routes through the
    // spawn-model hook — so this check covers all of them.
    if (roles.roles[role].systemPrompt !== undefined) {
        if (inheritContext === true) {
            return {
                kind: "block",
                reason: `${label}: role ${role} has its own system prompt; inherit_context would fork the engineering conversation into it — drop it.`,
            };
        }
        const checked = rolePromptProblem(roles, role);
        if (checked !== undefined) {
            return {
                kind: "block",
                reason: `${label}: role ${role} has its own system prompt, but ${checked}; fix the file or remove "systemPrompt" from the role.`,
            };
        }
        // pi-subagents may run any candidate whose declared name matches the type,
        // so every candidate is checked and one non-compliant candidate blocks.
        const definitions = loadRoleAgentDefinitions(role, cwd, getAgentDir());
        const definitionProblem = rolePromptDefinitionProblem(role, definitions);
        if (definitionProblem !== undefined) return { kind: "block", reason: `${label}: ${definitionProblem}` };
    }
    const options = roleOptions(roles, role);
    // An empty-string model means no model, like everywhere else in this guard, so
    // it fills the default instead of naming an option nobody chose.
    const option = named === undefined ? options[0] : options.find((candidate) => candidate.model === named);
    if (option === undefined) {
        const list = options.map((candidate) => `${candidate.model} (${candidate.levels.join("|")})`).join(", ");
        return {
            kind: "block",
            reason: `${label}: model ${String(named)} is not an option of role ${role}; allowed: ${list}.`,
        };
    }
    if (thinking !== undefined && !option.levels.includes(thinking as ThinkingLevel)) {
        return {
            kind: "block",
            reason: `${label}: thinking ${String(thinking)} is not allowed for ${option.model} in role ${role}; allowed: ${option.levels.join(", ")}.`,
        };
    }
    return { kind: "fill", model: option.model, thinking: (thinking as ThinkingLevel | undefined) ?? option.thinking };
}
export default function modelRolesGuard(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    if (!Object.hasOwn(globalThis, SPAWN_MODEL_KEY)) {
        Object.defineProperty(globalThis, SPAWN_MODEL_KEY, {
            value: (req: { agentType?: string; model?: string; thinking?: string; isolated?: unknown; inheritContext?: unknown; caller: "workflow" | "programmatic" }) =>
                decideSpawnModel(
                    { type: req.agentType, model: req.model, thinking: req.thinking, isolated: req.isolated, inherit_context: req.inheritContext },
                    req.caller === "workflow" ? "workflow agent" : "spawn",
                ),
            configurable: false,
            writable: false,
            enumerable: false,
        });
    }
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[MODEL_ROLES_GUARD_REGISTERED]) return;
    guardPi[MODEL_ROLES_GUARD_REGISTERED] = true;

    pi.on(
        "tool_call",
        async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
            if (event.toolName !== "Agent") return undefined;
            const input = event.input as AgentInput;
            const verdict = decideSpawnModel(
                {
                    type: input.subagent_type,
                    model: input.model,
                    thinking: input.thinking,
                    isolated: input.isolated,
                    inherit_context: input.inherit_context,
                },
                "Agent",
                undefined,
                ctx.cwd,
            );
            if (verdict.kind === "block") return { block: true, reason: verdict.reason };
            // Mutating `input` in place is how pi hands changed arguments to the
            // tool: validation ran before this hook, so only values read from the
            // validated roles file are written back.
            if (verdict.kind === "fill") {
                input.model = verdict.model;
                input.thinking = verdict.thinking;
            }
            return undefined;
        },
    );
}
