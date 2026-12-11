/**
 * cmux status indicator extension.
 *
 * Shows a per-pane state pill in the cmux sidebar: "idle" between runs,
 * "working" while the top-level agent loop is active, "needs input" (plus
 * flash and notification) while a UI prompt blocks the loop; once a run ends,
 * "agents (N)" while background subagents are still busy, then "done", or
 * "failed" when one of them failed — a typed reply returns both to "idle".
 * A second,
 * workspace-wide pill lists the workspace's tab names. Both pills are removed
 * on session shutdown; the state pill is also re-sent every 30 seconds, so a
 * lost set-status write (cmux busy, exec timeout) heals within one tick.
 * Uses the cmux CLI via pi.exec and runs nothing outside a live cmux terminal.
 *
 * Also offers a `set_pane_title` tool so the agent can name its tab and,
 * when the pane is alone in its workspace, the workspace. The tool is only
 * registered in interactive cmux sessions, so subagents never see it.
 * Until the agent calls it, the tab gets a short form of the session name:
 * pi's own terminal title ("π - <name> - <folder>") is too long for the
 * sidebar, and an explicit cmux rename overrides it. A ticket ID such as
 * "ABC-123" goes in front of the subject; it comes from the first typed prompt,
 * the tool argument, the session name, or the git branch read at session start.
 */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isInsideCmux, isShadowedProjectCopy } from "./lib/extension-helpers.ts";

const CMUX_STATUS_REGISTERED = Symbol.for("pi.extensions.cmux-status.registered");

const EXEC_TIMEOUT_MS = 3000;

// A set-status can fail silently: pi.exec resolves with a non-zero code on a
// timeout or CLI failure (it never rejects), so the extension cannot react.
// The current state is re-sent on this cadence until shutdown, and one lost
// write heals within one tick.
const REASSERT_MS = 30_000;

// A question stays until it is answered: the desktop reminder repeats while it
// waits, so a question in a pane nobody watches is not lost. The repeats stop
// after the limit, and the question then waits silently.
export const REMINDER_INTERVAL_MS = 5 * 60_000;
export const REMINDER_LIMIT = 12;

// The cmux gate guarantees a surface id, so the key is always per pane.
const stateKey = (): string => `pi-${process.env.CMUX_SURFACE_ID}`;
const TABS_KEY = "pi-tabs";
const TAB_SEPARATOR = " · ";

const STATES = {
    working: ["working", "--icon", "sparkle", "--color", "#ff9500"],
    needsInput: ["needs input", "--icon", "bell.fill", "--color", "#ff3b30"],
    done: ["done", "--icon", "checkmark.circle.fill", "--color", "#34c759"],
    failed: ["failed", "--icon", "xmark.circle.fill", "--color", "#ff3b30"],
    idle: ["idle", "--icon", "moon.zzz", "--color", "#8e8e93"],
} as const;

// One chain keeps calls in order, so a late "working" cannot overtake an
// "idle". Only shutdown awaits it: the agent loop never waits on cmux.
let queue: Promise<unknown> = Promise.resolve();

const runCmux = (pi: ExtensionAPI, args: string[]): void => {
    queue = queue
        .then(() => pi.exec("cmux", args, { timeout: EXEC_TIMEOUT_MS }))
        .catch(() => {});
};

const runCmuxTask = (task: () => Promise<unknown>): void => {
    queue = queue.then(task).catch(() => {});
};

const MAX_TITLE_CHARS = 40;

/** Strips control/format chars (bidi spoofing) and leading dashes. */
const cleanTitle = (raw: string): string =>
    raw
        .replace(/\p{Cf}/gu, "")
        .replace(/\p{Cc}/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^[-\s]+/, "");

/** cleanTitle, then cut by code point. */
const sanitizeTitle = (raw: string): string => Array.from(cleanTitle(raw)).slice(0, MAX_TITLE_CHARS).join("");

const SHORT_TITLE_WORDS = 4;
// Words that start a qualifier; the short title stops before them.
const CUT_WORDS = new Set(["for", "in", "into", "to", "of", "with", "on", "from", "and", "as", "via", "using"]);

