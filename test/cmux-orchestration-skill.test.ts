import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const skillDir = path.join(process.cwd(), ".pi", "skills", "cmux-orchestration");
const skillPath = path.join(skillDir, "SKILL.md");

function readSkill(): { text: string; name: string; description: string } {
    expect(fs.existsSync(skillPath), `${skillPath} is missing`).toBe(true);
    const text = fs.readFileSync(skillPath, "utf-8");
    const frontmatter = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
    expect(frontmatter, "SKILL.md has no frontmatter").toBeDefined();
    const name = frontmatter?.match(/^name: (.*)$/m)?.[1] ?? "";
    const description = frontmatter?.match(/^description: (.*)$/m)?.[1] ?? "";
    return { text, name, description };
}

describe("cmux-orchestration skill", () => {
    describe("unsandboxed one-shot", () => {
        const section = (): string => {
            const { text } = readSkill();
            const start = text.indexOf("**Unsandboxed one-shot:**");
            expect(start, "no Unsandboxed one-shot section").toBeGreaterThan(-1);
            return text.slice(start, text.indexOf("\n## ", start));
        };

        it("routes outside-sandbox work through run_outside_sandbox and approve_outside", () => {
            const body = section();
            expect(body).toContain("run_outside_sandbox");
            expect(body).toContain("approve_outside");
        });

        it("names the worker sentinels the section relays", () => {
            const body = section();
            expect(body).toContain("NEEDS_UNSANDBOXED:");
            expect(body).toContain("NEEDS_DOMAIN:");
        });

        // The pi --no-sandbox --print one-shot recipe is gone; the section must not offer it again.
        it("offers no --print one-shot session recipe", () => {
            const body = section();
            expect(body).not.toContain("--print");
            expect(body).not.toMatch(/pi\s+--no-sandbox/);
        });

        // Models change; the section uses the worker model rule instead of a fixed name.
        it("names no fixed model", () => {
            expect(section()).not.toMatch(/[A-Za-z0-9-]+\/[A-Za-z0-9.-]+:(low|medium|high)/);
        });
    });

    function fencedBlocks(): { lang: string; body: string }[] {
        const { text } = readSkill();
        return [...text.matchAll(/^```(\w*)\n([\s\S]*?)^```/gm)].map((m) => ({ lang: m[1], body: m[2] }));
    }

    function toolCalls(): string[] {
        return fencedBlocks().flatMap((block) => block.body.split("\n").filter((line) => line.startsWith("cmux_orchestrate {")));
    }

    it("writes every tool call with a known verb and literal surface refs", () => {
        const verbs = ["ping", "tree", "read-screen", "split", "boot", "send", "send-key", "close", "signal", "wait", "pane", "watch"];
        const calls = toolCalls();
        expect(calls.length).toBeGreaterThan(12);
        for (const call of calls) {
            const verb = call.match(/verb: "([a-z-]+)"/)?.[1];
            expect(verbs, call).toContain(verb);
            for (const m of call.matchAll(/(?:surface|anchor): "([^"]*)"/g)) expect(m[1], call).toMatch(/^surface:\d+$/);
        }
    });
});