import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), "utf-8");

const systemMd = read(".pi/SYSTEM.md");

// The section from its `# <heading>` line to the next `# ` heading.
function section(text: string, heading: string): string {
    const from = text.indexOf(`# ${heading}`);
    expect(from, `missing heading "# ${heading}"`).toBeGreaterThan(-1);
    const to = text.indexOf("\n# ", from + 1);
    return text.slice(from, to === -1 ? undefined : to);
}

// The subsection from its `## <heading>` line to the next `## ` heading.
function subSection(text: string, heading: string): string {
    const from = text.indexOf(`## ${heading}\n`);
    expect(from, `missing heading "## ${heading}"`).toBeGreaterThan(-1);
    const to = text.indexOf("\n## ", from + 1);
    return text.slice(from, to === -1 ? undefined : to);
}

describe("SYSTEM.md delegated brief mode", () => {
    it("requires a traceable human delegation", () => {
        const briefMode = section(systemMd, "Delegated brief mode");
        expect(briefMode).toContain("An agent never writes itself a delegation");
    });
});

describe("delegated brief template", () => {
    it("defaults live-config operations to no", () => {
        const template = read(".pi/docs/delegated-brief-template.md");
        const liveConfig = subSection(template, "Live-config operations allowed");
        expect(liveConfig).toContain("no — default: report NEEDS_HUMAN");
    });
});