/** "Investigate manual read approval for subagent orchestrator" → "Investigate manual read approval". */
const shortTitle = (name: string): string => {
    const kept: string[] = [];
    for (const [i, word] of cleanTitle(name.replace(/[.!?]+$/, "")).split(" ").entries()) {
        if (kept.length === SHORT_TITLE_WORDS) break;
        if (i > 0 && CUT_WORDS.has(word.toLowerCase())) {
            // Stopping here would leave a bare verb such as "Plan": skip the filler instead.
            if (kept.length >= 2) break;
            continue;
        }
        kept.push(word);
    }
    // Drop whole words rather than let sanitizeTitle cut the last one mid-word.
    while (kept.length > 1 && Array.from(kept.join(" ")).length > MAX_TITLE_CHARS) kept.pop();
    return sanitizeTitle(kept.join(" "));
};

// The digit cap keeps ID plus one subject word within MAX_TITLE_CHARS.
const TICKET = /\b([A-Z][A-Z0-9]{1,9})-\d{1,8}\b/g;
// "[ABC-123]", "(ABC-123)", "ABC-123:" — the brackets and colon go with the ID.
const WRAPPED_TICKET = /[[(]?\b([A-Z][A-Z0-9]{1,9})-\d{1,8}\b[\])]?:?/g;
// Standards and versions share the ticket shape ("UTF-8", "SHA-256").
const NOT_TICKET_KEYS = new Set([
    "UTF", "ISO", "SHA", "AES", "RSA", "RFC", "CVE", "CWE", "GPT",
    "HTTP", "TLS", "SSL", "ES", "ECMA", "IPV", "WCAG", "PEP", "MD",
]);
// cmux surface ids are uppercase UUIDs; "DEADBEEF-0000" would read as a ticket.
const UUID = /\b[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}\b/gi;

const findTicket = (text: string): string | undefined =>
    [...text.replace(UUID, " ").matchAll(TICKET)].find((match) => !NOT_TICKET_KEYS.has(match[1]))?.[0];

const stripTickets = (text: string): string =>
    text.replace(WRAPPED_TICKET, (match, key: string) => (NOT_TICKET_KEYS.has(key) ? match : " "));

/** Words holding a letter or digit, so ": Plan" counts as one. */
const wordCount = (text: string): number => text.split(" ").filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

/** "ABC-123" + "Fix login redirect" → "ABC-123 Fix login redirect", whole words within MAX_TITLE_CHARS. */
const withTicket = (ticket: string | undefined, topic: string): string => {
    if (!ticket) return topic;
    const words = topic.split(" ").filter(Boolean);
    while (words.length > 0 && Array.from([ticket, ...words].join(" ")).length > MAX_TITLE_CHARS) words.pop();
    return [ticket, ...words].join(" ");
};

/** A well-formed role name, else undefined: a hand-set variable must not shape the title. */
const validRole = (value: string | undefined): string | undefined =>
    value !== undefined && /^[a-z][a-z0-9-]{0,31}$/.test(value) ? value : undefined;

/** "review" + "ABC-123 Fix login" → "review · ABC-123 Fix login"; the role stays whole, the title loses whole words. */
const withRole = (role: string | undefined, title: string): string => {
    if (!role) return title;
    const words = title.split(" ").filter(Boolean);
    while (words.length > 0 && Array.from([role, words.join(" ")].join(TAB_SEPARATOR)).length > MAX_TITLE_CHARS) {
        words.pop();
    }
    return words.length === 0 ? role : [role, words.join(" ")].join(TAB_SEPARATOR);
};

type CmuxTree = {
    windows?: Array<{
        workspaces?: Array<{
            id?: string;
            panes?: Array<{ surface_count?: number; surfaces?: Array<{ id?: unknown; title?: unknown }> }>;
        }>;
    }>;
};

/** Unparsable output reads as an empty tree: callers then send nothing. */
const parseTree = (treeJson: string): CmuxTree => {
    try {
        return JSON.parse(treeJson) as CmuxTree;
    } catch {
        return {};
    }
};

