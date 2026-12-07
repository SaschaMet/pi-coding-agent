import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = process.cwd();

// The chained gate command must disappear from every durable doc; the single
// `npm run gate` replaces it. Skipping the artifact folders (local spec/plan
// copies, gitignored) because they quote the old command on purpose.
const SKIP_DIRS = new Set(["specs", "plans", "research"]);

function collectFiles(root: string, relative: string): string[] {
    const abs = path.join(root, relative);
    if (!fs.existsSync(abs)) return [];
    const stat = fs.statSync(abs);
    if (stat.isFile()) return [relative];
    const out: string[] = [];
    for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = path.join(relative, entry.name);
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            out.push(...collectFiles(root, rel));
        } else {
            out.push(rel);
        }
    }
    return out;
}

const CHAIN = "npm run typecheck && npm test && npm run smoke";

const checkedFiles = [
    "AGENTS.md",
    ".pi/SYSTEM.md",
    ".pi/AGENTS.md",
    ".pi/extensions/AGENTS.md",
    "README.md",
    ...collectFiles(REPO_ROOT, "scripts"),
    ...collectFiles(REPO_ROOT, "docs"),
];

describe("quality gate docs", () => {
    it("no doc quotes the chained typecheck && test && smoke command", () => {
        const offenders: string[] = [];
        for (const file of checkedFiles) {
            const text = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
            if (!text.includes(CHAIN)) continue;
            const idx = text.indexOf(CHAIN);
            const line = text.slice(0, idx).split("\n").length;
            offenders.push(`${file}:${line}`);
        }
        expect(
            offenders,
            `These files still quote "${CHAIN}" (file:line):\n${offenders.join("\n")}`,
        ).toEqual([]);
    });

    it("npm run gate is documented in README, commands.md, scripts/AGENTS.md, AGENTS.md and SYSTEM.md step 7", () => {
        for (const file of ["README.md", "docs/reference/commands.md", "scripts/AGENTS.md", "AGENTS.md"]) {
            const text = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
            expect(text, `${file} must document npm run gate`).toContain("npm run gate");
        }
        const systemMd = fs.readFileSync(path.join(REPO_ROOT, ".pi/SYSTEM.md"), "utf8");
        const step7 = systemMd.match(/^7\. \*\*Validate:\*\*.*$/m)?.[0] ?? "";
        expect(step7, ".pi/SYSTEM.md step 7 must name npm run gate").toContain("npm run gate");
    });

    it("SYSTEM.md documents the worker boot form the cmux escape check accepts", () => {
        const systemMd = fs.readFileSync(path.join(REPO_ROOT, ".pi/SYSTEM.md"), "utf8");
        expect(systemMd).toContain("WORKER_MODEL=\"$(~/.pi/agent/bin/model-role -- <role>)\"");
        expect(systemMd).toContain("--model $WORKER_MODEL");
        expect(systemMd).not.toContain('--model "$(~/.pi/agent/bin/model-role -- <role>)"');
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
