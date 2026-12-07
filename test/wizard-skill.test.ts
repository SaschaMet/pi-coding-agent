import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const skillPath = path.join(process.cwd(), ".pi", "skills", "wizard", "SKILL.md");

function loadSkill(): { text: string } {
    expect(fs.existsSync(skillPath), `${skillPath} is missing`).toBe(true);
    return { text: fs.readFileSync(skillPath, "utf-8") };
}

describe("wizard skill", () => {
    // A global hook blocks `.env` reads, so the scoping step must not tell the agent to do them.
    it("does not instruct reading .env files", () => {
        const { text } = loadSkill();
        expect(text).not.toMatch(/For setup:[^\n]*`\.env`[,)]/);
        expect(text).toContain("Never read `.env`");
        expect(text).toContain("ask the user");
    });
});