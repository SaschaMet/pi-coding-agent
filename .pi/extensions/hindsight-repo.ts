import { createHash } from "node:crypto";
import { lstatSync, readFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isShadowedProjectCopy } from "./lib/extension-helpers.ts";

// Loaded from here, not from a settings entry: the opt-in must be decided before the official code runs.
const RUNTIME = join(homedir(), ".hindsight", "coding-agents", "dist", "pi.js");
const SETTINGS_FILE = "piSettings.json";
// A cloned repo controls this file; a size cap and a regular-file check keep a FIFO or /dev/zero link from hanging pi.
const MAX_FILE_BYTES = 4096;
const GATED = new Set(["before_agent_start", "agent_end"]);
const NOT_AVAILABLE = "Hindsight memory is not available in this session: it needs an interactive session in a trusted project.";

// Wrapper defaults for the runtime's search knobs, same layering as the refresh
// default below: a value in ~/.hindsight/coding-agent.json still wins.
export const PAGE_SEARCH_LIMIT_DEFAULT = "3";
export const REFLECT_BUDGET_DEFAULT = "mid";

type Repo = { root: string; mainRoot: string };
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Gate = Partial<Pick<ExtensionContext, "mode" | "hasUI" | "isProjectTrusted">> | undefined;

// Subagents, print runs, and projects the user refused to trust get no memory.
const allowed = (ctx: Gate): boolean =>
    ctx?.mode === "tui" && ctx.hasUI === true && ctx.isProjectTrusted?.() === true;

const notAvailable = (): AgentToolResult<undefined> => ({
    content: [{ type: "text", text: NOT_AVAILABLE }],
    details: undefined,
});

function smallFile(path: string): Stats | undefined {
    try {
        const stat = lstatSync(path);
        return stat.isFile() && stat.size <= MAX_FILE_BYTES ? stat : undefined;
    } catch {
        return undefined;
    }
}

// Presence, not validity: readUseMemory decides validity, and a present-but-invalid file in a
// worktree must not fall through to the main checkout's.
function pathPresent(path: string): boolean {
    try {
        lstatSync(path);
        return true;
    } catch {
        return false;
    }
}

// A linked worktree's `.git` file names `<main>/.git/worktrees/<name>`; anything else (a submodule) is its own main checkout.
function mainCheckout(root: string): string {
    const marker = join(root, ".git");
    if (!smallFile(marker)) return root;
    try {
        const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(marker, "utf8"))?.[1];
        if (!gitdir) return root;
        return /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(resolve(root, gitdir))?.[1] ?? root;
    } catch {
        return root;
    }
}

// No `git` subprocess: the first folder upward that holds a `.git` file or folder is the top folder.
function findRepo(start: string): Repo | undefined {
    const own = resolve(start);
    let dir = own;
    for (;;) {
        try {
            lstatSync(join(dir, ".git"));
            return { root: dir, mainRoot: mainCheckout(dir) };
        } catch {
            const parent = dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    }
    // With no `.git` anywhere above, the start folder is the top folder only through its own
    // opt-in file: nothing walks up past a missing `.git`, so a file in a parent never opts a
    // folder in.
    return pathPresent(join(own, SETTINGS_FILE)) ? { root: own, mainRoot: own } : undefined;
}

// Only the boolean true opts in; a string, a number, or a parse error is off.
function readUseMemory(path: string): boolean {
    if (!smallFile(path)) return false;
    try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        return typeof parsed === "object" && parsed !== null && (parsed as { useMemory?: unknown }).useMemory === true;
    } catch {
        return false;
    }
}

// Folder names repeat across clients; the path hash keeps their banks apart.
const bankId = (mainRoot: string): string =>
    `coding-agent::${basename(mainRoot)}-${createHash("sha256").update(mainRoot).digest("hex").slice(0, 8)}`;

const gate =
    (handler: Handler): Handler =>
    (event, ctx) =>
        allowed(ctx) ? handler(event, ctx) : undefined;

function gatedApi(pi: ExtensionAPI): ExtensionAPI {
    const on = pi.on as (event: string, handler: Handler) => () => void;
    return Object.create(pi, {
        on: {
            value: (event: string, handler: Handler) => on(event, GATED.has(event) ? gate(handler) : handler),
        },
        registerTool: {
            value: (tool: ToolDefinition) =>
                pi.registerTool({
                    ...tool,
                    execute: async (id, params, signal, onUpdate, ctx) =>
                        allowed(ctx) ? tool.execute(id, params, signal, onUpdate, ctx) : notAvailable(),
                }),
        },
    }) as ExtensionAPI;
}

