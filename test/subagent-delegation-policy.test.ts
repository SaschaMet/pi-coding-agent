import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import delegationPolicyExtension from "../.pi/extensions/subagent-delegation-policy.ts";
import { QUOTA_UNAVAILABLE } from "../.pi/extensions/lib/provider-quota.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

// The quota read is the one part of the turn a test must be able to break on its
// own; every other test in this file gets the real reader.
const quotaFault = vi.hoisted(() => ({ throwReads: false }));

vi.mock("../.pi/extensions/lib/provider-quota.ts", async (importOriginal) => {
    const actual = (await importOriginal()) as { readQuotaReadings: (now: number) => unknown } & Record<string, unknown>;
    return {
        ...actual,
        readQuotaReadings: (now: number) => {
            if (quotaFault.throwReads) throw new Error("snapshot folder unreadable");
            return actual.readQuotaReadings(now);
        },
    };
});

const CMUX_VARS = ["CMUX_SURFACE_ID", "CMUX_SOCKET_PATH"] as const;
const saved: Record<string, string | undefined> = {};
let socketDir: string;
let socketFile: string;
let agentDir: string;
let snapshotDir: string;
let claudeSnapshotFile: string;

// The snapshot's reset times are absolute instants, so the clock is pinned and a
// run never depends on the wall clock it happens to run at.
const NOW = Date.parse("2026-12-07T12:00:00.000Z");

const writeClaudeSnapshot = (overrides: Record<string, unknown> = {}): void => {
    fs.mkdirSync(path.dirname(claudeSnapshotFile), { recursive: true });
    fs.writeFileSync(
        claudeSnapshotFile,
        JSON.stringify({
            schema: 1,
            updatedAt: NOW - 60 * 1000,
            fiveHour: 93,
            sevenDay: 41,
            fiveHourResetAt: NOW + 2 * 60 * 60 * 1000,
            sevenDayResetAt: NOW + 69 * 60 * 60 * 1000,
            ...overrides,
        }),
    );
};

// The extension renders model ids from the global role file at render time,
// located via PI_CODING_AGENT_DIR, so each test owns a private copy.
const MODEL_ROLES_FIXTURE = `${JSON.stringify(
    {
        roles: {
            lead: { description: "Owns one brief end to end.", model: "claude-bridge/claude-opus-5-5", thinking: ["medium", "high"], alternatives: [{ model: "zai/glm-5.4" }, { model: "iqRouter/grunt", thinking: "high" }] },
            review: { description: "Reviews with fresh eyes.", model: "claude-bridge/claude-opus-5-5", thinking: "medium", alternatives: [{ model: "zai/glm-5.3", thinking: "high" }] },
            implementation: { description: "Writes the code.", model: "openrouter/z-ai/glm-5.3", thinking: "medium", alternatives: [{ model: "claude-bridge/claude-sonnet-5-5" }, { model: "iqRouter/grunt", thinking: "medium" }] },
            research: { description: "Reads and reports.", model: "openrouter/z-ai/glm-5.3-flash", thinking: ["low", "medium"], alternatives: [{ model: "claude-bridge/claude-haiku-5-5", thinking: "low" }] },
        },
    },
    null,
    4,
)}\n`;

const modelRolesPath = (): string => path.join(agentDir, "model-roles.json");
// Inside the private agent dir, which each test removes.
const localRolesPath = (): string => path.join(agentDir, "model-roles.local.json");

const newEvent = () => ({
    systemPromptOptions: { sections: { other: "KEEP" } as Record<string, string> },
});

const enterCmux = (): void => {
    process.env.CMUX_SURFACE_ID = "surface-test";
    process.env.CMUX_SOCKET_PATH = socketFile;
};