/** True when the workspace holds exactly one surface (workers share the orchestrator's workspace). */
const isOnlySurface = (treeJson: string, workspaceId: string): boolean => {
    const tree = parseTree(treeJson);
    for (const win of tree.windows ?? []) {
        for (const ws of win.workspaces ?? []) {
            if (ws.id !== workspaceId) continue;
            const total = (ws.panes ?? []).reduce((sum, pane) => sum + (pane.surface_count ?? 0), 0);
            return total === 1;
        }
    }
    return false;
};

/** Tab titles of one workspace in pane, then surface order; empty titles dropped. */
const tabNames = (treeJson: string, workspaceId: string): string[] => {
    const tree = parseTree(treeJson);
    for (const win of tree.windows ?? []) {
        for (const ws of win.workspaces ?? []) {
            if (ws.id !== workspaceId) continue;
            return (ws.panes ?? [])
                .flatMap((pane) => pane.surfaces ?? [])
                .map((surface) => (typeof surface.title === "string" ? sanitizeTitle(surface.title) : ""))
                .filter((name) => name.length > 0);
        }
    }
    return [];
};

const STATE_PILL = /^(pi-[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})=/i;

/**
 * State pill keys (`pi-<surface uuid>`) whose tab no longer exists. A pi killed
 * without shutdown leaves its pill behind. Empty unless the tree lists the
 * caller's own tab, so a partial or failed tree answer never clears live pills.
 */
const staleStateKeys = (statusLines: string, treeJson: string, workspaceId: string, selfId: string): string[] => {
    const tree = parseTree(treeJson);
    const live = new Set<string>();
    for (const win of tree.windows ?? []) {
        for (const ws of win.workspaces ?? []) {
            if (ws.id !== workspaceId) continue;
            for (const surface of (ws.panes ?? []).flatMap((pane) => pane.surfaces ?? [])) {
                if (typeof surface.id === "string") live.add(surface.id.toUpperCase());
            }
        }
    }
    if (!live.has(selfId.toUpperCase())) return [];
    return statusLines
        .split("\n")
        .map((line) => STATE_PILL.exec(line.trim())?.[1])
        .filter((key): key is string => key !== undefined && !live.has(key.slice(3).toUpperCase()));
};

// The state args last sent to cmux; undefined until the first state write.
// Full args rather than a STATES key: the "agents (N)" label carries its
// count, and the reassert tick re-sends exactly what was last sent.
let pillArgs: readonly string[] | undefined;

const sendState = (pi: ExtensionAPI, args: readonly string[]): void => {
    pillArgs = args;
    runCmux(pi, ["set-status", stateKey(), ...args]);
};

const setState = (pi: ExtensionAPI, state: keyof typeof STATES): void => sendState(pi, STATES[state]);

let reassertTimer: ReturnType<typeof setInterval> | undefined;

const stopReassert = (): void => {
    if (reassertTimer !== undefined) clearInterval(reassertTimer);
    reassertTimer = undefined;
};

// Reload re-fires session_start; stopping first keeps exactly one timer.
const startReassert = (pi: ExtensionAPI): void => {
    stopReassert();
    reassertTimer = setInterval(() => {
        if (pillArgs !== undefined) sendState(pi, pillArgs);
    }, REASSERT_MS);
};

// Subagent sessions bind extensions in "print" mode and must not touch the
// parent's pills; outside a live cmux terminal no cmux process may start.
const active = (ctx: { mode: string }): boolean => ctx.mode === "tui" && isInsideCmux();

