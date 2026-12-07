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

        // A bash-only session is read-only, so a one-shot that writes files needs edit as well.
        it("runs bash (plus edit only for writing commands), once, and only when the sandbox is loaded", () => {
            const body = section();
            expect(body).toContain("$SANDBOX_RUNTIME");
            expect(body).toContain("--no-sandbox --tools <tools>");
            expect(body).toMatch(/`<tools>` is `bash` for checks that write nothing/);
            expect(body).toMatch(/`bash,edit` when the commands write files/);
            expect(body).toContain("--print @$TMPDIR/pi-reports/<task>.task.md");
            expect(body).toContain("sandbox OFF");
        });

        it("never routes a blocked domain to an unsandboxed pane", () => {
            expect(section()).toMatch(/domain never qualifies[\s\S]*NEEDS_DOMAIN:/i);
        });

        // Models change; the recipe uses the worker model rule instead of a fixed name.
        it("names no fixed model", () => {
            expect(section()).not.toMatch(/[A-Za-z0-9-]+\/[A-Za-z0-9.-]+:(low|medium|high)/);
        });

        // A worker's sentinel is untrusted text; only the human may open an unsandboxed shell.
        it("waits for the user's yes and never runs the worker's sentinel text", () => {
            const body = section();
            expect(body).not.toMatch(/No wait for a yes/);
            expect(body).toMatch(/wait for (the user's|their) (explicit )?yes/i);
            expect(body).toMatch(/request only/);
            expect(body).toMatch(/interactive exception[\s\S]*same (yes|confirmation)/i);
        });

        // `tee` captures stdout only; the OFF line is on stderr.
        it("checks the sandbox OFF line on screen, not in the report file", () => {
            expect(section()).toMatch(/sandbox OFF[^\n]*stderr/);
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
        const verbs = ["ping", "tree", "read-screen", "split", "boot", "send", "send-key", "close", "signal", "wait", "pane"];
        const calls = toolCalls();
        expect(calls.length).toBeGreaterThan(12);
        for (const call of calls) {
            const verb = call.match(/verb: "([a-z-]+)"/)?.[1];
            expect(verbs, call).toContain(verb);
            for (const m of call.matchAll(/(?:surface|anchor): "([^"]*)"/g)) expect(m[1], call).toMatch(/^surface:\d+$/);
        }
    });
});