describe("subagent delegation policy extension", () => {
    beforeEach(() => {
        for (const key of CMUX_VARS) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
        socketDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmux-policy-"));
        socketFile = path.join(socketDir, "cmux.sock");
        fs.writeFileSync(socketFile, "");
        saved.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
        agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-roles-policy-"));
        fs.writeFileSync(modelRolesPath(), MODEL_ROLES_FIXTURE);
        process.env.PI_CODING_AGENT_DIR = agentDir;
        // The real ~/.config/pi/model-roles.local.json must not change what renders.
        saved.PI_MODEL_ROLES_LOCAL = process.env.PI_MODEL_ROLES_LOCAL;
        process.env.PI_MODEL_ROLES_LOCAL = localRolesPath();
        snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-bar-policy-"));
        claudeSnapshotFile = path.join(snapshotDir, "usage-bar", "usage.json");
        // Without an override the quota reader falls back to the developer's real
        // ~/.claude/usage-bar/usage.json, which would make these tests machine-dependent.
        saved.AGENT_USAGE_BAR_SNAPSHOT = process.env.AGENT_USAGE_BAR_SNAPSHOT;
        process.env.AGENT_USAGE_BAR_SNAPSHOT = claudeSnapshotFile;
        saved.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
        process.env.CLAUDE_CONFIG_DIR = path.join(snapshotDir, "claude-config");
        quotaFault.throwReads = false;
        vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    });

    afterEach(() => {
        quotaFault.throwReads = false;
        vi.useRealTimers();
        vi.restoreAllMocks();
        for (const key of CMUX_VARS) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
        if (saved.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = saved.PI_CODING_AGENT_DIR;
        if (saved.PI_MODEL_ROLES_LOCAL === undefined) delete process.env.PI_MODEL_ROLES_LOCAL;
        else process.env.PI_MODEL_ROLES_LOCAL = saved.PI_MODEL_ROLES_LOCAL;
        if (saved.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR;
        if (saved.AGENT_USAGE_BAR_SNAPSHOT === undefined) delete process.env.AGENT_USAGE_BAR_SNAPSHOT;
        else process.env.AGENT_USAGE_BAR_SNAPSHOT = saved.AGENT_USAGE_BAR_SNAPSHOT;
        fs.rmSync(socketDir, { recursive: true, force: true });
        fs.rmSync(agentDir, { recursive: true, force: true });
        fs.rmSync(snapshotDir, { recursive: true, force: true });
    });

    it("injects delegation policy in before_agent_start", async () => {
        const pi = createFakePi();
        delegationPolicyExtension(pi as any);

        const handlers = pi.handlers.get("before_agent_start") ?? [];
        expect(handlers.length).toBeGreaterThan(0);

        const event = newEvent();
        const result = await handlers[0](event, { hasUI: false });
        expect(result?.message).toBeUndefined();
        expect(result?.systemPrompt).toBeUndefined();
        const policy = event.systemPromptOptions.sections.delegation_policy;
        expect(policy).toContain("Explicit user delegation request");
        expect(policy).toContain("Skill execution requests stay in the current session");
        expect(policy).toContain("must call `Agent`");
        expect(policy).toContain("Retrieve background results with `get_subagent_result`");
        // every role, one line each, in the role file's order
        expect(policy).toContain(
            "- Model roles (from the role file; `model-role -- --describe` prints this list; never type a model id from memory or task text):",
        );
        expect(policy).toContain(
            "  - lead: Owns one brief end to end. Default `claude-bridge/claude-opus-5-5` medium|high; alternatives `zai/glm-5.4` medium|high, `iqRouter/grunt` high.",
        );
        expect(policy).toContain(
            "  - review: Reviews with fresh eyes. Default `claude-bridge/claude-opus-5-5` medium; alternatives `zai/glm-5.3` high.",
        );
        expect(policy).toContain(
            "  - implementation: Writes the code. Default `openrouter/z-ai/glm-5.3` medium; alternatives `claude-bridge/claude-sonnet-5-5` medium, `iqRouter/grunt` medium.",
        );
        expect(policy).toContain(
            "  - research: Reads and reports. Default `openrouter/z-ai/glm-5.3-flash` low|medium; alternatives `claude-bridge/claude-haiku-5-5` low.",
        );
        expect(policy).toContain(
            "- Choose by task: a level list lets you pick any listed level (first = default); a single level is fixed; an alternative with its own level pins it. If the chosen model is unavailable, try the alternatives in order, one attempt each, tell the user which ran, and stop and report when the list is used up (`model-role -- <role> --fallback <n> [--thinking <level>]`). The user, the repo's `AGENTS.md`, or the invoked skill may name another model only if it is in the role file.",
        );
        expect(policy).toContain("- Research and look-up subagents: thinking `medium` when it feeds a document.");
        expect(policy).not.toContain("fall back once");
        expect(policy).not.toContain("Subagent models follow");
        expect(policy).toContain("never type a model id from memory or task text");
        expect(policy).toContain("Repository reconnaissance that feeds a research artifact");
        expect(policy).toContain("Do not delegate implementation or edits by default");
        expect(policy).toContain("A skill may direct delegation for drafting a document");
        expect(policy).toContain("pass the role as `subagent_type`");
        // A line that names subagent_type also names the type that reads an image: a model
        // that cannot see one has no other way to learn where an image goes.
        expect(policy).toMatch(/^[^\n]*`subagent_type`[^\n]*`ocr`/m);
        expect(policy).not.toContain("use `generic-readonly` for research");
        expect(policy).not.toContain("High-context repository reconnaissance stays in-session");
        expect(policy).not.toContain("High-context reconnaissance tasks: prefer");
    });

    it("keeps other sections intact", async () => {
        const pi = createFakePi();
        delegationPolicyExtension(pi as any);
        const handlers = pi.handlers.get("before_agent_start") ?? [];
        const event = newEvent();
        await handlers[0](event, { hasUI: false });
        expect(event.systemPromptOptions.sections.other).toBe("KEEP");
        expect(Object.keys(event.systemPromptOptions.sections).sort()).toEqual(["delegation_policy", "other"]);
    });

    it("normalizes explicit spawn phrasing", async () => {
        const pi = createFakePi();
        delegationPolicyExtension(pi as any);

        const handlers = pi.handlers.get("input") ?? [];
        const result = await handlers[0](
            {
                text: "spawn a sub-agent for fetching this website and another one for summarizing it",
                source: "interactive",
            },
            { hasUI: false },
        );

        expect(result?.action).toBe("transform");
        expect(result?.text).toContain("Agent");
        expect(result?.text).toContain('subagent_type: "research"');
        expect(result?.text).toContain("first delegated step");
        expect(result?.text).toContain("second delegated step");
    });

    it("keeps /skill input in-session by default", async () => {
        const pi = createFakePi();
        delegationPolicyExtension(pi as any);

        const handlers = pi.handlers.get("input") ?? [];
        const result = await handlers[0](
            {
                text: "/skill:tdd-coder implement auth bugfix",
                source: "interactive",
            },
            { hasUI: false },
        );

        expect(result?.action).toBe("continue");
    });

    const policyText = async (ctx: Record<string, unknown>): Promise<string> => {
        const pi = createFakePi();
        delegationPolicyExtension(pi as any);
        const handlers = pi.handlers.get("before_agent_start") ?? [];
        const event = newEvent();
        await handlers[0](event, ctx);
        return event.systemPromptOptions.sections.delegation_policy as string;
    };

    const DO_NOT_SPAWN_LINE =
        "Do not spawn subagents until ~/.pi/agent/model-roles.json is valid; run `npm run pi:sync-global` in the pi-coding-agent repo to install it.";

    it("renders one do-not-spawn line when the global role file is invalid", async () => {
        fs.writeFileSync(modelRolesPath(), "{ not json");
        const policy = await policyText({ hasUI: false });
        expect(policy).toContain(DO_NOT_SPAWN_LINE);
        expect(policy).toContain(path.join(agentDir, "model-roles.json"));
        expect(policy).not.toContain("Model roles (from the role file");
        expect(policy).not.toContain("Choose by task");
        expect(policy).not.toContain("openrouter/z-ai");
        expect(policy).not.toContain("claude-bridge/claude-haiku");
    });

    it("renders one do-not-spawn line when the global role file is missing", async () => {
        fs.rmSync(modelRolesPath());
        const policy = await policyText({ hasUI: false });
        expect(policy).toContain(DO_NOT_SPAWN_LINE);
        expect(policy).toContain(path.join(agentDir, "model-roles.json"));
        expect(policy).not.toContain("openrouter/z-ai");
        expect(policy).not.toContain("claude-bridge/claude-haiku");
    });

    it("renders the local file's replacement for a shared role", async () => {
        fs.writeFileSync(
            localRolesPath(),
            JSON.stringify({ roles: { implementation: { description: "Writes the code, locally.", model: "zai/glm-5.4", thinking: "high", alternatives: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "high" }] } } }),
        );
        fs.chmodSync(localRolesPath(), 0o600);
        const policy = await policyText({ hasUI: false });
        expect(policy).toContain(
            "  - implementation: Writes the code, locally. Default `zai/glm-5.4` high; alternatives `claude-bridge/claude-sonnet-5-5` high.",
        );
        expect(policy).not.toContain("Default `openrouter/z-ai/glm-5.3`");
    });

    it("marks a role that has its own prompt and keeps every other line unchanged", async () => {
        fs.writeFileSync(
            localRolesPath(),
            JSON.stringify({
                roles: {
                    copywriter: {
                        description: "Writes customer-facing text.",
                        model: "zai/glm-5.3",
                        thinking: "medium",
                        systemPrompt: "~/Projects/example-overlay/.pi/agents/copywriter/SYSTEM.md",
                    },
                },
            }),
        );
        fs.chmodSync(localRolesPath(), 0o600);
        const policy = await policyText({ hasUI: false });

        // the line ends with the own-prompt marker
        expect(policy).toContain(
            "  - copywriter: Writes customer-facing text. Default `zai/glm-5.3` medium; no alternatives. Own system prompt: its agents get only that prompt, not SYSTEM.md, AGENTS.md or SUBAGENT.md.",
        );
        // the path never reaches the model-facing text
        expect(policy).not.toContain("example-overlay");
        expect(policy).not.toContain(".pi/agents/copywriter");
        // other role lines are unchanged
        expect(policy).toContain(
            "  - research: Reads and reports. Default `openrouter/z-ai/glm-5.3-flash` low|medium; alternatives `claude-bridge/claude-haiku-5-5` low.",
        );
    });

    it("renders a local-only role after the core roles, bare when it has no description, and without alternatives when it has none", async () => {
        fs.writeFileSync(
            localRolesPath(),
            JSON.stringify({ roles: { prose: { model: "zai/glm-5.3", thinking: ["low", "medium"] } } }),
        );
        fs.chmodSync(localRolesPath(), 0o600);
        const policy = await policyText({ hasUI: false });
        expect(policy).toContain("  - prose: Default `zai/glm-5.3` low|medium; no alternatives.");
        // extra roles come after the core roles, in name order
        expect(policy.indexOf("  - research:")).toBeLessThan(policy.indexOf("  - prose:"));
    });

    it("renders the do-not-spawn line when the local role file is unsafe", async () => {
        fs.writeFileSync(localRolesPath(), JSON.stringify({ roles: {} }));
        fs.chmodSync(localRolesPath(), 0o666);
        const policy = await policyText({ hasUI: false });
        expect(policy).toContain(DO_NOT_SPAWN_LINE);
        expect(policy).not.toContain("openrouter/z-ai");
    });

    it("adds the cmux pane rule in an interactive cmux session", async () => {
        enterCmux();
        const text = await policyText({ hasUI: true, mode: "tui" });
        expect(text).toContain("cmux pane worker");
        expect(text).toContain("$cmux-orchestration");
        expect(text).toContain("must call `Agent`");
    });

    it("omits the cmux rule outside cmux, without a live socket, or in print mode", async () => {
        expect(await policyText({ mode: "tui" })).not.toContain("cmux pane worker");

        enterCmux();
        expect(await policyText({ mode: "print" })).not.toContain("cmux pane worker");

        fs.rmSync(socketFile);
        expect(await policyText({ mode: "tui" })).not.toContain("cmux pane worker");
    });

    it("keeps spawn phrasing as plain text in an interactive cmux session", async () => {
        enterCmux();
        const pi = createFakePi();
        delegationPolicyExtension(pi as any);
        const handlers = pi.handlers.get("input") ?? [];
        const result = await handlers[0](
            { text: "spawn a sub-agent for fetching this and another one for summarizing it", source: "interactive" },
            { hasUI: true, mode: "tui" },
        );
        expect(result?.action).toBe("continue");
    });

    const sectionsFor = async (ctx: Record<string, unknown> = { hasUI: false }): Promise<Record<string, string>> => {
        const pi = createFakePi();
        delegationPolicyExtension(pi as any);
        const handlers = pi.handlers.get("before_agent_start") ?? [];
        const event = newEvent();
        await handlers[0](event, ctx);
        return event.systemPromptOptions.sections as Record<string, string>;
    };

    it("keeps the do-not-spawn line and names no model when the role file is invalid at 93% Claude use", async () => {
        fs.writeFileSync(modelRolesPath(), "{ not json");
        writeClaudeSnapshot();

        const sections = await sectionsFor();
        expect(sections.delegation_policy).toContain(DO_NOT_SPAWN_LINE);
        expect(sections.provider_quota).toContain("Claude (anthropic, claude-bridge)");
        expect(sections.delegation_policy).not.toContain("--fallback");
        expect(sections.provider_quota).not.toContain("--fallback");
    });

    it("renders provider_quota without a network call", async () => {
        writeClaudeSnapshot();
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        const sections = await sectionsFor();

        expect(sections.provider_quota).toContain("Claude (anthropic, claude-bridge)");
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("states that provider quota is unavailable when the quota read throws", async () => {
        writeClaudeSnapshot();
        const withoutFault = await sectionsFor();
        quotaFault.throwReads = true;

        const sections = await sectionsFor();

        expect(sections.provider_quota).toBe("Provider quota unavailable — treat provider quota as unknown, not as free.");
        // A quota failure must never touch the policy assigned before it.
        expect(sections.delegation_policy).toBe(withoutFault.delegation_policy);
    });

    it("writes provider_quota next to an unchanged delegation_policy", async () => {
        const withoutSnapshot = await sectionsFor();
        writeClaudeSnapshot();

        const sections = await sectionsFor();

        expect(Object.keys(sections).sort()).toEqual(["delegation_policy", "other", "provider_quota"]);
        expect(sections.delegation_policy).toBe(withoutSnapshot.delegation_policy);
        expect(sections.provider_quota).toContain("Claude 5h window is above 90% used");
    });

    // The section is removed by assigning nothing: Pi re-copies the sections every
    // turn and emits the removal of a vanished one itself.
    it("assigns no provider_quota section once the last snapshot is gone", async () => {
        writeClaudeSnapshot();
        expect((await sectionsFor()).provider_quota).toBeDefined();

        fs.rmSync(claudeSnapshotFile);

        const sections = await sectionsFor();
        expect(sections.provider_quota).toBeUndefined();
        expect(Object.keys(sections).sort()).toEqual(["delegation_policy", "other"]);
    });

    // The freeze is per extension instance: one pi, several renders. These build
    // their own pi so the renders share one instance (sectionsFor builds a fresh
    // pi per call, which is what isolates the existing tests).
    const renderOnSamePi = () => {
        const pi = createFakePi();
        delegationPolicyExtension(pi as any);
        const handlers = pi.handlers.get("before_agent_start") ?? [];
        return async (): Promise<Record<string, string>> => {
            const event = newEvent();
            await handlers[0](event, { hasUI: false });
            return event.systemPromptOptions.sections as Record<string, string>;
        };
    };

    it("freezes the section for the session when readings move", async () => {
        writeClaudeSnapshot();
        const render = renderOnSamePi();
        const first = (await render()).provider_quota;
        // Guard against two empty renders passing the equality below.
        expect(first).toContain("Claude (anthropic, claude-bridge)");

        // A poller rewrites the snapshot between turns: the percent moves.
        writeClaudeSnapshot({ fiveHour: 60, sevenDay: 10 });
        const second = (await render()).provider_quota;

        expect(second).toBe(first);
    });

    it("keeps the frozen section when a later render throws", async () => {
        writeClaudeSnapshot();
        const render = renderOnSamePi();
        const withoutFault = await render();
        quotaFault.throwReads = true;

        const sections = await render();

        expect(sections.provider_quota).toBe(withoutFault.provider_quota);
        // A quota failure must never touch the policy assigned before it.
        expect(sections.delegation_policy).toBe(withoutFault.delegation_policy);
    });

    it("takes a fresh reading after a failed first render", async () => {
        writeClaudeSnapshot();
        const render = renderOnSamePi();

        quotaFault.throwReads = true;
        const failed = await render();
        expect(failed.provider_quota).toBe(QUOTA_UNAVAILABLE);

        quotaFault.throwReads = false;
        const recovered = await render();
        expect(recovered.provider_quota).toContain("Claude (anthropic, claude-bridge)");
    });
});