export default function cmuxStatusExtension(pi: ExtensionAPI): void {
    if (isShadowedProjectCopy(import.meta.url)) return;
    const guardPi = pi as ExtensionAPI & Record<PropertyKey, unknown>;
    if (guardPi[CMUX_STATUS_REGISTERED]) return;
    guardPi[CMUX_STATUS_REGISTERED] = true;

    let agentRunning = false;
    // Only the interactive session owns the pills: subagent child sessions
    // bind this same extension in "print" mode and must never write them.
    let uiActive = false;
    // Background subagents outlive the main run; their ids drive the pill
    // once it ends.
    const runningSubagents = new Set<string>();
    // Any subagent failure since the last typed input reddens the settled pill.
    let sawFailure = false;

    // The waiting-question reminder: one interval per open question, stopped
    // when the question settles or the session shuts down.
    let reminder: ReturnType<typeof setInterval> | undefined;
    let reminders = 0;
    const stopReminder = (): void => {
        if (reminder) clearInterval(reminder);
        reminder = undefined;
        reminders = 0;
    };

    // The pill between runs: "agents (N)" while background work is in
    // flight, else "done", or "failed" when any of it failed. During a run
    // the working and needs-input states own the pill, so settle holds back.
    const settle = (): void => {
        if (!uiActive || agentRunning) return;
        const args: readonly string[] =
            runningSubagents.size > 0
                ? [`agents (${runningSubagents.size})`, "--icon", "person.2.fill", "--color", "#0a84ff"]
                : sawFailure
                  ? STATES.failed
                  : STATES.done;
        // A repeated event with the same outcome must not re-send the pill;
        // the reassert tick owns the re-send of the current state.
        if (pillArgs?.[0] === args[0]) return;
        sendState(pi, args);
    };

    // The subagent lifecycle events carry the agent's id; a payload without
    // one counts nothing. A queued agent is not in flight, so the "created"
    // announcement stays unlistened.
    pi.events.on("subagents:started", (info) => {
        const id = (info as { id?: string })?.id;
        if (id) runningSubagents.add(id);
        settle();
    });
    const onSubagentEnd = (failed: boolean) => (info: unknown): void => {
        const id = (info as { id?: string })?.id;
        if (id) runningSubagents.delete(id);
        if (failed) sawFailure = true;
        settle();
    };
    pi.events.on("subagents:completed", onSubagentEnd(false));
    pi.events.on("subagents:failed", onSubagentEnd(true));

    // Last tab text sent, so an unchanged list costs no set-status call.
    let lastTabs = "";
    // An explicit set_pane_title beats the auto title from the session name.
    let titlePinned = false;
    let promptTicket: string | undefined;
    let branchTicket: string | undefined;
    // The subject without a ticket ID; the tab is renamed only once it exists.
    let topic: string | undefined;
    let lastTitle = "";
    // Display only: the boot verb of cmux_orchestrate exports the worker's
    // model role here so the tab can name it. Anyone starting pi by hand can
    // set the variable too, so it grants nothing: no permission, tool set,
    // model or sandbox decision may ever read it.
    let role: string | undefined;

    // force: another pi session in this workspace may have cleared the shared
    // pill on its shutdown, so an unchanged text still has to be re-sent.
    const refreshTabs = (force = false): void => {
        const workspaceId = process.env.CMUX_WORKSPACE_ID;
        if (!workspaceId) return;
        runCmuxTask(async () => {
            const tree = await pi.exec("cmux", ["tree", "--workspace", workspaceId, "--json"], {
                timeout: EXEC_TIMEOUT_MS,
            });
            const text = tabNames(tree.stdout, workspaceId).join(TAB_SEPARATOR);
            if (!text || (!force && text === lastTabs)) return;
            await pi.exec(
                "cmux",
                ["set-status", TABS_KEY, text, "--icon", "rectangle.stack", "--workspace", workspaceId],
                { timeout: EXEC_TIMEOUT_MS },
            );
            lastTabs = text;
        });
    };

    const clearStalePills = (): void => {
        const workspaceId = process.env.CMUX_WORKSPACE_ID;
        const selfId = process.env.CMUX_SURFACE_ID;
        if (!workspaceId || !selfId) return;
        runCmuxTask(async () => {
            const status = await pi.exec("cmux", ["list-status", "--workspace", workspaceId], {
                timeout: EXEC_TIMEOUT_MS,
            });
            const tree = await pi.exec("cmux", ["--id-format", "uuids", "tree", "--workspace", workspaceId, "--json"], {
                timeout: EXEC_TIMEOUT_MS,
            });
            for (const key of staleStateKeys(status.stdout, tree.stdout, workspaceId, selfId)) {
                await pi.exec("cmux", ["clear-status", key, "--workspace", workspaceId], { timeout: EXEC_TIMEOUT_MS });
            }
        });
    };

    const applyTitle = (title: string): void => {
        const surfaceId = process.env.CMUX_SURFACE_ID;
        const workspaceId = process.env.CMUX_WORKSPACE_ID;
        // --title: rename-tab parses a flag-like positional title as a flag, even after "--".
        runCmux(pi, ["rename-tab", "--surface", surfaceId ?? "", "--title", title]);
        if (workspaceId) {
            runCmuxTask(async () => {
                const tree = await pi.exec("cmux", ["tree", "--workspace", workspaceId, "--json"], {
                    timeout: EXEC_TIMEOUT_MS,
                });
                if (!isOnlySurface(tree.stdout, workspaceId)) return;
                await pi.exec("cmux", ["workspace", "rename", workspaceId, "--title", title], {
                    timeout: EXEC_TIMEOUT_MS,
                });
            });
        }
        refreshTabs();
    };

    // The tab text: the ticketed subject, prefixed with the role when one is
    // set. With a role but no subject yet, the role alone names the tab; with
    // neither, the tab stays as it is (first turn, or after /reload).
    const fullTitle = (): string =>
        withRole(role, topic === undefined ? "" : withTicket(promptTicket ?? branchTicket, topic));

    const render = (): void => {
        const title = fullTitle();
        if (!title || title === lastTitle) return;
        lastTitle = title;
        applyTitle(title);
    };

    const readBranchTicket = (cwd: string | undefined): void => {
        runCmuxTask(async () => {
            try {
                const head = await pi.exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
                    timeout: EXEC_TIMEOUT_MS,
                    cwd,
                });
                branchTicket = head.code === 0 ? findTicket(head.stdout) : undefined;
            } catch {
                branchTicket = undefined;
            }
            render();
        });
    };

    const setTopicFromName = (name: string | undefined): void => {
        if (!name) return;
        promptTicket ??= findTicket(name);
        if (titlePinned) return;
        topic = shortTitle(stripTickets(name)) || undefined;
    };

    pi.on("session_start", (event, ctx) => {
        if (!active(ctx)) return;
        uiActive = true;
        // Read per bind, not at import: a reload or fresh bind picks up the
        // current role instead of freezing the import-time value.
        role = validRole(process.env.CMUX_PI_ROLE);
        // A fresh bind starts the pill over: agents and failures tracked by
        // the previous bind must not leak into this one.
        runningSubagents.clear();
        sawFailure = false;
        setState(pi, "idle");
        startReassert(pi);
        refreshTabs();
        clearStalePills();
        // A reload keeps the tab's cmux rename, which may come from set_pane_title.
        if (event.reason !== "reload") {
            titlePinned = false;
            promptTicket = undefined;
            branchTicket = undefined;
            topic = undefined;
            lastTitle = "";
            setTopicFromName(pi.getSessionName());
        }
        // Renders once the branch is known, so a named session gets one rename.
        readBranchTicket(ctx.cwd);
        pi.registerTool({
            name: "set_pane_title",
            label: "Set pane title",
            description:
                "Rename the cmux tab (and the workspace when this pane is alone in it) to a short task name.",
            promptSnippet: "Name the cmux tab after the current task",
            promptGuidelines: [
                "Call set_pane_title once the task is clear, and again when the topic changes.",
                'Name the subject in 2-4 words ("Plan cmux tab naming", never just "Plan" or "Review").',
                'Put a known Jira ticket ID first ("ABC-123 Fix login redirect").',
            ],
            parameters: Type.Object({
                title: Type.String({ minLength: 1, maxLength: 80, description: "Short task name, max 4 words" }),
            }),
            execute: async (_id, params) => {
                const subject = sanitizeTitle(stripTickets(params.title));
                if (wordCount(subject) < 2) {
                    throw new Error('Title must name the subject in at least 2 words, e.g. "Fix login redirect"');
                }
                // The only way to switch tickets mid-session.
                promptTicket = findTicket(params.title) ?? promptTicket;
                titlePinned = true;
                topic = subject;
                render();
                return { content: [{ type: "text", text: `Title requested: ${fullTitle()}` }], details: undefined };
            },
        });
    });

    pi.on("session_info_changed", (event, ctx) => {
        if (!active(ctx)) return;
        setTopicFromName(event.name);
        render();
    });

    // Extension-sent text (debug traces, warnings) must not set the ticket.
    pi.on("input", (event, ctx) => {
        if (!active(ctx)) return;
        // A typed reply says the reader has caught up: the finished pills step
        // back to idle and a failure stops counting. The subagent completion
        // nudge is extension-sourced and must not clear them.
        if (event.source !== "extension") {
            if (pillArgs?.[0] === "done" || pillArgs?.[0] === "failed") setState(pi, "idle");
            // "Failed" flags a failure since the last typed reply, so the
            // reset must land while subagents still run, not only on the
            // settled pill.
            sawFailure = false;
        }
        if (event.source === "extension" || promptTicket) return;
        if (typeof event.text !== "string") return;
        // The first ID sticks: a later "like ABC-99" must not relabel the tab.
        promptTicket = findTicket(event.text);
        render();
    });

    pi.on("agent_start", (_event, ctx) => {
        if (!active(ctx)) return;
        agentRunning = true;
        setState(pi, "working");
    });

    pi.on("agent_end", (_event, ctx) => {
        if (!active(ctx)) return;
        agentRunning = false;
        settle();
        refreshTabs(true);
    });

    pi.on("session_shutdown", async (_event, ctx) => {
        // The reminder is per registration, so a print-mode child's late shutdown stops only its own (never started) timer.
        stopReminder();
        // A print-mode child session shares this module and shuts down long
        // after it ends; its late shutdown must not stop the pill owner's
        // reassert loop or wipe the owner's last state.
        if (!uiActive) return;
        stopReassert();
        pillArgs = undefined;
        // Past the shutdown no state is current: the pills were just cleared.
        uiActive = false;
        if (!active(ctx)) return;
        runCmux(pi, ["clear-status", stateKey()]);
        const workspaceId = process.env.CMUX_WORKSPACE_ID;
        if (workspaceId) runCmux(pi, ["clear-status", TABS_KEY, "--workspace", workspaceId]);
        lastTabs = "";
        // pi may exit right after this handler; stale pills would outlive it.
        await queue;
    });

    // Prompt events can arrive after agent_end, and slash-command dialogs
    // run while idle: only react during a run.
    pi.on("ui_prompt_start", (_event, ctx) => {
        if (!active(ctx) || !agentRunning) return;
        setState(pi, "needsInput");
        runCmux(pi, ["trigger-flash"]);
        // A worker pane is driven by an agent, not the human: its prompts are the
        // orchestrator's to answer, so they stay off the desktop. A handsoff lead
        // (CMUX_PI_LEAD=1) and an orchestrator-role worker still notify.
        if (process.env.CMUX_PI_HOOKS_DISABLED === "1"
            && process.env.CMUX_PI_LEAD !== "1"
            && process.env.CMUX_PI_ROLE !== "orchestrator") return;
        const notify = (): void => runCmux(pi, ["notify", "--title", "π", "--body", "Needs input"]);
        notify();
        stopReminder();
        reminder = setInterval(() => {
            reminders += 1;
            if (reminders > REMINDER_LIMIT) {
                stopReminder();
                return;
            }
            notify();
        }, REMINDER_INTERVAL_MS);
        reminder.unref?.();
    });

    pi.on("ui_prompt_end", (_event, ctx) => {
        // Stop first: agent_end may have come before this event, and the gate
        // below would then skip the stop and leave the reminder running.
        stopReminder();
        if (!active(ctx) || !agentRunning) return;
        setState(pi, "working");
    });
}
