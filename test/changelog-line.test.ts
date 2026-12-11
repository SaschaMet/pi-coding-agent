import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
    entryPrefix,
    formatEntry,
    hasEntry,
    insertEntry,
    mergeDate,
    repoFromRemote,
} from "../scripts/changelog-line.ts";
import { missingEntries } from "../scripts/changelog-check.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// Synthetic fixtures built with formatEntry, never literal sentences. The base
// fixture has no trailing newline, matching the real CHANGELOG.md.
const NO_TRAILING_NL = [
    "# Changelog",
    "",
    "Notable changes, newest first.",
    "",
    "## 2026-12-11",
    formatEntry(119, "guard work. detail"),
    "",
    "## 2026-12-09",
    formatEntry(112, "older work. detail"),
].join("\n");

const tempDirs: string[] = [];
function makeTemp(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "changelog-line-"));
    tempDirs.push(dir);
    return dir;
}

afterAll(() => {
    for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe("entryPrefix / formatEntry", () => {
    it("joins the prefix and text in the em dash format", () => {
        expect(formatEntry(119, "title. detail")).toBe(`${entryPrefix(119)}title. detail`);
        // The contract is "- #<n> — " with a single em dash U+2014 and single spaces.
        expect(entryPrefix(119)).toBe("- #119 \u2014 ");
    });
});

describe("insertEntry", () => {
    it("puts the line directly under an existing heading, above that date's lines", () => {
        const res = insertEntry(NO_TRAILING_NL, 118, "added under existing. detail", "2026-12-11");
        expect(res.changed).toBe(true);
        const lines = res.text.split("\n");
        const heading = lines.indexOf("## 2026-12-11");
        expect(lines[heading + 1]).toBe(formatEntry(118, "added under existing. detail"));
        // The pre-existing line for that date stays below the new one.
        expect(lines[heading + 2]).toBe(formatEntry(119, "guard work. detail"));
    });

    it("creates a missing heading between two dates, in order", () => {
        // 2026-12-10 is absent from the fixture; it belongs between 12-11 and 12-09.
        const res = insertEntry(NO_TRAILING_NL, 115, "between dates. detail", "2026-12-10");
        expect(res.changed).toBe(true);
        const lines = res.text.split("\n");
        const idx11 = lines.indexOf("## 2026-12-11");
        const idx10 = lines.indexOf("## 2026-12-10");
        const idx09 = lines.indexOf("## 2026-12-09");
        expect(idx10).toBeGreaterThan(idx11);
        expect(idx10).toBeLessThan(idx09);
        expect(lines[idx10 + 1]).toBe(formatEntry(115, "between dates. detail"));
    });

    it("places a heading newer than all dates at the top, after the preamble", () => {
        const res = insertEntry(NO_TRAILING_NL, 120, "newest date. detail", "2026-12-12");
        expect(res.changed).toBe(true);
        const lines = res.text.split("\n");
        const idx12 = lines.indexOf("## 2026-12-12");
        const idx11 = lines.indexOf("## 2026-12-11");
        expect(idx12).toBeLessThan(idx11);
        // It is the first date heading, directly after the preamble's blank line.
        expect(lines[idx12 - 1]).toBe("");
        expect(lines[idx12 + 1]).toBe(formatEntry(120, "newest date. detail"));
    });

    it("is idempotent: a second call reports no change and identical text", () => {
        const first = insertEntry(NO_TRAILING_NL, 118, "added once. detail", "2026-12-11");
        expect(first.changed).toBe(true);
        const second = insertEntry(first.text, 118, "added once. detail", "2026-12-11");
        expect(second.changed).toBe(false);
        expect(second.text).toBe(first.text);
    });

    it("is idempotent for an entry already present in the file", () => {
        const res = insertEntry(NO_TRAILING_NL, 119, "guard work. detail", "2026-12-11");
        expect(res.changed).toBe(false);
        expect(res.text).toBe(NO_TRAILING_NL);
    });

    it("keeps the file's trailing-newline state exactly", () => {
        // Existing-heading insert keeps whatever trailing state the input had.
        expect(insertEntry(NO_TRAILING_NL, 118, "x. y", "2026-12-11").text.endsWith("\n")).toBe(false);
        expect(insertEntry(`${NO_TRAILING_NL}\n`, 118, "x. y", "2026-12-11").text.endsWith("\n")).toBe(true);
        // Append case (date older than every heading) keeps it too.
        expect(insertEntry(NO_TRAILING_NL, 100, "oldest. detail", "2026-12-01").text.endsWith("\n")).toBe(false);
        expect(insertEntry(`${NO_TRAILING_NL}\n`, 100, "oldest. detail", "2026-12-01").text.endsWith("\n")).toBe(true);
    });

    it("refuses a malformed date or a non-positive-integer number", () => {
        expect(() => insertEntry(NO_TRAILING_NL, 115, "x. y", "2026-1-1")).toThrow(/date/i);
        expect(() => insertEntry(NO_TRAILING_NL, 115, "x. y", "yesterday")).toThrow(/date/i);
        expect(() => insertEntry(NO_TRAILING_NL, 0, "x. y", "2026-12-11")).toThrow();
        expect(() => insertEntry(NO_TRAILING_NL, -5, "x. y", "2026-12-11")).toThrow();
        expect(() => insertEntry(NO_TRAILING_NL, 1.5, "x. y", "2026-12-11")).toThrow();
    });
});

describe("hasEntry", () => {
    it("matches only a line that starts with the entry prefix", () => {
        expect(hasEntry(NO_TRAILING_NL, 119)).toBe(true);
        expect(hasEntry(NO_TRAILING_NL, 118)).toBe(false);
    });

    it("does not match a number inside another line or a prefix number", () => {
        const fixture = [
            "## 2026-12-11",
            formatEntry(115, "prefix case. detail"),
            formatEntry(119, "mentions #11 inside. detail"),
        ].join("\n");
        expect(hasEntry(fixture, 115)).toBe(true);
        // #11 must not match the #115 line, nor the #11 named inside another line.
        expect(hasEntry(fixture, 11)).toBe(false);
        expect(hasEntry(fixture, 119)).toBe(true);
    });
});

describe("mergeDate", () => {
    it("reads the merge date through the injected exec and returns the UTC day", () => {
        let seenCmd = "";
        let seenArgs: string[] = [];
        const exec = (cmd: string, args: string[]): string => {
            seenCmd = cmd;
            seenArgs = args;
            return "2026-12-11T10:30:00Z\n";
        };
        expect(mergeDate(119, "owner/repo", exec)).toBe("2026-12-11");
        expect(seenCmd).toBe("gh");
        expect(seenArgs).toEqual([
            "pr", "view", "119", "-R", "owner/repo", "--json", "mergedAt", "-q", ".mergedAt",
        ]);
    });

    it("throws for a PR that is not merged, naming the --date escape hatch", () => {
        expect(() => mergeDate(119, "owner/repo", () => "")).toThrow(/--date YYYY-MM-DD/);
        expect(() => mergeDate(119, "owner/repo", () => "null")).toThrow(/--date YYYY-MM-DD/);
    });
});

describe("repoFromRemote", () => {
    it("reads owner/repo from ssh, https and ssh-alias remotes", () => {
        expect(repoFromRemote("git@github.com:owner/repo.git")).toBe("owner/repo");
        expect(repoFromRemote("https://github.com/owner/repo.git")).toBe("owner/repo");
        expect(repoFromRemote("gh-x:owner/repo.git")).toBe("owner/repo");
        // The .git suffix is optional.
        expect(repoFromRemote("https://github.com/owner/repo")).toBe("owner/repo");
    });
});

describe("changelog:line CLI", () => {
    it("adds #115 under a created 2026-12-09 heading and stays idempotent (AC18)", { timeout: 60_000 }, () => {
        // Fixture without a ## 2026-12-09 heading and without a #115 line.
        const fixture = [
            "# Changelog",
            "",
            "Notable changes, newest first.",
            "",
            "## 2026-12-11",
            formatEntry(119, "guard work. detail"),
            "",
            "## 2026-12-10",
            formatEntry(116, "code shape. detail"),
            "",
            "## 2026-12-08",
            formatEntry(100, "older work. detail"),
        ].join("\n");

        const dir = makeTemp();
        const file = path.join(dir, "CHANGELOG.md");
        fs.writeFileSync(file, fixture, "utf8");

        const run = (): string =>
            execFileSync("npx", ["tsx", "scripts/changelog-line.ts", "115", "title. text", "--date", "2026-12-09", "--file", file], {
                cwd: REPO_ROOT,
                encoding: "utf8",
            });

        const first = run();
        const second = run();
        expect(first).toContain("added #115 under 2026-12-09");
        expect(second).toContain("already present: #115");

        const content = fs.readFileSync(file, "utf8");
        const headings = content.split("\n").filter((line) => line.trimEnd() === "## 2026-12-09");
        expect(headings).toHaveLength(1);
        expect(content).toContain(formatEntry(115, "title. text"));

        // The fixture PR list holds #115; after the run it is no longer missing,
        // while the untouched fixture still lists it.
        const prs = [{ number: 115, mergedAt: "2026-12-09T12:00:00Z" }];
        expect(missingEntries(content, prs, "2026-12-01")).not.toContain(115);
        expect(missingEntries(fixture, prs, "2026-12-01")).toContain(115);
    });
});