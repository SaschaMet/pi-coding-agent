import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import subagentRulesInjection from "../.pi/extensions/subagent-rules-injection.ts";
import { asExtensionAPI, createFakePi } from "./helpers/fake-pi.ts";

// The decision wrapper lets one case make the decision function throw: the handler
// must still refuse, because pi keeps going when a handler throws.
vi.mock("../.pi/extensions/lib/role-system-prompt.ts", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../.pi/extensions/lib/role-system-prompt.ts")>();
    return {
        ...actual,
        rolePromptDecision: (input: Parameters<typeof actual.rolePromptDecision>[0]) => {
            if (process.env.PI_TEST_ROLE_DECISION_THROWS === "1") throw new Error("decision boom");
            return actual.rolePromptDecision(input);
        },
    };
});

// The readFileSync spy proves the cheap prefilter: a parent session must do no file
// or roles-file I/O. Every other fs export stays the real one.
vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();
    return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const FIXTURE_RULES = [
    "# Communication",
    "",
    "- Act as a precise Senior Software Engineer & Architect.",
    "- Use the fixture rule line.",
].join("\n");

const FIXTURE_AGENTS = ["# AGENTS.md — fixture", "", "- Use the fixture agents line."].join("\n");

const FIXTURE_SUBAGENT = ["# Subagent Rules", "", "- Use the fixture subagent line."].join("\n");

// Isolates every case from the real ~/.pi/agent: its SUBAGENT.md would leak in as the fallback.
let agentDir: string;
beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "subagent-rules-agentdir-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});
afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(agentDir, { recursive: true, force: true });
});

function writeProjectSubagent(cwd: string, content: string): void {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "SUBAGENT.md"), content);
}

// Replace-mode subagent system prompt shape (pi-subagents buildAgentPrompt):
// active_agent tag, no parent prompt, no rules file content.
const SUBAGENT_PROMPT = '<active_agent name="Explore"/>\n\nYou are a pi coding agent sub-agent.';

// `agentsContent: null` creates a directory named AGENTS.md (unreadable as a file).
function makeFixtureCwd(rulesContent?: string, agentsContent?: string | null): string {
    const dir = mkdtempSync(join(tmpdir(), "subagent-rules-"));
    if (rulesContent !== undefined) {
        mkdirSync(join(dir, ".pi"), { recursive: true });
        writeFileSync(join(dir, ".pi", "SYSTEM.md"), rulesContent);
    }
    if (agentsContent === null) mkdirSync(join(dir, "AGENTS.md"));
    else if (agentsContent !== undefined) writeFileSync(join(dir, "AGENTS.md"), agentsContent);
    return dir;
}

async function runHandler(cwd: string, systemPrompt: string, ctxCwd?: string) {
    const pi = createFakePi();
    subagentRulesInjection(asExtensionAPI(pi));
    const handlers = pi.handlers.get("before_agent_start") ?? [];
    expect(handlers.length).toBeGreaterThan(0);
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    try {
        const ctx = ctxCwd === undefined ? { hasUI: false } : { hasUI: false, cwd: ctxCwd };
        return await handlers[0]({ type: "before_agent_start", systemPrompt }, ctx);
    } finally {
        cwdSpy.mockRestore();
    }
}