// The 2026-12-10 outage was silent: the memory tools were listed, calls failed, and nothing at
// session start said the server was dead. One probe, retried once for a server still booting,
// makes a down server visible without blocking startup or sending a token.
const HEALTH_TIMEOUT_MS = 2000;
const HEALTH_RETRY_MS = 10_000;

async function warnWhenMemoryDown(ctx: ExtensionContext): Promise<void> {
    const url = `${process.env.HINDSIGHT_API_URL ?? "http://127.0.0.1:8888"}/health`;
    // "HTTP nnn" for a refused status, "no answer" for a network error.
    const failure = async (): Promise<string | undefined> => {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
            return response.ok ? undefined : `HTTP ${response.status}`;
        } catch {
            return "no answer";
        }
    };
    const first = await failure();
    if (first === undefined) return;
    // Unref'd so a pending retry cannot hold the event loop on a quick quit; the optional call
    // covers timer mocks without an unref.
    await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, HEALTH_RETRY_MS);
        timer.unref?.();
    });
    const second = await failure();
    if (second === undefined) return;
    ctx.ui.notify(
        `Hindsight memory is down: ${url} gave ${second}. Check: docker ps --filter name=hindsight — repair: docs/reference/hindsight.md`,
        "warning",
    );
}

export function createHindsightRepo(runtimePath = RUNTIME, cwd = () => process.cwd()) {
    return async function hindsightRepo(pi: ExtensionAPI): Promise<void> {
        if (isShadowedProjectCopy(import.meta.url)) return;
        const repo = findRepo(cwd());
        // Fail closed: no repository and no plain folder holding its own file, a comma in either
        // the worktree or the main checkout path (the runtime splits its path lists on commas), or
        // anything but the boolean true.
        if (!repo || repo.root.includes(",") || repo.mainRoot.includes(",")) return;
        // A linked worktree shares the main checkout's bank (bankId hashes mainRoot), so a worktree
        // with no opt-in file of its own falls back to the main checkout's. The worktree's own
        // file, when present, always wins — even invalid — so a worktree can still opt out and a
        // broken file never switches memory on.
        const own = join(repo.root, SETTINGS_FILE);
        const settings = pathPresent(own) ? own : join(repo.mainRoot, SETTINGS_FILE);
        if (!readUseMemory(settings)) return;
        process.env.HINDSIGHT_OPT_IN_ONLY = "true";
        process.env.HINDSIGHT_OPT_IN_PATHS = repo.root;
        process.env.HINDSIGHT_BANK_ID = bankId(repo.mainRoot);
        // Without a config file the runtime defaults to the vendor cloud.
        process.env.HINDSIGHT_API_URL ??= "http://127.0.0.1:8888";
        process.env.HINDSIGHT_SERVER_MODE ??= "self-hosted";
        // The runtime re-injects the page roster + tool guide every user turn by default
        // (pageRefreshEveryTurns = 1); 10 keeps the roster fresh without per-turn tokens.
        // A value in ~/.hindsight/coding-agent.json still wins: env is the fallback layer.
        process.env.HINDSIGHT_PAGE_REFRESH_EVERY_TURNS ??= "10";
        // Every hit repeats its page's mission text; three keep the ranking signal.
        process.env.HINDSIGHT_PAGE_SEARCH_LIMIT ??= PAGE_SEARCH_LIMIT_DEFAULT;
        // The default deep search ran into the server's 300 s limit on this bank.
        process.env.HINDSIGHT_REFLECT_BUDGET ??= REFLECT_BUDGET_DEFAULT;
        try {
            const runtime = (await import(pathToFileURL(runtimePath).href)) as { default: (api: ExtensionAPI) => unknown };
            await runtime.default(gatedApi(pi));
        } catch {
            // Memory is an optimization: a missing or broken runtime must not stop a session.
        }
        // Registered after the runtime's own handlers, so their order is untouched. The probe
        // runs off the start-up path and a failure never throws into the session.
        pi.on("session_start", (_event, ctx) => {
            if (!allowed(ctx)) return;
            setImmediate(() => {
                void warnWhenMemoryDown(ctx).catch(() => undefined);
            });
        });
    };
}

export default createHindsightRepo();
