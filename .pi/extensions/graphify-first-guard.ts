import type {
    ExtensionAPI,
    ExtensionContext,
    ToolCallEvent,
    ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy, readLastCustomEntry } from "./lib/extension-helpers.ts";
import { graphExists, hasBypassMarker, isGraphifyUse, isRepoToolSearch, isTextSearchCommand } from "./lib/graphify-first.ts";

const GRAPHIFY_FIRST_REGISTERED = Symbol.for("pi.extensions.graphify-first.registered");

/** The native tools that search text or names instead of running a shell command. */
const SEARCH_TOOLS = new Set(["grep", "find"]);

/** Session entry recording that this session already ran a real graphify query. */
export const GRAPHIFY_USED_TYPE = "graphify-first-used";

// Static on purpose: commands, paths, and file content only feed boolean decisions,
// so none of them can leak into the reason.
const BLOCK_REASON =
    "[GRAPHIFY-FIRST] graphify-out/graph.json exists. SYSTEM.md step 1: run `graphify query \"<question>\"` as the first research action of the session, then re-run this search if you still need it. Defaults (BFS depth 2, ~2000-token budget) can return noisy start nodes: for a how-does-X-work question prefer `graphify explain \"<symbol>\"` or a query that names the symbol. To search without the graph, append `# no-graphify` to the command (bash) and declare the skip in your reply.";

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

    /**
     * The in-memory flag dies with a reload, a resume, or a fresh extension instance,
     * and the guard then re-armed mid-session. The session file keeps the fact, so the
     * branch is the source of truth; a missing or unreadable session counts as unused.
     */
    const usedThisSession = (ctx: ExtensionContext): boolean => {
        if (graphUsed) return true;
        try {
            graphUsed = readLastCustomEntry<{ used?: boolean }>(ctx, GRAPHIFY_USED_TYPE)?.data?.used === true;
        } catch {
            graphUsed = false;
        }
        return graphUsed;
    };

    const markUsed = (ctx: ExtensionContext): void => {
        if (usedThisSession(ctx)) return;
        graphUsed = true;
        pi.appendEntry(GRAPHIFY_USED_TYPE, { used: true });
    };

    pi.on("tool_call", async (event: ToolCallEvent, ctx): Promise<ToolCallEventResult | undefined> => {
        if (event.toolName === "bash") {
            const input = event.input as { command?: unknown; cmd?: unknown };
            const command = input.command ?? input.cmd;
            // A command that is not a string cannot be checked, so it fails closed while a graph exists.
            if (typeof command !== "string") {
                if (usedThisSession(ctx) || !graphExists(ctx.cwd)) return undefined;
                return { block: true, reason: BLOCK_REASON };
            }
            // A real graphify use lifts the guard for the whole session, searches flow freely after it.
            if (isGraphifyUse(command)) {
                markUsed(ctx);
                return undefined;
            }
            if (hasBypassMarker(command)) return undefined;
            if (!isTextSearchCommand(command, ctx.cwd)) return undefined;
        } else if (SEARCH_TOOLS.has(event.toolName)) {
            // The graph describes this repository only, so a search aimed elsewhere is plumbing.
            if (!isRepoToolSearch(event.input, ctx.cwd)) return undefined;
        } else {
            return undefined;
        }
        if (usedThisSession(ctx) || !graphExists(ctx.cwd)) return undefined;
        return { block: true, reason: BLOCK_REASON };
    });
}
