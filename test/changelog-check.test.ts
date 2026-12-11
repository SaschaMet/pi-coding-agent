import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { formatEntry } from "../scripts/changelog-line.ts";
import { missingEntries } from "../scripts/changelog-check.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

const tempDirs: string[] = [];
function makeTemp(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "changelog-check-"));
    tempDirs.push(dir);
    return dir;
}

afterAll(() => {
    for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe("missingEntries", () => {
    it("ignores pull requests merged before the since date", () => {
        const changelog = ["## 2026-12-11", formatEntry(119, "present. detail")].join("\n");
        const prs = [
            { number: 100, mergedAt: "2026-12-01T00:00:00Z" }, // before since
            { number: 119, mergedAt: "2026-12-11T00:00:00Z" }, // has a line
        ];
        expect(missingEntries(changelog, prs, "2026-12-10")).toEqual([]);
    });

    it("counts a number named only inside another line as missing", () => {
        const changelog = ["## 2026-12-11", formatEntry(119, "mentions #115 inside. detail")].join("\n");
        const prs = [{ number: 115, mergedAt: "2026-12-11T00:00:00Z" }];
        expect(missingEntries(changelog, prs, "2026-12-01")).toEqual([115]);
    });

    it("ignores entries with a null mergedAt", () => {
        const changelog = ["## 2026-12-11", formatEntry(119, "present. detail")].join("\n");
        const prs = [
            { number: 115, mergedAt: null },
            { number: 119, mergedAt: "2026-12-11T00:00:00Z" },
        ];
        expect(missingEntries(changelog, prs, "2026-12-01")).toEqual([]);
    });

    it("returns the missing numbers sorted ascending", () => {
        const changelog = "## 2026-12-11\n";
        const prs = [
            { number: 120, mergedAt: "2026-12-11T00:00:00Z" },
            { number: 115, mergedAt: "2026-12-11T00:00:00Z" },
            { number: 118, mergedAt: "2026-12-11T00:00:00Z" },
        ];
        expect(missingEntries(changelog, prs, "2026-12-01")).toEqual([115, 118, 120]);
    });
});

describe("changelog:check CLI", () => {
    function run(args: string[]) {
        return spawnSync("npx", ["tsx", "scripts/changelog-check.ts", ...args], {
            cwd: REPO_ROOT,
            encoding: "utf8",
        });
    }

    it("exits 0 when every merged pull request has a line", { timeout: 60_000 }, () => {
        const dir = makeTemp();
        const file = path.join(dir, "CHANGELOG.md");
        const input = path.join(dir, "prs.json");
        fs.writeFileSync(
            file,
            ["## 2026-12-11", formatEntry(119, "a. b"), formatEntry(115, "c. d")].join("\n"),
            "utf8",
        );
        fs.writeFileSync(
            input,
            JSON.stringify([
                { number: 119, mergedAt: "2026-12-11T00:00:00Z" },
                { number: 115, mergedAt: "2026-12-11T00:00:00Z" },
            ]),
            "utf8",
        );

        const result = run(["--since", "2026-12-01", "--input", input, "--file", file]);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("ok:");
    });

    it("exits 1 and names exactly the missing numbers", { timeout: 60_000 }, () => {
        const dir = makeTemp();
        const file = path.join(dir, "CHANGELOG.md");
        const input = path.join(dir, "prs.json");
        // #119 has a line; #115 and #118 do not.
        fs.writeFileSync(file, ["## 2026-12-11", formatEntry(119, "a. b")].join("\n"), "utf8");
        fs.writeFileSync(
            input,
            JSON.stringify([
                { number: 119, mergedAt: "2026-12-11T00:00:00Z" },
                { number: 115, mergedAt: "2026-12-11T00:00:00Z" },
                { number: 118, mergedAt: "2026-12-11T00:00:00Z" },
            ]),
            "utf8",
        );

        const result = run(["--since", "2026-12-01", "--input", input, "--file", file]);
        expect(result.status).toBe(1);
        const missingLine = result.stdout.split("\n").find((line) => line.startsWith("missing:")) ?? "";
        const listed = (missingLine.match(/#(\d+)/g) ?? []).map((token) => Number(token.slice(1))).sort((a, b) => a - b);
        expect(listed).toEqual([115, 118]);
        expect(result.stdout).not.toContain("#119");
    });
});