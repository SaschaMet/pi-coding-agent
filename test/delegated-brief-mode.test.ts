import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), "utf-8");

const systemMd = read(".pi/SYSTEM.md");
const agentsMd = read("AGENTS.md");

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
    const briefMode = section(systemMd, "Delegated brief mode");

    it("counts a delegated brief as the approved plan", () => {
        expect(briefMode).toContain("The brief counts as the approved plan");
    });

    it("records the grill with the exact override string", () => {
        expect(briefMode).toContain("`overridden <date>: delegated brief`");
    });

    it("keeps preflight and review mandatory", () => {
        expect(briefMode).toContain("Steps 7 (Validate, `$preflight-checklist`) and 8 (Review)");
        expect(briefMode).toContain("A brief cannot waive them");
    });

    it("reports every skipped step with date and reason", () => {
        expect(briefMode).toContain("every skipped step with date and reason");
    });

    it("requires a traceable human delegation", () => {
        expect(briefMode).toContain("An agent never writes itself a delegation");
    });
});

const TEMPLATE_SECTIONS = [
    "Goal",
    "Context",
    "Tasks",
    "Constraints",
    "Expected blockers and sanctioned workarounds",
    "Live-config operations allowed",
    "Deliverables",
    "Done signal",
] as const;

describe("delegated brief template", () => {
    const template = read(".pi/docs/delegated-brief-template.md");

    it("exists and carries all required sections as headings", () => {
        for (const name of TEMPLATE_SECTIONS) {
            expect(template).toMatch(new RegExp(`^## ${name}$`, "m"));
        }
    });

    it("has exactly eight section headings", () => {
        expect(template.match(/^## .*$/gm) ?? []).toHaveLength(8);
    });

    it("demands verbatim error text in the Context section", () => {
        const context = subSection(template, "Context");
        expect(context).toContain("verbatim");
        expect(context).toContain("code block");
    });

    it("defaults live-config operations to no", () => {
        const liveConfig = subSection(template, "Live-config operations allowed");
        expect(liveConfig).toContain("no — default: report NEEDS_HUMAN");
    });
});

describe("root AGENTS.md git hygiene and session end", () => {
    it("stash rules: list first, named ref, no bare pop, no chained pop", () => {
        const hygiene = agentsMd.match(/^- Git hygiene:.*$/m)?.[0] ?? "";
        expect(hygiene).toContain("check `git stash list` first");
        expect(hygiene).toContain("naming the ref you created");
        expect(hygiene).toContain("never a bare `git stash pop` or `git stash apply`");
        expect(hygiene).toContain("never chained after `;`");
    });

    it("session end: main checkout on main, clean after a merged PR, safety ask kept", () => {
        const sessionEnd = agentsMd.match(/^- Session end:.*$/m)?.[0] ?? "";
        expect(sessionEnd).toContain("leave the main checkout on `main` and clean after a merged PR");
        expect(sessionEnd).toContain("ask first, per Safety");
    });
});
