import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const skillDir = path.join(process.cwd(), ".pi", "skills", "code-review");
const rulesDir = path.join(skillDir, "references", "file-rules");
const indexPath = path.join(rulesDir, "index.md");

function read(file: string): string {
    return fs.readFileSync(path.join(rulesDir, file), "utf-8");
}

function ruleDocsOnDisk(): string[] {
    expect(fs.existsSync(rulesDir), `${rulesDir} is missing`).toBe(true);
    return fs.readdirSync(rulesDir).filter((file) => file.endsWith(".md") && file !== "index.md").sort();
}

function ruleDocsInIndex(): string[] {
    expect(fs.existsSync(indexPath), `${indexPath} is missing`).toBe(true);
    const names = [...read("index.md").matchAll(/[a-z0-9-]+\.md/g)].map((match) => match[0]);
    return [...new Set(names)].filter((name) => name !== "index.md").sort();
}

// The reviewer dispatch reads the index to pick rule docs: a doc missing from it never runs,
// and a named doc that is gone breaks the dispatch.
describe("code-review file rules", () => {
    it("index names at least one rule doc", () => {
        expect(ruleDocsInIndex().length).toBeGreaterThan(0);
    });

    it("every doc named in the index exists", () => {
        for (const name of ruleDocsInIndex()) {
            expect(fs.existsSync(path.join(rulesDir, name)), `${name} is named in index.md but missing`).toBe(true);
        }
    });

    it("every rule doc on disk is named in the index", () => {
        expect(ruleDocsOnDisk()).toEqual(ruleDocsInIndex());
    });

    it("ships the Apache License", () => {
        const licensePath = path.join(rulesDir, "LICENSE");
        expect(fs.existsSync(licensePath), `${licensePath} is missing`).toBe(true);
        expect(fs.readFileSync(licensePath, "utf-8").trimStart().startsWith("Apache License")).toBe(true);
    });
});