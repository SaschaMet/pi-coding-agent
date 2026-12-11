import { execFileSync } from "node:child_process";
import fs from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

// The repository's changelog line format lives here and only here:
// `- #<n> — <title>. <what changed>` (em dash U+2014, single spaces) under a
// `## YYYY-MM-DD` heading (the merge date, UTC). changelog-check.ts imports
// these functions instead of keeping a second copy of the format.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEADING_RE = /^## (\d{4}-\d{2}-\d{2})\s*$/;

export function entryPrefix(n: number): string {
    return `- #${n} \u2014 `;
}

export function formatEntry(n: number, text: string): string {
    return `${entryPrefix(n)}${text}`;
}

export function hasEntry(changelog: string, n: number): boolean {
    const prefix = entryPrefix(n);
    return changelog.split("\n").some((line) => line.startsWith(prefix));
}

export function insertEntry(
    changelog: string,
    n: number,
    text: string,
    date: string,
): { text: string; changed: boolean } {
    if (!DATE_RE.test(date)) {
        throw new Error(`Invalid date "${date}": expected YYYY-MM-DD.`);
    }
    if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Invalid PR number ${n}: expected a positive integer.`);
    }
    if (hasEntry(changelog, n)) {
        return { text: changelog, changed: false };
    }
    const line = formatEntry(n, text);
    const heading = `## ${date}`;
    const lines = changelog.split("\n");
    // An existing heading keeps its lines newest-first: the new line goes
    // directly under the heading, above whatever that date already lists.
    const existing = lines.findIndex((l) => l.trimEnd() === heading);
    if (existing >= 0) {
        lines.splice(existing + 1, 0, line);
        return { text: lines.join("\n"), changed: true };
    }
    // A missing heading goes before the first date heading that is older
    // (YYYY-MM-DD compares correctly as a string), so the order stays newest-first.
    const older = lines.findIndex((l) => {
        const match = l.trimEnd().match(HEADING_RE);
        return match !== null && match[1] < date;
    });
    if (older >= 0) {
        lines.splice(older, 0, heading, line, "");
        return { text: lines.join("\n"), changed: true };
    }
    // No older heading (every date is newer, or there is none): append at the end.
    appendSection(lines, heading, line, changelog.endsWith("\n"));
    return { text: lines.join("\n"), changed: true };
}

// Append a new date section at the end: separate it from the previous section
// and keep the file's trailing-newline state exactly.
function appendSection(
    lines: string[],
    heading: string,
    line: string,
    endsWithNewline: boolean,
): void {
    if (endsWithNewline) {
        lines.pop(); // drop the empty element a final newline produces
    }
    if (lines.length > 0 && lines[lines.length - 1] !== "") {
        lines.push(""); // separate the new section from the previous one
    }
    lines.push(heading, line);
    if (endsWithNewline) {
        lines.push(""); // restore the single trailing newline
    }
}

export function mergeDate(
    n: number,
    repo: string,
    exec: (cmd: string, args: string[]) => string,
): string {
    const out = exec("gh", [
        "pr", "view", String(n), "-R", repo, "--json", "mergedAt", "-q", ".mergedAt",
    ]).trim();
    if (out === "" || out === "null") {
        throw new Error(
            `PR #${n} has no merge date (not merged?); pass --date YYYY-MM-DD to set it by hand.`,
        );
    }
    return out.slice(0, 10);
}

export function repoFromRemote(url: string): string {
    const trimmed = url.trim();
    let pathPart: string;
    const scheme = trimmed.indexOf("://");
    if (scheme >= 0) {
        // https://host/owner/repo.git or ssh://git@host:22/owner/repo.git
        const afterScheme = trimmed.slice(scheme + 3);
        const slash = afterScheme.indexOf("/");
        pathPart = slash >= 0 ? afterScheme.slice(slash + 1) : "";
    } else {
        // scp-style ssh ([user@]host:owner/repo.git or an alias like gh-x:...):
        // the path follows the last colon.
        const colon = trimmed.lastIndexOf(":");
        pathPart = colon >= 0 ? trimmed.slice(colon + 1) : trimmed;
    }
    const cleaned = pathPart.replace(/\.git$/, "").replace(/^\/+/, "").replace(/\/+$/, "");
    const segments = cleaned.split("/").filter((segment) => segment !== "");
    if (segments.length < 2) {
        throw new Error(`Cannot read owner/repo from remote "${url}".`);
    }
    return segments.slice(-2).join("/");
}

interface LineArgs {
    n: number;
    text: string;
    date?: string;
    file: string;
}

function parseArgs(argv: string[]): LineArgs {
    const args = argv.slice(2);
    let date: string | undefined;
    let file = "CHANGELOG.md";
    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--date") {
            date = args[i + 1];
            i++;
        } else if (arg === "--file") {
            file = args[i + 1];
            i++;
        } else if (arg.startsWith("--date=")) {
            date = arg.slice("--date=".length);
        } else if (arg.startsWith("--file=")) {
            file = arg.slice("--file=".length);
        } else if (arg.startsWith("--")) {
            throw new Error(`Unknown option "${arg}".`);
        } else {
            positional.push(arg);
        }
    }
    if (positional.length !== 2) {
        throw new Error(
            'Usage: changelog:line -- <n> "<title>. <what changed>" [--date YYYY-MM-DD] [--file <path>]',
        );
    }
    const n = Number(positional[0]);
    if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Invalid PR number "${positional[0]}": expected a positive integer.`);
    }
    if (positional[1].trim() === "") {
        throw new Error("The changelog text must not be empty.");
    }
    if (date !== undefined && !DATE_RE.test(date)) {
        throw new Error(`Invalid date "${date}": expected YYYY-MM-DD.`);
    }
    return { n, text: positional[1], date, file };
}

function fail(error: unknown): void {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
}

function resolveDate(n: number, given: string | undefined): string {
    if (given !== undefined) {
        return given;
    }
    // Without --date the merge date comes from GitHub; the repo comes from origin.
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
        encoding: "utf8",
        timeout: 10_000,
    }).trim();
    const repo = repoFromRemote(remote);
    return mergeDate(n, repo, (cmd, cmdArgs) =>
        execFileSync(cmd, cmdArgs, { encoding: "utf8", timeout: 30_000 }),
    );
}

function main(argv: string[]): void {
    try {
        const parsed = parseArgs(argv);
        const date = resolveDate(parsed.n, parsed.date);
        const original = fs.readFileSync(parsed.file, "utf8");
        const result = insertEntry(original, parsed.n, parsed.text, date);
        if (result.changed) {
            fs.writeFileSync(parsed.file, result.text, "utf8");
            console.log(`added #${parsed.n} under ${date}`);
        } else {
            console.log(`already present: #${parsed.n}`);
        }
    } catch (error: unknown) {
        fail(error);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv);
}