import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const skillPath = path.join(process.cwd(), ".pi", "skills", "to-slm", "SKILL.md");

function readSkill(): { body: string } {
    expect(fs.existsSync(skillPath), `${skillPath} is missing`).toBe(true);
    const text = fs.readFileSync(skillPath, "utf-8");
    const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    expect(match, "SKILL.md has no frontmatter").not.toBeNull();
    const [, , body] = match as RegExpMatchArray;
    return { body };
}

describe("to-slm skill", () => {
    // Contract test, not a wording test: these words are the approval tokens an agent
    // matches to start work. Changing them changes the contract, so pinning them is right.
    it("names the approval words that start work", () => {
        const { body } = readSkill();
        for (const word of ["yes", "approved", "go"]) {
            expect(body).toContain(`\`${word}\``);
        }
    });
});