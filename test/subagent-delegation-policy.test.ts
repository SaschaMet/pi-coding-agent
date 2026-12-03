import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import delegationPolicyExtension from "../.pi/extensions/subagent-delegation-policy.ts";
import { createFakePi } from "./helpers/fake-pi.ts";

const CMUX_VARS = ["CMUX_SURFACE_ID", "CMUX_SOCKET_PATH"] as const;
const saved: Record<string, string | undefined> = {};
let socketDir: string;
let socketFile: string;
let agentDir: string;

// The extension renders model ids from the global role file at render time,
// located via PI_CODING_AGENT_DIR, so each test owns a private copy.
const MODEL_ROLES_FIXTURE = `${JSON.stringify(
    {
        roles: {
            lead: { model: "claude-bridge/claude-opus-5-5", thinking: "medium", fallback: { model: "iqRouter/grunt", thinking: "high" } },
            review: { model: "claude-bridge/claude-opus-5-5", thinking: "medium", fallback: { model: "iqRouter/grunt", thinking: "high" } },
            implementation: { model: "openrouter/z-ai/glm-5.3", thinking: "medium", fallback: [{ model: "claude-bridge/claude-sonnet-5-5", thinking: "medium" }, { model: "iqRouter/grunt", thinking: "medium" }] },
            research: { model: "openrouter/z-ai/glm-5.3-flash", thinking: "low", fallback: { model: "claude-bridge/claude-haiku-5-5", thinking: "low" } },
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
    });

    afterEach(() => {
        for (const key of CMUX_VARS) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
        if (saved.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = saved.PI_CODING_AGENT_DIR;
        if (saved.PI_MODEL_ROLES_LOCAL === undefined) delete process.env.PI_MODEL_ROLES_LOCAL;
        else process.env.PI_MODEL_ROLES_LOCAL = saved.PI_MODEL_ROLES_LOCAL;
        fs.rmSync(socketDir, { recursive: true, force: true });
        fs.rmSync(agentDir, { recursive: true, force: true });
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
        expect(policy).toContain("Subagent models follow the **Model roles** section of `.pi/SYSTEM.md`");
        expect(policy).toContain(".pi/SYSTEM.md");
        expect(policy).toContain("implementation `openrouter/z-ai/glm-5.3` medium");
        expect(policy).toContain("review `claude-bridge/claude-opus-5-5` medium");
        expect(policy).toContain("(fallbacks `claude-bridge/claude-sonnet-5-5`, then `iqRouter/grunt`)");
        expect(policy).not.toContain("fall back once");
        expect(policy).toContain("in order");
        expect(policy).toContain("research `openrouter/z-ai/glm-5.3-flash` low");
        expect(policy).toContain("fallback `claude-bridge/claude-haiku-5-5`");
        expect(policy).toContain("never from memory or task text");
        expect(policy).toContain("Repository reconnaissance that feeds a research artifact");
        expect(policy).toContain("Do not delegate implementation or edits by default");
        expect(policy).toContain("A skill may direct delegation for drafting a document");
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
        expect(result?.text).toContain('subagent_type: "generic-readonly"');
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
            JSON.stringify({ roles: { implementation: { model: "zai/glm-5.4", thinking: "high", fallback: { model: "claude-bridge/claude-sonnet-5-5", thinking: "high" } } } }),
        );
        fs.chmodSync(localRolesPath(), 0o600);
        const policy = await policyText({ hasUI: false });
        expect(policy).toContain("implementation `zai/glm-5.4` high");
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
});
