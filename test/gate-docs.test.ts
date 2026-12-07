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

    // /overlay is the only command that writes the human-owned policy file, so the
    // reference must name it, its subcommands, and the rule that only a human may write.
    it("documents /overlay in commands.md", () => {
        const commands = fs.readFileSync(path.join(REPO_ROOT, "docs/reference/commands.md"), "utf8");
        expect(commands).toContain("| `/overlay` | `overlay.ts` |");
        expect(commands).toMatch(/`list`/);
        expect(commands).toMatch(/link <path> --project/);
        expect(commands).toMatch(/unlink <path> --project/);
        // A link that guesses its scope writes a file the human did not choose.
        expect(commands).toMatch(/the scope flag is required/);
        expect(commands).toMatch(/human-only/);
    });

    // The overlay's own config and the policy key that links it are new configuration.
    it("documents the overlay config and the policy key in configuration.md", () => {
        const config = fs.readFileSync(path.join(REPO_ROOT, "docs/reference/configuration.md"), "utf8");
        expect(config).toContain("`overlay.json`");
        expect(config).toContain("`projects.<path>.overlays`");
        // The two settings named `piSettings` are unrelated; a reader must not confuse them.
        expect(config).toMatch(/piSettings[^\n]*is not `piSettings\.json`/);
    });

    it("no durable doc points at the npm-prefix pi binary or keeps the old overlay and role names", () => {
        for (const file of ["AGENTS.md", "docs/setup.md", "docs/reference/commands.md", "examples/personal-overlay/README.md"]) {
            expect(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"), `${file} still points at $(npm prefix -g)/bin/pi`).not.toContain("npm prefix -g)/bin/pi");
        }
        for (const file of ["docs/setup.md", "docs/reference/configuration.md"]) {
            expect(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"), `${file} still names pi-personal or copywriter`).not.toMatch(/pi-personal|copywriter/);
        }
    });
});