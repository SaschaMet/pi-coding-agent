import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const skillDir = path.join(process.cwd(), ".pi", "skills", "sandboxed-bash");
const skillPath = path.join(skillDir, "SKILL.md");

function readSkill(): { text: string; frontmatter: { name?: string; description?: string } } {
    expect(fs.existsSync(skillPath), `${skillPath} is missing`).toBe(true);
    const text = fs.readFileSync(skillPath, "utf-8");
    const raw = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
    expect(raw, "SKILL.md has no frontmatter").toBeDefined();
    return { text, frontmatter: parse(raw ?? "") };
}

describe("sandboxed-bash skill", () => {
    // The PI loader parses frontmatter with `yaml` and drops the skill on a parse error.
    it("has a name the PI loader accepts", () => {
        const { name } = readSkill().frontmatter;
        expect(name).toBe(path.basename(skillDir));
        expect(name).toMatch(/^[a-z0-9-]+$/);
    });

    it("has a description under 1024 chars without XML tags", () => {
        const { description = "" } = readSkill().frontmatter;
        expect(description.length).toBeGreaterThan(0);
        expect(description.length).toBeLessThanOrEqual(1024);
        expect(description).not.toMatch(/<[a-z][^>]*>/i);
        expect(description).not.toMatch(/^Use this skill/);
    });

    it("explains the nono sandbox: probe, denial lookup, docker, fail-closed, local grants", () => {
        const { text } = readSkill();
        expect(text).toContain("echo $SANDBOX_RUNTIME");
        expect(text).toContain("nono why --self --path <path> --op read");
        expect(text).toContain("docker refused: <reason>");
        expect(text).toContain("NEEDS_HUMAN: ");
        expect(text).toContain("bash blocked: nono unavailable");
        expect(text).toContain("no project access");
        expect(text).toContain("~/.config/nono/pi-local.json");
    });

    it("names the temp folders and the one shared read rule", () => {
        const { text } = readSkill();
        expect(text).toContain("/tmp");
        expect(text).toContain("$TMPDIR");
        expect(text).toMatch(/same read (rule|reach)/i);
    });

    it("keeps the unsandboxed one-shot sentinel and drops the srt-only rows", () => {
        const { text } = readSkill();
        expect(text).toContain("NEEDS_UNSANDBOXED: <command> — <reason>");
        for (const gone of ["--sandbox-grant", "SANDBOX_GRANTS", "NEEDS_DOMAIN", "sandbox.json", "CONNECT tunnel failed", "ENOTFOUND", "sandbox-runtime"]) {
            expect(text, gone).not.toContain(gone);
        }
        expect(text).not.toMatch(/\bsrt\b/);
    });

    it("handsoff boots leads without a grant flag", () => {
        const handsoff = fs.readFileSync(path.join(process.cwd(), ".pi", "skills", "handsoff", "SKILL.md"), "utf-8");
        expect(handsoff).not.toContain("--sandbox-grant");
        expect(handsoff).toContain("~/.config/nono/pi-local.json");
    });

    // Workers load SUBAGENT.md, not this skill, so the stop lines must match there.
    it("matches the stop sentinels in the subagent rules", () => {
        const subagent = fs.readFileSync(path.join(process.cwd(), ".pi", "SUBAGENT.md"), "utf-8");
        const whenToStop = subagent.slice(subagent.indexOf("# When to Stop"));
        expect(whenToStop).toContain("NEEDS_UNSANDBOXED: <command> — <reason>");
        expect(whenToStop).toContain("NEEDS_HUMAN: <what> — <reason>");
        expect(whenToStop).not.toContain("NEEDS_DOMAIN");
        expect(whenToStop).not.toMatch(/\bsrt\b/);
    });

    // Models change; the skill follows the cmux skill's worker model rule instead.
    it("names no fixed model", () => {
        expect(readSkill().text).not.toMatch(/[A-Za-z0-9-]+\/[A-Za-z0-9.-]+:(low|medium|high)/);
    });
});
