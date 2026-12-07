import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.join(import.meta.dirname, "..");
const SKILLS = path.join(ROOT, ".pi", "skills");
const LIBRARY = path.join(ROOT, ".pi", "skill-library");

interface Skill {
    folder: string;
    file: string;
    text: string;
}

function skillFolders(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
}

function loadSkills(dir: string): Skill[] {
    return skillFolders(dir).map((folder) => {
        const file = path.join(dir, folder, "SKILL.md");
        return { folder, file, text: fs.readFileSync(file, "utf-8") };
    });
}

/** The frontmatter block between the two `---` fences, or undefined when absent. */
function frontmatterRaw(text: string): string | undefined {
    return text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
}

function parseFrontmatter(skill: Skill): Record<string, unknown> {
    const raw = frontmatterRaw(skill.text);
    expect(raw, `${skill.folder}: SKILL.md has no frontmatter block`).toBeDefined();
    let parsed: unknown;
    try {
        parsed = parse(raw ?? "");
    } catch (error) {
        expect.fail(`${skill.folder}: frontmatter does not parse as yaml: ${String(error)}`);
    }
    expect(parsed, `${skill.folder}: frontmatter is not a yaml mapping`).toBeTypeOf("object");
    return parsed as Record<string, unknown>;
}

const skills = loadSkills(SKILLS);
const library = loadSkills(LIBRARY);

describe(".pi/skills structure", () => {
    it("every SKILL.md frontmatter parses with yaml", () => {
        for (const skill of skills) parseFrontmatter(skill);
    });

    it("every frontmatter name equals its folder and is lowercase kebab-case", () => {
        for (const skill of skills) {
            const { name } = parseFrontmatter(skill);
            expect(name, `${skill.folder}: name must equal the folder`).toBe(skill.folder);
            expect(name, `${skill.folder}: name must match /^[a-z0-9-]+$/`).toMatch(/^[a-z0-9-]+$/);
            expect(String(name).length, `${skill.folder}: name over 64 chars`).toBeLessThanOrEqual(64);
            expect(name, `${skill.folder}: name has a leading or trailing hyphen`).not.toMatch(/^-|-$/);
            expect(name, `${skill.folder}: name has a double hyphen`).not.toContain("--");
        }
    });

    it("every description is at most 1024 chars and holds no XML tags", () => {
        for (const skill of skills) {
            const description = String(parseFrontmatter(skill).description ?? "");
            expect(description.length, `${skill.folder}: description is empty`).toBeGreaterThan(0);
            expect(description.length, `${skill.folder}: description over 1024 chars`).toBeLessThanOrEqual(1024);
            expect(description, `${skill.folder}: description holds an XML tag`).not.toMatch(/<[a-z][^>]*>/i);
        }
    });

    it("every relative markdown link resolves to an existing file", () => {
        for (const skill of skills) {
            // A link inside a fenced code block is documentation, not a link: the
            // diagram-syntax examples show placeholder targets that never resolve.
            const prose = skill.text.replace(/```[\s\S]*?```/g, "");
            const links = [...prose.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)];
            for (const [, target] of links) {
                if (/^(https?:\/\/|#)/.test(target)) continue;
                // Placeholder targets (angle-bracket templates such as <doc>.assets/<id>.<type>.json
                // in the diagram-syntax docs) are not resolvable links; skip them.
                if (/[<>]/.test(target)) continue;
                const file = target.split("#")[0];
                if (file === "") continue;
                const resolved = path.resolve(path.dirname(skill.file), decodeURIComponent(file));
                expect(fs.existsSync(resolved), `${skill.folder}: link ${target} does not exist`).toBe(true);
            }
        }
    });

    it("the two planning skills exist with frontmatter names matching their folders", () => {
        for (const name of ["create-plan", "create-spec"]) {
            const file = path.join(SKILLS, name, "SKILL.md");
            expect(fs.existsSync(file), `${file} is missing`).toBe(true);
            expect(parseFrontmatter({ folder: name, file, text: fs.readFileSync(file, "utf-8") }).name).toBe(name);
        }
    });
});

// Third-party text: the repo does not fix library skills, so only frontmatter parse and name are checked; the description and link checks are deliberately not applied.
describe(".pi/skill-library structure", () => {
    it("every SKILL.md frontmatter parses with yaml", () => {
        for (const skill of library) parseFrontmatter(skill);
    });

    it("every frontmatter name equals its folder and is lowercase kebab-case", () => {
        for (const skill of library) {
            const { name } = parseFrontmatter(skill);
            expect(name, `${skill.folder}: name must equal the folder`).toBe(skill.folder);
            expect(name, `${skill.folder}: name must match /^[a-z0-9-]+$/`).toMatch(/^[a-z0-9-]+$/);
        }
    });
});