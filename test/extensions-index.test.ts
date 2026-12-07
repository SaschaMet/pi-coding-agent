import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");
const extensionsDir = path.join(repoRoot, ".pi/extensions");
const indexFile = path.join(extensionsDir, "AGENTS.md");

// `lib/` is summarised by one bullet and its files are named only when they carry a contract,
// so the index is checked for the extensions themselves, not for every module behind them.
describe("extensions index", () => {
    it("lists every extension file in .pi/extensions/AGENTS.md", () => {
        const index = fs.readFileSync(indexFile, "utf8");
        const missing = fs
            .readdirSync(extensionsDir)
            .filter((name) => name.endsWith(".ts"))
            // The bullets name the file as `name.ts`; match that exact form, or a longer
            // name (skill-tools.ts) would satisfy the check for a shorter one (tools.ts).
            .filter((name) => !index.includes(`\`${name}\``))
            .sort();
        expect(missing, "add a bullet for each file under `## Ownership`").toEqual([]);
    });
});
