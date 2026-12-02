import type {
    ExtensionAPI,
    ToolCallEvent,
    ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";
import { graphExists, hasBypassMarker, isGraphifyUse, isTextSearchCommand } from "./lib/graphify-first.ts";

const GRAPHIFY_FIRST_REGISTERED = Symbol.for("pi.extensions.graphify-first.registered");

// Static on purpose: commands, paths, and file content only feed boolean decisions,
// so none of them can leak into the reason.
const BLOCK_REASON =
    "[GRAPHIFY-FIRST] graphify-out/graph.json exists. SYSTEM.md step 1: run `graphify query \"<question>\"` as the first research action of the session, then re-run this search if you still need it. To search without the graph, append `# no-graphify` to the command (bash) and declare the skip in your reply.";

export default function graphifyFirstGuard(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & { [GRAPHIFY_FIRST_REGISTERED]?: boolean };
    if (guardPi[GRAPHIFY_FIRST_REGISTERED]) return;
    guardPi[GRAPHIFY_FIRST_REGISTERED] = true;

    let graphUsed = false;

    // The deduped closure survives session switches on a shared pi object, so the flag re-arms here.
    pi.on("session_start", async () => {
        graphUsed = false;
    });

    pi.on("tool_call", async (event: ToolCallEvent, ctx): Promise<ToolCallEventResult | undefined> => {
        if (event.toolName === "bash") {
            const input = event.input as { command?: unknown; cmd?: unknown };
            const command = input.command ?? input.cmd;
            // A command that is not a string cannot be checked, so it fails closed while a graph exists.
            if (typeof command !== "string") {
                if (graphUsed || !graphExists(ctx.cwd)) return undefined;
                return { block: true, reason: BLOCK_REASON };
            }
            // A real graphify use lifts the guard for the whole session, searches flow freely after it.
            if (isGraphifyUse(command)) {
                graphUsed = true;
                return undefined;
            }
            if (hasBypassMarker(command)) return undefined;
            if (!isTextSearchCommand(command, ctx.cwd)) return undefined;
        } else if (event.toolName !== "grep" && event.toolName !== "find") {
            return undefined;
        }
        if (graphUsed || !graphExists(ctx.cwd)) return undefined;
        return { block: true, reason: BLOCK_REASON };
    });
}