describe("subagent rules injection extension", () => {
    let cleanup: Array<() => void> = [];

    afterEach(() => {
        cleanup.forEach((fn) => fn());
        cleanup = [];
    });

    it("injects .pi/SYSTEM.md into a replace-mode subagent session", async () => {
        const cwd = makeFixtureCwd(FIXTURE_RULES);
        cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));

        const result = await runHandler(cwd, SUBAGENT_PROMPT);
        expect(result?.message?.customType).toBe("subagent-rules-injection");
        expect(result?.message?.content).toContain(FIXTURE_RULES);
        expect(result?.message?.content).toContain("fixture rule line");
        expect(result?.message?.content).toContain("follow them");
    });

    it("does nothing in a parent session (no subagent tag)", async () => {
        const cwd = makeFixtureCwd(FIXTURE_RULES);
        cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));

        const result = await runHandler(cwd, "You are a pi coding agent.");
        expect(result?.action).toBe("continue");
        expect(result?.message).toBeUndefined();
    });

    it("skips append-mode subagents that already carry the rules via the parent prompt", async () => {
        const cwd = makeFixtureCwd(FIXTURE_RULES);
        cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));

        const appendPrompt = `You are a pi coding agent.\n\n${FIXTURE_RULES}\n\n<active_agent name="generic-worker"/>\n\nsub-agent bridge`;
        const result = await runHandler(cwd, appendPrompt);
        expect(result?.action).toBe("continue");
        expect(result?.message).toBeUndefined();
    });

    it("still injects when the prompt holds only the rules heading, not the rules", async () => {
        const cwd = makeFixtureCwd(FIXTURE_RULES);
        cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));

        const headingOnlyPrompt = `# Communication\n\n${SUBAGENT_PROMPT}`;

        const result = await runHandler(cwd, headingOnlyPrompt);
        expect(result?.message?.customType).toBe("subagent-rules-injection");
    });

    it("fails safe when .pi/SYSTEM.md is missing", async () => {
        const cwd = makeFixtureCwd();
        cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));

        const result = await runHandler(cwd, SUBAGENT_PROMPT);
        expect(result?.action).toBe("continue");
        expect(result?.message).toBeUndefined();
    });

    describe("root AGENTS.md", () => {
        function fixture(rules?: string, agents?: string | null): string {
            const cwd = makeFixtureCwd(rules, agents);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            return cwd;
        }

        it("injects SYSTEM.md and AGENTS.md into a replace-mode subagent, SYSTEM.md first", async () => {
            const result = await runHandler(fixture(FIXTURE_RULES, FIXTURE_AGENTS), SUBAGENT_PROMPT);
            const content = String(result?.message?.content);
            expect(content).toContain(FIXTURE_RULES);
            expect(content).toContain(FIXTURE_AGENTS);
            expect(content.indexOf(FIXTURE_RULES)).toBeLessThan(content.indexOf(FIXTURE_AGENTS));
        });

        it("injects nothing when the prompt already holds both files", async () => {
            const prompt = `${FIXTURE_RULES}\n\n${FIXTURE_AGENTS}\n\n${SUBAGENT_PROMPT}`;
            const result = await runHandler(fixture(FIXTURE_RULES, FIXTURE_AGENTS), prompt);
            expect(result?.action).toBe("continue");
            expect(result?.message).toBeUndefined();
        });

        it("injects only AGENTS.md when the prompt already holds SYSTEM.md", async () => {
            const prompt = `${FIXTURE_RULES}\n\n${SUBAGENT_PROMPT}`;
            const content = String((await runHandler(fixture(FIXTURE_RULES, FIXTURE_AGENTS), prompt))?.message?.content);
            expect(content).toContain(FIXTURE_AGENTS);
            expect(content).not.toContain(FIXTURE_RULES);
        });

        it("injects only SYSTEM.md when AGENTS.md is missing or is a directory", async () => {
            for (const agents of [undefined, null]) {
                const content = String((await runHandler(fixture(FIXTURE_RULES, agents), SUBAGENT_PROMPT))?.message?.content);
                expect(content).toContain(FIXTURE_RULES);
                expect(content).not.toContain("AGENTS.md");
            }
        });

        it("injects only AGENTS.md when SYSTEM.md is missing", async () => {
            const content = String((await runHandler(fixture(undefined, FIXTURE_AGENTS), SUBAGENT_PROMPT))?.message?.content);
            expect(content).toContain(FIXTURE_AGENTS);
            expect(content).not.toContain("SYSTEM.md");
        });

        it("does nothing when both files are empty", async () => {
            const result = await runHandler(fixture("  \n", "\n"), SUBAGENT_PROMPT);
            expect(result?.action).toBe("continue");
            expect(result?.message).toBeUndefined();
        });

        it("reads from the subagent's session folder before the process folder", async () => {
            const parent = fixture("# parent rules", "# parent agents");
            const child = fixture(FIXTURE_RULES, FIXTURE_AGENTS);
            const content = String((await runHandler(parent, SUBAGENT_PROMPT, child))?.message?.content);
            expect(content).toContain(FIXTURE_AGENTS);
            expect(content).not.toContain("parent");
        });

        it("falls back to the process folder when the context has no cwd", async () => {
            const content = String((await runHandler(fixture(FIXTURE_RULES, FIXTURE_AGENTS), SUBAGENT_PROMPT))?.message?.content);
            expect(content).toContain(FIXTURE_AGENTS);
        });
    });

    describe("SUBAGENT.md", () => {
        function fixture(rules?: string, agents?: string): string {
            const cwd = makeFixtureCwd(rules, agents);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            return cwd;
        }

        it("injects .pi/SUBAGENT.md last, after SYSTEM.md and AGENTS.md", async () => {
            const cwd = fixture(FIXTURE_RULES, FIXTURE_AGENTS);
            writeProjectSubagent(cwd, FIXTURE_SUBAGENT);
            const content = String((await runHandler(cwd, SUBAGENT_PROMPT))?.message?.content);
            expect(content).toContain(FIXTURE_SUBAGENT);
            expect(content).toContain("override");
            expect(content.indexOf(FIXTURE_AGENTS)).toBeLessThan(content.indexOf(FIXTURE_SUBAGENT));
        });

        it("injects only SUBAGENT.md into an append-mode subagent that already holds SYSTEM.md and AGENTS.md", async () => {
            const cwd = fixture(FIXTURE_RULES, FIXTURE_AGENTS);
            writeProjectSubagent(cwd, FIXTURE_SUBAGENT);
            const appendPrompt = `You are a pi coding agent.\n\n${FIXTURE_RULES}\n\n${FIXTURE_AGENTS}\n\n${SUBAGENT_PROMPT}`;
            const content = String((await runHandler(cwd, appendPrompt))?.message?.content);
            expect(content).toContain(FIXTURE_SUBAGENT);
            expect(content).not.toContain(FIXTURE_RULES);
            expect(content).not.toContain(FIXTURE_AGENTS);
        });

        it("falls back to <agentDir>/SUBAGENT.md when the project has none", async () => {
            writeFileSync(join(agentDir, "SUBAGENT.md"), FIXTURE_SUBAGENT);
            const content = String((await runHandler(fixture(FIXTURE_RULES), SUBAGENT_PROMPT))?.message?.content);
            expect(content).toContain(FIXTURE_SUBAGENT);
        });

        it("falls back to <agentDir>/SUBAGENT.md when the project file is empty", async () => {
            writeFileSync(join(agentDir, "SUBAGENT.md"), FIXTURE_SUBAGENT);
            const cwd = fixture(FIXTURE_RULES);
            writeProjectSubagent(cwd, "  \n");
            const content = String((await runHandler(cwd, SUBAGENT_PROMPT))?.message?.content);
            expect(content).toContain(FIXTURE_SUBAGENT);
        });

        it("prefers the project SUBAGENT.md over the global one", async () => {
            writeFileSync(join(agentDir, "SUBAGENT.md"), "# global subagent rules");
            const cwd = fixture(FIXTURE_RULES);
            writeProjectSubagent(cwd, FIXTURE_SUBAGENT);
            const content = String((await runHandler(cwd, SUBAGENT_PROMPT))?.message?.content);
            expect(content).toContain(FIXTURE_SUBAGENT);
            expect(content).not.toContain("global subagent rules");
        });

        it("injects nothing when the prompt already holds SUBAGENT.md and the other files", async () => {
            const cwd = fixture(FIXTURE_RULES, FIXTURE_AGENTS);
            writeProjectSubagent(cwd, FIXTURE_SUBAGENT);
            const prompt = `${FIXTURE_RULES}\n\n${FIXTURE_AGENTS}\n\n${FIXTURE_SUBAGENT}\n\n${SUBAGENT_PROMPT}`;
            const result = await runHandler(cwd, prompt);
            expect(result?.action).toBe("continue");
            expect(result?.message).toBeUndefined();
        });
    });

    describe("role prompt runs", () => {
        // The replace-mode header pi-subagents writes for a subagent: tag, fixed
        // intro, env block. The body that follows is dropped when a role forces
        // its own prompt.
        function replaceHeader(name: string): string {
            return [
                `<active_agent name="${name}"/>`,
                "",
                "You are a pi coding agent sub-agent.",
                "You have been invoked to handle a specific task autonomously.",
                "",
                "# Environment",
                "Working directory: /work",
                "Not a git repository",
                "Platform: darwin",
            ].join("\n");
        }

        const rolePromptDir = (): string => join(agentDir, ".pi", "agents", "r");
        const rolePromptFile = (): string => join(rolePromptDir(), "SYSTEM.md");

        // A roles file in the injected agent dir: the four core roles (the shared
        // file requires them), a role without a prompt of its own (plain), and the
        // test role r, whose systemPrompt points at the fixture file when asked.
        function writeRoleRoles(opts: { promptFile?: boolean; broken?: boolean } = {}): void {
            const file = join(agentDir, "model-roles.json");
            if (opts.broken) {
                writeFileSync(file, "{ not json");
                return;
            }
            const roles: Record<string, unknown> = {
                lead: { description: "Owns the brief.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
                review: { description: "Reviews the diff.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
                implementation: { description: "Writes the code.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
                research: { description: "Reads and reports.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
                plain: { description: "No prompt of its own.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
                r: { description: "Test role with its own prompt.", model: "claude-bridge/claude-opus-5-5", thinking: "medium" },
            };
            if (opts.promptFile) (roles.r as Record<string, unknown>).systemPrompt = rolePromptFile();
            writeFileSync(file, JSON.stringify({ roles }));
        }

        function writeRolePromptFile(): void {
            mkdirSync(rolePromptDir(), { recursive: true });
            writeFileSync(rolePromptFile(), "ROLE TEXT FOR r\n");
            chmodSync(rolePromptFile(), 0o600);
        }

        // The real local roles file must never leak into a decision.
        function isolateLocalRoles(): void {
            vi.stubEnv("PI_MODEL_ROLES_LOCAL", join(agentDir, "absent.local.json"));
        }

        function roleSession() {
            const pi = createFakePi();
            subagentRulesInjection(asExtensionAPI(pi));
            const handlers = pi.handlers.get("before_agent_start") ?? [];
            expect(handlers.length).toBeGreaterThan(0);
            return handlers[0] as (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<any>;
        }

        async function runRole(
            cwd: string,
            handler: (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<any>,
            systemPrompt: string,
        ) {
            const event: Record<string, unknown> = {
                type: "before_agent_start",
                systemPrompt,
                systemPromptOptions: { selectedTools: ["read", "bash"] },
            };
            const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
            try {
                const result = await handler(event, { hasUI: false });
                return { result, event };
            } finally {
                cwdSpy.mockRestore();
            }
        }

        const selectedTools = (event: Record<string, unknown>): string[] =>
            (event.systemPromptOptions as { selectedTools: string[] }).selectedTools;

        it("forces the role prompt for a replace-mode subagent of a role with its own prompt", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();

            const { result } = await runRole(cwd, handler, `${replaceHeader("r")}\n\nBODY TEXT THAT MUST BE DROPPED`);

            const prompt = String(result?.systemPrompt);
            // the tag stays line 1, then the safety block, then the role prompt
            expect(prompt.startsWith('<active_agent name="r"/>')).toBe(true);
            expect(prompt).toContain("<role_safety>");
            expect(prompt).toContain('You run as the "r" role agent');
            expect(prompt).toContain('<role_prompt role="r">');
            expect(prompt).toContain("ROLE TEXT FOR r");
            expect(prompt).toContain("</role_prompt>");
            expect(prompt.indexOf("<role_safety>")).toBeGreaterThan(prompt.indexOf('<active_agent name="r"/>'));
            expect(prompt.indexOf('<role_prompt role="r">')).toBeGreaterThan(prompt.indexOf("</role_safety>"));
            // the agent body is dropped and no rules file is injected
            expect(prompt).not.toContain("BODY TEXT THAT MUST BE DROPPED");
            expect(prompt).not.toContain(FIXTURE_RULES);
            expect(result?.message).toBeUndefined();
        });

        it("returns the same forced prompt on a second run of the same session", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();
            const prompt = `${replaceHeader("r")}\n\nBODY`;

            const first = await runRole(cwd, handler, prompt);
            const second = await runRole(cwd, handler, prompt);

            expect(second.result?.systemPrompt).toBe(first.result?.systemPrompt);
            expect(String(second.result?.systemPrompt)).toContain("ROLE TEXT FOR r");
        });

        it("lowercases a capitalised tag name before the role lookup", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();

            const { result } = await runRole(cwd, handler, `${replaceHeader("R")}\n\nBODY`);

            const prompt = String(result?.systemPrompt);
            expect(prompt).toContain('<role_prompt role="r">');
            expect(prompt).toContain("ROLE TEXT FOR r");
            expect(prompt).toContain('<role_safety>');
        });

        it("refuses with the tools emptied when the prompt file is gone at run time", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();
            const prompt = `${replaceHeader("r")}\n\nBODY`;

            // while the file is there the run forces the role prompt
            const first = await runRole(cwd, handler, prompt);
            expect(String(first.result?.systemPrompt)).toContain('<role_prompt role="r">');

            rmSync(rolePromptFile());
            const { result, event } = await runRole(cwd, handler, prompt);

            const forced = String(result?.systemPrompt);
            // the tag stays line 1 so the session still counts as a subagent
            expect(forced.startsWith('<active_agent name="r"/>')).toBe(true);
            expect(forced).toContain("<role_safety>");
            expect(forced).toMatch(/ROLE_PROMPT_UNAVAILABLE/);
            expect(selectedTools(event)).toEqual([]);
            expect(result?.message).toBeUndefined();
            expect(forced).not.toContain(FIXTURE_RULES);
        });

        it("refuses without throwing when the decision itself fails", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();
            process.env.PI_TEST_ROLE_DECISION_THROWS = "1";
            try {
                const { result, event } = await runRole(cwd, handler, `${replaceHeader("r")}\n\nBODY`);

                expect(String(result?.systemPrompt)).toMatch(/ROLE_PROMPT_UNAVAILABLE/);
                // the refusal keeps the tag on line 1 so the session still counts as a subagent
                expect(String(result?.systemPrompt).startsWith('<active_agent name="r"/>')).toBe(true);
                expect(selectedTools(event)).toEqual([]);
                expect(result?.message).toBeUndefined();
            } finally {
                delete process.env.PI_TEST_ROLE_DECISION_THROWS;
            }
        });

        it("injects today's rules for a subagent whose tag names a role without its own prompt", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            writeRoleRoles();
            const handler = roleSession();

            const { result } = await runRole(cwd, handler, `${replaceHeader("r")}\n\nBODY`);

            expect(result?.message?.customType).toBe("subagent-rules-injection");
            expect(String(result?.message?.content)).toContain(FIXTURE_RULES);
            expect(result?.systemPrompt).toBeUndefined();
        });

        it("injects today's rules for a non-role type", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();

            const { result } = await runRole(cwd, handler, `${replaceHeader("Explore")}\n\nBODY`);

            expect(result?.message?.customType).toBe("subagent-rules-injection");
            expect(result?.systemPrompt).toBeUndefined();
        });

        it("injects today's rules for a prompt holding two tags", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();
            // an append-mode child whose inherited parent prompt starts with another tag
            const twoTags = `${replaceHeader("plain")}\n\nparent content\n\n${replaceHeader("r")}`;

            const { result } = await runRole(cwd, handler, twoTags);

            expect(result?.message?.customType).toBe("subagent-rules-injection");
            expect(result?.systemPrompt).toBeUndefined();
        });

        it("injects today's rules when the roles file cannot be loaded", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            writeRoleRoles({ broken: true });
            const handler = roleSession();

            const { result } = await runRole(cwd, handler, `${replaceHeader("r")}\n\nBODY`);

            expect(result?.message?.customType).toBe("subagent-rules-injection");
            expect(result?.systemPrompt).toBeUndefined();
        });

        it("does no file or roles-file I/O in a parent session", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();

            const { result } = await runRole(cwd, handler, "You are a pi coding agent.");

            expect(result?.action).toBe("continue");
            expect(result?.message).toBeUndefined();
            expect(vi.mocked(readFileSync)).not.toHaveBeenCalled();
        });

        it("forces the role prompt for a cmux worker of a role with its own prompt", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            vi.stubEnv("CMUX_PI_HOOKS_DISABLED", "1");
            vi.stubEnv("CMUX_PI_ROLE", "r");
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();

            const { result } = await runRole(cwd, handler, "You are a pi coding agent.");

            const prompt = String(result?.systemPrompt);
            // no subagent tag is added: the worker's classification stays as today
            expect(prompt).not.toContain("<active_agent");
            expect(prompt).toContain("<role_safety>");
            expect(prompt).toContain(`<cwd>\n${cwd}\n</cwd>`);
            expect(prompt).toContain('<role_prompt role="r">');
            expect(prompt).toContain("ROLE TEXT FOR r");
            expect(result?.message).toBeUndefined();
        });

        it("does not apply the worker path without the worker marker", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            // The marker must be absent for this case; a host session that boots cmux
            // workers carries it, so clear it explicitly instead of relying on the host.
            vi.stubEnv("CMUX_PI_HOOKS_DISABLED", "");
            vi.stubEnv("CMUX_PI_ROLE", "r");
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();

            const { result } = await runRole(cwd, handler, "You are a pi coding agent.");

            expect(result?.action).toBe("continue");
            expect(result?.systemPrompt).toBeUndefined();
        });

        it("does not apply the worker path for an ill-formed role value", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            vi.stubEnv("CMUX_PI_HOOKS_DISABLED", "1");
            vi.stubEnv("CMUX_PI_ROLE", "R");
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();

            const { result } = await runRole(cwd, handler, "You are a pi coding agent.");

            expect(result?.action).toBe("continue");
            expect(result?.systemPrompt).toBeUndefined();
        });

        it("does not apply the worker path when the base prompt holds the subagent tag", async () => {
            const cwd = makeFixtureCwd(FIXTURE_RULES);
            cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
            isolateLocalRoles();
            vi.stubEnv("CMUX_PI_HOOKS_DISABLED", "1");
            vi.stubEnv("CMUX_PI_ROLE", "r");
            writeRoleRoles({ promptFile: true });
            writeRolePromptFile();
            const handler = roleSession();
            // an Agent child inside the worker: the tag path decides, not the env
            const { result } = await runRole(cwd, handler, `${replaceHeader("plain")}\n\nBODY`);

            expect(result?.message?.customType).toBe("subagent-rules-injection");
            expect(result?.systemPrompt).toBeUndefined();
        });
    });
});
