import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const skillDir = path.join(process.cwd(), ".pi", "skills", "pull-request");
const skillPath = path.join(skillDir, "SKILL.md");

function readSkill(): { text: string } {
    expect(fs.existsSync(skillPath), `${skillPath} is missing`).toBe(true);
    return { text: fs.readFileSync(skillPath, "utf-8") };
}

describe("pull-request skill", () => {
    // It pushes and edits remote state, so only the user may invoke it.
    it("stays user-invoked", () => {
        const { text } = readSkill();
        const frontmatter = parse(text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "");
        expect(frontmatter["disable-model-invocation"]).toBe(true);
    });
});