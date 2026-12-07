import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = process.cwd();

describe("quality gate docs", () => {
    it("npm run gate is documented in README, commands.md, scripts/AGENTS.md and AGENTS.md", () => {
        for (const file of ["README.md", "docs/reference/commands.md", "scripts/AGENTS.md", "AGENTS.md"]) {
            const text = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
            expect(text, `${file} must document npm run gate`).toContain("npm run gate");
        }
    });

    it("gates-and-guards.md documents the skill-permission hard limits and approval", () => {
        const guards = fs.readFileSync(path.join(REPO_ROOT, "docs/reference/gates-and-guards.md"), "utf8");
        expect(guards).toContain("## Skill permissions (`skill-permissions.ts`)");
        expect(guards).toContain("Hard limits — no skill can lift these, and one broken entry makes the whole file grant nothing");
        expect(guards).toContain("A pinned script prefix is as strong as that script; a `pi` entry is as strong as its tool list.");
        for (const file of ["docs/reference/gates-and-guards.md", "docs/reference/configuration.md", "examples/skill-permissions/README.md"]) {
            expect(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"), file).toContain("pi-permissions.json");
        }
    });

    it("gates-and-guards.md says a prefix that runs project code is as strong as arbitrary code", () => {
        const guards = fs.readFileSync(path.join(REPO_ROOT, "docs/reference/gates-and-guards.md"), "utf8");
        expect(guards).toContain("is as strong as arbitrary code");
        // The example delegation limits one checkout and expires within hours of its note.
        const example = guards.match(/```json\n([\s\S]*?)```/)?.[1] ?? "";
        expect(example).toContain('"expires": "2026-12-02T20:00:00Z"');
        expect(example).toContain('"cwdRoots"');
    });

    it("no durable doc points at the npm-prefix pi binary", () => {
        for (const file of ["AGENTS.md", "docs/setup.md", "docs/reference/commands.md", "examples/personal-overlay/README.md"]) {
            expect(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"), `${file} still points at $(npm prefix -g)/bin/pi`).not.toContain("npm prefix -g)/bin/pi");
        }
    });
});